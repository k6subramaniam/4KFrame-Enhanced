import type { FaceMetadata, MediaItem } from '@4kframe/shared';

export interface FaceGroup {
  id: string;
  cover: MediaItem;
  face: FaceMetadata;
  count: number;
}

/** Count distinct media, never multiple timestamps within one video. */
export function faceGroups(items: MediaItem[]): Map<string, FaceGroup> {
  const groups = new Map<string, FaceGroup>();
  for (const item of items) {
    if (!item.faces?.length) continue;
    const seen = new Set<string>();
    for (const face of item.faces) {
      const id = face.matchId;
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const group = groups.get(id);
      if (!group) groups.set(id, { id, cover: item, face, count: 1 });
      else {
        group.count++;
        if (item.kind === 'photo' && (group.cover.kind !== 'photo' || group.face.box.width < face.box.width)) {
          group.cover = item;
          group.face = face;
        }
      }
    }
  }
  for (const [key, group] of groups) if (group.count < 2) groups.delete(key);
  return groups;
}

export function matchedItems(source: MediaItem[], groups: Map<string, FaceGroup>, selected: string) {
  return source.filter(item => item.faces?.some(face => face.matchId &&
    groups.has(face.matchId) && (!selected || selected === face.matchId)));
}
