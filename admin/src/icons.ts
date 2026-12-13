import {
  createElement, CalendarDays, Check, ChevronDown, ChevronLeft, ChevronRight, CircleCheck,
  Copy, Ellipsis, Film, Image, Images, LayoutGrid, List, ListMusic, ListPlus, Maximize2,
  Monitor, Pause, Play, Plus, Repeat, RotateCw, ScanFace, Settings2, Shuffle, SkipBack,
  SkipForward, SlidersHorizontal, Star, Trash2, Users, X, ZoomIn, ZoomOut, Search,
  Upload, SquareCheck, ExternalLink, Cast, ArrowLeft, SquareStack, Camera, Loader,
  Lock, Info, RefreshCw, type IconNode,
} from 'lucide';

const shapes: Record<string, IconNode> = {
  monitor: Monitor, 'chevron-down': ChevronDown, 'maximize-2': Maximize2, star: Star,
  shuffle: Shuffle, 'skip-back': SkipBack, pause: Pause, play: Play, 'skip-forward': SkipForward,
  repeat: Repeat, 'zoom-out': ZoomOut, 'zoom-in': ZoomIn, 'rotate-cw': RotateCw,
  'sliders-horizontal': SlidersHorizontal, 'chevron-right': ChevronRight, 'chevron-left': ChevronLeft,
  x: X, plus: Plus, image: Image, film: Film, 'settings-2': Settings2, 'list-music': ListMusic,
  'scan-face': ScanFace, 'calendar-days': CalendarDays, check: Check, 'circle-check': CircleCheck,
  copy: Copy, ellipsis: Ellipsis, images: Images, grid: LayoutGrid, list: List, 'list-plus': ListPlus,
  trash: Trash2, users: Users, search: Search, upload: Upload, 'square-check': SquareCheck,
  'external-link': ExternalLink, cast: Cast, 'arrow-left': ArrowLeft, stack: SquareStack, camera: Camera,
  loader: Loader, lock: Lock, info: Info, refresh: RefreshCw,
};
// Only immutable, local icon data goes into this markup. No media metadata is interpolated.
const cache = new Map<string, string>();
export function icon(name: string, size = 21, fill = false): string {
  const key = [name, size, fill].join(':');
  if (!cache.has(key)) {
    const svg = createElement(shapes[name] ?? Info, {
      width: size, height: size, fill: fill ? 'currentColor' : 'none',
      'aria-hidden': 'true', focusable: 'false', class: 'frame-icon',
    });
    cache.set(key, svg.outerHTML);
  }
  return cache.get(key)!;
}
