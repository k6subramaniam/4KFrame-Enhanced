import { buttonFor } from './directRemote.js';
import type { RemoteAction, RemoteKeyEvent } from './remoteKeys.js';

const storageKey = '4kframe.remotePreferences.v1';
const choices = {
  'zoom-in': 'Zoom in', 'zoom-out': 'Zoom out', previous: 'Previous', next: 'Next',
  'play-pause': 'Play / pause', select: 'Centre', 'reset-view': 'Reset view',
} as const;
type Binding = keyof typeof choices;
type Style = 'auto' | 'compact' | 'wheel';
type Settings = { style: Style; seconds: number; keys: Record<string, Binding> };
const delays = [0, 5, 10, 15, 30];
const styles: Record<Style, string> = { auto: 'Auto', compact: 'Compact', wheel: 'Wheel' };

function load(): Settings {
  const settings: Settings = { style: 'auto', seconds: 0, keys: {} };
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) || '{}');
    if (saved.style === 'wheel' || saved.style === 'compact') settings.style = saved.style;
    if (delays.includes(saved.seconds)) settings.seconds = saved.seconds;
    for (const [key, value] of Object.entries(saved.keys || {})) {
      if (/^[a-z0-9-]{1,20}$/.test(key) && typeof value === 'string' && Object.prototype.hasOwnProperty.call(choices, value)) {
        settings.keys[key] = value as Binding;
      }
    }
  } catch { /* Storage is optional in embedded browsers. */ }
  return settings;
}

// The Chromecast D-pad sends different events through key and Media Session
// paths. Bind their common logical button, leaving Back reserved for the menu.
export function buttonId(action: RemoteAction | null, event?: RemoteKeyEvent): string | undefined {
  if (event?.keyCode === 10252) return 'play-pause';
  if (action === 'back') return;
  if (action) return buttonFor(action) ?? action;
  const code = event?.keyCode;
  // Also accept TV colour buttons and unidentified numeric remote codes.
  if (code && (code >= 403 && code <= 406 || event?.key === 'Unidentified' && code >= 100 && code <= 65535)) {
    return 'key-' + code;
  }
}

export function createRemotePreferences(onStyle: (style: Style) => void) {
  const settings = load();
  const root = document.getElementById('public-remote-settings');
  const status = document.getElementById('remote-test-status');
  const keys = document.getElementById('remote-keys');
  const time = document.getElementById('remote-timeout');
  const style = document.getElementById('remote-style');
  let learning: Binding | 'test' | undefined;
  let timer: number | undefined;
  let armedAt = 0;
  let blockedUntil = 0;
  let blockedButton: string | undefined;

  function save(): void {
    try { localStorage.setItem(storageKey, JSON.stringify(settings)); } catch { /* Use the in-memory selection. */ }
  }
  function refresh(): void {
    style?.querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', String(b.value === settings.style)));
    time?.querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', String(Number(b.value) === settings.seconds)));
    keys?.querySelectorAll('button').forEach(b => {
      const input = Object.keys(settings.keys).find(key => settings.keys[key] === b.value);
      b.textContent = choices[b.value as Binding] + (input ? ' · ' + input : '');
    });
  }
  function option(container: HTMLElement | null, label: string, value: string, click: () => void): void {
    if (!container) return;
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.value = value;
    b.addEventListener('click', click);
    container.appendChild(b);
  }
  function cancel(message = ''): void {
    window.clearTimeout(timer);
    learning = undefined;
    if (status) status.textContent = message;
  }
  function capture(target: Binding | 'test'): void {
    if (!status) return;
    cancel();
    learning = target;
    // Ignore keyup and Media Session echoes from activating the Learn button.
    armedAt = performance.now() + 450;
    timer = window.setTimeout(() => cancel('No button received. Try another key.'), 10000);
    status.textContent = target === 'test' ? 'Press a button to test it. Back cancels.'
      : 'Press the button for ' + choices[target] + '. Back cancels.';
    status.scrollIntoView({ block: 'nearest' });
  }
  function receive(action: RemoteAction | null, label: string, event?: RemoteKeyEvent): boolean {
    const id = buttonId(action, event);
    const now = performance.now();
    if (id && id === blockedButton && now < blockedUntil) return true;
    if (!learning) return false;
    if (action === 'back') {
      cancel('Cancelled');
      return true;
    }
    if (now < armedAt) return true;
    if (!id) {
      cancel('Unsupported button. Try a directional or media button.');
      return true;
    }
    blockedUntil = now + 500;
    blockedButton = id;
    if (learning === 'test') {
      const assigned = settings.keys[id];
      cancel(label + ' · ' + (assigned ? choices[assigned] : id));
    } else {
      const target = learning;
      for (const key of Object.keys(settings.keys)) {
        if (settings.keys[key] === target) delete settings.keys[key];
      }
      settings.keys[id] = target;
      save();
      refresh();
      cancel(label + ' → ' + choices[target]);
    }
    return true;
  }

  for (const key of Object.keys(styles) as Style[]) {
    option(style, styles[key], key, () => {
      settings.style = key;
      onStyle(key);
      save();
      refresh();
    });
  }
  for (const seconds of delays) {
    option(time, seconds ? seconds + 's' : 'Auto', String(seconds), () => {
      settings.seconds = seconds;
      save();
      refresh();
    });
  }
  for (const key of Object.keys(choices) as Binding[]) {
    option(keys, choices[key], key, () => capture(key));
  }
  root?.addEventListener('toggle', () => { if (!root.hasAttribute('open')) cancel(); });
  document.getElementById('remote-test')?.addEventListener('click', () => capture('test'));
  document.getElementById('remote-clear')?.addEventListener('click', () => {
    settings.keys = {};
    save();
    refresh();
    cancel('Default buttons restored');
  });
  refresh();
  return {
    settings, cancel, receive,
    assignment(action: RemoteAction | null, event?: RemoteKeyEvent): Binding | undefined {
      const id = buttonId(action, event);
      return id ? settings.keys[id] : undefined;
    },
  };
}
