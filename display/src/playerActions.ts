import type { FrameEvent, MediaItem } from '@4kframe/shared';
import { adjacentControl, buttonFor } from './directRemote.js';
import type { RemoteAction } from './remoteKeys.js';

type Presentation = { presentationId: string; items: MediaItem[] };
type DisplayState = Extract<FrameEvent, { type: 'upNext' }>;

interface Options {
  current: () => Presentation | undefined;
  toggleShuffle: (enabled: boolean) => void;
  mediaUrl: (file: string) => string;
  activity: () => void;
}

export function createPlayerActions({ current, toggleShuffle, mediaUrl, activity }: Options) {
  const shuffle = document.querySelector<HTMLButtonElement>('[data-control="shuffle"]');
  const remove = document.querySelector<HTMLButtonElement>('[data-control="delete"]');
  const dock = document.getElementById('public-control-dock');
  const dialog = document.getElementById('delete-dialog');
  const title = document.getElementById('delete-title');
  const choices = document.getElementById('delete-choices');
  const cancel = dialog?.querySelector<HTMLButtonElement>('[data-delete-cancel]');
  const confirm = dialog?.querySelector<HTMLButtonElement>('[data-delete-confirm]');
  const notice = document.getElementById('player-notice');
  let state: DisplayState | undefined;
  let prompt: { presentationId: string; id?: string } | undefined;
  let pending = false;
  let noticeTimer: number | undefined;

  function notify(text: string): void {
    if (!notice) return;
    window.clearTimeout(noticeTimer);
    notice.textContent = text;
    notice.hidden = false;
    noticeTimer = window.setTimeout(() => { notice.hidden = true; }, 3200);
  }

  function close(): void {
    if (!prompt || !dialog) return;
    prompt = undefined;
    dialog.hidden = true;
    dock?.removeAttribute('inert');
    choices?.replaceChildren();
    const focus = remove && !remove.disabled && !remove.hidden ? remove : document.getElementById('public-bottom-play-pause');
    focus?.focus({ preventScroll: true });
    activity();
  }

  function sync(): void {
    const showing = current();
    if (remove) {
      remove.hidden = !state?.canDelete;
      remove.disabled = !state?.canDelete || pending || !showing;
    }
    if (shuffle) {
      shuffle.disabled = typeof state?.shuffled !== 'boolean';
      shuffle.setAttribute('aria-pressed', String(!!state?.shuffled));
      shuffle.title = state?.shuffled ? 'Turn off shuffle and continue in order' : 'Turn on shuffle';
      shuffle.setAttribute('aria-label', shuffle.title);
    }
    if (prompt && (!state?.canDelete || prompt.presentationId !== showing?.presentationId)) {
      close();
      notify('Playback changed. Nothing was deleted.');
    }
  }

  function setState(next?: DisplayState): void {
    if (next && state && next.shuffled !== state.shuffled) {
      notify(next.shuffled ? 'Shuffle on' : 'Shuffle off · Continuing in order');
    }
    state = next;
    sync();
  }

  shuffle?.addEventListener('click', () => {
    if (!state || prompt) return;
    activity();
    toggleShuffle(!state.shuffled);
  });

  remove?.addEventListener('click', () => {
    const showing = current();
    if (!state?.canDelete || !showing || pending || prompt || !dialog || !cancel || !confirm || !choices || !title) return;
    const { presentationId, items } = showing;
    const pair = items.length > 1;
    prompt = { presentationId, id: pair ? undefined : items[0]!.id };
    title.textContent = pair ? 'Which photo should go to Trash?' : 'Delete this ' + items[0]!.kind + '?';
    confirm.disabled = pair;
    choices.hidden = !pair;
    if (pair) {
      items.forEach((item, i) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.setAttribute('aria-pressed', 'false');
        const image = document.createElement('img');
        image.alt = '';
        image.src = mediaUrl(item.thumb || item.preview || item.file);
        button.append(image, 'Photo ' + (i + 1));
        button.addEventListener('click', () => {
          if (!prompt || prompt.presentationId !== presentationId) return;
          prompt.id = item.id;
          choices.querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', String(b === button)));
          confirm.disabled = false;
        });
        choices.append(button);
      });
    }
    if (notice) notice.hidden = true;
    dock?.setAttribute('inert', '');
    dialog.hidden = false;
    activity();
    cancel.focus({ preventScroll: true });
  });

  cancel?.addEventListener('click', close);
  dialog?.addEventListener('click', e => { if (e.target === dialog) close(); });
  confirm?.addEventListener('click', async () => {
    if (pending || !state?.canDelete || !prompt?.id) return;
    const { id, presentationId } = prompt;
    const showing = current();
    if (showing?.presentationId !== presentationId || !showing.items.some(item => item.id === id)) {
      close();
      notify('Playback changed. Nothing was deleted.');
      return;
    }
    pending = true;
    if (remove) remove.disabled = true;
    close();
    try {
      // Refresh on the server supplies the next show. Sending Next here would skip it.
      const response = await fetch('/api/items', {
        method: 'DELETE', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: [id], presentationId }),
      });
      if (response.status === 401 || response.status === 403) notify('Sign in to Admin to delete media.');
      else if (response.status === 409 || response.status === 404) notify('Playback changed. Nothing was deleted.');
      else if (response.ok && (await response.json()).trashed?.includes(id)) notify('Moved to Trash');
      else notify('Could not move this item to Trash.');
    } catch {
      notify('Could not confirm deletion. Check Trash in Admin.');
    } finally {
      pending = false;
      sync();
    }
  });

  // Keep directional keys and Tab in the dialog, including TV browsers without native dialog support.
  function navigate(action: RemoteAction | 'tab' | 'shift-tab' | null, repeat = false): void {
    if (!prompt || !dialog || !cancel) return;
    const buttons = [...dialog.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
    const active = document.activeElement as HTMLButtonElement;
    if (action === 'back') { close(); return; }
    if (action === 'tab' || action === 'shift-tab') {
      const step = action === 'tab' ? 1 : -1;
      buttons[(buttons.indexOf(active) + step + buttons.length) % buttons.length]?.focus();
      return;
    }
    const key = action && buttonFor(action);
    if (key === 'centre') {
      if (!repeat && buttons.includes(active)) active.click();
    } else if (key) {
      (adjacentControl(buttons, active, key) ?? active)?.focus();
    }
  }

  return { sync, setState, navigate, get open() { return !!prompt; } };
}
