/** Shared contracts and input limits. Keep this module independent of Node and the browser. */

export const PROVIDERS = ['gemini', 'chatgpt', 'muse'] as const;
export type ProviderName = typeof PROVIDERS[number];
export const PROVIDER_LABEL: Record<ProviderName, string> = { chatgpt: 'ChatGPT', gemini: 'Gemini', muse: 'Muse' };

export type MediaKind = 'image' | 'video';
export const ASPECT_RATIO = /^[1-9]\d?:[1-9]\d?$/;
export const MAX_REFERENCES = 10;
export const VIDEO_RATIOS = ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'] as const;
/** Lengths that Muse makes, in seconds. */
export const VIDEO_SECONDS = { min: 4, max: 30 } as const;

export function isProviderName(value: string): value is ProviderName {
  return PROVIDERS.some((p) => p === value);
}

export interface GenerateOptions {
  /** Default "image". Only Muse makes videos. */
  kind?: MediaKind;
  prompt: string;
  outputDir: string;
  filename?: string;
  /** Absolute paths of local reference images (image-to-image / edit). For a video also clips. */
  referenceImages?: string[];
  /** e.g. "1:1", "16:9", "9:16", "4:3" */
  aspectRatio?: string;
  /** A web model label. Also accepts earlier ChatGPT "instant" | "thinking" modes. */
  mode?: string;
  /** Reasoning level in the web model picker, separate from the model name. */
  reasoning?: string;
  /** Length of a video in seconds. The site decides when omitted. */
  durationSec?: number;
  /** Default 240000ms, 900000ms for a video. */
  timeoutMs?: number;
}

export interface SavedImage {
  path: string;
  width: number | null;
  height: number | null;
  bytes: number;
}

export interface SavedVideo extends SavedImage {
  durationSec: number | null;
}

export interface GenerateResult {
  provider: ProviderName;
  savedFiles: string[];
  /** Empty for a video. */
  images: SavedImage[];
  videos?: SavedVideo[];
  durationMs: number;
  notes?: string;
}

export interface RunHooks {
  /** A specific studio selection must succeed before spending image quota. */
  requireSelection?: boolean;
  onProgress?: (message: string) => void;
  /** A platform starts working on the task (again after a switch). */
  onProvider?: (provider: ProviderName) => void;
  /** A platform has finished, with or without success. */
  onAttempt?: (provider: ProviderName, error?: unknown) => void;
  /** Cancels the task: closes its page. An image the site is already drawing still uses quota. */
  signal?: AbortSignal;
}

export type ProviderErrorCode =
  | 'AUTH_REQUIRED'
  /** Not signed in, says a process that an update has outdated: it may look for the login in the wrong place. */
  | 'RESTART_REQUIRED'
  | 'CAPTCHA_REQUIRED'
  | 'QUOTA_EXCEEDED'
  | 'PROMPT_NOT_FOUND'
  | 'PAGE_NOT_READY'
  | 'SUBMIT_FAILED'
  | 'UPLOAD_FAILED'
  | 'TIMEOUT'
  | 'REFUSED'
  | 'NO_IMAGES'
  | 'DOWNLOAD_FAILED';

export type LoginState = 'logged_in' | 'logged_out' | 'captcha_required' | 'unknown';

export class ProviderError extends Error {
  /** Set when the task was not about a picture. */
  kind?: MediaKind;
  /** What the site answered instead of a result. */
  reply?: string;

  constructor(
    public readonly code: ProviderErrorCode,
    message: string,
    public debugDir?: string,
    /** QUOTA_EXCEEDED: recovery time stated by the site, e.g. "约 1 小时 24 分钟后". */
    public retryHint?: string,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}
