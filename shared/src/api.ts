/**
 * API contract shared between server, display and admin.
 *
 * Original routes preserved for compatibility:
 *   /api/progress, /api/next, /api/previous, /api/current, /api/data, /api/thumbs,
 *   /photos/:filename, /api/cast/:id, /api/delete/:id, /api/photo/:id, /api/preview/:id
 * New routes:
 *   /api/upload, /api/google/*, /api/video/:id, WebSocket /ws
 */

import type { ApiDataPayload, FrameConfig } from './config.js';
import type { MediaKind } from './filename.js';
import type { QuarterTurn } from './transforms.js';
import type { MediaActivity, MediaActivityUpdate } from './activity.js';

export interface FaceBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FaceMetadata {
  box: FaceBox;
  /** Random local group identifier. A similarity suggestion, never an assigned name. */
  matchId?: string;
  /** For in-process comparison only. Stripped before publishing or saving media. */
  embedding?: number[];
  /** Optional app-owned label assigned by an administrator. */
  label?: string;
  /** Video timestamp for this detection. Omitted for still photos. */
  timestampSec?: number;
  /** Best-effort local track identifier joining the same face across nearby video samples. */
  trackId?: string;
}

/** Generic, privacy-preserving subject metadata used by smart framing. */
export type FocusRegionSource = 'face' | 'saliency' | 'object' | 'manual';

export interface FocusRegion {
  /**
   * Subject box in either normalized 0..1 image coordinates or source pixel coordinates.
   * Consumers normalize with the media dimensions so detectors can use their native output.
   */
  box: FaceBox;
  /** Optional detector confidence in the 0..1 range. Higher confidence is preferred. */
  confidence?: number;
  /** Detector/source category. Manual regions are considered the highest priority. */
  source: FocusRegionSource;
  /** Optional detector label or app-owned human label. */
  label?: string;
}

/** Video quality targets supported by the server-side upscale pipeline. */
export const VIDEO_UPSCALE_TARGETS = ['1080p', '4k'] as const;
export type VideoUpscaleTarget = (typeof VIDEO_UPSCALE_TARGETS)[number];

/** A single media item in the library. */
export interface MediaItem {
  /** Lifetime aggregate counts since activity tracking was enabled; absent means zero. */
  activity?: MediaActivity;
  id: string;
  kind: MediaKind;
  width: number;
  height: number;
  /** Filename of the main asset (image or video). */
  file: string;
  /** Preview asset filename (image). */
  preview: string;
  /** Thumbnail asset filename. */
  thumb: string;
  /** Poster image filename for videos. */
  poster?: string;
  /** Video duration in seconds, when applicable. */
  durationSec?: number;
  /** Epoch ms the item was added to this frame. */
  createdAt: number;
  /** Epoch ms the item was uploaded/imported to this frame. Legacy items fall back to createdAt. */
  uploadedAt?: number;
  /** Epoch ms reported by the original file/source when available. */
  originalCreatedAt?: number;
  /** Original filename before 4KFrame generated its storage filename. */
  originalFilename?: string;
  /** Source geometry after orientation. Width and height describe the playback rendition. */
  sourceWidth?: number;
  sourceHeight?: number;
  originalAsset?: string;
  playbackBytes?: number;
  enhancement?: 'standard' | 'high' | 'ai';
  /** Best-effort source/main-file size in bytes. */
  sizeBytes?: number;
  /** Human-readable uploader/source label shown in admin filters. */
  uploader?: string;
  /** Human-readable storage backend/location label. */
  storageLocation?: string;
  /** Epoch ms when the item was moved to Trash. */
  trashedAt?: number;
  /** Epoch ms when the item becomes eligible for permanent purge from Trash. */
  trashExpiresAt?: number;
  /** Source of the item. */
  source: 'upload' | 'google-photos';
  /** Optional caption (EXIF/description derived). */
  caption?: string;
  /** Face metadata detected on the image or sampled throughout a video.
   *  Video detections may include timestampSec + trackId so the admin can jump between appearances.
   *  Labels are app-owned and assigned locally by an administrator. */
  faces?: FaceMetadata[];
  /** Successful automatic scan, including assets with no detections. */
  faceScanVersion?: number;
  /** Generic focus/subject regions detected locally on the image, or on the poster for videos. */
  focusRegions?: FocusRegion[];
  /** True while a background H.264 transcode is in progress (video only). */
  transcoding?: boolean;
  /** True while a requested higher-resolution video rendition is being generated. */
  upscaling?: boolean;
  /** A background rendition that can be resumed without interrupting playback. */
  pendingQuality?: { target: VideoUpscaleTarget; quality: NonNullable<MediaItem['enhancement']> };
  /** Last successfully generated quality target. */
  upscaleTarget?: VideoUpscaleTarget;
  /** Preserved pre-upscale video used so later quality changes do not upscale an upscale. */
  upscaleSourceFile?: string;
  upscaleSourceWidth?: number;
  upscaleSourceHeight?: number;
  /** Whether the item is included in automatic slideshow rotation (default true). */
  enabled?: boolean;
  /** Persisted display transform. Flips are applied before clockwise rotation. */
  rotation?: QuarterTurn;
  flipHorizontal?: boolean;
  flipVertical?: boolean;
}

/** Response of `/api/current` — the active item(s) plus the loose config payload. */
export interface CurrentResponse {
  current: string[];
  data: ApiDataPayload;
}

/** Response of `/api/thumbs`. */
export interface ThumbsResponse {
  items: MediaItem[];
}

export interface MediaIdsPayload {
  ids: string[];
}

export interface SetItemsEnabledPayload extends MediaIdsPayload {
  enabled: boolean;
}

export interface QueueState {
  /** An invalidation only. Use the paged admin endpoint for large selections. */
  truncated?: boolean;
  ids: string[];
  index: number;
  active: boolean;
}

/** Authenticated, bounded lookahead. Item IDs resolve against the admin's library. */
export interface PlaybackQueue {
  mode: 'ordered' | 'shuffle' | 'sequence';
  shuffled: boolean;
  currentId: string | null;
  /** Zero-based position, or -1 when the player is empty. */
  index: number;
  total: number;
  upcoming: string[];
  /** Number of upcoming entries before pagination. */
  remaining: number;
  offset: number;
  /** Temporary additions continue the automatic rotation on the last Next. */
  resumeAfterQueue?: boolean;
  photoRemainingMs: number | null;
}

/** Transient playback details reported by a connected display for the active video. */
export interface DisplayPlaybackState {
  itemId: string;
  currentTime: number;
  duration: number;
  seekable: boolean;
  observedAt: number;
}

export type ProcessingJobKind = 'transcode' | 'upscale';
export type ProcessingJobState = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface ProcessingJob {
  id: string;
  kind: ProcessingJobKind;
  mediaId: string;
  label: string;
  target?: VideoUpscaleTarget;
  quality?: MediaItem['enhancement'];
  state: ProcessingJobState;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  error?: string;
  /** Queued jobs can be cancelled. Running FFmpeg jobs finish atomically. */
  cancellable: boolean;
}

export interface AdminStatus {
  generatedAt: number;
  uptimeSec: number;
  version: string;
  frame: {
    online: boolean;
    lastSeenAt: number | null;
  };
  library: {
    total: number;
    photos: number;
    videos: number;
    trash: number;
    favorites: number;
  };
  storage: {
    used: number;
    free: number;
    total: number;
    percentUsed: number;
    level: 'normal' | 'warning' | 'critical';
  };
  current: MediaItem | null;
  processors: {
    images: boolean;
    video: boolean;
  };
  jobs: {
    active: number;
    queued: number;
    running: number;
    recent: ProcessingJob[];
  };
  largest: MediaItem[];
  backups: {
    lastSnapshotAt: number | null;
  };
}

export interface FrameBackup {
  version: 1;
  exportedAt: number;
  config: FrameConfig;
  items: MediaItem[];
  trash: MediaItem[];
  order: string[];
}

// --- WebSocket protocol (`/ws`) ---

/** Commands a controller (admin / cast sender / display remote) sends to the server. */
export type ControlMessage =
  | { type: 'progress' }
  | { type: 'next' }
  | { type: 'previous' }
  | { type: 'seek'; offsetSec: SeekOffsetSec }
  | { type: 'pause' }
  | { type: 'resume' }
  | { type: 'hold'; holding: boolean }
  | { type: 'shuffle'; enabled: boolean }
  | { type: 'getPlaybackState' }
  | { type: 'playbackState'; itemId: string; presentationId?: string; currentTime: number; duration: number; seekable: boolean }
  | { type: 'displayHeartbeat' }
  | { type: 'mediaPresented'; itemId: string; presentationId: string }
  | { type: 'cast'; id: string }
  | { type: 'playSequence'; ids: string[] }
  | { type: 'clearQueue' }
  | { type: 'config'; patch: Partial<FrameConfig> | ApiDataPayload }
  | {
      type: 'publicConfig';
      patch: Partial<Pick<FrameConfig,
        | 'videoPlaybackRate'
        | 'photoPeriod'
        | 'transitionPeriod'
        | 'zoom'
        | 'panX'
        | 'panY'
        | 'fillMode'
        | 'frameAspect'
        | 'transition'
        | 'motion'
        | 'playbackMediaMode'
        | 'smartFraming'
        | 'showQr'
        | 'screenRotation'
        | 'screenFlipHorizontal'
        | 'screenFlipVertical'
      >> | ApiDataPayload;
    };

export interface FaceScanStatus {
  state: 'off' | 'starting' | 'unavailable' | 'ready' | 'scanning' | 'paused';
  matching: boolean;
  total: number;
  scanned: number;
  pending: number;
  failed: number;
}

/** Events the server pushes to displays and controllers. */
export type FrameEvent =
  | { type: 'show'; items: MediaItem[]; interactive: boolean; presentationId?: string }
  | { type: 'activity'; updates: MediaActivityUpdate[] }
  | { type: 'faces'; updates: Pick<MediaItem, 'id' | 'faces' | 'faceScanVersion'>[] }
  | { type: 'seek'; offsetSec: SeekOffsetSec }
  | { type: 'config'; config: FrameConfig }
  | { type: 'library'; items: MediaItem[] }
  | { type: 'paused'; paused: boolean }
  | { type: 'hold'; holding: boolean }
  | { type: 'queue'; queue: QueueState }
  | { type: 'upNext'; kind: MediaKind | null; thumb?: string; shuffled: boolean; canDelete: boolean }
  | { type: 'seek'; itemId: string; deltaSec: number; targetSec?: number }
  | { type: 'liveCast'; liveCast: LiveCastInfo }
  | { type: 'liveCastEnd' }
  | { type: 'log'; level: 'info' | 'warn' | 'error'; message: string };

/**
 * A one-off "show this right now" push from the companion app. The bytes live only in
 * server memory under {@link LiveCastInfo.id} until `expiresAt`, and are never added to
 * the library or written to disk — displays fetch them from `/api/live-cast/:id`.
 */
export interface LiveCastInfo {
  id: string;
  kind: MediaKind;
  mimeType: string;
  /** Epoch ms after which the server drops the bytes and displays resume the slideshow. */
  expiresAt: number;
}

export type WsMessage = ControlMessage | FrameEvent;

/** Deliberately small seek allowlist exposed by frame controls. */
export const SEEK_OFFSETS_SEC = [-15, -5, 5, 15] as const;
export type SeekOffsetSec = typeof SEEK_OFFSETS_SEC[number];

export function isSeekOffsetSec(value: unknown): value is SeekOffsetSec {
  return typeof value === 'number'
    && Number.isFinite(value)
    && (SEEK_OFFSETS_SEC as readonly number[]).includes(value);
}

/**
 * Custom Google Cast namespace. The companion sender posts {@link ControlMessage}s on
 * this namespace; the display (Custom Web Receiver) bridges them onto its WebSocket so
 * native Cast reuses the exact same control protocol as the admin app.
 */
export const CAST_NAMESPACE = 'urn:x-cast:com.4kframe.control';

export const DEFAULT_HTTP_PORT = 9095;
export const DEFAULT_HTTPS_PORT = 9096;
