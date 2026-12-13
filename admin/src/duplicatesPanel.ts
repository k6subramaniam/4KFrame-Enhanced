import type { MediaItem } from '@4kframe/shared';
import { deleteItems, thumbUrl } from './api.js';
import {
  checkDuplicateSelection, extraCopies, findDuplicateGroups, itemName, sameSizeAsKept, type DuplicateGroup,
} from './duplicates.js';
import { formatBytes } from './mediaFilters.js';
import { confirmToast, toast } from './toast.js';

const numbers = new Intl.NumberFormat();
const dates = new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric' });

interface Options {
  items: () => MediaItem[];
  reload: () => Promise<void>;
  retentionDays: () => number;
}

/**
 * Duplicate names: groups files whose names differ only by copy markers, suggests one to
 * keep in each group, and moves the chosen copies to Trash after an explicit review.
 * Nothing is selected until the user asks, and a group can never lose its last file.
 */
export function wireDuplicates({ items, reload, retentionDays }: Options): () => void {
  const panel = document.querySelector<HTMLDetailsElement>('#duplicates-panel')!;
  const count = document.getElementById('duplicate-count')!;
  const list = document.getElementById('duplicate-groups')!;
  const status = document.getElementById('duplicate-status')!;
  const selectExtras = document.getElementById('duplicate-select-extras') as HTMLButtonElement;
  const clear = document.getElementById('duplicate-clear') as HTMLButtonElement;
  const sameSizeOnly = document.getElementById('duplicate-same-size') as HTMLInputElement;
  const trash = document.getElementById('duplicate-trash') as HTMLButtonElement;
  const selected = new Set<string>();
  let groups: DuplicateGroup[] = [];
  let limit = 20;
  let busy = false;
  let drawn = '';

  function selectedBytes(): number {
    let total = 0;
    for (const group of groups) for (const item of group.items) {
      if (selected.has(item.id) && Number.isFinite(item.sizeBytes)) total += item.sizeBytes!;
    }
    return total;
  }

  function syncActions() {
    const issue = selected.size ? checkDuplicateSelection(groups, selected) : '';
    status.textContent = issue || (selected.size
      ? numbers.format(selected.size) + ' selected · ' + formatBytes(selectedBytes())
      : groups.length ? 'Nothing selected.' : '');
    status.classList.toggle('error', Boolean(issue));
    trash.disabled = busy || !selected.size || Boolean(issue);
    trash.textContent = selected.size ? 'Move ' + numbers.format(selected.size) + ' to Trash…' : 'Move to Trash…';
    clear.disabled = busy || !selected.size;
    selectExtras.disabled = busy || !groups.length;
  }

  function row(group: DuplicateGroup, item: MediaItem): HTMLElement {
    const label = document.createElement('label');
    label.className = 'duplicate-row';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = selected.has(item.id);
    box.disabled = busy;
    box.addEventListener('change', () => {
      if (box.checked) selected.add(item.id);
      else selected.delete(item.id);
      syncActions();
    });
    const img = document.createElement('img');
    img.loading = 'lazy';
    img.alt = '';
    img.src = thumbUrl(item);
    const text = document.createElement('span');
    text.className = 'duplicate-text';
    const name = document.createElement('strong');
    name.textContent = itemName(item) ?? item.file;
    const meta = document.createElement('small');
    const parts = [formatBytes(item.sizeBytes), 'Uploaded ' + dates.format(item.uploadedAt ?? item.createdAt)];
    if (item !== group.keep) parts.push(sameSizeAsKept(group, item) ? 'Same size as kept' : 'Different size');
    meta.textContent = parts.join(' · ');
    text.append(name, meta);
    label.append(box, img, text);
    if (item === group.keep) {
      const badge = document.createElement('span');
      badge.className = 'duplicate-keep';
      badge.textContent = 'Keep';
      label.append(badge);
    }
    return label;
  }

  /** Rebuild the list only when the groups change, so live updates don't disturb a tap. */
  function render(force = false) {
    groups = findDuplicateGroups(items());
    const signature = limit + '|' + groups.map(group => group.items.map(item => item.id + ':' + (item.sizeBytes ?? '')).join(',')).join(';');
    const live = new Set(groups.flatMap(group => group.items.map(item => item.id)));
    for (const id of selected) if (!live.has(id)) selected.delete(id);
    const extra = groups.reduce((sum, group) => sum + group.items.length - 1, 0);
    count.textContent = groups.length ? numbers.format(extra) + (extra === 1 ? ' extra copy' : ' extra copies') : '';
    if (!panel.open || (!force && signature === drawn)) { syncActions(); return; }
    drawn = signature;
    list.replaceChildren();
    if (!groups.length) {
      list.textContent = 'No duplicate names found.';
      syncActions();
      return;
    }
    for (const group of groups.slice(0, limit)) {
      const section = document.createElement('section');
      section.className = 'duplicate-group';
      const heading = document.createElement('h3');
      heading.textContent = group.label + ' · ' + numbers.format(group.items.length) + ' files'
        + (group.kind === 'video' ? ' · video' : '');
      section.append(heading, ...group.items.map(item => row(group, item)));
      list.append(section);
    }
    if (groups.length > limit) {
      const more = document.createElement('button');
      more.type = 'button';
      more.textContent = 'Show more groups (' + numbers.format(limit) + ' of ' + numbers.format(groups.length) + ')';
      more.addEventListener('click', () => { limit += 20; render(); });
      list.append(more);
    }
    syncActions();
  }

  selectExtras.addEventListener('click', () => {
    for (const id of extraCopies(groups, sameSizeOnly.checked)) selected.add(id);
    render(true);
    if (!selected.size) toast('No copies match. Turn off "Only copies the same size" to include them.');
  });
  clear.addEventListener('click', () => { selected.clear(); render(true); });
  panel.addEventListener('toggle', () => { if (panel.open) render(true); });

  trash.addEventListener('click', async () => {
    const ids = [...selected];
    const issue = checkDuplicateSelection(groups, selected);
    if (!ids.length || issue) { if (issue) toast(issue, { error: true }); return; }
    const freed = selectedBytes();
    const ok = await confirmToast('Move ' + numbers.format(ids.length) + ' duplicate cop' + (ids.length === 1 ? 'y' : 'ies')
      + ' (' + formatBytes(freed) + ') to Trash? One file of each name stays in the library. You can restore them for '
      + retentionDays() + ' days.', { confirmLabel: 'Trash ' + numbers.format(ids.length), danger: true });
    if (!ok) return;
    // Check again against the live library: an upload or delete may have changed the groups.
    const fresh = findDuplicateGroups(items());
    if (checkDuplicateSelection(fresh, new Set(ids)) || ids.length !== selected.size) {
      toast('The library changed. Review the duplicates again.', { error: true });
      render(true);
      return;
    }
    busy = true;
    syncActions();
    try {
      await deleteItems(ids, done => { status.textContent = numbers.format(done) + ' of ' + numbers.format(ids.length) + ' moved'; });
      for (const id of ids) selected.delete(id);
      toast('Moved ' + numbers.format(ids.length) + ' duplicate cop' + (ids.length === 1 ? 'y' : 'ies') + ' to Trash.');
    } catch (error) {
      toast('Some copies were not moved: ' + (error as Error).message, { error: true });
    } finally {
      busy = false;
      try { await reload(); } catch { /* The next refresh shows the current library. */ }
      render(true);
    }
  });

  render();
  return () => render();
}
