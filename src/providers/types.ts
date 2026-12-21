/** Browser-independent contracts shared by the router, providers and entry points. */
import type { SavedImage } from '../utils/image.js';

export const PROVIDERS = ['gemini', 'chatgpt'] as const;
export type ProviderName = typeof PROVIDERS[number];

export function isProviderName(value: string): value is ProviderName {
  return PROVIDERS.some((p) => p === value);
}

export interface GenerateOptions {
  prompt: string;
  outputDir: string;
  filename?: string;
  /** Absolute paths of local reference images (image-to-image / edit). */
  referenceImages?: string[];
  /** e.g. "1:1", "16:9", "9:16", "4:3" */
  aspectRatio?: string;
  /** A web model label. Also accepts earlier ChatGPT "instant" | "thinking" modes. */
  mode?: string;
  /** Reasoning level in the web model picker, separate from the model name. */
  reasoning?: string;
  /** Default 240000ms. */
  timeoutMs?: number;
}

export interface GenerateResult {
  provider: ProviderName;
  savedFiles: string[];
  images: SavedImage[];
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
