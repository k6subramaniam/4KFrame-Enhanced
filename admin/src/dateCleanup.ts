import { isFavorite, type MediaItem } from '@4kframe/shared';
import { calendarError, canReviewDates, dateMatcher, monthRange, sizeLabel, type CalendarFilter, type SizeFilter } from './mediaFilters.js';
import { deleteItems, fetchTrash, purgeTrashItems } from './api.js';
import { toast } from './toast.js';

type Area = 'media' | 'trash';
const node = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const dateLabel = { uploaded: 'Uploaded', created: 'Original date', trashed: 'Moved to Trash' };
const number = new Intl.NumberFormat();

/** The month picker populates the same local dates used by the two day pickers. */
export function wireCalendar(area: Area, change: (dates: CalendarFilter) => void) {
  const field = node<HTMLSelectElement>(area + '-date-field');
  const month = node<HTMLInputElement>(area + '-month');
  const start = node<HTMLInputElement>(area + '-date-start');
  const end = node<HTMLInputElement>(area + '-date-end');
  const error = node(area === 'media' ? 'date-filter-error' : 'trash-filter-error');
  const action = node<HTMLButtonElement>(area + '-date-delete');
  const read = (): CalendarFilter => ({
    dateField: field.value as CalendarFilter['dateField'], startDate: start.value, endDate: end.value,
  });
  const inputError = () => {
    if (month.validity.badInput || (month.value && !monthRange(month.value))) return 'Enter a valid month (YYYY-MM).';
    if (start.validity.badInput || end.validity.badInput) return 'Enter a valid date.';
    return calendarError(read());
  };
  const update = () => {
    error.textContent = inputError();
    change(read());
  };
  month.addEventListener('input', () => {
    const range = monthRange(month.value);
    start.value = range?.startDate ?? '';
    end.value = range?.endDate ?? '';
    update();
  });
  for (const input of [start, end]) input.addEventListener('input', () => {
    month.value = '';
    update();
  });
  field.addEventListener('change', update);
  return {
    error: inputError,
    set(dates: CalendarFilter) {
      field.value = dates.dateField;
      start.value = dates.startDate;
      end.value = dates.endDate;
      const key = dates.startDate.slice(0, 7);
      const range = monthRange(key);
      month.value = range && range.startDate === dates.startDate && range.endDate === dates.endDate ? key : '';
      error.textContent = inputError();
    },
    sync(count: number) {
      const ready = !inputError() && canReviewDates(read());
      action.disabled = !ready || !count;
      const label = area === 'media' ? 'Review for Trash' : 'Review permanent deletion';
      action.textContent = ready ? label + ' (' + number.format(count) + ')' : label;
    },
  };
}

/** Require the exact reviewed set even if a live library update arrives during confirmation. */
export function reviewedIds(dates: CalendarFilter, preview: MediaItem[], current: MediaItem[]): string[] {
  if (!canReviewDates(dates) || !preview.length || current.length !== preview.length) return [];
  const inRange = dateMatcher(dates);
  const ids = new Set(preview.map(item => item.id));
  if (ids.size !== preview.length || !preview.every(inRange)) return [];
  for (const item of current) if (!inRange(item) || !ids.delete(item.id)) return [];
  return preview.map(item => item.id);
}

export function reviewDateCleanup(
  area: Area, dates: CalendarFilter & { size?: SizeFilter }, matches: () => MediaItem[], reload: () => Promise<void>, retentionDays: number,
): void {
  const dialog = node<HTMLDialogElement>('date-review');
  if (dialog.open || !canReviewDates(dates)) return;
  const preview = matches();
  if (!preview.length || !preview.every(dateMatcher(dates))) return;
  const permanent = area === 'trash';
  const total = number.format(preview.length);
  const photos = preview.filter(item => item.kind === 'photo').length;
  const confirm = node<HTMLButtonElement>('review-confirm');
  const cancel = node<HTMLButtonElement>('review-cancel');
  node('review-heading').textContent = permanent ? 'Permanently delete from Trash?' : 'Move matches to Trash?';
  node('review-scope').textContent = [dateLabel[dates.dateField], dates.startDate + ' through ' + dates.endDate,
    ...(!permanent && dates.size && dates.size !== 'all' ? [sizeLabel(dates.size)] : []),
    permanent ? 'All matches in Trash' : 'All matches across every page of these results'].join(' · ');
  node('review-count').textContent = number.format(photos) + ' photos · ' + number.format(preview.length - photos)
    + ' videos · ' + number.format(preview.filter(isFavorite).length) + ' starred';
  const names = preview.slice(0, 4).map(item => item.originalFilename ?? item.caption ?? item.file);
  if (preview.length > 4) names.push('And ' + number.format(preview.length - 4) + ' more');
  node('review-names').replaceChildren(...names.map(name => {
    const li = document.createElement('li');
    li.textContent = name;
    return li;
  }));
  const warning = node('review-warning');
  warning.textContent = permanent
    ? 'This deletes the files immediately, including any earlier Trash entries that match. You cannot undo this.'
    : 'You can restore these items for ' + retentionDays + ' days. Storage is freed only after permanent deletion.';
  cancel.disabled = confirm.disabled = false;
  confirm.textContent = permanent ? 'Delete ' + total + ' forever' : 'Move ' + total + ' to Trash';
  cancel.onclick = () => dialog.close();
  dialog.oncancel = (event) => { if (cancel.disabled) event.preventDefault(); };
  confirm.onclick = async () => {
    const ids = reviewedIds(dates, preview, matches());
    if (!ids.length) {
      dialog.close();
      toast('The results changed. Review the updated list and try again.', { error: true });
      return;
    }
    confirm.disabled = cancel.disabled = true;
    confirm.textContent = permanent ? 'Deleting…' : 'Moving…';
    let issue = '';
    try {
      // Never use the whole-Trash route, even if all items currently match.
      const progress = (done: number) => { warning.textContent = number.format(done) + ' of ' + total + ' processed'; };
      if (permanent) {
        const fresh = (await fetchTrash()).items.filter(dateMatcher(dates));
        if (!reviewedIds(dates, preview, fresh).length) throw new Error('Trash changed. Review the items again.');
        await purgeTrashItems(preview, progress);
      } else {
        await deleteItems(ids, progress);
      }
    } catch (err) {
      issue = 'Cleanup incomplete. Some items may have changed. ' + (err as Error).message;
    }
    try { await reload(); } catch { issue += ' Reload the page to check the current library and Trash.'; }
    dialog.close();
    const count = total + (preview.length === 1 ? ' item' : ' items');
    toast(issue || (permanent ? 'Permanently deleted ' + count + '.' : 'Moved ' + count + ' to Trash.'), { error: Boolean(issue) });
  };
  dialog.onclose = () => { confirm.onclick = null; };
  dialog.showModal();
}
