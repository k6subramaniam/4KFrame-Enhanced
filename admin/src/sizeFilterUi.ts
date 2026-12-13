import type { MediaItem } from '@4kframe/shared';
import {
  formatBytes, parseSizeRange, presetBounds, SIZE_PRESETS, SIZE_SLIDER_STEPS, sizeFieldValue, sizeLabel,
  sizeSliderTop, sliderBytes, sliderPosition, type SizeFilter, type SizePreset, type SizeUnit,
} from './mediaFilters.js';

const numbers = new Intl.NumberFormat();
let top = sizeSliderTop(undefined);
let current: SizeFilter = 'all';
let place: (filter: SizeFilter) => void = () => {};

/**
 * The slider's right end follows the largest file in the whole library, not the
 * filtered results, so the handles do not jump while the user narrows a search.
 */
export function setSizeScale(items: MediaItem[]): void {
  let largest = 0;
  for (const { sizeBytes } of items) if (Number.isFinite(sizeBytes) && sizeBytes! > largest) largest = sizeBytes!;
  const next = sizeSliderTop(largest);
  if (next === top) return;
  top = next;
  place(current);
}

/**
 * One range, three ways to set it: drag the two handles, type exact limits, or tap a quick
 * size. Dragging writes the typed fields, so the numbers the user reads are the filter.
 * Quick sizes and typed limits are mutually exclusive. Clearing both limits restores
 * files with an unknown size too.
 */
export function wireSizeFilter(change: (filter: SizeFilter) => void): () => void {
  const min = document.getElementById('media-size-min') as HTMLInputElement;
  const max = document.getElementById('media-size-max') as HTMLInputElement;
  const minUnit = document.getElementById('media-size-min-unit') as HTMLSelectElement;
  const maxUnit = document.getElementById('media-size-max-unit') as HTMLSelectElement;
  const low = document.getElementById('media-size-low') as HTMLInputElement;
  const high = document.getElementById('media-size-high') as HTMLInputElement;
  const slider = document.getElementById('size-slider')!;
  const readout = document.getElementById('size-slider-readout')!;
  const presets = document.getElementById('media-size-filter')!;
  const error = document.getElementById('size-error')!;
  const label = document.getElementById('size-filter-label')!;
  for (const range of [low, high]) {
    range.min = '0';
    range.max = String(SIZE_SLIDER_STEPS);
    range.step = '1';
  }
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

  function handles(lo: number, hi: number) {
    low.value = String(lo);
    high.value = String(hi);
    // When the handles meet, the one that can still move must be on top.
    low.style.zIndex = lo > SIZE_SLIDER_STEPS / 2 ? '2' : '';
    slider.style.setProperty('--lo', (lo / SIZE_SLIDER_STEPS * 100) + '%');
    slider.style.setProperty('--hi', (hi / SIZE_SLIDER_STEPS * 100) + '%');
    const from = lo === 0 ? '0' : formatBytes(sliderBytes(lo, top));
    const to = hi === SIZE_SLIDER_STEPS ? 'No limit' : formatBytes(sliderBytes(hi, top));
    low.setAttribute('aria-valuetext', lo === 0 ? 'No minimum' : 'At least ' + from);
    high.setAttribute('aria-valuetext', hi === SIZE_SLIDER_STEPS ? 'No maximum' : 'Up to ' + to);
    readout.textContent = from + ' – ' + to;
  }

  place = (filter: SizeFilter) => {
    if (typeof filter === 'object' && 'error' in filter) return; // Keep the handles where they were.
    if (filter === 'unknown') {
      handles(0, SIZE_SLIDER_STEPS);
      readout.textContent = 'Only files without a recorded size';
      return;
    }
    if (typeof filter === 'string') {
      const [lower, upper] = presetBounds(filter, top);
      handles(sliderPosition(lower, top), sliderPosition(upper, top));
      return;
    }
    const lo = sliderPosition(filter.minBytes, top);
    // A typed maximum never reads as "No limit", even when it is above the largest file.
    const hi = filter.maxBytes >= Number.MAX_SAFE_INTEGER
      ? SIZE_SLIDER_STEPS
      : Math.min(SIZE_SLIDER_STEPS - 1, sliderPosition(filter.maxBytes, top));
    handles(lo, Math.max(lo, hi));
  };

  function sync(filter: SizeFilter) {
    current = filter;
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
    place(filter);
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

  // Dragging a handle writes the matching field. A handle cannot pass the other one.
  function drag(which: 'low' | 'high') {
    let lo = Number(low.value);
    let hi = Number(high.value);
    if (lo > hi) {
      if (which === 'low') lo = hi;
      else hi = lo;
    }
    const setField = (input: HTMLInputElement, unit: HTMLSelectElement, position: number, empty: boolean) => {
      if (empty) { input.value = ''; return; }
      const field = sizeFieldValue(sliderBytes(position, top));
      input.value = field.value;
      unit.value = field.unit;
    };
    setField(min, minUnit, lo, lo === 0);
    setField(max, maxUnit, hi, hi === SIZE_SLIDER_STEPS);
    read();
    // Keep the exact handle the user is holding, rather than the rounded field value.
    handles(lo, hi);
  }
  low.addEventListener('input', () => drag('low'));
  high.addEventListener('input', () => drag('high'));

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
