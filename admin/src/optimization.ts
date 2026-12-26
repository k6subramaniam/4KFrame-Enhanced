import type { MediaItem } from '@4kframe/shared';
import { confirmToast, toast } from './toast.js';
import { formatBytes } from './mediaFilters.js';
import './optimization.css';

const endpoint = '/api/admin/optimization';
const pageSize = 8;
const resolution = (w?: number, h?: number) => w && h ? w + ' × ' + h : 'Unknown';

async function request(path = '', body?: object) {
  const result = await fetch(endpoint + path, body ? {
    method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' },
  } : { cache: 'no-store' });
  const data = await result.json();
  if (!result.ok) throw new Error(data.error || 'Unable to update image quality.');
  return data;
}

export function wireOptimization(library: () => MediaItem[]) {
  const panel = document.querySelector<HTMLDetailsElement>('#optimization');
  if (!panel) return;
  const find = <T extends HTMLElement = HTMLElement>(key: string) => panel.querySelector<T>('[data-quality-' + key + ']')!;
  const photos = find<HTMLInputElement>('photos'), videos = find<HTMLInputElement>('videos');
  const target = find<HTMLSelectElement>('target'), quality = find<HTMLSelectElement>('level');
  const status = find('status'), list = find('list'), search = find<HTMLInputElement>('search');
  const run = find<HTMLButtonElement>('batch'), save = find<HTMLButtonElement>('save');
  const prev = find<HTMLButtonElement>('prev'), next = find<HTMLButtonElement>('next');
  let offset = 0, loaded = false, busy = false, dirty = false;
  function hint() {
    find('hint').textContent = quality.value === 'ai'
      ? 'Local AI restores detail frame by frame. This can take hours for video and may alter fine textures.'
      : quality.value === 'high' ? 'Reduces noise and applies gentle sharpening.' : 'Resizes without extra sharpening.';
    save.disabled = !loaded || busy || !dirty;
    run.disabled = !loaded || busy || dirty;
  }
  function render() {
    if (!panel?.open) return;
    const term = search.value.trim().toLowerCase();
    const items = library().filter(item => !term || (item.originalFilename || item.file).toLowerCase().includes(term));
    if (offset >= items.length) offset = 0;
    const page = items.slice(offset, offset + pageSize);
    prev.disabled = !offset;
    next.disabled = offset + pageSize >= items.length;
    find('page').textContent = items.length ? (offset + 1) + '–' + (offset + page.length) + ' of ' + items.length : 'No results';
    list.replaceChildren(...page.map(item => {
      const row = document.createElement('article');
      const title = document.createElement('strong');
      title.textContent = item.originalFilename || item.file;
      const metrics = document.createElement('span');
      const processing = item.transcoding || item.upscaling;
      const source = resolution(item.sourceWidth ?? item.upscaleSourceWidth, item.sourceHeight ?? item.upscaleSourceHeight);
      const output = resolution(item.width, item.height);
      const label = item.enhancement === 'ai' ? 'AI' : item.upscaleTarget?.toUpperCase();
      metrics.textContent = 'Source ' + source + ' · ' + formatBytes(item.sizeBytes) + '\n'
        + 'Playback ' + output + ' · ' + formatBytes(item.playbackBytes)
        + (processing ? ' · Processing' : label ? ' · ' + label : '');
      row.append(title, metrics);
      if (item.originalAsset) {
        const link = document.createElement('a');
        link.href = endpoint + '/' + encodeURIComponent(item.id) + '/original';
        link.textContent = 'Download original';
        row.appendChild(link);
      }
      if (item.upscaleSourceFile && !processing) {
        const restore = document.createElement('button');
        restore.type = 'button';
        restore.textContent = 'Undo enhancement';
        restore.onclick = () => void action(async () => {
          if (!await confirmToast('Restore the previous playback copy for ' + title.textContent + '?', { confirmLabel: 'Restore' })) return;
          await request('/' + encodeURIComponent(item.id) + '/restore', {});
          toast('Playback copy restored.');
        });
        row.appendChild(restore);
      }
      return row;
    }));
  }
  async function action(work: () => Promise<void>) {
    if (busy) return;
    busy = true;
    hint();
    try { await work(); }
    catch (error) { status.textContent = (error as Error).message; }
    finally { busy = false; hint(); render(); }
  }
  panel.ontoggle = () => {
    if (!panel.open) return;
    if (loaded) return render();
    void action(async () => {
      const { settings, aiAvailable } = await request();
      photos.checked = settings.photos;
      videos.checked = settings.videos;
      target.value = settings.target;
      quality.value = settings.quality;
      quality.querySelector<HTMLOptionElement>('[value="ai"]')!.disabled = !aiAvailable;
      find<HTMLFieldSetElement>('fields').disabled = false;
      loaded = true;
      status.textContent = '';
    });
  };
  for (const input of [photos, videos, target, quality]) input.onchange = () => {
    dirty = true;
    hint();
    status.textContent = 'Save changes to apply your settings.';
  };
  save.onclick = () => void action(async () => {
    const settings = { photos: photos.checked, videos: videos.checked, target: target.value, quality: quality.value };
    const fields = find<HTMLFieldSetElement>('fields');
    fields.disabled = true;
    try {
      await request('', settings);
      dirty = false;
      status.textContent = 'Saved for future uploads.';
    } finally { fields.disabled = false; }
  });
  run.onclick = () => void action(async () => {
    const prompt = 'Queue all eligible photos and videos at ' + target.value.toUpperCase() +
      '? This uses extra storage and processing time. Originals stay intact.';
    if (!await confirmToast(prompt, { confirmLabel: 'Queue library' })) return;
    const { queued } = await request('/batch', { all: true });
    status.textContent = queued ? queued + ' queued. See Frame status for progress.' : 'No items need a higher resolution.';
  });
  prev.onclick = () => { offset = Math.max(0, offset - pageSize); render(); };
  next.onclick = () => { offset += pageSize; render(); };
  search.oninput = () => { offset = 0; render(); };
  window.addEventListener('frame-quality-changed', render);
}
