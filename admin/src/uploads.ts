import type { MediaItem } from '@4kframe/shared';

const CHUNK_SIZE = 4 * 1024 * 1024;
const RESUME_WINDOW = 86_400_000;
interface Checkpoint { id: string; saved: number; hashes: string[] }
interface Reply { item?: MediaItem; offset?: number; error?: string }
export interface UploadProgress {
  sent: number;
  stage: 'checking' | 'uploading' | 'retrying' | 'saving';
}

function newId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

// Verify every acknowledged chunk before resuming a reselected file. Matching
// names, sizes and dates alone cannot guarantee the content is still the same.
async function fingerprint(chunk: Blob): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', await chunk.arrayBuffer());
  return btoa(String.fromCharCode(...new Uint8Array(digest)));
}

export function createUpload(file: File) {
  const key = '4kframe.upload.' + JSON.stringify([file.name, file.size, file.lastModified]);
  const checkpoint: Checkpoint = { id: newId(), saved: 0, hashes: [] };
  let sent = 0;
  let started = false;
  let persistent = !!crypto.subtle;

  function forget(): void {
    try { sessionStorage.removeItem(key); } catch { /* Storage can be disabled. */ }
  }
  async function resume(): Promise<void> {
    if (!persistent) return;
    let last: Checkpoint;
    try { last = JSON.parse(sessionStorage.getItem(key) || 'null'); }
    catch { persistent = false; return; }
    if (!last || Date.now() - last.saved > RESUME_WINDOW || !/^[a-f0-9]{32}$/.test(last.id)
        || !Array.isArray(last.hashes) || last.hashes.length > Math.ceil(file.size / CHUNK_SIZE)) return;
    for (let i = 0; i < last.hashes.length; i++) {
      const part = file.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);
      if (await fingerprint(part) !== last.hashes[i]) { forget(); return; }
    }
    Object.assign(checkpoint, last);
    sent = Math.min(last.hashes.length * CHUNK_SIZE, file.size);
  }

  async function run(progress: (state: UploadProgress) => void): Promise<MediaItem> {
    if (!file.size) throw new Error('The selected file is empty.');
    if (!started) {
      progress({ stage: 'checking', sent });
      await resume();
      started = true;
    }
    const request = async (params: URLSearchParams, chunk?: Blob): Promise<Reply> => {
      const endpoint = chunk ? 'chunk' : 'finish';
      for (let attempt = 0; ; attempt++) {
        if (attempt) {
          progress({ stage: 'retrying', sent });
          await new Promise(resolve => setTimeout(resolve, 700 * attempt));
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), chunk ? 60_000 : 120_000);
        try {
          const response = await fetch('/api/upload/' + endpoint + '?' + params, {
            method: 'POST', signal: controller.signal,
            ...(chunk ? { body: chunk, headers: { 'content-type': 'application/octet-stream' } } : {}),
          });
          if (attempt < 2 && ([408, 423, 429].includes(response.status) || response.status >= 500)) continue;
          const result = await response.json() as Reply;
          if (response.status === 409 && result.offset === 0 && sent > 0) return { offset: 0 };
          if (!response.ok || result.error) throw new Error(result.error ?? 'Upload failed (' + response.status + ')');
          return result;
        } catch (error) {
          if (!(error instanceof TypeError || controller.signal.aborted || error instanceof SyntaxError)) throw error;
          if (attempt >= 2) throw new Error('Connection interrupted. Retry to resume this upload.');
        } finally {
          clearTimeout(timer);
        }
      }
    };

    const params = { id: checkpoint.id, size: String(file.size) };
    let restarted = false;
    for (;;) {
      const saving = sent === file.size;
      progress({ stage: saving ? 'saving' : 'uploading', sent });
      const chunk = saving ? undefined : file.slice(sent, sent + CHUNK_SIZE);
      const query = new URLSearchParams(saving
        ? { ...params, name: file.name, type: file.type, createdAt: String(file.lastModified || Date.now()) }
        : { ...params, offset: String(sent) });
      const result = await request(query, chunk);
      if (result.item) { forget(); return result.item; }
      if (result.offset === 0 && !restarted) {
        // A temporary directory may have been cleared while the phone was away.
        sent = 0;
        checkpoint.hashes = [];
        forget();
        restarted = true;
        continue;
      }
      if (!chunk || result.offset !== sent + chunk.size) throw new Error('The server could not verify this upload.');
      sent += chunk.size;
      if (persistent) {
        try {
          checkpoint.hashes.push(await fingerprint(chunk));
          checkpoint.saved = Date.now();
          sessionStorage.setItem(key, JSON.stringify(checkpoint));
        } catch { persistent = false; forget(); }
      }
    }
  }

  function discard(): void {
    forget();
    void fetch('/api/upload/chunk?id=' + checkpoint.id, { method: 'DELETE' }).catch(() => {});
  }

  return { file, run, discard };
}

/** One sequential queue serves the Library picker and the drop zone on More.
 * A failed file remains available for retry. Other files continue immediately. */
export function wireUploads(onAdded: () => Promise<void>): void {
  const input = document.getElementById('file') as HTMLInputElement;
  const drop = document.getElementById('drop')!;
  const panel = document.getElementById('upload-queue')!;
  const summary = panel.querySelector<HTMLElement>('[role="status"]')!;
  const active = panel.querySelector<HTMLElement>('[data-current]')!;
  const meter = panel.querySelector('progress')!;
  const close = panel.querySelector('button')!;
  const failures = panel.querySelector('ul')!;
  const pending: ReturnType<typeof createUpload>[] = [];
  let running = false;
  let added = 0;
  let skipped = 0;
  function update() {
    const total = added + skipped + failures.children.length + pending.length;
    summary.textContent = added + ' of ' + total + ' added'
      + (failures.children.length ? ' · ' + failures.children.length + ' failed' : '')
      + (skipped ? ' · ' + skipped + ' skipped' : '');
    meter.hidden = !running;
    close.hidden = running || !!failures.children.length;
  }

  function failed(task: ReturnType<typeof createUpload>, error: unknown) {
    const row = document.createElement('li');
    const message = document.createElement('span');
    message.textContent = task.file.name + ' — ' + (error instanceof Error ? error.message : 'Could not upload this file.');
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.textContent = 'Retry';
    retry.onclick = () => { row.remove(); pending.push(task); update(); void processQueue(); };
    const skip = document.createElement('button');
    skip.type = 'button';
    skip.textContent = 'Skip';
    skip.onclick = () => { row.remove(); task.discard(); skipped++; update(); };
    row.append(message, retry, skip);
    failures.append(row);
  }

  async function processQueue(): Promise<void> {
    if (running) return;
    running = true;
    const before = added;
    while (pending.length) {
      const task = pending[0];
      update();
      try {
        await task.run(({ stage, sent }) => {
          const labels = { checking: 'Checking', saving: 'Saving', retrying: 'Reconnecting', uploading: 'Uploading' };
          meter.value = sent / task.file.size;
          active.textContent = labels[stage] + ' · ' + task.file.name + ' · ' + Math.floor(meter.value * 100) + '%';
        });
        added++;
      } catch (error) {
        failed(task, error);
      }
      pending.shift();
    }
    active.textContent = '';
    running = false;
    update();
    if (added > before) {
      try { await onAdded(); }
      catch { if (!running) active.textContent = 'Files saved. Reload to refresh the library.'; }
    }
  }
  function enqueue(files: FileList | null) {
    if (!files?.length) return;
    if (!running && !failures.children.length) added = skipped = 0;
    for (const file of files) pending.push(createUpload(file));
    panel.hidden = false;
    panel.scrollIntoView({ block: 'nearest' });
    void processQueue();
  }
  close.onclick = () => { panel.hidden = true; };
  input.onchange = () => { enqueue(input.files); input.value = ''; };
  drop.ondragover = event => { event.preventDefault(); drop.classList.add('over'); };
  drop.ondragleave = () => drop.classList.remove('over');
  drop.ondrop = event => {
    event.preventDefault();
    drop.classList.remove('over');
    enqueue(event.dataTransfer?.files ?? null);
  };
}
