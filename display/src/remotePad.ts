/** Compact playback controls. The remote stays on the picture while this is visible. */
export type PadKey = 'up' | 'down' | 'left' | 'right' | 'ok';

const playback = {
  up: ['Zoom +', 'M5 5l11 7-11 7z M19 5v14'],
  down: ['Zoom −', 'M19 5L8 12l11 7z M5 5v14'],
  left: ['Prev', 'M12 5L2 12l10 7z M22 5l-10 7 10 7z'],
  right: ['Next', 'M12 5l10 7-10 7z M2 5l10 7-10 7z'],
  ok: ['Pause', 'M8 5v14 M16 5v14'],
};
const pan = {
  up: ['Up', 'M12 21V3 M5 10l7-7 7 7'],
  down: ['Down', 'M12 3v18 M5 14l7 7 7-7'],
  left: ['Left', 'M21 12H3 M10 5l-7 7 7 7'],
  right: ['Right', 'M3 12h18 M14 5l7 7-7 7'],
  ok: ['Done', 'M4 12l5 5L20 6'],
};

export function createRemotePad(parent: HTMLElement, activate: (key: PadKey) => void) {
  const pad = document.createElement('div');
  pad.id = 'remote-pad';
  pad.hidden = true;
  pad.setAttribute('role', 'group');
  pad.setAttribute('aria-label', 'Playback and zoom');
  const buttons = (Object.keys(playback) as PadKey[]).map(key => {
    const button = document.createElement('button');
    button.type = 'button';
    button.tabIndex = -1;
    button.dataset.padKey = key;
    button.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path/></svg><span></span>';
    button.addEventListener('mousedown', e => e.preventDefault());
    button.addEventListener('click', () => { if (!pad.hidden) activate(key); });
    pad.appendChild(button);
    return { key, button, icon: button.querySelector('path')!, label: button.querySelector('span')! };
  });
  parent.appendChild(pad);
  let timer: number | undefined;

  function sync(zoomed: boolean, panning: boolean, paused: boolean): void {
    if (pad.hidden) return;
    for (const { key, icon, label } of buttons) {
      let [text, path] = (panning ? pan : playback)[key];
      if (key === 'ok' && !panning) {
        if (zoomed) [text, path] = ['Pan', 'M12 2v20 M2 12h20 M9 5l3-3 3 3 M9 19l3 3 3-3 M5 9l-3 3 3 3 M19 9l3 3-3 3'];
        else if (paused) [text, path] = ['Play', 'M6 4l13 8-13 8z'];
      }
      if (label.textContent === text) continue;
      label.textContent = text;
      icon.setAttribute('d', path);
    }
  }

  function hide(): void {
    window.clearTimeout(timer);
    pad.hidden = true;
  }

  function show(active?: PadKey, hideAfterMs = 0): void {
    pad.hidden = false;
    for (const { key, button } of buttons) button.classList.toggle('active', key === active);
    window.clearTimeout(timer);
    if (hideAfterMs > 0) timer = window.setTimeout(hide, hideAfterMs);
  }

  function addPinControl(pinned: boolean, onChange: (next: boolean) => void): void {
    const button = document.createElement('button');
    button.type = 'button';
    button.id = 'remote-pad-pin';
    button.tabIndex = -1;
    button.textContent = 'Keep open';
    button.setAttribute('aria-pressed', String(pinned));
    button.addEventListener('mousedown', e => e.preventDefault());
    button.addEventListener('click', () => {
      if (pad.hidden) return;
      pinned = !pinned;
      button.setAttribute('aria-pressed', String(pinned));
      onChange(pinned);
    });
    pad.appendChild(button);
  }

  return {
    show, sync, hide, addPinControl,
    ignorePointer: () => { pad.style.pointerEvents = 'none'; },
    get visible() { return !pad.hidden; },
    contains: (target: EventTarget | null) => target instanceof Node && pad.contains(target),
  };
}
