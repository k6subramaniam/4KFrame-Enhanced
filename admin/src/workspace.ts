import { ACTIVITY_RANGES, type MediaItem } from '@4kframe/shared';
import { activityBadges } from './activityUi.js';
import { thumbUrl } from './api.js';
import { filterTotals } from './findMedia.js';
import { icon } from './icons.js';
import { formatBytes, itemDate, monthRange, sizeLabel, type MediaFilterState } from './mediaFilters.js';

export const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
export type Page = 'remote' | 'library' | 'people' | 'more' | 'filters' | 'trash' | 'favorites' | 'duplicates';

export function showPage(page: Page): void {
  document.body.dataset.screen = page;
  el('frame-tabs').hidden = page === 'filters';
  el('mini-player').hidden = page === 'remote';
  document.querySelectorAll<HTMLElement>('[data-view]').forEach(view => { view.hidden = view.dataset.view !== page; });
  const tab = ['favorites', 'trash', 'duplicates'].includes(page) ? 'more' : page;
  for (const button of document.querySelectorAll<HTMLElement>('[data-page]')) {
    if (button.dataset.page === tab) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  for (const name of ['people', 'duplicates', 'trash']) el<HTMLDetailsElement>(name + '-panel').open = name === page;
  window.scrollTo(0, 0);
  const view = document.querySelector<HTMLElement>('[data-view]:not([hidden])');
  if (view) {
    view.tabIndex = -1;
    view.focus({ preventScroll: true });
  }
}

export function showStatus(online?: boolean): void {
  const state = el('tv-state');
  state.dataset.online = String(online);
  state.textContent = online === undefined ? 'TV status unknown' : online ? 'TV online' : 'TV offline';
  state.setAttribute('aria-label', state.textContent + '. View connection details');
}

export function wireWorkspace(navigate: (page: Page) => void, back: () => void, browse: (kind: string) => void) {
  document.querySelectorAll<HTMLElement>('[data-symbol]').forEach(s => {
    s.innerHTML = icon(s.dataset.symbol!, s.closest('h1') ? 30 : s.closest('nav') ? 23 : 19);
  });
  for (const button of document.querySelectorAll<HTMLElement>('[data-page]')) {
    button.onclick = () => navigate(button.dataset.page as Page);
  }
  for (const button of document.querySelectorAll<HTMLElement>('[data-back]')) button.onclick = back;
  for (const button of document.querySelectorAll<HTMLElement>('[data-browse]')) {
    button.onclick = () => browse(button.dataset.browse!);
  }
  for (const name of ['trash', 'duplicates', 'favorites'] as const) {
    el('show-' + name).onclick = () => {
      if (name === 'trash') el('trash-reset').click();
      navigate(name);
    };
  }
  el('tv-state').onclick = () => {
    navigate('more');
    el<HTMLDetailsElement>('ops-details').open = true;
    el('ops-dashboard').scrollIntoView({ block: 'start' });
  };
  el('open-filters').onclick = () => navigate('filters');
  el('show-dates').onclick = () => {
    navigate('filters');
    el<HTMLDetailsElement>('find-more').open = true;
    el<HTMLDetailsElement>('date-filters').open = true;
    el('find-date-label').scrollIntoView({ block: 'start' });
  };
  el('library-upload').onclick = () => el('file').click();
  const sort = el<HTMLSelectElement>('gallery-sort');
  const fullSort = el<HTMLSelectElement>('media-sort');
  sort.replaceChildren(...Array.from(fullSort.children, node => node.cloneNode(true)));
  sort.onchange = () => {
    fullSort.value = sort.value;
    fullSort.dispatchEvent(new Event('change'));
  };
  const look = el('gallery-look');
  look.onclick = () => {
    const details = el('library-page').classList.toggle('with-details');
    look.innerHTML = icon(details ? 'grid' : 'list');
    look.setAttribute('aria-pressed', String(details));
    look.setAttribute('aria-label', details ? 'Show compact grid' : 'Show media details');
  };
}

export function syncGallery(visible: MediaItem[], filters: MediaFilterState, results: boolean, favorites: boolean,
  people: string, person: string, now: boolean) {
  const chips = el('filter-chips');
  chips.replaceChildren();
  const chip = (text: string, symbol?: string) => {
    const button = document.createElement('button');
    if (symbol) button.innerHTML = icon(symbol, 16);
    button.append(text);
    button.onclick = () => el('open-filters').click();
    chips.append(button);
  };
  const { startDate, endDate, size, kind, query, uploader, storage } = filters;
  if (!now) {
    if (startDate || endDate) {
      const month = monthRange(startDate.slice(0, 7));
      const whole = month && month.startDate === startDate && month.endDate === endDate;
      const date = whole ? new Date(startDate + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', year: 'numeric' })
        : startDate === endDate ? startDate : [startDate || 'Start', endDate || 'Latest'].join(' – ');
      chip((filters.dateField === 'created' ? 'Created ' : '') + date, 'calendar-days');
    }
    if (size !== 'all') chip(sizeLabel(size));
    if (people !== 'all') chip(person || (people === 'has-faces' ? 'Has faces' : people === 'labeled' ? 'Labeled' : 'Similar faces'), 'scan-face');
    if (results && kind !== 'all') chip(kind === 'photo' ? 'Photos' : 'Videos');
    if (favorites && results) chip('Favorites', 'star');
    if (query) chip(query, 'search');
    if (uploader !== 'all') chip(uploader);
    if (storage !== 'all') chip(storage);
    if (ACTIVITY_RANGES.flat().some(key => filters[key] !== undefined)) chip('Activity');
  }
  const count = visible.length.toLocaleString();
  const total = filterTotals(visible);
  el('gallery-title').textContent = now ? 'On TV' : results ? count + (visible.length === 1 ? ' match' : ' matches') : 'Library';
  el('gallery-total').textContent = results ? total.replace(/^[^·]*/, '') : count;
  el('gallery-back').hidden = !results;
  el('library-upload').hidden = results;
  el('media-kinds').hidden = results;
  el<HTMLSelectElement>('gallery-sort').value = el<HTMLSelectElement>('media-sort').value;
  document.querySelectorAll<HTMLElement>('[data-browse]').forEach(button => {
    button.setAttribute('aria-pressed', String(button.dataset.browse === (favorites ? 'favorites' : kind)));
  });
}

function thumbnail(item: MediaItem): HTMLElement {
  if (item.kind === 'video' && !item.poster) {
    const placeholder = document.createElement('span');
    placeholder.innerHTML = icon('film', 38);
    return placeholder;
  }
  const image = new Image();
  image.alt = item.originalFilename ?? item.file;
  image.src = thumbUrl(item);
  return image;
}

export function previewMedia(item: MediaItem, activate: (action: 'view' | 'cast' | 'select') => void) {
  const dialog = el<HTMLDialogElement>('media-preview');
  el('preview-heading').textContent = item.originalFilename ?? item.file;
  el('preview-art').replaceChildren(thumbnail(item));
  el('preview-meta').textContent = [item.kind === 'video' ? 'Video' : 'Photo', formatBytes(item.sizeBytes),
    'Uploaded ' + new Date(itemDate(item, 'uploaded')).toLocaleDateString()].join(' · ');
  el('preview-stats').innerHTML = activityBadges(item);
  el('preview-close').onclick = () => dialog.close();
  el('preview-open').onclick = () => activate('view');
  el('preview-select').onclick = () => { dialog.close(); activate('select'); };
  el('preview-cast').onclick = () => { dialog.close(); activate('cast'); };
  dialog.showModal();
}

export function reviewSelection(selection: MediaItem[], scope: string, days: number): Promise<boolean> {
  const dialog = el<HTMLDialogElement>('selection-review');
  el('selection-summary').textContent = filterTotals(selection) + scope;
  const art = el('selection-art');
  art.replaceChildren(...selection.slice(0, 4).map(thumbnail));
  if (selection.length > 4) {
    const more = document.createElement('span');
    more.textContent = '+' + (selection.length - 4).toLocaleString();
    art.append(more);
  }
  el('selection-warning').textContent = 'You can restore these items from Trash for ' + days + ' days.';
  el('selection-confirm').textContent = 'Move ' + selection.length.toLocaleString() + ' to Trash';
  dialog.returnValue = '';
  dialog.showModal();
  return new Promise(resolve => dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm'), { once: true }));
}
