import type { FaceScanStatus } from '@4kframe/shared';
import { scanTimeLeft, type FaceGroup } from './faceGroups.js';
import { faceScanner, thumbUrl } from './api.js';
import { toast } from './toast.js';

const numbers = new Intl.NumberFormat();
const panel = document.querySelector<HTMLDetailsElement>('#people-panel')!;
const title = document.getElementById('face-scan-title')!;
const status = document.getElementById('face-scan-status')!;
const progress = document.querySelector<HTMLProgressElement>('#face-progress')!;
const action = document.querySelector<HTMLButtonElement>('#face-scan-action')!;
let busy = false;
let queuedCommand: 'scan' | 'pause' | 'resume' | undefined;
let timer: number | undefined;
let limit = 8;
// Files per second, averaged over the polls while the panel is open.
let sample: { at: number; scanned: number } | undefined;
let rate = 0;

function renderStatus(data: FaceScanStatus) {
  const { state, total, scanned, pending, failed, matching } = data;
  const scanning = state === 'scanning';
  const paused = state === 'paused';
  const available = scanning || paused || state === 'ready';
  const message = {
    off: 'Disabled on this server.',
    starting: 'Starting the local scanner…',
    unavailable: 'Scanner unavailable. Check the server logs.',
    paused: 'Paused',
    scanning: 'Scanning',
    ready: matching ? 'New uploads scan automatically' : 'Face detection only',
  };
  document.getElementById('face-match-help')!.textContent = matching
    ? 'Tap a group to see possible matches. Comparisons stay on this server. Names are added manually.'
    : 'Automatic grouping is off. Your existing labels and groups are still available.';
  title.textContent = matching ? 'Auto face match' : 'Face detection';
  const now = Date.now();
  if (!scanning) { sample = undefined; rate = 0; }
  else if (!sample || scanned < sample.scanned) sample = { at: now, scanned };
  else if (now - sample.at >= 4000) {
    const measured = (scanned - sample.scanned) / ((now - sample.at) / 1000);
    rate = rate ? rate * 0.7 + measured * 0.3 : measured;
    sample = { at: now, scanned };
  }
  const left = scanning ? scanTimeLeft(total - scanned, rate) : '';
  status.textContent = message[state] + (available
    ? ' · ' + numbers.format(scanned) + ' of ' + numbers.format(total) + ' scanned'
      + (failed ? ' · ' + numbers.format(failed) + ' failed' : '') + (left ? ' · ' + left : '') : '');
  progress.hidden = !available || !total;
  progress.max = Math.max(1, total);
  progress.value = scanned;
  action.hidden = !available || (!scanning && !paused && scanned === total && !failed);
  action.dataset.command = paused ? 'resume' : scanning ? 'pause' : 'scan';
  action.textContent = paused ? 'Resume' : scanning ? 'Pause' : failed && !pending ? 'Retry unscanned' : 'Scan existing media';
}

async function updateStatus(command?: 'scan' | 'pause' | 'resume') {
  if (busy) {
    if (command) queuedCommand = command;
    return;
  }
  busy = true;
  window.clearTimeout(timer);
  if (command) action.disabled = true;
  try {
    renderStatus(await faceScanner(command));
  } catch (error) {
    status.textContent = 'Could not check scan status. Retrying…';
    if (command) toast((error as Error).message, { error: true });
  } finally {
    busy = false;
    action.disabled = false;
    if (queuedCommand) {
      const next = queuedCommand;
      queuedCommand = undefined;
      void updateStatus(next);
    } else if (panel.open) timer = window.setTimeout(() => void updateStatus(), 5000);
  }
}

export function wireScanControls() {
  panel.addEventListener('toggle', () => {
    if (panel.open) void updateStatus();
    else window.clearTimeout(timer);
  });
  action.addEventListener('click', () => {
    const command = action.dataset.command;
    if (command === 'scan' || command === 'pause' || command === 'resume') void updateStatus(command);
  });
  if (panel.open) void updateStatus();
}

// A poster rarely shows the exact frame that matched. Use an explicit video
// indicator for video-only groups instead of showing the wrong person's crop.
export function groupCover({ cover, face }: FaceGroup): HTMLElement {
  const crop = document.createElement('span');
  crop.className = 'group-cover';
  crop.setAttribute('aria-hidden', 'true');
  if (cover.kind !== 'photo') {
    crop.textContent = '▶';
    return crop;
  }
  const img = document.createElement('img');
  img.loading = 'lazy';
  img.alt = '';
  img.onload = () => {
    const { x, y, width, height } = face.box;
    const w = img.naturalWidth, h = img.naturalHeight;
    const side = Math.max(1, Math.max(width * w, height * h) * 1.6);
    img.style.width = (w / side * 100) + '%';
    img.style.left = (50 - (x + width / 2) * w / side * 100) + '%';
    img.style.top = (50 - (y + height / 2) * h / side * 100) + '%';
  };
  img.src = thumbUrl(cover);
  crop.append(img);
  return crop;
}

export function renderMatches(groups: Map<string, FaceGroup>, selected: string, similar: boolean, choose: (id: string) => void) {
  const list = document.getElementById('face-groups')!;
  const heading = document.getElementById('face-match-count')!;
  heading.textContent = groups.size ? numbers.format(groups.size) + (groups.size === 1 ? ' group' : ' groups') : '';
  const ordered = Array.from(groups.values()).sort((a, b) => b.count - a.count);
  const index = ordered.findIndex(g => g.id === selected);
  const visible = ordered.slice(0, limit);
  if (index >= limit) visible.unshift(ordered[index]);
  list.replaceChildren();
  if (!groups.size) {
    list.textContent = 'Matches appear when a face is found in two or more files.';
    return;
  }
  function button(text: string, onClick: () => void) {
    const el = document.createElement('button');
    el.type = 'button';
    el.textContent = text;
    el.addEventListener('click', onClick);
    list.append(el);
    return el;
  }
  const all = button('All matches', () => choose(''));
  all.setAttribute('aria-pressed', String(similar && !selected));
  for (const [position, group] of visible.entries()) {
    const pressed = similar && selected === group.id;
    const entry = button(numbers.format(group.count) + ' files', () => choose(pressed ? '' : group.id));
    entry.setAttribute('aria-pressed', String(pressed));
    entry.setAttribute('aria-label', 'Face group ' + (index >= limit ? (position ? position : index + 1) : position + 1) + ', ' + entry.textContent);
    entry.prepend(groupCover(group));
  }
  if (groups.size > limit) button('Show more', () => {
    limit += 12;
    renderMatches(groups, selected, similar, choose);
  });
}
