/** Position of the last unfinished viewing on this browser, never sent to the server. */
const HISTORY_KEY = '4kframe.resume.v1';
const HISTORY_LIMIT = 40;

export class PlaybackHistory {
  private positions = new Map<string, number>();

  constructor() {
    try {
      const entries: unknown = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]');
      if (!Array.isArray(entries)) return;
      for (const entry of entries.slice(-HISTORY_LIMIT)) {
        if (Array.isArray(entry) && typeof entry[0] === 'string' && Number.isFinite(entry[1]) && entry[1] > 0) {
          this.positions.set(entry[0], entry[1]);
        }
      }
    } catch { /* Storage can be disabled in a TV browser. */ }
  }

  position(id: string, duration: number): number | undefined {
    const t = this.positions.get(id);
    return t && Number.isFinite(duration) && t < duration - 2 ? t : undefined;
  }

  save(id: string, time: number, duration: number): void {
    if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(time)) return;
    // Don't overwrite an unfinished viewing with an autoplay preview on the next pass.
    if (time < 3) return;
    const previous = this.positions.get(id);
    const next = time >= duration - 2 ? undefined : Math.floor(time);
    if (previous === next) return;
    this.positions.delete(id);
    if (next) this.positions.set(id, next);
    if (this.positions.size > HISTORY_LIMIT) this.positions.delete(this.positions.keys().next().value!);
    try { localStorage.setItem(HISTORY_KEY, JSON.stringify([...this.positions])); } catch { /* In-memory only. */ }
  }
}
