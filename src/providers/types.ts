/** Shared contracts and input limits. Keep this module independent of Node and the browser. */

export const PROVIDERS = ['gemini', 'chatgpt', 'muse', 'flow'] as const;
export type ProviderName = typeof PROVIDERS[number];
export const PROVIDER_LABEL: Record<ProviderName, string> = { chatgpt: 'ChatGPT', gemini: 'Gemini', muse: 'Muse', flow: 'Flow' };

/** ChatGPT and Gemini expose a web menu. Flow accepts its own fixed model ids. */
export const MODEL_PROVIDERS = ['chatgpt', 'gemini', 'flow'] as const satisfies readonly ProviderName[];
export const hasModelPicker = (p: ProviderName) => MODEL_PROVIDERS.some((id) => id === p);
export type ImageModels = Partial<Record<ProviderName, string>>;

export type MediaKind = 'image' | 'video';
export const ASPECT_RATIO = /^[1-9]\d?:[1-9]\d?$/;
export const MAX_REFERENCES = 10;
export const VIDEO_RATIOS = ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'] as const;
/** Lengths that can be asked for, in seconds. No platform takes all of them: VIDEO_LIMITS. */
export const VIDEO_SECONDS = { min: 3, max: 30 } as const;

/** What can be chosen for a video. The platform decides everything that is not here. */
export interface VideoLimits {
  ratios: readonly string[];
  /** It is asked for in words, so shapes that are not in the list are passed on, too. */
  otherRatios?: boolean;
  /** Absent: the platform decides, whatever is asked for. `usual`: what it is asked for when nobody has said a length. */
  seconds?: { min: number; max: number; usual?: number };
  /** Reference files of one video. Absent: any, up to MAX_REFERENCES. */
  references?: { pictures: number; clips: number };
  /** A video that is made from a clip has the shape of that clip. */
  clipKeepsRatio?: boolean;
  /** Every video takes credits of the account. It is only made there when the user has chosen that (router.ts). */
  credits?: boolean;
}
/** Flow has no length of its own: one is always chosen. All models can make this one. */
export const FLOW_USUAL_SECONDS = 8;
export const VIDEO_LIMITS: Partial<Record<ProviderName, VideoLimits>> = {
  muse: { ratios: VIDEO_RATIOS, otherRatios: true, seconds: { min: 4, max: 30 } },
  // The reference files are those of support.google.com/gemini/answer/16126339, the page itself takes more (2026-12-24).
  gemini: { ratios: ['16:9', '9:16'], references: { pictures: 5, clips: 1 }, clipKeepsRatio: true },
  // Which models, sizes and lengths go together: flow-rules.ts. Google names no limit for the pictures (2026-12-27).
  flow: { ratios: ['16:9', '9:16'], seconds: { min: 3, max: 15, usual: FLOW_USUAL_SECONDS }, references: { pictures: MAX_REFERENCES, clips: 0 }, credits: true },
};

/** Go before the others for videos, in this order: they let one choose more. */
export const FIRST_FOR_VIDEOS: readonly ProviderName[] = ['flow', 'muse'];
/** So long nothing new goes to Flow after it has reported unusual activity (flow-pause.ts). */
export const FLOW_PAUSE_MINUTES = 1;

// ----- Google Flow -----------------------------------------------------------------------
// In service on 2026-12-26: support.google.com/flow/answer/16352836. Nano Banana Pro, Veo 3.1 Fast and Quality, and
// Omni Flash 1.1 have been retired: never offer them again.

export const FLOW_IMAGE_MODELS = ['nano-banana-3', 'nano-banana-2.1', 'nano-banana-2-lite'] as const;
export type FlowImageModel = typeof FLOW_IMAGE_MODELS[number];
export const flowImageModel = (value?: string) => FLOW_IMAGE_MODELS.find((id) => id === value);
export const FLOW_IMAGE_RATIOS = ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9', '3:2', '2:3', '4:5', '5:4', '4:1', '1:4', '8:1', '1:8'] as const;
export const FLOW_IMAGE_REFERENCES = 14;
export const IMAGE_RESOLUTIONS = ['1k', '2k', '4k', '8k'] as const;
export type ImageResolution = typeof IMAGE_RESOLUTIONS[number];
/** Results of one request. Never more than one without being asked for. */
export const RESULT_COUNTS = [1, 2, 3, 4] as const;
export type ResultCount = typeof RESULT_COUNTS[number];

export const FLOW_VIDEO_MODELS = ['veo-3.1-lite', 'omni-flash-1.2'] as const;
export type FlowVideoModel = typeof FLOW_VIDEO_MODELS[number];
export const flowVideoModel = (value?: string) => FLOW_VIDEO_MODELS.find((id) => id === value);
/** Lengths in seconds. More than 10 takes a Google AI plan. */
export const FLOW_VIDEO_SECONDS: Record<FlowVideoModel, readonly number[]> = {
  'veo-3.1-lite': [4, 6, 8],
  'omni-flash-1.2': [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
};
export const flowLengths = (model: FlowVideoModel | undefined, ingredients: boolean): readonly number[] =>
  model === 'veo-3.1-lite' && ingredients ? [FLOW_USUAL_SECONDS] : FLOW_VIDEO_SECONDS[model ?? 'omni-flash-1.2'];
export const FLOW_VIDEO_RATIOS = ['16:9', '9:16'] as const;
export const VIDEO_RESOLUTIONS = ['360p', '720p', '1080p', '4k'] as const;
export type VideoResolution = typeof VIDEO_RESOLUTIONS[number];
/** "i2v" is "frames" with only a first one, "reference" another word for "ingredients". */
export const VIDEO_MODES = ['t2v', 'frames', 'ingredients', 'edit', 'extend', 'i2v', 'reference'] as const;
export type VideoMode = typeof VIDEO_MODES[number];

/** Whether the site has taken credits. "maybe": nobody can tell, so the request must never be sent again. */
export type Charged = 'no' | 'yes' | 'maybe';

export function isProviderName(value: string): value is ProviderName {
  return PROVIDERS.some((p) => p === value);
}

export interface GenerateOptions {
  /** Default "image". Who makes videos: MAKES in router.ts. */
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
  /** Default 240000 ms, for a video 900000 ms (Gemini: 1200000 ms). */
  timeoutMs?: number;
  /** Pictures of Flow, like the two below. The other platforms choose with `mode`. */
  model?: FlowImageModel;
  /** Default "1k". */
  resolution?: ImageResolution;
  /** Default 1. */
  count?: ResultCount;
  /** Videos of Flow. */
  flowVideo?: FlowVideoWish;
}

/** A video that may cost credits (Flow). */
export interface GenerateVideoOptions {
  prompt: string;
  outputDir: string;
  filename?: string;
  /** Omitted: the cheapest that can do what is asked for. */
  model?: FlowVideoModel;
  /** Default "t2v". */
  mode?: VideoMode;
  /** FLOW_VIDEO_RATIOS */
  aspectRatio?: string;
  /** FLOW_VIDEO_SECONDS */
  durationSeconds?: number;
  resolution?: VideoResolution;
  /** Absolute paths of pictures. */
  firstFrame?: string;
  lastFrame?: string;
  referenceImages?: string[];
  /** Default 1: every further video costs the same again. */
  count?: ResultCount;
  /** Nothing is sent when the page asks for more. Default FLOW_MAX_CREDITS_PER_CALL. */
  maxCredits?: number;
  /** Only read the price from the page. */
  dryRun?: boolean;
  /** The Flow project to work in. */
  projectUrl?: string;
  timeoutMs?: number;
  /** The same key never makes a second video. */
  idempotencyKey?: string;
}

/** What only Flow can be told about a video. */
export type FlowVideoWish = Pick<GenerateVideoOptions, 'model' | 'mode' | 'resolution' | 'firstFrame' | 'lastFrame' | 'count' | 'maxCredits' | 'projectUrl' | 'idempotencyKey'>;

export interface SavedImage {
  path: string;
  width: number | null;
  height: number | null;
  bytes: number;
}

export interface SavedVideo extends SavedImage {
  durationSec: number | null;
}

/** The inherited ones only for a video that takes credits, which is a job (src/jobs). */
export interface GenerateResult extends Partial<Pick<GenerateVideoResult, 'estimatedCredits' | 'charged' | 'projectUrl' | 'mediaMeta'>> {
  jobId?: string;
  provider: ProviderName;
  savedFiles: string[];
  /** Empty for a video. */
  images: SavedImage[];
  videos?: SavedVideo[];
  durationMs: number;
  notes?: string;
  /** For the user, in Chinese: what was saved is not the original. */
  warning?: string;
}

export interface VideoMeta {
  durationSec?: number;
  width?: number;
  height?: number;
  fps?: number;
  hasAudio?: boolean;
  bytes: number;
}

export interface GenerateVideoResult {
  provider: ProviderName;
  actualProvider: ProviderName;
  /** Empty for a dry run. */
  savedFiles: string[];
  durationMs: number;
  /** What the page asked for before anything was sent. */
  estimatedCredits?: number;
  charged: Charged;
  projectUrl?: string;
  mediaMeta?: VideoMeta;
  notes?: string;
}

export interface RunHooks {
  /** When the user requested this work, before any queues or fallback attempts. */
  requestedAt?: number;
  /** A specific studio selection must succeed before spending image quota. */
  requireSelection?: boolean;
  onProgress?: (message: string) => void;
  /** A platform starts working on the task (again after a switch). */
  onProvider?: (provider: ProviderName) => void;
  /** A platform has finished, with or without success. */
  onAttempt?: (provider: ProviderName, error?: unknown) => void;
  /** The video takes credits, and is this job from now on (src/jobs): it is still there when this process has ended. */
  onJob?: (jobId: string) => void;
  /** Cancels the task: closes its page. An image the site is already drawing still uses quota. */
  signal?: AbortSignal;
}

export const PROVIDER_ERROR_CODES = [
  'AUTH_REQUIRED',
  /** Not signed in, says a process that an update has outdated: it may look for the login in the wrong place. */
  'RESTART_REQUIRED',
  'CAPTCHA_REQUIRED',
  'QUOTA_EXCEEDED',
  'PROMPT_NOT_FOUND',
  'PAGE_NOT_READY',
  'SUBMIT_FAILED',
  'UPLOAD_FAILED',
  'TIMEOUT',
  'REFUSED',
  'NO_IMAGES',
  'DOWNLOAD_FAILED',
  /** Costs more than allowed, or the page does not say how much. */
  'CREDIT_CAP_EXCEEDED',
  'INSUFFICIENT_CREDITS',
  /** Flow reported unusual activity. */
  'RECAPTCHA_UNUSUAL_ACTIVITY',
  /** Stopped locally after an earlier warning. No new request was sent. */
  'FLOW_PAUSED',
  /** A control that the task needs is not on the page: going on would be guessing. */
  'SELECTOR_DRIFT',
  'AGENT_UI_UNSUPPORTED',
  'PEAK_HOURS_RESTRICTED',
  'REGION_UNSUPPORTED',
  /** Not with this account, this model or this version. */
  'FEATURE_UNAVAILABLE',
  /** The program has ended before it sent anything (jobs/manager.ts). */
  'INTERRUPTED',
] as const;
export type ProviderErrorCode = typeof PROVIDER_ERROR_CODES[number];

export type LoginState = 'logged_in' | 'logged_out' | 'captcha_required' | 'unknown';

export class ProviderError extends Error {
  /** Set when the task was not about a picture. */
  kind?: MediaKind;
  /** What the site answered instead of a result. */
  reply?: string;
  /** Set where credits are at stake. */
  charged?: Charged;
  /** Where the site shows what has become of the task. */
  projectUrl?: string;
  /** The video may still come: this job goes back to it. */
  jobId?: string;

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
