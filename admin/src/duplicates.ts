import type { MediaItem } from '@4kframe/shared';

/**
 * Likely duplicates by file name: the same name apart from the markers that phones,
 * browsers and file managers add to a second copy, such as "(1)", "[2]", " copy",
 * " - Copy (3)", "Copy of …" and "~2".
 *
 * A bare trailing number ("beach-1", "IMG_1234_2") is ambiguous: it is often a copy, but
 * "trip_1" and "trip_2" can be two different photos. Those join a group only when a file
 * with the plain name ("beach", "IMG_1234") is also in the library.
 */

export interface NameKey {
  /** Name with explicit copy markers removed, lower case, without the extension. */
  strong: string;
  /** `strong` with one ambiguous trailing number removed as well. Same as `strong` if none. */
  weak: string;
  /** True when the name carried any copy marker. */
  marked: boolean;
}

const EXPLICIT_SUFFIXES = [
  /\s*[([]\d{1,3}[)\]]$/, // "(1)", " (2)", "[3]"
  /\s*[-_ ]\s*copy(?:\s*[([]?\d{1,3}[)\]]?)?$/, // " copy", " - Copy", "_copy", " copy 2", " copy (2)"
  /~\d{1,3}$/, // "~2"
];
const COPY_OF = /^copy\s+of\s+/;
const AMBIGUOUS_NUMBER = /[-_ ]\d{1,2}$/;

export function duplicateNameKey(name: string | undefined): NameKey | null {
  if (!name) return null;
  let base = name.normalize('NFC').trim().toLowerCase();
  const ext = /\.[a-z0-9]{1,5}$/.exec(base);
  if (ext) base = base.slice(0, ext.index);
  let marked = false;
  if (COPY_OF.test(base)) {
    base = base.replace(COPY_OF, '');
    marked = true;
  }
  for (let changed = true; changed;) {
    changed = false;
    for (const suffix of EXPLICIT_SUFFIXES) {
      const next = base.replace(suffix, '').trimEnd();
      if (next !== base && next.length > 0) {
        base = next;
        marked = changed = true;
      }
    }
  }
  if (!base) return null;
  const weak = base.replace(AMBIGUOUS_NUMBER, '');
  return { strong: base, weak: weak.length >= 2 ? weak : base, marked };
}

export interface DuplicateGroup {
  key: string;
  /** A readable name for the group, taken from the file that is kept. */
  label: string;
  kind: MediaItem['kind'];
  items: MediaItem[];
  /** The file suggested to keep: an unmarked name first, then the largest, then the oldest. */
  keep: MediaItem;
}

export function itemName(item: MediaItem): string | undefined {
  return item.originalFilename?.trim() || undefined;
}

function uploaded(item: MediaItem): number {
  return item.uploadedAt ?? item.createdAt;
}

function knownSize(item: MediaItem): number {
  return Number.isFinite(item.sizeBytes) && item.sizeBytes! >= 0 ? item.sizeBytes! : -1;
}

/** Best file to keep first. */
function keepOrder(a: { item: MediaItem; marked: boolean }, b: { item: MediaItem; marked: boolean }): number {
  return Number(a.marked) - Number(b.marked)
    || knownSize(b.item) - knownSize(a.item)
    || uploaded(a.item) - uploaded(b.item)
    || a.item.id.localeCompare(b.item.id);
}

export function findDuplicateGroups(items: MediaItem[]): DuplicateGroup[] {
  type Entry = { item: MediaItem; key: NameKey };
  const strong = new Map<string, Entry[]>();
  const entries: Entry[] = [];
  for (const item of items) {
    const key = duplicateNameKey(itemName(item));
    if (!key) continue;
    const entry = { item, key };
    entries.push(entry);
    const id = item.kind + '\u0000' + key.strong;
    strong.set(id, [...(strong.get(id) ?? []), entry]);
  }
  // An ambiguous number joins a group only when the plain name exists without one.
  for (const entry of entries) {
    if (entry.key.weak === entry.key.strong) continue;
    const target = strong.get(entry.item.kind + '\u0000' + entry.key.weak);
    if (!target?.some(other => other.key.strong === entry.key.weak && other.key.weak === other.key.strong)) continue;
    const own = entry.item.kind + '\u0000' + entry.key.strong;
    strong.set(own, strong.get(own)!.filter(other => other !== entry));
    target.push({ item: entry.item, key: { ...entry.key, marked: true } });
  }
  const groups: DuplicateGroup[] = [];
  for (const [key, members] of strong) {
    if (members.length < 2) continue;
    const ranked = members.map(({ item, key: name }) => ({ item, marked: name.marked })).sort(keepOrder);
    const keep = ranked[0].item;
    groups.push({
      key,
      label: itemName(keep) ?? keep.file,
      kind: keep.kind,
      keep,
      items: ranked.map(entry => entry.item),
    });
  }
  return groups.sort((a, b) => b.items.length - a.items.length || a.label.localeCompare(b.label));
}

export function sameSizeAsKept(group: DuplicateGroup, item: MediaItem): boolean {
  const size = knownSize(item);
  return size >= 0 && size === knownSize(group.keep);
}

/** Every copy except the suggested keeper, optionally only those the same size as it. */
export function extraCopies(groups: DuplicateGroup[], sameSizeOnly: boolean): string[] {
  return groups.flatMap(group => group.items
    .filter(item => item !== group.keep && (!sameSizeOnly || sameSizeAsKept(group, item)))
    .map(item => item.id));
}

/**
 * The selection may go to Trash only if every group keeps at least one file, and every
 * selected file is still in a duplicate group of the current library.
 */
export function checkDuplicateSelection(groups: DuplicateGroup[], selected: Set<string>): string {
  if (!selected.size) return 'Select at least one copy.';
  const grouped = new Set<string>();
  for (const group of groups) {
    const kept = group.items.filter(item => !selected.has(item.id));
    for (const item of group.items) grouped.add(item.id);
    if (!kept.length) return 'Keep at least one file of ' + group.label + '.';
  }
  for (const id of selected) if (!grouped.has(id)) return 'The library changed. Review the duplicates again.';
  return '';
}
