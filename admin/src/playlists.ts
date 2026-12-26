import { confirmToast, toast } from './toast.js';
import './playlists.css';

interface Playlist {
  id: string;
  name: string;
  count: number;
  ready: number;
  schedule: { time: string; days: number[]; timeZone: string } | null;
}
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const endpoint = '/api/admin/playlists';

async function request(body?: object) {
  const response = await fetch(endpoint, body ? {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  } : { cache: 'no-store' });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'Could not update playlists.');
  return result;
}

export function wirePlaylists(actions: {
  selection: () => string[];
  saved: () => void;
  choose: () => void;
  playing: () => void;
}): void {
  const panel = document.getElementById('playlists') as HTMLDetailsElement;
  const lists = panel.querySelector<HTMLElement>('[data-lists]')!;
  const dialog = document.getElementById('playlist-editor') as HTMLDialogElement;
  const form = dialog.querySelector('form')!;
  const name = form.querySelector<HTMLInputElement>('[name=title]')!;
  const options = form.querySelector('fieldset')!;
  const time = form.querySelector<HTMLInputElement>('[name=time]')!;
  const zone = form.querySelector<HTMLSelectElement>('[name=zone]')!;
  const days = form.querySelector<HTMLElement>('[data-days]')!;
  const stop = form.querySelector<HTMLButtonElement>('[data-stop]')!;
  const error = form.querySelector<HTMLElement>('[role=alert]')!;
  const submit = form.querySelector<HTMLButtonElement>('[type=submit]')!;
  const cancel = form.querySelector<HTMLButtonElement>('[data-cancel]')!;
  const choices = DAYS.map((text, index) => {
    const day = document.createElement('label');
    const checked = document.createElement('input');
    checked.type = 'checkbox';
    checked.value = String(index);
    day.append(checked, text);
    days.append(day);
    return checked;
  });
  let editing: Playlist | undefined;
  let ids: string[] = [];

  function edit(list?: Playlist) {
    editing = list;
    ids = list ? [] : actions.selection();
    if (!list && !ids.length) return;
    form.querySelector('h2')!.textContent = list ? 'Schedule ' + list.name : 'Save playlist · ' + ids.length + ' selected';
    name.disabled = !!list;
    name.value = '';
    form.querySelector<HTMLElement>('[data-name]')!.hidden = !!list;
    options.hidden = options.disabled = !list;
    stop.hidden = !list?.schedule;
    error.textContent = '';
    if (list) {
      time.value = list.schedule?.time ?? '18:00';
      const selected = list.schedule?.timeZone ?? 'America/Toronto';
      const zones = new Set([selected, 'America/Toronto', Intl.DateTimeFormat().resolvedOptions().timeZone,
        ...(Intl.supportedValuesOf?.('timeZone') ?? []), 'UTC']);
      zone.replaceChildren(...Array.from(zones, tz => new Option(tz, tz)));
      for (const day of choices) day.checked = !!list.schedule?.days.includes(Number(day.value));
    }
    dialog.showModal();
    (list ? time : name).focus();
  }

  async function save(clear = false) {
    const schedule = editing && !clear
      ? { days: choices.filter(day => day.checked).map(day => Number(day.value)), timeZone: zone.value, time: time.value }
      : null;
    if (schedule && !schedule.days.length) {
      error.textContent = 'Select at least one day.';
      return;
    }
    submit.disabled = stop.disabled = cancel.disabled = true;
    try {
      if (editing) {
        await request({ action: 'schedule', id: editing.id, schedule });
        toast(clear ? 'Schedule cleared.' : 'Schedule saved.');
      } else {
        await request({ action: 'save', name: name.value, ids });
        actions.saved();
        toast('Saved. Open More → Playlists & schedules to play or schedule this list.');
      }
      dialog.close();
      if (panel.open) void refresh();
    } catch (err) { error.textContent = (err as Error).message; }
    finally { submit.disabled = stop.disabled = cancel.disabled = false; }
  }

  function entry(list: Playlist) {
    const row = document.createElement('article');
    const title = document.createElement('strong');
    const stats = document.createElement('span');
    title.textContent = list.name;
    const { schedule } = list;
    stats.textContent = list.ready + ' of ' + list.count + ' ready · ' + (schedule
      ? schedule.days.map(day => DAYS[day]).join(', ') + ' ' + schedule.time + ' ' + schedule.timeZone
      : 'Manual playback');
    row.append(title, stats);
    function button(label: string, action: () => void | Promise<void>) {
      const control = document.createElement('button');
      control.type = 'button';
      control.textContent = label;
      control.setAttribute('aria-label', label + ' ' + list.name);
      control.onclick = async () => {
        control.disabled = true;
        try { await action(); }
        catch (err) { toast((err as Error).message, { error: true }); }
        finally { control.disabled = false; }
      };
      row.append(control);
      return control;
    }
    button('Play', async () => {
      const result = await request({ action: 'play', id: list.id });
      if (result.skipped) toast(result.skipped + ' unavailable items skipped.');
      actions.playing();
    }).disabled = !list.ready;
    button('Schedule', () => edit(list));
    button('Remove', async () => {
      if (!await confirmToast('Remove “' + list.name + '” and its schedule? Your media stays in the library.',
        { confirmLabel: 'Remove', danger: true })) return;
      await request({ action: 'remove', id: list.id });
      void refresh();
    });
    return row;
  }

  async function refresh() {
    lists.textContent = 'Loading…';
    try {
      const { playlists }: { playlists: Playlist[] } = await request();
      if (!playlists.length) lists.textContent = 'No saved playlists yet.';
      else lists.replaceChildren(...playlists.map(entry));
    } catch { lists.textContent = 'Could not load playlists. Reopen this section to retry.'; }
  }
  panel.ontoggle = () => { if (panel.open) void refresh(); };
  panel.querySelector<HTMLButtonElement>('[data-select]')!.onclick = actions.choose;
  document.getElementById('bulk-playlist')!.onclick = () => edit();
  cancel.onclick = () => dialog.close();
  dialog.oncancel = e => { if (submit.disabled) e.preventDefault(); };
  stop.onclick = () => void save(true);
  form.onsubmit = event => { event.preventDefault(); void save(); };
}
