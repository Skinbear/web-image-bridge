/** Data and operations shared by the studio service and its pages. No Node runtime dependencies. */
import type { FlowImageModel, FlowVideoModel, ImageModels, LoginState, MediaKind, ProviderName } from '../providers/types.js';

export type Channel = ProviderName;
export type ChannelChoice = 'auto' | Channel;
export const REASONING = ['instant', 'low', 'medium', 'high', 'max'] as const;
export type Reasoning = typeof REASONING[number];
export type Kind = MediaKind;

// ----- library ---------------------------------------------------------------------------

export const MAX_SELECTION = 500;

export interface LibraryItem {
  id: string;
  /** Absent for a picture. */
  kind?: 'video';
  /** Absolute path of the file. */
  path: string;
  name: string;
  source: 'generated' | 'imported';
  createdAt: number;
  width: number | null;
  height: number | null;
  bytes: number;
  /** Of a video, in seconds. */
  durationSec?: number;
  prompt?: string;
  provider?: Channel;
  aspectRatio?: string;
  /** Library ids of the reference files it was made from. */
  references?: string[];
  favorite?: boolean;
  tags?: string[];
}

/** An item as a page receives it. */
export interface ImageView extends LibraryItem {
  /** Lets an <img> element load this image, which cannot send the access token. */
  key: string;
  /** The file was moved or deleted outside the studio. */
  missing?: boolean;
}

export interface LibraryQuery {
  /** Only these items. */
  ids?: string[];
  /** Words that must all occur in the name, prompt or tags. */
  query?: string;
  filter?: 'all' | 'generated' | 'imported' | 'favorite' | 'picture' | 'video';
  provider?: Channel;
  tag?: string;
  sort?: 'newest' | 'oldest';
  offset?: number;
  limit?: number;
}

export interface LibraryPage {
  items: ImageView[];
  /** Matches of the whole query, not only of this page. */
  total: number;
  tags: { name: string; count: number }[];
}

export interface SavedPrompt {
  id: string;
  /** Absent for a picture. */
  kind?: 'video';
  title?: string;
  text: string;
  aspectRatio?: string;
  createdAt: number;
}

// ----- jobs ------------------------------------------------------------------------------

export interface GenerateRequest {
  /** Default "image". `provider` has to be one that makes this kind and is switched on for it. */
  kind?: Kind;
  /** Length of a video in seconds. The channel decides when omitted, and always where VIDEO_LIMITS has no `seconds`. */
  durationSec?: number;
  /** Goes to the web app as it is. */
  prompt: string;
  provider?: ChannelChoice;
  allowFallback?: boolean;
  aspectRatio?: string;
  /** Omit for the channel default. An empty string explicitly follows the web picker. */
  mode?: string;
  reasoning?: Reasoning;
  /** Only for a named Flow request. Other channels use mode. */
  model?: FlowImageModel | FlowVideoModel;
  /** Without effect: pages up to 0.5.3 send it. */
  polish?: boolean;
  /** An automatic choice may be a channel whose videos take credits (Flow). Pages up to 0.11.1 know of none, so there it never is. */
  paid?: boolean;
  /** Library ids. For a video also of clips. */
  references?: string[];
  /** Independent results: one job each. */
  count?: number;
}

export type JobStatus = 'queued' | 'running' | 'done' | 'failed' | 'canceled';
export type JobStage = 'queued' | 'opening' | 'uploading' | 'typing' | 'drawing' | 'saving';

export interface JobError {
  code: string;
  reason: string;
  platforms?: string[];
  recovery: string[];
  /** What has become of the credits, for a video that takes some. */
  credits?: string;
}

export interface Job {
  id: string;
  /** Shared by the independent images of a single multi-image request. */
  batchId?: string;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  status: JobStatus;
  request: Omit<GenerateRequest, 'count' | 'paid'>;
  stage?: JobStage;
  /** Platform at work, and in the end the one that made the image. */
  provider?: Channel;
  /** Library ids of the results. */
  images: string[];
  fallbackReason?: string;
  error?: JobError;
  /** The video takes credits. It is this job of src/jobs, which goes on when the service ends. */
  videoJob?: string;
  /** It has failed here, but may still come: `resume_job` fetches it. */
  open?: boolean;
  /** For the user. Cancelled: what has become of the credits. Done: the file is not the original. */
  note?: string;
}

export const isActive = (job: Job) => job.status === 'queued' || job.status === 'running';

// ----- channels and settings ---------------------------------------------------------------

export type LoginStatus = LoginState;

export interface ChannelView {
  id: Channel;
  label: string;
  site: string;
  /** What it makes, and whether the user has it switched on for that. A kind that it cannot make is left out. */
  on: Partial<Record<Kind, boolean>>;
  /** `on.image`, for pages up to 0.7.0. */
  enabled: boolean;
  /** Last known state; "unknown" before the first check. */
  login: LoginStatus;
  /** Flow and Muse only: they take no part in the automatic choice before the first login. Pages up to 0.9.0 show it as "未连接". */
  needsConnection?: boolean;
  checkedAt?: number;
  /** The quota for pictures ran out a moment ago: a readable sentence. */
  cooldown?: string;
  /** The same for videos. */
  videoCooldown?: string;
  /** Flow has reported unusual activity: new images and videos are stopped. Independent of login and quota. */
  pausedAt?: string;
  /** When that ends by itself. Services up to 0.13.2 do not have it: only the user ends it, as with a damaged record. */
  resumesAt?: string;
  /** What is going on with this channel right now. */
  busy?: 'checking' | 'login' | 'logout';
  /** The last check or login that did not work out. */
  problem?: string;
}

export interface StudioSettings {
  /** Absent on older services. */
  imageModels?: ImageModels;
  /** For pictures. */
  preferredProvider: ChannelChoice;
  /** For videos. Services up to 0.11.0 do not have it. */
  preferredVideoProvider?: ChannelChoice;
  allowFallback: boolean;
  promptPolish: boolean;
  /** For AI clients reading the setting. */
  promptRule: string;
  /** null = the default of each platform. */
  timeoutMs: number | null;
  outputDir: string;
  /** The user chose the folder (undefined and false: the default one). */
  customOutputDir?: boolean;
  /** Settings that an environment variable overrides, with its name. */
  fixedBy: Partial<Record<'preferredProvider' | 'preferredVideoProvider' | 'promptPolish' | 'outputDir' | 'enabled' | 'enabledForVideo', string>>;
}

export interface SettingsPatch {
  /** Only changed channels. null restores the website's selection. */
  imageModels?: Partial<Record<Channel, string | null>>;
  preferredProvider?: ChannelChoice;
  preferredVideoProvider?: ChannelChoice;
  allowFallback?: boolean;
  promptPolish?: boolean;
  timeoutMs?: number | null;
  /** null = back to the default folder. */
  outputDir?: string | null;
  /** For pictures. */
  enabled?: Partial<Record<Channel, boolean>>;
  /** For videos, of those that make them. */
  enabledForVideo?: Partial<Record<Channel, boolean>>;
}

/** The videos of Flow are unlike all others: what the user has to know before making one. */
export interface FlowVideos {
  /** The credits that one of them may take. 0: none is made. */
  most: number;
  /** What was left on the account when somebody last looked. */
  left?: number;
  /** Where they are saved. */
  folder: string;
}

/** New versions of the program (updates.ts). */
export interface UpdateView {
  /** Version on GitHub, when it is newer than the one that runs. */
  latest?: string;
  checkedAt?: number;
  checking?: boolean;
  /** Why the last check found nothing out. */
  problem?: string;
  /** An update is running: what it does right now. */
  step?: string;
  /** The last update did not work out: why. */
  failed?: string;
  /** Updated to this version a moment ago. */
  done?: string;
}

export interface StudioState {
  /** Changes with everything below; pass it back as `since` to wait for the next change. */
  rev: string;
  /** Changes with the library or the saved prompts: reload lists. */
  libraryRev: string;
  version: string;
  /** WIB_SERIAL overrides the default parallel workbench. */
  serial?: boolean;
  /** Newest first, and the newest of each kind: pictures and videos have separate histories. */
  jobs: Job[];
  /** Results and reference images of `jobs`, by id. */
  images: Record<string, ImageView>;
  channels: ChannelView[];
  /** First choice for an automatic picture, before per-request constraints. */
  imageChannel?: Channel;
  /** Makes the videos that name no channel. Services up to 0.10.1 do not say, there it is the first that is on. */
  videoChannel?: Channel;
  /** The same for a video that is made from a clip, which not every channel takes. */
  clipChannel?: Channel;
  /** Only for pages that know Flow. */
  flow?: FlowVideos;
  settings: StudioSettings;
  prompts: SavedPrompt[];
  browser: string;
  imageCount: number;
  update?: UpdateView;
  /** For a chat model that asks without `muse` and `flow`, as pages from before them do: what is left out. */
  note?: string;
}

// ----- operations --------------------------------------------------------------------------

export type ImageSize = 'thumb' | 'view' | 'full';

/** name: [parameters, result]. */
export interface ReadOps {
  /**
   * `since` + `waitMs`: answer when something changed, or after the wait. `muse`: the page knows Muse and
   * videos, `flow`: it knows Flow. Pages up to 0.6.0 and up to 0.11.1 do not (a copy in Claude's sidebar may be one)
   * and get what they can show.
   */
  state: [{ since?: string; waitMs?: number; muse?: boolean; flow?: boolean }, StudioState];
  list_images: [LibraryQuery, LibraryPage];
  /** Opens the channel's site in the background to see whether it is signed in. */
  check_login: [{ provider?: Channel }, ChannelView[]];
  list_models: [{ provider: Channel }, string[]];
  /** Asks GitHub for a newer version. */
  check_update: [Record<string, never>, UpdateView];
}

export interface WriteOps {
  generate: [GenerateRequest, Job[]];
  cancel_job: [{ id: string }, null];
  /** Goes back to a video that was paid for and not received (`Job.open`). Never sends anything. */
  resume_job: [{ id: string }, null];
  delete_jobs: [{ ids: string[] }, null];
  import_images: [{ files: { name: string; data: string }[] }, ImageView[]];
  update_images: [{ ids: string[]; favorite?: boolean; tags?: string[]; addTags?: string[]; name?: string }, ImageView[]];
  /** Moves the files to the recycle bin unless `keepFiles`. */
  delete_images: [{ ids: string[]; keepFiles?: boolean }, { deleted: number }];
  scan_folder: [Record<string, never>, { added: number }];
  save_prompt: [{ id?: string; kind?: Kind; title?: string; text: string; aspectRatio?: string }, SavedPrompt];
  delete_prompts: [{ ids: string[] }, null];
  save_settings: [SettingsPatch, StudioSettings];
  /** For pictures and for videos. */
  clear_cooldown: [{ provider: Channel }, null];
  /** Acknowledge the warning the user saw. No jobs are submitted or replayed. */
  resume_flow: [{ pausedAt: string }, null];
  /** Opens a visible browser window in which the user signs in. */
  login: [{ provider: Channel }, null];
  /** Signs out on this computer only, in the browser profile of this channel. */
  logout: [{ provider: Channel }, null];
  /**
   * Shows the file in its folder, plays it in the user's own program, shows the output folder (`videosOf`: that of the
   * videos of this channel), or the studio in the browser.
   */
  open: [{ target: 'image' | 'player' | 'folder' | 'studio'; id?: string; videosOf?: Channel }, null];
  /** Installs the newest version. `state` tells how far it is. `reopen`: then opens the studio in the browser. */
  update: [{ reopen?: boolean }, null];
}

export type Ops = ReadOps & WriteOps;
export type OpName = keyof Ops;

/** MCP: the first list belongs to query_web_image_studio, the second to update_web_image_studio. */
export const READ_OPS = ['state', 'list_images', 'check_login', 'list_models', 'check_update'] as const satisfies readonly (keyof ReadOps)[];
export const WRITE_OPS = [
  'generate', 'cancel_job', 'resume_job', 'delete_jobs', 'import_images', 'update_images', 'delete_images', 'scan_folder',
  'save_prompt', 'delete_prompts', 'save_settings', 'clear_cooldown', 'resume_flow', 'login', 'logout', 'open', 'update',
] as const satisfies readonly (keyof WriteOps)[];
