import type { MediaItem } from '@4kframe/shared';
import {
  formatBytes, parseSizeRange, SIZE_PRESETS, sizeLabel, type SizeFilter, type SizePreset, type SizeUnit,
} from './mediaFilters.js';

const numbers = new Intl.NumberFormat();

/** Presets and manual bounds are mutually exclusive. Clearing both bounds restores unknown sizes too. */
export function wireSizeFilter(change: (filter: SizeFilter) => void): () => void {
  const min = document.getElementById('media-size-min') as HTMLInputElement;
  const max = document.getElementById('media-size-max') as HTMLInputElement;
  const minUnit = document.getElementById('media-size-min-unit') as HTMLSelectElement;
  const maxUnit = document.getElementById('media-size-max-unit') as HTMLSelectElement;
  const presets = document.getElementById('media-size-filter')!;
  const error = document.getElementById('size-error')!;
  const label = document.getElementById('size-filter-label')!;
  const buttons = (Object.keys(SIZE_PRESETS) as SizePreset[]).map((key) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = SIZE_PRESETS[key];
    button.dataset.sizePreset = key;
    button.addEventListener('click', () => {
      resetFields();
      sync(key);
      change(key);
    });
    return button;
  });
  presets.replaceChildren(...buttons);

  function sync(filter: SizeFilter) {
    const issue = typeof filter === 'object' && 'error' in filter ? filter.error : '';
    error.textContent = issue;
    label.textContent = sizeLabel(filter);
    document.getElementById('size-trash-note')!.hidden = filter === 'all';
    for (const input of [min, max]) input.setAttribute('aria-invalid', String(Boolean(issue)));
    for (const button of buttons) {
      const pressed = button.dataset.sizePreset === filter;
      button.classList.toggle('active', pressed);
      button.setAttribute('aria-pressed', String(pressed));
    }
  }
  function resetFields() {
    min.value = max.value = '';
    minUnit.value = maxUnit.value = 'MB';
  }
  function read() {
    const filter = parseSizeRange(min.value, minUnit.value as SizeUnit, max.value, maxUnit.value as SizeUnit);
    sync(filter);
    change(filter);
  }
  for (const input of [min, max]) input.addEventListener('input', read);
  for (const select of [minUnit, maxUnit]) select.addEventListener('change', () => {
    if (min.value || max.value) read();
  });
  function reset() {
    resetFields();
    sync('all');
  }
  reset();
  return reset;
}

/** Sum all results, not just the cards rendered on the current page. */
export function renderSizeMatches(items: MediaItem[], nowPlayingOnly: boolean): void {
  const summary = document.getElementById('size-matches')!;
  if (nowPlayingOnly) { summary.textContent = 'Showing only the item on TV.'; return; }
  let known = 0;
  let total = 0;
  for (const { sizeBytes } of items) {
    if (sizeBytes === undefined || !Number.isFinite(sizeBytes) || sizeBytes < 0) continue;
    known++;
    total += sizeBytes;
  }
  const count = numbers.format(items.length) + (items.length === 1 ? ' match' : ' matches');
  const amount = known ? ' · ' + formatBytes(total) + (known === items.length ? ' total' : ' known') : '';
  const unknown = known === items.length ? '' : ' · ' + numbers.format(items.length - known) + ' unknown';
  summary.textContent = count + amount + unknown;
}
