/** Parse custom selector files once per provider, before navigating to the site. */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { InvalidInputError } from '../utils/input.js';
import { readJson } from '../utils/json.js';
import { PROVIDER_ERROR_CODES, type MediaKind, type ProviderName } from './types.js';

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const strings = z.array(z.string().min(1));
const pattern = z.string().min(1).refine((v) => {
  try {
    new RegExp(v, 'i');
    return true;
  } catch {
    return false;
  }
}, '无效的正则表达式');
const patterns = z.array(pattern).optional();
const ms = z.number().int().positive().max(2_147_483_647);
const menu = z.object({ openButton: strings, option: strings });
const site = z.url({ protocol: /^https?$/ });

// Only these fields are ordinary selectors. Keep the inspection report in sync with the schema.
const selectors = {
  dismissButtons: strings.optional(),
  loggedOutIndicators: strings.default([]),
  loggedOutStrongIndicators: strings.optional(),
  captchaIndicators: strings.optional(),
  /** Present as soon as the page reacts to what is typed or attached, and has what the task needs. */
  pageReady: strings.optional(),
  /** Covers the page some time after it has loaded, usually only once. Escape closes it. */
  introduction: strings.optional(),
  promptInput: strings.min(1),
  sendButton: strings.default([]),
  busyIndicators: strings.default([]),
  doneIndicators: strings.optional(),
  /** The site has nothing left to do. For sites that go on working after their answer has ended. */
  idleIndicators: strings.optional(),
  fileInput: strings.default([]),
  uploadPreview: strings.optional(),
  uploadPendingIndicators: strings.default([]),
  uploadBlockers: strings.optional(),
  responseContainer: strings.default([]),
  /** What the user has said in a chat. */
  userMessage: strings.optional(),
  conversationLinks: strings.optional(),
  generatedImage: strings,
  generatedVideo: strings.optional(),
  /** The opened result: its file is the original. */
  viewerMedia: strings.optional(),
  excludeAncestors: strings.optional(),
  quotaExcludeAncestors: strings.optional(),
  /** Visible only while the account cannot make anything. */
  quotaIndicators: strings.optional(),
  downloadButton: strings.default([]),
  modelListButton: strings.optional(),
  modelRows: strings.optional(),
  reasoningMenu: strings.optional(),
  reasoningRows: strings.optional(),
  reasoningSlider: strings.optional(),
  reasoningValue: strings.optional(),
};
const FLOW_CONTROLS = [
  // home
  'signedIn', 'projectsTab', 'projectCard', 'projectLink', 'projectTitle', 'newProject', 'account', 'credits', 'plan',
  // a project
  'projectName', 'projectError', 'promptBox', 'agentPanelClose', 'agentOn', 'optionsButton', 'options', 'option', 'ratioMenu', 'ratio', 'modelMenu', 'model', 'length', 'lengthValue',
  'price', 'warning', 'add', 'frame', 'frameButton', 'upload', 'asset', 'assetSearch', 'useAsset', 'chip', 'chipButton', 'chipBusy', 'chipRefused',
  // what lies on top of it, and the parts of an option, a menu item or a message
  'rightsDialog', 'rightsAgree', 'backdrop', 'dialog', 'toast', 'menu', 'menuItem', 'itemLabel', 'itemCaption',
  // the results. Those that begin with "tile" are looked up inside the page: plain CSS only
  'emptyProject', 'tile', 'tileImage', 'tileVideo', 'tilePending', 'tilePrompt', 'tileError', 'tileErrorText', 'tileErrorEnd', 'tileLabel', 'tileMedia', 'tileFile',
  'infoButton', 'infoPanel', 'infoPrompt', 'menuButton', 'downloadItem',
] as const;
export type FlowControl = typeof FLOW_CONTROLS[number];
const code = z.enum(PROVIDER_ERROR_CODES);
/** Google Flow is a workbench, not a chat: it has controls that no other site has (flow-page.ts, flow-results.ts). */
const workbench = z.object({
  controls: z.object(Object.fromEntries(FLOW_CONTROLS.map((name) => [name, strings.min(1)])) as Record<FlowControl, typeof strings>),
  /** The icon or the text of an option, where that is not its own name. */
  options: z.record(z.string(), strings),
  models: z.record(z.string(), strings),
  /** Where the site leads to instead of the page that was asked for. */
  places: z.array(z.object({ code, paths: strings })),
  /** What the site says. The first entry that matches wins. */
  messages: z.array(z.object({ code, patterns: z.array(pattern) })),
  notCharged: z.array(pattern),
});
export type Workbench = z.infer<typeof workbench>;

/**
 * The page for videos, where a site has one of its own: only what differs from the page for pictures. Nothing here
 * may have a default, which would replace what both pages share.
 */
const videoPage = z.object({
  ...Object.fromEntries(Object.keys(selectors).map((key) => [key, strings.optional()])) as Record<keyof typeof selectors, z.ZodOptional<typeof strings>>,
  url: site.optional(),
  uploadSteps: z.array(strings).optional(),
  errorTexts: strings.optional(),
  aspectRatioControl: menu.optional(),
});
const config = z.object({
  ...selectors,
  url: site,
  timeouts: z.object({
    navigationMs: ms,
    promptReadyMs: ms,
    controlsMs: ms.default(30_000),
    submitMs: ms.default(10_000),
    /** From the click on "send" until the page has taken the prompt. A file may still be on its way. */
    sentMs: ms.default(90_000),
    uploadMs: ms.default(90_000),
    generateMs: ms.default(240_000),
    videoMs: ms.default(900_000),
    /** The page of a new chat knows its address by then, or has lost touch with the site. */
    chatAddressMs: ms.default(300_000),
    stableMs: z.number().int().nonnegative(),
    pollMs: ms,
    /** Between two clicks (Flow), a little more or less each time: nobody clicks like a machine. */
    pauseMs: ms.default(350),
    busyStaleMs: ms.optional(),
    idleMs: ms.default(15_000),
  }),
  captchaUrlPatterns: patterns,
  captchaTitlePatterns: patterns,
  quotaExceededTexts: patterns,
  quotaWeakTexts: patterns,
  quotaContextTexts: patterns,
  quotaIgnoreTexts: patterns,
  quotaHttpPatterns: patterns,
  imageSrcExclude: patterns,
  networkImagePatterns: patterns,
  networkImageExclude: patterns,
  uploadStrategy: z.array(z.enum(['input', 'chooser'])).optional(),
  uploadSteps: z.array(strings).default([]),
  nativeDownload: z.boolean().optional(),
  downloadContainer: strings.optional(),
  downloadSteps: z.array(strings).optional(),
  fullSizeUrlRewrite: z.array(z.object({ pattern, replace: z.string() })).default([]),
  errorTexts: strings.default([]),
  modeSwitch: menu.optional(),
  modeAliases: z.record(z.string(), strings).optional(),
  modelName: z.string().min(1).optional(),
  reasoningAliases: z.record(z.string(), strings).optional(),
  reasoningSteps: strings.optional(),
  aspectRatioControl: menu.optional(),
  aspectRatioPromptTemplate: z.string().optional(),
  /** Added to every prompt on sites that carry pictures over from earlier chats. */
  freshStartPrompt: z.string().optional(),
  /** Sites where a chat makes everything: the lines after the prompt say what to make. */
  taskPrompt: z.object({
    image: z.string(),
    video: z.string(),
    /** Replaces {files} when something is attached. */
    files: z.string(),
    /** Joined, they replace {details}. */
    duration: z.string(),
    aspectRatio: z.string(),
  }).optional(),
  video: videoPage.optional(),
  flow: workbench.optional(),
});
export type ProviderConfig = z.infer<typeof config>;

/** The configuration of the page that makes this kind. */
export const configFor = (cfg: ProviderConfig, kind: MediaKind): ProviderConfig => (kind === 'video' && cfg.video ? { ...cfg, ...cfg.video } : cfg);

const BUNDLED = path.join(PROJECT_ROOT, 'config', 'selectors.json');

/** A file of the user's own may be older than a platform (Muse, Flow) or than the page for videos of one (Gemini). Ours serves for those. */
function withNewer(name: ProviderName, entry: unknown): unknown {
  const ours = (readJson(BUNDLED) as Partial<Record<ProviderName, { video?: unknown; flow?: unknown }>>)[name];
  if (!entry) return name === 'muse' || name === 'flow' ? ours : entry;
  if (typeof entry !== 'object' || !ours) return entry;
  const { video, flow } = ours;
  return { ...(video ? { video } : {}), ...(flow ? { flow } : {}), ...entry };
}

let cached: { file: string; raw: Record<string, unknown>; parsed: Partial<Record<ProviderName, ProviderConfig>> } | undefined;

export function selectorsFor(name: ProviderName): ProviderConfig {
  const file = process.env.WIB_SELECTORS || BUNDLED;
  if (cached?.file !== file) {
    try {
      const raw = readJson(file);
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('expected a JSON object');
      cached = { file, raw: raw as Record<string, unknown>, parsed: {} };
    } catch {
      throw new InvalidInputError('无法读取选择器配置，请检查文件路径和 JSON 格式。' + file);
    }
  }
  const existing = cached.parsed[name];
  if (existing) return existing;
  const parsed = config.safeParse(file === BUNDLED ? cached.raw[name] : withNewer(name, cached.raw[name]));
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const field = [name, ...issue.path].join('.');
    throw new InvalidInputError(`选择器配置 ${file} 中的 ${field} 无效（${issue.message}）。`);
  }
  cached.parsed[name] = parsed.data;
  return parsed.data;
}

export function selectorGroups(cfg: ProviderConfig): [string, string[]][] {
  const groups: [string, string[]][] = [];
  for (const key of Object.keys(selectors) as (keyof typeof selectors)[]) {
    const list = cfg[key];
    if (list?.length) groups.push([key, list]);
  }
  for (const key of ['uploadSteps', 'downloadSteps'] as const) {
    cfg[key]?.forEach((step, i) => groups.push([`${key}[${i}]`, step]));
  }
  for (const key of ['modeSwitch', 'aspectRatioControl'] as const) {
    if (cfg[key]) groups.push([key + '.openButton', cfg[key].openButton]);
  }
  for (const [name, list] of Object.entries(cfg.flow?.controls ?? {})) groups.push([`flow.${name}`, list]);
  return groups;
}
