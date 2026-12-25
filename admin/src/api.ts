/** Thin REST client for the admin PWA. */

import type {
  AdminStatus,
  ApiDataPayload,
  ControlMessage,
  CurrentResponse,
  FrameBackup,
  ProcessingJob,
  DisplayPlaybackState,
  MediaItem,
  MediaKind,
  VideoUpscaleTarget,
} from '@4kframe/shared';

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const body = await res.json().catch(() => ({})) as { error?: string; failures?: unknown[] };
  if (!res.ok || body.failures?.length) {
    throw new Error(body.error ?? `Request failed (${res.status})${body.failures?.length ? `: ${body.failures.length} asset operation(s) failed` : ''}`);
  }
  return body as T;
}


export async function fetchAdminStatus(): Promise<AdminStatus> {
  return requestJson<AdminStatus>('/api/admin/status');
}

export async function fetchProcessingJobs(): Promise<ProcessingJob[]> {
  return (await requestJson<{ jobs: ProcessingJob[] }>('/api/admin/jobs')).jobs;
}

export async function cancelProcessingJob(id: string): Promise<void> {
  await requestJson(`/api/admin/jobs/${encodeURIComponent(id)}/cancel`, { method: 'POST' });
}

export async function retryProcessingJob(id: string): Promise<void> {
  await requestJson(`/api/admin/jobs/${encodeURIComponent(id)}/retry`, { method: 'POST' });
}

export async function clearFinishedProcessingJobs(): Promise<number> {
  return (await requestJson<{ ok: boolean; cleared: number }>('/api/admin/jobs', { method: 'DELETE' })).cleared;
}

export async function createBackupSnapshot(): Promise<number> {
  return (await requestJson<{ ok: boolean; exportedAt: number }>('/api/admin/backup/snapshot', { method: 'POST' })).exportedAt;
}

export async function downloadBackup(): Promise<Blob> {
  const res = await fetch('/api/admin/backup');
  if (!res.ok) throw new Error(`Backup download failed (${res.status})`);
  return res.blob();
}

export async function restoreBackup(backup: FrameBackup): Promise<{
  restoredItems: number;
  restoredTrash: number;
  skippedMissingAssets: number;
}> {
  return requestJson('/api/admin/restore', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(backup),
  });
}

export async function fetchItems(): Promise<MediaItem[]> {
  const json = await requestJson<{ items: MediaItem[] }>('/api/thumbs');
  if (!Array.isArray(json.items)) throw new Error('The library could not be loaded.');
  return json.items;
}

export interface TrashResponse {
  items: MediaItem[];
  retentionDays: number;
}

export async function fetchTrash(): Promise<TrashResponse> {
  return requestJson<TrashResponse>('/api/trash');
}

export async function fetchCurrent(): Promise<CurrentResponse> {
  const res = await fetch('/api/current');
  return (await res.json()) as CurrentResponse;
}

export async function fetchData(): Promise<ApiDataPayload> {
  return (await fetchCurrent()).data;
}

const STRING_PUBLIC_CONFIG_KEYS = new Set([
  'fillMode',
  'frameAspect',
  'transition',
  'motion',
  'playbackMediaMode',
  'smartFraming',
  'showQr',
  'screenRotation',
  'screenFlipHorizontal',
  'screenFlipVertical',
  'videoAudioMode',
  'videoMuted',
]);

let controlSocket: WebSocket | null = null;

function getControlSocket(): WebSocket | null {
  if (controlSocket && controlSocket.readyState <= WebSocket.OPEN) return controlSocket;
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  try {
    const socket = new WebSocket(`${proto}://${location.host}/ws`);
    controlSocket = socket;
    socket.onerror = () => socket.close();
    socket.onclose = () => {
      if (controlSocket === socket) controlSocket = null;
    };
    return socket;
  } catch {
    controlSocket = null;
    return null;
  }
}

const CONTROL_SOCKET_TIMEOUT_MS = 1500;

function publicConfigMessage(patch: Record<string, string>): string {
  const publicPatch = Object.fromEntries(Object.entries(patch).map(([key, value]) => {
    const numeric = Number(value);
    return [key, Number.isFinite(numeric) && !STRING_PUBLIC_CONFIG_KEYS.has(key) ? numeric : value];
  }));
  return JSON.stringify({ type: 'publicConfig', patch: publicPatch });
}

async function sendPublicConfig(patch: Record<string, string>): Promise<boolean> {
  const socket = getControlSocket();
  if (!socket) return false;
  const message = publicConfigMessage(patch);

  if (socket.readyState === WebSocket.OPEN) {
    try {
      socket.send(message);
      return true;
    } catch {
      socket.close();
      return false;
    }
  }
  if (socket.readyState !== WebSocket.CONNECTING) return false;

  return await new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (sent: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.removeEventListener('open', onOpen);
      socket.removeEventListener('error', onFailure);
      socket.removeEventListener('close', onFailure);
      resolve(sent);
    };
    const onOpen = (): void => {
      try {
        socket.send(message);
        finish(true);
      } catch {
        socket.close();
        finish(false);
      }
    };
    const onFailure = (): void => finish(false);
    const timeout = window.setTimeout(() => {
      socket.close();
      finish(false);
    }, CONTROL_SOCKET_TIMEOUT_MS);
    socket.addEventListener('open', onOpen, { once: true });
    socket.addEventListener('error', onFailure, { once: true });
    socket.addEventListener('close', onFailure, { once: true });
  });
}

export async function sendControl(message: ControlMessage): Promise<boolean> {
  const socket = getControlSocket();
  if (!socket) return false;
  const payload = JSON.stringify(message);
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(payload);
    return true;
  }
  if (socket.readyState !== WebSocket.CONNECTING) return false;
  return await new Promise<boolean>((resolve) => {
    const timeout = window.setTimeout(() => resolve(false), CONTROL_SOCKET_TIMEOUT_MS);
    socket.addEventListener('open', () => {
      window.clearTimeout(timeout);
      socket.send(payload);
      resolve(true);
    }, { once: true });
  });
}

/** Acknowledged framing update for the remote's single-flight command queue. */
export async function updateRemoteFraming(state: { zoom: number; panX: number; panY: number }): Promise<ApiDataPayload> {
  const qs = new URLSearchParams({ zoom: String(state.zoom), panX: String(state.panX), panY: String(state.panY) });
  return requestJson<ApiDataPayload>(`/api/data?${qs}`, { cache: 'no-store' });
}

export async function updateData(patch: Record<string, string>): Promise<void> {
  // Playback rate is admin-only, so use authenticated REST rather than the public-config
  // WebSocket allowlist.
  if ('videoPlaybackRate' in patch || 'videoVolume' in patch) {
    const qs = new URLSearchParams(patch).toString();
    await requestJson(`/api/data?${qs}`);
    return;
  }
  if ('videoAudioMode' in patch || 'videoMuted' in patch) {
    const typedPatch: Record<string, string | boolean> = { ...patch };
    if ('videoMuted' in typedPatch) typedPatch.videoMuted = typedPatch.videoMuted === 'true';
    if (await sendControl({ type: 'config', patch: typedPatch } as ControlMessage)) return;
  } else if (await sendPublicConfig(patch)) return;
  const qs = new URLSearchParams(patch).toString();
  await fetch(`/api/data?${qs}`);
}

/**
 * Set the Google Photos retention window (days; 0 = keep forever).
 *
 * Deliberately bypasses `updateData()`: that helper tries the WebSocket `publicConfig`
 * channel first and resolves as soon as the message is *sent*, but the server drops any
 * patch containing a key outside its `PUBLIC_CONFIG_KEYS` allowlist — so this field would
 * be silently discarded and never fall through to REST.
 */
export async function setGooglePhotosRetentionDays(days: number): Promise<void> {
  await requestJson(`/api/data?googlePhotosRetentionDays=${encodeURIComponent(String(days))}`);
}

export interface LiveCastPush {
  id: string;
  expiresAt: number;
}

/**
 * Push a photo/clip to show on the frame right now. The server holds it in memory only —
 * it never joins the library or touches disk — and drops it when the TTL expires.
 */
export async function pushLiveCast(file: File, ttlSec?: number): Promise<LiveCastPush> {
  const kind = file.type.startsWith('video/') ? 'video' : 'photo';
  const params = new URLSearchParams({ kind, mimeType: file.type || '' });
  if (ttlSec) params.set('ttlSec', String(ttlSec));
  const res = await fetch(`/api/live-cast?${params.toString()}`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: file,
  });
  if (res.status === 413) throw new Error('That file is too large to live cast — try a shorter clip.');
  if (!res.ok) throw new Error(`Live cast failed (${res.status})`);
  return (await res.json()) as LiveCastPush;
}

/** Stop the active live cast so the frame resumes its slideshow immediately. */
export async function stopLiveCast(): Promise<void> {
  await fetch('/api/live-cast/stop', { method: 'POST' });
}

export async function castItem(id: string): Promise<void> {
  await requestJson(`/api/cast/${id}`);
}

export async function deleteItem(id: string): Promise<void> {
  await requestJson(`/api/delete/${id}`);
}

export const BULK_ID_BATCH_SIZE = 500;

async function forEachIdBatch(
  ids: string[],
  action: (batch: string[]) => Promise<void>,
  progress?: (done: number) => void,
): Promise<void> {
  for (let offset = 0; offset < ids.length; offset += BULK_ID_BATCH_SIZE) {
    await action(ids.slice(offset, offset + BULK_ID_BATCH_SIZE));
    progress?.(Math.min(ids.length, offset + BULK_ID_BATCH_SIZE));
  }
}

export async function setItemsEnabled(ids: string[], enabled: boolean): Promise<void> {
  await forEachIdBatch(ids, async (batch) => {
    await requestJson('/api/items/enabled', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ids: batch, enabled }),
    });
  });
}

export async function deleteItems(ids: string[], progress?: (done: number) => void): Promise<void> {
  await forEachIdBatch(ids, async (batch) => {
    await requestJson('/api/items', {
      method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ids: batch }),
    });
  }, progress);
}

export async function restoreTrashItems(ids: string[]): Promise<void> {
  await forEachIdBatch(ids, async (batch) => {
    await requestJson('/api/trash/restore', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ids: batch }),
    });
  });
}

/** A restored item may have the same ID the next time it enters Trash. */
export async function purgeTrashItems(items: MediaItem[], progress?: (done: number) => void): Promise<void> {
  const timestamps = new Map(items.map(item => [item.id, item.trashedAt ?? null]));
  await forEachIdBatch([...timestamps.keys()], async (ids) => {
    const expectedTrashedAt = ids.map(id => timestamps.get(id));
    await requestJson('/api/trash/items', {
      method: 'DELETE', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids, expectedTrashedAt }),
    });
  }, progress);
}

export async function playFavorites(
  order: import('@4kframe/shared').PlaybackOrder,
  media: import('@4kframe/shared').PlaybackMediaMode,
  sort: import('@4kframe/shared').FavoritesSort,
): Promise<{ count: number; config: import('@4kframe/shared').FrameConfig }> {
  return requestJson('/api/favorites/play', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ order, media, sort }),
  });
}

export async function playSequence(ids: string[]): Promise<void> {
  await requestJson('/api/play-sequence', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ids }),
  });
}

export interface AuthState {
  required: boolean;
  authed: boolean;
  /** Which login methods the server offers (older servers omit this). */
  methods?: { password: boolean; google: boolean };
}
export async function me(): Promise<AuthState> {
  const res = await fetch('/api/me');
  return (await res.json()) as AuthState;
}
export async function login(password: string): Promise<boolean> {
  const res = await fetch('/api/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  return res.ok;
}
export async function logout(): Promise<void> {
  await fetch('/api/logout', { method: 'POST' });
}

// These go through requestJson so a 401/500 rejects instead of resolving as success —
// otherwise a failed control silently does nothing and the UI looks like it worked.
export async function skipNext(): Promise<void> { await requestJson('/api/next'); }
export async function skipPrev(): Promise<void> { await requestJson('/api/previous'); }

export interface Playback {
  paused: boolean;
  holding: boolean;
  itemId: string | null;
  kind: MediaKind | null;
  display: DisplayPlaybackState | null;
}
export async function getPlayback(): Promise<Playback> {
  return requestJson<Playback>('/api/playback');
}
export async function setPaused(paused: boolean): Promise<void> {
  await requestJson(paused ? '/api/pause' : '/api/resume');
}
export async function setHold(holding: boolean): Promise<void> {
  await requestJson(holding ? '/api/hold' : '/api/unhold');
}
export async function seekBy(deltaSec: number): Promise<void> {
  await requestJson(`/api/seek?delta=${encodeURIComponent(deltaSec)}`);
}

export async function seekTo(timeSec: number): Promise<void> {
  await requestJson(`/api/seek-to?time=${encodeURIComponent(timeSec)}`);
}

export async function updateFaceLabel(
  id: string,
  target: { trackId?: string; faceIndex?: number },
  label: string,
): Promise<MediaItem> {
  const result = await requestJson<{ ok: boolean; item: MediaItem }>(`/api/media/${encodeURIComponent(id)}/faces`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...target, label }),
  });
  return result.item;
}

export async function rescanFaces(id: string): Promise<void> {
  await requestJson(`/api/media/${encodeURIComponent(id)}/faces/rescan`, { method: 'POST' });
}

export async function upscaleVideo(id: string, target: VideoUpscaleTarget): Promise<void> {
  await requestJson(`/api/video/${encodeURIComponent(id)}/upscale`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ target }),
  });
}

/** Include/exclude an item from rotation; returns the new enabled state. */
export async function toggleEnabled(id: string): Promise<boolean> {
  const json = await requestJson<{ enabled: boolean }>(`/api/toggle/${id}`);
  return json.enabled;
}

export async function patchMediaTransforms(
  ids: string[],
  transform: Partial<Pick<MediaItem, 'rotation' | 'flipHorizontal' | 'flipVertical'>>,
): Promise<MediaItem[]> {
  const res = await fetch('/api/media/transforms', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ids, transform }),
  });
  if (!res.ok) throw new Error((await res.json() as { error?: string }).error ?? 'transform update failed');
  return ((await res.json()) as { items: MediaItem[] }).items;
}

export interface UploadResult {
  ok: boolean;
  added: MediaItem[];
  errors?: { filename: string; error: string }[];
}

// Upload in small chunks so large files pass proxies/CDNs that cap request body size
// (e.g. GitHub Codespaces returns 413 for big single requests).
const CHUNK_SIZE = 4 * 1024 * 1024; // 4 MB

/** A random, path-safe id that doesn't require a secure context (works over plain http). */
function uploadId(): string {
  return (
    Date.now().toString(36) +
    Math.random().toString(36).slice(2, 12) +
    Math.random().toString(36).slice(2, 12)
  );
}

async function uploadFile(file: File, onProgress?: (fraction: number) => void): Promise<{ item?: MediaItem; error?: string }> {
  const id = uploadId();
  const total = Math.max(1, Math.ceil(file.size / CHUNK_SIZE));
  for (let i = 0; i < total; i++) {
    const chunk = file.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);
    const res = await fetch(`/api/upload/chunk?id=${id}`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: chunk,
    });
    if (!res.ok) return { error: `upload failed at ${Math.round(((i + 1) / total) * 100)}% (${res.status})` };
    onProgress?.((i + 1) / total);
  }
  const res = await fetch(
    `/api/upload/finish?id=${id}&name=${encodeURIComponent(file.name)}&type=${encodeURIComponent(file.type)}&createdAt=${encodeURIComponent(String(file.lastModified || Date.now()))}`,
    { method: 'POST' },
  );
  if (!res.ok) return { error: `finalize failed (${res.status})` };
  const json = (await res.json()) as { ok: boolean; item?: MediaItem; error?: string };
  return json.item ? { item: json.item } : { error: json.error ?? 'upload failed' };
}

export async function upload(
  files: FileList | File[],
  onProgress?: (fraction: number) => void,
): Promise<UploadResult> {
  const list = Array.from(files);
  const added: MediaItem[] = [];
  const errors: { filename: string; error: string }[] = [];
  for (let f = 0; f < list.length; f++) {
    const result = await uploadFile(list[f], (p) => onProgress?.((f + p) / list.length));
    if (result.item) added.push(result.item);
    else errors.push({ filename: list[f].name, error: result.error ?? 'upload failed' });
  }
  return { ok: errors.length === 0, added, errors };
}

export interface GoogleStatus {
  configured: boolean;
  connected: boolean;
}

export async function googleStatus(): Promise<GoogleStatus> {
  const res = await fetch('/api/google/status');
  return (await res.json()) as GoogleStatus;
}

export interface PickerSession {
  id: string;
  pickerUri: string;
  mediaItemsSet: boolean;
  pollIntervalMs: number;
}

/** Create a Google Photos Picker session (returns the URI the user opens to pick). */
export async function createPickerSession(): Promise<PickerSession> {
  const res = await fetch('/api/google/picker/session', { method: 'POST' });
  if (!res.ok) throw new Error('failed to create picker session');
  return (await res.json()) as PickerSession;
}

/** Poll a Picker session to see whether the user has finished selecting. */
export async function pollPickerSession(id: string): Promise<PickerSession> {
  const res = await fetch(`/api/google/picker/session/${encodeURIComponent(id)}`);
  if (!res.ok) throw new Error('failed to poll picker session');
  return (await res.json()) as PickerSession;
}

/** Import the items the user picked in a session. Returns how many were added. */
export async function importPickerSession(id: string): Promise<number> {
  const res = await fetch(`/api/google/picker/session/${encodeURIComponent(id)}/import`, { method: 'POST' });
  if (!res.ok) throw new Error('failed to import picked items');
  const json = (await res.json()) as { imported: number };
  return json.imported;
}

export function thumbUrl(item: MediaItem): string {
  return `/photos/${item.thumb}`;
}

export function faceScanner(action?: 'scan' | 'pause' | 'resume') {
  return requestJson<import('@4kframe/shared').FaceScanStatus>('/api/admin/faces', action ? {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action }),
  } : undefined);
}
