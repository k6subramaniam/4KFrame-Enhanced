import { matchesActivity, type ActivityFilters, type MediaItem } from '@4kframe/shared';

export type DateField = 'uploaded' | 'created';
export type MediaKindFilter = 'all' | 'photo' | 'video';
export type SizePreset = keyof typeof SIZE_PRESETS;
export type SizeFilter = SizePreset | { minBytes: number; maxBytes: number; label: string } | { error: string };

export interface MediaFilterState extends ActivityFilters {
  query?: string;
  dateField: DateField;
  startDate: string;
  endDate: string;
  kind: MediaKindFilter;
  uploader: string;
  size: SizeFilter;
  storage: string;
}

export type DatePreset = 'today' | '7-days' | '30-days' | 'this-month' | 'last-month' | 'clear';

const MB = 1024 * 1024;
const GB = 1024 * MB;
const units = { KB: 1024, MB, GB };
export type SizeUnit = keyof typeof units;
export const SIZE_PRESETS = {
  all: 'Any size',
  'under-10mb': 'Under 10 MB',
  '10-100mb': '10 to <100 MB',
  '100mb-1gb': '100 MB to <1 GB',
  'over-1gb': '1 GB or more',
  unknown: 'Size unknown',
} as const;

/** Parse once per edit. Keep invalid edits distinct from a deliberately cleared range. */
export function parseSizeRange(lower: string, lowerUnit: SizeUnit, upper: string, upperUnit: SizeUnit): SizeFilter {
  const min = lower.trim().replace(',', '.');
  const max = upper.trim().replace(',', '.');
  if (!min && !max) return 'all';
  const decimal = /^(?:\d+\.?\d*|\.\d+)$/;
  if ((min && !decimal.test(min)) || (max && !decimal.test(max))) {
    return { error: 'Enter a positive file size or zero, such as 2.5.' };
  }
  const minBytes = min ? Number(min) * units[lowerUnit] : 0;
  const maxBytes = max ? Number(max) * units[upperUnit] : Number.MAX_SAFE_INTEGER;
  if (minBytes > Number.MAX_SAFE_INTEGER || maxBytes > Number.MAX_SAFE_INTEGER) {
    return { error: 'File size is too large. Try a smaller number or unit.' };
  }
  if (minBytes > maxBytes) return { error: 'Maximum size must be at least the minimum. Check both units.' };
  const from = min + ' ' + lowerUnit;
  const to = max + ' ' + upperUnit;
  const label = min && max ? from + ' – ' + to : min ? 'At least ' + from : 'Up to ' + to;
  return { minBytes, maxBytes, label };
}

/** Range slider resolution. The slider is logarithmic so 50 KB and 5 GB both get room. */
export const SIZE_SLIDER_STEPS = 1000;
const SLIDER_FLOOR = 100 * 1024;

/** A round upper end for the slider that covers the largest file in the library. */
export function sizeSliderTop(largest: number | undefined): number {
  const target = Math.max(100 * MB, Number.isFinite(largest) ? Number(largest) : 0);
  for (let unit = 100 * MB; ; unit *= 10) {
    for (const factor of [1, 2, 5]) if (unit * factor >= target) return unit * factor;
    if (unit > Number.MAX_SAFE_INTEGER / 100) return Number.MAX_SAFE_INTEGER;
  }
}

/** Two significant figures, so a dragged handle lands on readable numbers like 2.4 MB. */
function roundSize(bytes: number): number {
  if (bytes <= 0) return 0;
  const magnitude = 10 ** (Math.floor(Math.log10(bytes)) - 1);
  return Math.round(bytes / magnitude) * magnitude;
}

/** Slider position to bytes. Position 0 is "no minimum"; the last position is the top. */
export function sliderBytes(position: number, top: number): number {
  const p = Math.min(SIZE_SLIDER_STEPS, Math.max(0, Math.round(position)));
  if (p === 0) return 0;
  if (p === SIZE_SLIDER_STEPS) return top;
  const ratio = (p - 1) / (SIZE_SLIDER_STEPS - 1);
  return Math.min(top, roundSize(SLIDER_FLOOR * (top / SLIDER_FLOOR) ** ratio));
}

/** Bytes to the nearest slider position, the inverse of sliderBytes. */
export function sliderPosition(bytes: number, top: number): number {
  if (!(bytes > 0)) return 0;
  if (bytes >= top) return SIZE_SLIDER_STEPS;
  if (bytes <= SLIDER_FLOOR) return 1;
  const ratio = Math.log(bytes / SLIDER_FLOOR) / Math.log(top / SLIDER_FLOOR);
  return Math.min(SIZE_SLIDER_STEPS - 1, Math.max(1, 1 + Math.round(ratio * (SIZE_SLIDER_STEPS - 1))));
}

/** Split bytes into the number and unit shown in the typed fields. */
export function sizeFieldValue(bytes: number): { value: string; unit: SizeUnit } {
  const unit: SizeUnit = bytes >= GB ? 'GB' : bytes >= MB ? 'MB' : 'KB';
  const amount = bytes / units[unit];
  const value = amount >= 100 ? String(Math.round(amount)) : String(Math.round(amount * 100) / 100);
  return { value, unit };
}

/** Where each quick size puts the slider handles, as [minimum, maximum] in bytes. */
export function presetBounds(preset: SizePreset, top: number): [number, number] {
  switch (preset) {
    case 'under-10mb': return [0, 10 * MB];
    case '10-100mb': return [10 * MB, 100 * MB];
    case '100mb-1gb': return [100 * MB, GB];
    case 'over-1gb': return [GB, top];
    default: return [0, top];
  }
}

export function sizeLabel(size: SizeFilter): string {
  if (typeof size === 'string') return SIZE_PRESETS[size];
  return 'error' in size ? 'Check range' : size.label;
}

export const DEFAULT_MEDIA_FILTERS: MediaFilterState = {
  dateField: 'uploaded',
  startDate: '',
  endDate: '',
  kind: 'all',
  uploader: 'all',
  size: 'all',
  storage: 'all',
};

export function itemUploader(item: MediaItem): string {
  return item.uploader ?? (item.source === 'google-photos' ? 'Google Photos' : 'Admin');
}

export function itemStorage(item: MediaItem): string {
  return item.storageLocation ?? 'Frame storage';
}

export type CalendarFilter = {
  dateField: DateField | 'trashed';
  startDate: string;
  endDate: string;
};

export function itemDate(item: MediaItem, field: CalendarFilter['dateField']): number {
  if (field === 'trashed') return item.trashedAt ?? NaN;
  return field === 'created'
    ? (item.originalCreatedAt ?? item.createdAt)
    : (item.uploadedAt ?? item.createdAt);
}

/** Convert calendar days in the admin device's time zone, including short and long DST days. */
function localDay(input: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input) || input.startsWith('0000')) return null;
  const date = new Date(input + 'T00:00:00');
  return Number.isFinite(date.getTime()) && toLocalDateInput(date) === input ? date : null;
}

export function monthRange(month: string): Pick<CalendarFilter, 'startDate' | 'endDate'> | null {
  const startDate = month + '-01';
  const last = localDay(startDate);
  if (!last) return null;
  last.setMonth(last.getMonth() + 1, 0);
  return { startDate, endDate: toLocalDateInput(last) };
}

export function calendarError({ startDate, endDate }: CalendarFilter): string {
  if ((startDate && !localDay(startDate)) || (endDate && !localDay(endDate))) return 'Enter a valid date.';
  if (startDate && endDate && startDate > endDate) return 'The end date must be on or after the start date.';
  return '';
}

export function canReviewDates(filter: CalendarFilter): boolean {
  return Boolean(filter.startDate && filter.endDate && !calendarError(filter));
}

export function dateMatcher(filter: CalendarFilter): (item: MediaItem) => boolean {
  if (calendarError(filter)) return () => false;
  if (!filter.startDate && !filter.endDate) return () => true;
  const start = localDay(filter.startDate)?.getTime() ?? -Infinity;
  const end = localDay(filter.endDate);
  if (end) end.setDate(end.getDate() + 1);
  const until = end?.getTime() ?? Infinity;
  return (item) => {
    const date = itemDate(item, filter.dateField);
    return Number.isFinite(date) && date >= start && date < until;
  };
}

export function filterLibraryItems(source: MediaItem[], filters: MediaFilterState): MediaItem[] {
  const inRange = dateMatcher(filters);
  const query = filters.query?.trim().toLocaleLowerCase();
  return source.filter((item) => {
    if (!matchesActivity(item, filters)) return false;
    if (query && ![item.originalFilename, item.file, item.caption].some((text) => text?.toLocaleLowerCase().includes(query))) return false;
    if (!inRange(item)) return false;
    if (filters.kind !== 'all' && item.kind !== filters.kind) return false;
    if (filters.uploader !== 'all' && itemUploader(item) !== filters.uploader) return false;
    if (filters.storage !== 'all' && itemStorage(item) !== filters.storage) return false;
    if (!matchesSize(item.sizeBytes, filters.size)) return false;
    return true;
  });
}

function matchesSize(bytes: number | undefined, filter: SizeFilter): boolean {
  if (filter === 'all') return true;
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return filter === 'unknown';
  if (filter === 'unknown') return false;
  if (typeof filter !== 'string') {
    return !('error' in filter) && bytes >= filter.minBytes && bytes <= filter.maxBytes;
  }
  if (filter === 'under-10mb') return bytes < 10 * MB;
  if (filter === '10-100mb') return bytes >= 10 * MB && bytes < 100 * MB;
  if (filter === '100mb-1gb') return bytes >= 100 * MB && bytes < GB;
  return bytes >= GB;
}

export function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return 'Size unknown';
  if (bytes >= GB) return `${(bytes / GB).toFixed(bytes >= 10 * GB ? 0 : 1)} GB`;
  if (bytes >= MB) return `${(bytes / MB).toFixed(bytes >= 10 * MB ? 0 : 1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${Math.max(0, Math.round(bytes))} B`;
}

export function datePresetRange(preset: DatePreset, now = new Date()): { startDate: string; endDate: string } {
  if (preset === 'clear') return { startDate: '', endDate: '' };

  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  let start = new Date(today);
  let end = new Date(today);

  if (preset === '7-days' || preset === '30-days') {
    start.setDate(start.getDate() - (preset === '7-days' ? 6 : 29));
  } else if (preset === 'this-month') {
    start = new Date(today.getFullYear(), today.getMonth(), 1);
  } else if (preset === 'last-month') {
    start = new Date(today.getFullYear(), today.getMonth() - 1, 1);
    end = new Date(today.getFullYear(), today.getMonth(), 0);
  }

  return { startDate: toLocalDateInput(start), endDate: toLocalDateInput(end) };
}

function toLocalDateInput(date: Date): string {
  const year = String(date.getFullYear()).padStart(4, '0');
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}
