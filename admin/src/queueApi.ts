import type { PlaybackQueue } from '@4kframe/shared';
export type { PlaybackQueue } from '@4kframe/shared';

async function request<T>(url: string, data?: object): Promise<T> {
  const response = await fetch(url, data ? {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data),
  } : { cache: 'no-store' });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result) throw new Error(result?.error ?? 'The queue could not be updated. Try again.');
  if (data) window.dispatchEvent(new Event('frame-queue-changed'));
  return result as T;
}

export function fetchQueue(limit = 16, offset = 0): Promise<PlaybackQueue> {
  return request('/api/admin/queue?limit=' + limit + '&offset=' + offset);
}
export async function addToQueue(ids: string[]): Promise<number> {
  return (await request<{ added: number }>('/api/admin/queue', { action: 'add', ids })).added;
}
export async function playQueue(ids: string[]): Promise<void> {
  await request('/api/admin/queue', { action: 'play', ids });
}
export async function removeFromQueue(id: string): Promise<void> {
  await request('/api/admin/queue', { action: 'remove', id });
}
export async function jumpInQueue(id: string): Promise<void> {
  await request('/api/admin/queue', { action: 'jump', id });
}
export async function shuffleQueue(): Promise<void> {
  await request('/api/admin/queue', { action: 'shuffle' });
}
export async function resumeRotation(): Promise<void> {
  await request('/api/admin/queue', { action: 'resume' });
}
