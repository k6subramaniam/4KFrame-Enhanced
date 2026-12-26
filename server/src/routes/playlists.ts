import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { DATA_DIR } from '../env.js';
import { listItems } from '../store.js';
import { MAX_QUEUE_ITEMS, playSequence, setHold, setPaused } from '../slideshow.js';

interface Schedule { days: number[]; time: string; timeZone: string }
interface Playlist { id: string; name: string; ids: string[]; schedule: Schedule | null; lastDate?: string }

const file = path.join(DATA_DIR, 'playlists.json');
const url = '/api/admin/playlists';
const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

// Serialize matching a schedule, claiming its occurrence, and changing a list.
// This service has a single writer on its Railway data volume.
let tail = Promise.resolve();
function serial<T>(work: () => Promise<T>): Promise<T> {
  const pending = tail.then(work);
  tail = pending.then(() => {}, () => {});
  return pending;
}

async function load(): Promise<Playlist[]> {
  try {
    const data = JSON.parse(await fs.readFile(file, 'utf8'));
    if (!Array.isArray(data)) throw new Error('Could not read saved playlists');
    return data;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

async function save(lists: Playlist[]): Promise<void> {
  await fs.writeFile(file + '.tmp', JSON.stringify(lists), { mode: 0o600 });
  await fs.rename(file + '.tmp', file);
}

function parseSchedule(raw: unknown): Schedule | null {
  if (!raw || typeof raw !== 'object') return null;
  const { days, time, timeZone = 'America/Toronto' } = raw as Partial<Schedule>;
  if (!Array.isArray(days) || days.length < 1 || days.length > 7 ||
      !days.every(day => Number.isInteger(day) && day >= 0 && day <= 6) ||
      typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time) ||
      typeof timeZone !== 'string' || !timeZone || timeZone.length > 80) return null;
  try {
    const zone = new Intl.DateTimeFormat('en-US', { timeZone }).resolvedOptions().timeZone;
    return { time, timeZone: zone, days: [...new Set(days)].sort() };
  } catch { return null; }
}

function readyMedia() {
  return new Map(listItems().filter(item => !item.transcoding && (!item.upscaling || item.pendingQuality)).map(item => [item.id, item]));
}

function play(list: Playlist): number {
  const media = readyMedia();
  const ids = list.ids.filter(id => media.has(id));
  if (!ids.length || !playSequence(ids, media)) return 0;
  setHold(false);
  setPaused(false);
  return ids.length;
}

export function registerPlaylists(app: FastifyInstance): void {
  app.get(url, async (_req, reply) => {
    reply.header('cache-control', 'no-store');
    const media = readyMedia();
    return { playlists: (await load()).map(({ id, name, ids, schedule }) => ({
      id, name, count: ids.length, ready: ids.filter(key => media.has(key)).length, schedule,
    })) };
  });

  app.post(url, { bodyLimit: 4 * 1024 * 1024 }, async (req, reply) => serial(async () => {
    const body = req.body as Record<string, unknown> | null;
    const lists = await load();
    if (body?.action === 'save') {
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      const ids = body.ids;
      if (!name || name.length > 80 || !Array.isArray(ids) || !ids.length || ids.length > MAX_QUEUE_ITEMS ||
          !ids.every(id => typeof id === 'string' && id.length > 0 && id.length <= 256)) {
        return reply.code(400).send({ error: 'Choose media and a name up to 80 characters.' });
      }
      if (lists.length >= 100 || lists.reduce((total, list) => total + list.ids.length, ids.length) > 100_000) {
        return reply.code(409).send({ error: 'Remove an unused playlist before saving another.' });
      }
      if (lists.some(list => list.name.toLowerCase() === name.toLowerCase())) {
        return reply.code(409).send({ error: 'A playlist already has that name.' });
      }
      const media = readyMedia();
      if (ids.some(id => !media.has(id))) {
        return reply.code(409).send({ error: 'Some items are missing or still processing. Check the selection.' });
      }
      const list = { id: randomUUID(), name, ids: [...new Set<string>(ids)], schedule: null };
      await save([...lists, list]);
      return { ok: true, id: list.id };
    }

    const list = lists.find(entry => entry.id === body?.id);
    if (!list || !body) return reply.code(404).send({ error: 'Playlist no longer exists.' });
    if (body.action === 'play') {
      const count = play(list);
      if (!count) return reply.code(409).send({ error: 'No items are ready to play.' });
      return { ok: true, count, skipped: list.ids.length - count };
    }
    if (body.action === 'remove') {
      await save(lists.filter(entry => entry !== list));
      return { ok: true };
    }
    if (body.action !== 'schedule') return reply.code(400).send({ error: 'Unknown playlist action.' });
    const schedule = parseSchedule(body.schedule);
    if (body.schedule !== null && !schedule) return reply.code(400).send({ error: 'Choose a time, time zone and day.' });
    if (schedule && lists.some(other => other !== list && other.schedule?.timeZone === schedule.timeZone &&
        other.schedule.time === schedule.time && other.schedule.days.some(day => schedule.days.includes(day)))) {
      return reply.code(409).send({ error: 'Another playlist is scheduled for that time.' });
    }
    if (list.schedule?.time !== schedule?.time || list.schedule?.timeZone !== schedule?.timeZone) delete list.lastDate;
    list.schedule = schedule;
    await save(lists);
    return { ok: true };
  }));
}

// Wall-clock matching avoids a drift of one hour at daylight saving changes.
// Mark the local date before playing so a repeated hour or restart cannot replay it.
export function runPlaylistSchedule(now = new Date()): Promise<void> {
  return serial(async () => {
    const lists = await load();
    const due = lists.filter(list => {
      if (!list.schedule) return false;
      const { days, time, timeZone } = list.schedule;
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
        weekday: 'short', hour: '2-digit', minute: '2-digit',
      }).formatToParts(now);
      const part = (type: string) => parts.find(p => p.type === type)?.value ?? '';
      const date = [part('year'), part('month'), part('day')].join('-');
      if (date === list.lastDate || !days.includes(weekdays.indexOf(part('weekday'))) ||
          time !== part('hour') + ':' + part('minute')) return false;
      list.lastDate = date;
      return true;
    });
    if (!due.length) return;
    await save(lists);
    // Different time zones can coincide. Start only one playable list per tick.
    due.some(list => play(list) > 0);
  });
}

export function startPlaylistScheduler(): void {
  const check = () => void runPlaylistSchedule().catch(error => console.error('Playlist schedule failed', error));
  check();
  setInterval(check, 20_000).unref();
}
