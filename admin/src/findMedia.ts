import { ACTIVITY_RANGES, type ActivityFilters, type MediaItem } from '@4kframe/shared';
import { faceScanner } from './api.js';
import type { FaceGroup } from './faceGroups.js';
import { icon } from './icons.js';
import { formatBytes, monthRange } from './mediaFilters.js';
import { groupCover } from './peoplePanel.js';
import './findMedia.css';

const node = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const input = (id: string) => node<HTMLInputElement>(id);
const numbers = new Intl.NumberFormat();
const months = new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric' });

interface FindState {
  visible: MediaItem[];
  groups: Map<string, FaceGroup>;
  matchFilter: string;
  peopleFilter: string;
  favoritesOnly: boolean;
  nowPlayingOnly: boolean;
  activity: ActivityFilters;
}

interface FindActions {
  close: () => void;
  people: () => void;
  face: (id: string) => void;
  favorites: (on: boolean) => void;
}

export function filterTotals(visible: MediaItem[]): string {
  let total = 0;
  let known = 0;
  for (const { sizeBytes } of visible) {
    if (sizeBytes === undefined || !Number.isFinite(sizeBytes) || sizeBytes < 0) continue;
    known++;
    total += sizeBytes;
  }
  const count = numbers.format(visible.length) + (visible.length === 1 ? ' item' : ' items');
  if (!visible.length) return count;
  return count + ' · ' + formatBytes(known ? total : undefined) + (known && known < visible.length ? ' known' : '');
}

// The native calendar fields stay authoritative for filtering and Trash review.
function wireDateModes() {
  const month = input('media-month');
  const start = input('media-date-start');
  const end = input('media-date-end');
  const monthButton = node('find-month');
  const rangeButton = node('find-range');
  const clear = node('clear-month');
  clear.innerHTML = icon('x', 18);
  month.insertAdjacentHTML('beforebegin', icon('calendar-days', 19));
  const value = document.createElement('span');
  value.id = 'find-month-value';
  value.setAttribute('aria-hidden', 'true');
  month.after(value);

  function displayRange(range: boolean) {
    monthButton.setAttribute('aria-pressed', String(!range));
    rangeButton.setAttribute('aria-pressed', String(range));
    node('find-month-field').hidden = range;
    node('find-range-fields').hidden = !range;
  }
  function setMonth(value: string) {
    month.value = value;
    month.dispatchEvent(new Event('input', { bubbles: true }));
  }
  clear.addEventListener('click', () => setMonth(''));
  monthButton.addEventListener('click', () => {
    if (!node('find-month-field').hidden) return;
    // Preserve whole months entered by hand. Clear partial ranges so they
    // cannot stay in effect behind an empty month picker.
    const key = start.value.slice(0, 7);
    const bounds = monthRange(key);
    displayRange(false);
    setMonth(bounds && bounds.startDate === start.value && bounds.endDate === end.value ? key : '');
  });
  rangeButton.addEventListener('click', () => {
    if (month.validity.badInput || (month.value && !monthRange(month.value))) setMonth('');
    displayRange(true);
  });
  for (const button of document.querySelectorAll('[data-date-preset]')) {
    button.addEventListener('click', () => displayRange(!month.value && !!(start.value || end.value)));
  }
  node('media-filter-reset').addEventListener('click', () => displayRange(false));
  return () => {
    node('find-date-label').textContent = node<HTMLSelectElement>('media-date-field').selectedOptions[0].text;
    clear.hidden = !month.value && !month.validity.badInput;
    const range = monthRange(month.value);
    // Browsers without a native month control keep their editable YYYY-MM field.
    value.hidden = month.type !== 'month' || month.validity.badInput || (!!month.value && !range);
    value.textContent = range ? months.format(new Date(range.startDate + 'T12:00:00')) : 'Any month';
    value.insertAdjacentHTML('beforeend', icon('chevron-down', 18));
  };
}

// Only report "on" after confirmation from the server. The People screen owns
// all commands, including starting, pausing and resuming a scan.
function watchScanner(panel: HTMLElement) {
  const status = node('find-auto').querySelector('span')!;
  let timer: number | undefined;
  let visible = false;
  let busy = false;
  async function refresh() {
    if (busy) return;
    busy = true;
    try {
      const { state, matching } = await faceScanner();
      status.textContent = state === 'unavailable' ? 'Scanner unavailable'
        : state === 'starting' ? 'Scanner starting'
        : state === 'paused' ? 'Scanner paused'
        : matching && (state === 'scanning' || state === 'ready') ? 'Auto match on' : 'Auto match off';
    } catch {
      status.textContent = 'Face matching';
    } finally {
      busy = false;
      if (visible) timer = window.setTimeout(refresh, 30000);
    }
  }
  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    window.clearTimeout(timer);
    if (visible) void refresh();
  }).observe(panel);
}

function wireFaces(actions: FindActions) {
  const list = node('find-groups');
  const clear = node('find-clear-person');
  node('find-auto').insertAdjacentHTML('afterbegin', icon('scan-face', 18));
  node('find-auto').addEventListener('click', actions.people);
  clear.addEventListener('click', () => actions.face(''));
  let expanded = false;
  let previous: Map<string, FaceGroup> | undefined;
  let ordered: FaceGroup[] = [];
  let selected = '';

  function draw() {
    list.replaceChildren();
    if (!ordered.length) {
      list.textContent = 'Open People to check for matching faces.';
      return;
    }
    const limit = expanded ? 24 : 4;
    const shown = ordered.slice(0, limit);
    const selectedIndex = selected ? ordered.findIndex(group => group.id === selected) : -1;
    if (selectedIndex >= limit) shown[limit - 1] = ordered[selectedIndex];
    for (const [index, group] of shown.entries()) {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.faceId = group.id;
      const position = group.id === selected ? selectedIndex : index;
      const name = group.face.label || 'Face group ' + (position + 1);
      button.title = name + ', ' + numbers.format(group.count) + ' files';
      button.setAttribute('aria-label', button.title);
      button.setAttribute('aria-pressed', String(group.id === selected));
      const cover = groupCover(group);
      if (group.cover.kind === 'video') cover.innerHTML = icon('play', 18, true);
      button.append(cover);
      button.insertAdjacentHTML('beforeend', icon('check', 18));
      button.addEventListener('click', () => actions.face(group.id === selected ? '' : group.id));
      list.append(button);
    }
    if (ordered.length <= 4) return;
    const more = document.createElement('button');
    more.type = 'button';
    more.id = 'find-show-more';
    const count = ordered.length - shown.length;
    more.textContent = expanded ? (count ? 'All' : 'Less') : count > 99 ? 'More' : '+' + count;
    more.setAttribute('aria-label', expanded ? (count ? 'All groups in People' : 'Show fewer groups')
      : 'Show more face groups (' + numbers.format(count) + ' more)');
    more.addEventListener('click', () => {
      if (expanded && count) return actions.people();
      expanded = !expanded;
      draw();
      list.querySelectorAll('button')[4]?.focus();
    });
    list.append(more);
  }

  node('media-filter-reset').addEventListener('click', () => {
    if (expanded) { expanded = false; draw(); }
  });
  return ({ groups, matchFilter, peopleFilter }: FindState) => {
    clear.hidden = peopleFilter === 'all' || groups.has(matchFilter);
    clear.textContent = matchFilter ? 'Clear unavailable group' : 'Clear people filter';
    if (previous === groups && selected === matchFilter) return;
    if (previous !== groups) ordered = Array.from(groups.values()).sort((a, b) => b.count - a.count);
    previous = groups;
    selected = matchFilter;
    const focused = document.activeElement instanceof HTMLButtonElement ? document.activeElement.dataset.faceId : '';
    draw();
    if (focused) Array.from(list.querySelectorAll('button')).find(button => button.dataset.faceId === focused)?.focus();
  };
}

export let syncFindMedia: (state: FindState) => void = () => {};

export function wireFindMedia(actions: FindActions): void {
  const panel = node('media-filter-panel');
  const kind = node<HTMLSelectElement>('media-kind-filter');
  const switches = panel.querySelectorAll<HTMLButtonElement>('[data-find-kind]');
  const favorites = input('find-favorites');
  const results = node<HTMLButtonElement>('media-results');
  const cleanup = node<HTMLButtonElement>('media-date-delete');
  const syncDates = wireDateModes();
  const syncFaces = wireFaces(actions);
  watchScanner(panel);
  const grip = node('filter-back');
  let start = 0;
  let dragged = false;
  grip.addEventListener('pointerdown', event => {
    start = event.clientY;
    dragged = false;
    grip.setPointerCapture(event.pointerId);
  });
  grip.addEventListener('pointerup', event => {
    dragged = event.clientY - start > 30;
    if (dragged) actions.close();
  });
  grip.addEventListener('click', event => {
    if (!dragged || !event.detail) actions.close();
  });
  for (const button of switches) {
    button.addEventListener('click', () => {
      kind.value = button.dataset.findKind!;
      kind.dispatchEvent(new Event('change', { bubbles: true }));
    });
  }
  favorites.addEventListener('change', () => actions.favorites(favorites.checked));
  node('media-filter-reset').addEventListener('click', () => {
    for (const detail of panel.querySelectorAll('details')) detail.open = false;
  });

  const counts = ACTIVITY_RANGES.flat();
  let syncCountDraft = () => {};
  node('activity-filter-form').addEventListener('input', () => syncCountDraft());
  syncFindMedia = state => {
    const { visible, favoritesOnly, nowPlayingOnly, activity } = state;
    syncFaces(state);
    syncDates();
    for (const button of switches) button.setAttribute('aria-pressed', String(button.dataset.findKind === kind.value));
    favorites.checked = favoritesOnly;
    node('size-filter-label').hidden = !panel.querySelector('[data-size-preset]:not([data-size-preset=all])[aria-pressed=true]');
    const extra = [favoritesOnly, input('media-search').value.trim(),
      node<HTMLSelectElement>('media-uploader-filter').value !== 'all', node<HTMLSelectElement>('media-storage-filter').value !== 'all',
      counts.some(key => activity[key] !== undefined)].filter(Boolean).length;
    const error = node('size-error').textContent || node('date-filter-error').textContent;
    const label = error ? 'Check your range' : nowPlayingOnly ? (visible.length ? 'Show now playing' : 'Nothing playing')
      : visible.length ? 'Show ' + filterTotals(visible) : 'No matches';
    // The count form has its own Apply action. Avoid showing or trashing an
    // older result set while the user is still editing those limits.
    const unavailable = cleanup.disabled;
    syncCountDraft = () => {
      const dirty = counts.some(key => {
        const field = input('activity-' + key);
        if (!field.value) return field.validity.badInput || activity[key] !== undefined;
        return !/^\d+$/.test(field.value) || Number(field.value) !== activity[key];
      });
      node('find-active').textContent = dirty ? 'Unapplied counts' : nowPlayingOnly ? 'Now playing' : extra ? extra + ' active' : '';
      cleanup.disabled = unavailable || dirty;
      results.disabled = dirty || !visible.length || !!error;
      results.textContent = dirty ? 'Apply count filters first' : label;
    };
    syncCountDraft();
  };
}
