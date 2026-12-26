/**
 * Persistent store for frame configuration and the media library.
 *
 * The plan calls for SQLite (better-sqlite3) in production. To keep the foundation
 * dependency-light and reliably installable, this implementation persists to a single
 * JSON document behind a small async-safe interface. The interface is deliberately
 * storage-agnostic so it can be swapped for a SQLite-backed implementation without
 * touching callers (routes, slideshow engine, sync worker).
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  defaultConfig,
  getMediaActivity,
  type InteractionKind,
  type MediaActivityUpdate,
  normalizeTransform,
  type DisplayTransform,
  type FrameBackup,
  type FrameConfig,
  type MediaItem,
} from '@4kframe/shared';
import { DB_FILE, DATA_DIR, MEDIA_DIR, faceMatchEnabled } from './env.js';

interface DbDocument {
  /** Bounded idempotency window for retried admin interactions. */
  activityReceipts?: { id: string; fingerprint: string }[];
  config: FrameConfig;
  items: MediaItem[];
  /** Recoverable media removed from the active library. Assets stay on disk until purge. */
  trash: MediaItem[];
  /** Operator choices survive service restarts. */
  faceScan?: { paused: boolean; backfill: boolean };
  /** Ordered list of item ids forming the play order. */
  order: string[];
  /** Google OAuth tokens (kept server-side only). */
  googleTokens?: { accessToken: string; refreshToken?: string; expiresAt: number };
  /** Random secret signing admin session cookies when no FRAME_AUTH_SECRET/password is set. */
  authSecret?: string;
}

let doc: DbDocument | null = null;
let writeChain: Promise<void> = Promise.resolve();
// At most one write is active and one further batch is queued, regardless of burst size.
let queuedWrite: Promise<void> | undefined;

async function ensureDirs(): Promise<void> {
  await fs.mkdir(MEDIA_DIR, { recursive: true });
  await fs.mkdir(DATA_DIR, { recursive: true });
}

/** Never re-publish vectors embedded in legacy catalogs or imported backups. */
function withoutDescriptors(item: MediaItem): MediaItem {
  if (!Array.isArray(item.faces)) return item;
  const faces = item.faces.filter(face => face?.box).map(({ embedding: _private, ...face }) => face);
  return { ...item, faces };
}

export async function initStore(): Promise<void> {
  await ensureDirs();
  try {
    const raw = await fs.readFile(DB_FILE, 'utf8');
    const parsed = JSON.parse(raw) as Partial<DbDocument>;
    // The spread is shallow, so nested objects persisted before a new sub-field existed
    // would replace the defaults wholesale and drop it — merge those explicitly.
    doc = {
      config: {
        ...defaultConfig(),
        ...(parsed.config ?? {}),
        googlePhotos: { ...defaultConfig().googlePhotos, ...(parsed.config?.googlePhotos ?? {}) },
        overlays: { ...defaultConfig().overlays, ...(parsed.config?.overlays ?? {}) },
      },
      items: (parsed.items ?? []).map((item) => ({ ...withoutDescriptors(item), ...normalizeTransform(item) })),
      trash: (parsed.trash ?? []).map((item) => ({ ...withoutDescriptors(item), ...normalizeTransform(item) })),
      order: parsed.order ?? (parsed.items ?? []).map((i) => i.id),
      faceScan: parsed.faceScan,
      googleTokens: parsed.googleTokens,
      authSecret: parsed.authSecret,
      activityReceipts: Array.isArray(parsed.activityReceipts) ? parsed.activityReceipts.slice(-4096) : [],
    };
    // Older restores could leave one id both active and in Trash. The library copy wins, so
    // emptying Trash can never delete files a library item still shows.
    if (dropTrashShadowedByLibrary(doc)) await flush();
  } catch {
    doc = { config: defaultConfig(), items: [], trash: [], order: [] };
    await flush();
  }
}

/** Remove Trash records whose id is also active. Returns how many were dropped. */
function dropTrashShadowedByLibrary(d: DbDocument): number {
  const activeIds = new Set(d.items.map((item) => item.id));
  const before = d.trash.length;
  d.trash = d.trash.filter((item) => !activeIds.has(item.id));
  return before - d.trash.length;
}

function db(): DbDocument {
  if (!doc) throw new Error('Store not initialised — call initStore() first');
  return doc;
}

/**
 * Persist the latest document atomically. Concurrent mutations share the next queued
 * batch; serialize only once that batch actually starts. Each caller still awaits a
 * snapshot containing its mutation, but a burst cannot retain one full JSON string
 * per pending write.
 */
function flush(): Promise<void> {
  if (queuedWrite) return queuedWrite;
  // A transient write failure must not poison every subsequent persistence attempt.
  const batch = writeChain.catch(() => {}).then(async () => {
    queuedWrite = undefined;
    const snapshot = JSON.stringify(db());
    const tmp = path.join(DATA_DIR, `.frame.${process.pid}.tmp`);
    await fs.writeFile(tmp, snapshot, 'utf8');
    await fs.rename(tmp, DB_FILE);
  });
  queuedWrite = batch;
  writeChain = batch;
  return batch;
}

// Face scans mutate only the current, still-active records. Checkpoint several
// records in a single catalog write for large imports.
export function faceScanPreferences() {
  return db().faceScan ?? { paused: false, backfill: false };
}

export async function setFaceScanPreferences(prefs: ReturnType<typeof faceScanPreferences>): Promise<void> {
  db().faceScan = prefs;
  await flush();
}

export async function checkpointFaceScans(): Promise<void> {
  await flush();
}

// --- Config ---

export function getConfig(): FrameConfig {
  return db().config;
}

export async function setConfig(next: FrameConfig): Promise<FrameConfig> {
  db().config = next;
  await flush();
  return next;
}

// --- Media library ---

export function listItems(): MediaItem[] {
  const { items, order } = db();
  const byId = new Map(items.map((i) => [i.id, i]));
  const ordered = order.map((id) => byId.get(id)).filter((i): i is MediaItem => Boolean(i));
  // Append any items missing from the order (defensive).
  const orderedIds = new Set(order);
  for (const i of items) if (!orderedIds.has(i.id)) ordered.push(i);
  return ordered;
}

export function getItem(id: string): MediaItem | undefined {
  return db().items.find((i) => i.id === id);
}

export async function addItem(item: MediaItem): Promise<MediaItem> {
  const d = db();
  if (faceMatchEnabled()) item.faceScanVersion ??= 0;
  d.items.push(item);
  d.order.push(item.id);
  await flush();
  return item;
}

/** Shallow-merge a patch onto an existing item (e.g. swap `file` after transcoding). */
export async function updateItem(id: string, patch: Partial<MediaItem>): Promise<MediaItem | undefined> {
  const item = db().items.find((i) => i.id === id);
  if (!item) return undefined;
  Object.assign(item, patch);
  await flush();
  return item;
}

export async function patchItemTransforms(ids: string[], patch: Partial<DisplayTransform>): Promise<MediaItem[] | undefined> {
  const d = db();
  const uniqueIds = [...new Set(ids)];
  const selected = uniqueIds.map((id) => d.items.find((item) => item.id === id));
  if (selected.some((item) => !item)) return undefined;
  for (const item of selected as MediaItem[]) Object.assign(item, patch);
  await flush();
  return selected as MediaItem[];
}

/** Atomically update the Favorite/automatic-playback flag for existing items. */
export async function setItemsEnabled(ids: string[], enabled: boolean): Promise<MediaItem[]> {
  const wanted = new Set(ids);
  const updated = db().items.filter((item) => wanted.has(item.id));
  for (const item of updated) item.enabled = enabled;
  await flush();
  return updated;
}

/**
 * Clear `upscaling` on every library and Trash record. Upscale jobs live in memory, so after a
 * restart a set flag only means an upscale was interrupted. Returns the records it changed,
 * as they were before the change.
 */
export async function clearInterruptedUpscales(): Promise<MediaItem[]> {
  const d = db();
  const interrupted = [...d.items, ...d.trash].filter((item) => item.upscaling);
  if (!interrupted.length) return [];
  const before = interrupted.map((item) => ({ ...item }));
  for (const item of interrupted) item.upscaling = false;
  await flush();
  return before;
}

export function listTrashItems(): MediaItem[] {
  return [...db().trash].sort((a, b) => (b.trashedAt ?? 0) - (a.trashedAt ?? 0));
}

export function getTrashItem(id: string): MediaItem | undefined {
  return db().trash.find((item) => item.id === id);
}

/** Move active media into the recoverable Trash without touching on-disk assets. */
export async function trashItems(
  ids: string[],
  trashedAt = Date.now(),
  retentionMs = 30 * 24 * 60 * 60 * 1000,
): Promise<MediaItem[]> {
  const d = db();
  const wanted = new Set(ids);
  const removed = d.items.filter((item) => wanted.has(item.id));
  if (!removed.length) return [];
  d.items = d.items.filter((item) => !wanted.has(item.id));
  d.order = d.order.filter((id) => !wanted.has(id));
  const expiresAt = trashedAt + Math.max(0, retentionMs);
  const removedIds = new Set(removed.map(item => item.id));
  d.trash = d.trash.filter(existing => !removedIds.has(existing.id));
  for (const item of removed) {
    d.trash.push({ ...item, trashedAt, trashExpiresAt: expiresAt });
  }
  await flush();
  return removed;
}

/** Restore media from Trash to the active library, preserving its original id/assets. */
export async function restoreTrashItems(ids: string[]): Promise<MediaItem[]> {
  const d = db();
  const wanted = new Set(ids);
  const restoring = d.trash.filter((item) => wanted.has(item.id));
  if (!restoring.length) return [];
  d.trash = d.trash.filter((item) => !wanted.has(item.id));
  const activeIds = new Set(d.items.map((item) => item.id));
  const restored: MediaItem[] = [];
  for (const item of restoring) {
    if (activeIds.has(item.id)) continue;
    const restoredItem: MediaItem = { ...item };
    delete restoredItem.trashedAt;
    delete restoredItem.trashExpiresAt;
    // An in-memory job for the pre-Trash record no longer owns this copy.
    // The restore route requeues known recipes and required video conversions.
    if (restoredItem.upscaling) restoredItem.upscaling = false;
    delete restoredItem.pendingQuality;
    d.items.push(restoredItem);
    d.order.push(restoredItem.id);
    activeIds.add(restoredItem.id);
    restored.push(restoredItem);
  }
  await flush();
  return restored;
}

/** Remove records from Trash so callers can permanently delete their assets. */
export async function removeTrashItems(ids: string[]): Promise<MediaItem[]> {
  const d = db();
  const wanted = new Set(ids);
  const removed = d.trash.filter((item) => wanted.has(item.id));
  d.trash = d.trash.filter((item) => !wanted.has(item.id));
  await flush();
  return removed;
}

/** Atomically remove multiple records and their play-order entries. */
export async function removeItems(ids: string[]): Promise<MediaItem[]> {
  const d = db();
  const wanted = new Set(ids);
  const removed = d.items.filter((item) => wanted.has(item.id));
  d.items = d.items.filter((item) => !wanted.has(item.id));
  d.order = d.order.filter((id) => !wanted.has(id));
  await flush();
  return removed;
}

export async function removeItem(id: string): Promise<MediaItem | undefined> {
  const d = db();
  const idx = d.items.findIndex((i) => i.id === id);
  if (idx === -1) return undefined;
  const [removed] = d.items.splice(idx, 1);
  d.order = d.order.filter((o) => o !== id);
  await flush();
  return removed;
}

/** Move an item to the front of the play order (used when casting). */
export async function promoteItem(id: string): Promise<void> {
  const d = db();
  d.order = [id, ...d.order.filter((o) => o !== id)];
  await flush();
}

// --- Google tokens ---

export function getGoogleTokens(): DbDocument['googleTokens'] {
  return db().googleTokens;
}

export async function setGoogleTokens(tokens: DbDocument['googleTokens']): Promise<void> {
  db().googleTokens = tokens;
  await flush();
}

// --- Auth secret ---

export function getAuthSecret(): string | undefined {
  return db().authSecret;
}

export async function setAuthSecret(secret: string): Promise<void> {
  db().authSecret = secret;
  await flush();
}


function isBackupMediaItem(value: unknown): value is MediaItem {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const item = value as Partial<MediaItem>;
  return typeof item.id === 'string'
    && item.id.length > 0
    && (item.kind === 'photo' || item.kind === 'video')
    && typeof item.file === 'string'
    && item.file.length > 0
    && typeof item.preview === 'string'
    && typeof item.thumb === 'string'
    && typeof item.createdAt === 'number'
    && Number.isFinite(item.createdAt);
}

/** Export settings + library catalog without OAuth tokens or authentication secrets. */
export function createSafeBackup(): FrameBackup {
  const d = db();
  return JSON.parse(JSON.stringify({
    version: 1,
    exportedAt: Date.now(),
    config: d.config,
    items: d.items,
    trash: d.trash,
    order: d.order,
  })) as FrameBackup;
}

/**
 * Restore a safe backup without deleting newer library entries.
 *
 * Catalog rows are only merged when their main media file still exists on this volume.
 * This makes a metadata/settings restore safe even when the JSON is moved between frames.
 */
export async function restoreSafeBackup(input: unknown): Promise<{
  restoredItems: number;
  restoredTrash: number;
  skippedMissingAssets: number;
}> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('invalid backup');
  const backup = input as Partial<FrameBackup>;
  if (backup.version !== 1 || !backup.config || !Array.isArray(backup.items) || !Array.isArray(backup.trash) || !Array.isArray(backup.order)) {
    throw new Error('unsupported or incomplete backup');
  }
  if (backup.items.some((item) => !isBackupMediaItem(item)) || backup.trash.some((item) => !isBackupMediaItem(item))) {
    throw new Error('backup contains invalid media records');
  }

  const d = db();
  d.config = {
    ...defaultConfig(),
    ...(backup.config as Partial<FrameConfig>),
    googlePhotos: {
      ...defaultConfig().googlePhotos,
      ...((backup.config as Partial<FrameConfig>).googlePhotos ?? {}),
    },
    overlays: {
      ...defaultConfig().overlays,
      ...((backup.config as Partial<FrameConfig>).overlays ?? {}),
    },
  };

  let skippedMissingAssets = 0;
  const validItems: MediaItem[] = [];
  for (const raw of backup.items as MediaItem[]) {
    try {
      await fs.access(path.join(MEDIA_DIR, raw.file));
      validItems.push({ ...withoutDescriptors(raw), ...normalizeTransform(raw) });
    } catch {
      skippedMissingAssets += 1;
    }
  }
  const validTrash: MediaItem[] = [];
  for (const raw of backup.trash as MediaItem[]) {
    try {
      await fs.access(path.join(MEDIA_DIR, raw.file));
      validTrash.push({ ...withoutDescriptors(raw), ...normalizeTransform(raw) });
    } catch {
      skippedMissingAssets += 1;
    }
  }

  const activeById = new Map(d.items.map((item) => [item.id, item]));
  for (const item of validItems) activeById.set(item.id, item);
  d.items = [...activeById.values()];

  const trashById = new Map(d.trash.map((item) => [item.id, item]));
  for (const item of validTrash) trashById.set(item.id, item);
  d.trash = [...trashById.values()];
  // Library and Trash were merged independently: an item active in the backup but trashed
  // since (or the reverse) is now in both. Keep it in the library so a later empty-Trash
  // can't delete the files the restored library entry points at.
  dropTrashShadowedByLibrary(d);

  const activeIds = new Set(d.items.map((item) => item.id));
  const requestedOrder = (backup.order as string[]).filter((id) => activeIds.has(id));
  d.order = [...new Set([...requestedOrder, ...d.order.filter((id) => activeIds.has(id)), ...activeIds])];

  await flush();
  return {
    restoredItems: validItems.length,
    restoredTrash: validTrash.length,
    skippedMissingAssets,
  };
}


function activityUpdates(items: MediaItem[]): MediaActivityUpdate[] {
  return items.map((item) => ({ id: item.id, activity: getMediaActivity(item) }));
}
const increment = (value: number): number => Math.min(Number.MAX_SAFE_INTEGER, value + 1);

/** Mutate before the first await; concurrent requests cannot lose an increment. */
export async function recordMediaInteraction(ids: string[], kind: InteractionKind, eventId: string): Promise<
  | { ok: false; error: 'missing' | 'conflict' }
  | { ok: true; duplicate: boolean; updates: MediaActivityUpdate[] }
> {
  const d = db();
  const uniqueIds = [...new Set(ids)];
  // Resolve a selection in one pass over the catalog, preserving request order.
  const byId = uniqueIds.length > 1 ? new Map(d.items.map(item => [item.id, item])) : null;
  const targets = byId ? uniqueIds.map(id => byId.get(id)) : uniqueIds.map(getItem);
  if (targets.some((item) => !item)) return { ok: false, error: 'missing' };
  const items = targets as MediaItem[];
  const fingerprint = JSON.stringify([kind, [...uniqueIds].sort()]);
  const receipts = d.activityReceipts ??= [];
  const receipt = receipts.find((entry) => entry.id === eventId);
  if (receipt) {
    if (receipt.fingerprint !== fingerprint) return { ok: false, error: 'conflict' };
    // Await any in-flight write; retry a failed flush before acknowledging the receipt.
    await writeChain.catch(() => flush());
    return { ok: true, duplicate: true, updates: activityUpdates(items) };
  }
  const now = Date.now();
  for (const item of items) {
    const a = getMediaActivity(item);
    if (kind === 'click') { a.clickCount = increment(a.clickCount); a.lastClickedAt = now; }
    else { a.selectionCount = increment(a.selectionCount); a.lastSelectedAt = now; }
    item.activity = a;
  }
  receipts.push({ id: eventId, fingerprint });
  if (receipts.length > 4096) receipts.splice(0, receipts.length - 4096);
  await flush();
  return { ok: true, duplicate: false, updates: activityUpdates(items) };
}

/** Once per slideshow appearance, not once per socket, retry, loop or pause/resume. */
export async function recordMediaPresentation(id: string, presentationId: string): Promise<MediaActivityUpdate[]> {
  const item = getItem(id);
  if (!item) return [];
  const a = getMediaActivity(item);
  if (a.lastPresentationId === presentationId) {
    await writeChain.catch(() => flush());
    return [];
  }
  if (item.kind === 'video') { a.playCount = increment(a.playCount); a.lastPlayedAt = Date.now(); }
  else { a.viewCount = increment(a.viewCount); a.lastViewedAt = Date.now(); }
  a.lastPresentationId = presentationId;
  item.activity = a;
  await flush();
  return activityUpdates([item]);
}
