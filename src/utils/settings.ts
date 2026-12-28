/**
 * Choices the user made in the setup menu (scripts/setup.mjs), the studio or with `config`:
 * ~/.web-image-bridge/settings.json. Shared by all entry points; environment variables win.
 */
import os from 'node:os';
import path from 'node:path';
import { flowImageModel, isProviderName, MODEL_PROVIDERS, PROVIDERS, type ImageModels, type MediaKind, type ProviderName } from '../providers/types.js';
import { withFileLock } from './file-lock.js';
import { InvalidInputError } from './input.js';
import { readJson, writeJsonAtomic } from './json.js';
import { APP_HOME } from './logger.js';

export interface Settings {
  /** Platform that auto routing tries first for pictures. */
  preferredProvider?: ProviderName;
  /** Platform for the videos that name none. */
  preferredVideoProvider?: ProviderName;
  /** Absent for a channel that follows its web page. */
  imageModels?: ImageModels;
  /** In a chat the assistant expands short prompts before it calls the tool (promptRule). undefined = never chosen. */
  promptPolish?: boolean;
  /** Platforms that make no pictures, not even as the backup or when they are named. */
  disabledProviders?: ProviderName[];
  /** The same for videos. A platform that makes both is switched on or off for each. */
  disabledVideoProviders?: ProviderName[];
  /** Switch platform when the first one cannot draw right now. undefined = yes. */
  allowFallback?: boolean;
  /** Where images go when the caller names no folder. */
  outputDir?: string;
  /** How long one platform may take to draw. undefined = selectors.json. */
  timeoutMs?: number;
}

/** Same limits as timeout_ms of the MCP tool. */
export const TIMEOUT_MS = { min: 30_000, max: 900_000 } as const;

export const SETTINGS_FILE = path.join(APP_HOME, 'settings.json');

const isPlatform = (value: unknown): value is ProviderName => typeof value === 'string' && isProviderName(value);

function knownSettings(v: Record<string, unknown>): Settings {
  const listed = (value: unknown) => PROVIDERS.filter((p) => Array.isArray(value) && value.includes(p));
  const disabledProviders = listed(v.disabledProviders);
  const disabledVideoProviders = listed(v.disabledVideoProviders);
  const { timeoutMs } = v;
  const imageModels: ImageModels = {};
  for (const id of MODEL_PROVIDERS) {
    const mode = (v.imageModels as Record<string, unknown> | undefined)?.[id];
    if (typeof mode !== 'string' || !mode.trim() || mode.trim().length > 40) continue;
    if (id !== 'flow' || flowImageModel(mode.trim())) imageModels[id] = mode.trim();
  }
  return {
    ...(Object.keys(imageModels).length ? { imageModels } : {}),
    ...(isPlatform(v.preferredProvider) ? { preferredProvider: v.preferredProvider } : {}),
    ...(isPlatform(v.preferredVideoProvider) ? { preferredVideoProvider: v.preferredVideoProvider } : {}),
    ...(typeof v.promptPolish === 'boolean' ? { promptPolish: v.promptPolish } : {}),
    ...(disabledProviders.length ? { disabledProviders } : {}),
    ...(disabledVideoProviders.length ? { disabledVideoProviders } : {}),
    ...(typeof v.allowFallback === 'boolean' ? { allowFallback: v.allowFallback } : {}),
    ...(typeof v.outputDir === 'string' && path.isAbsolute(v.outputDir) ? { outputDir: v.outputDir } : {}),
    ...(typeof timeoutMs === 'number' && timeoutMs >= TIMEOUT_MS.min && timeoutMs <= TIMEOUT_MS.max ? { timeoutMs } : {}),
  };
}

function settingsObject(file: string): Record<string, unknown> {
  try {
    const value = readJson(file);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {};
  }
  throw new InvalidInputError('无法读取原设置，已保留文件。请检查 JSON 格式和读取权限。' + file);
}

export function readSettings(file = SETTINGS_FILE): Settings {
  try {
    return knownSettings(settingsObject(file));
  } catch {
    return {};
  }
}

/** Derive partial changes under the same lock as the write. An explicit undefined removes the key. */
export function saveSettings(patch: Settings | ((saved: Settings) => Settings), file = SETTINGS_FILE): Promise<Settings> {
  return withFileLock(file + '.lock', async () => {
    const original = settingsObject(file);
    const next = { ...original, ...(typeof patch === 'function' ? patch(knownSettings(original)) : patch) };
    writeJsonAtomic(file, next);
    return knownSettings(next);
  }, 8000);
}

/** PROMPT_POLISH=1/0 > saved setting > undefined (never chosen). */
export function polishSetting(env: Record<string, string | undefined> = process.env, saved = readSettings()): boolean | undefined {
  const v = env.PROMPT_POLISH?.trim();
  if (v) return /^(1|true|yes|on)$/i.test(v);
  return saved.promptPolish;
}

/**
 * What a chat model has to do with the user's words. Stated wherever it can see the setting: told only
 * that "polishing is off", models conclude that they should write a better prompt themselves.
 */
export function promptRule(polish = polishSetting(), kind: MediaKind = 'image'): string {
  const video = kind === 'video';
  return polish
    ? '提示词润色：已开启。先由你把用户的话扩写成一段具体的画面描述，再把成品作为提示词；程序会原样发给网页，网页不会再扩写。' +
      `扩写时补全主体的外观与动作、场景、构图与镜头、光线、材质细节、艺术风格与色彩；${video ? '再写清动作怎样发展、镜头怎样移动、有什么声音；' : ''}保留用户的所有明确要求，不改变主题；` +
      '要出现在画面里的文字逐字照写；不添加用户没有提到的文字、品牌标识或水印。' +
      (video ? '有参考文件时只说清怎样动起来或怎样修改，' : '改图时只把修改要求说清楚，') +
      '并写明没有提到的部分（人物长相、服装、构图、文字）保持不变；不要描述自己没看到的画面内容。用户当面要求用原话时不要扩写。'
    : '提示词润色：已关闭。把用户这次的原话一字不改地作为提示词，不要扩写、翻译，也不要补充画风、细节或负面词；只有用户当面要求润色时才可以改写。';
}

/** Environment for the router: a saved choice applies unless its variable is set. */
export function routeEnv(env: Record<string, string | undefined> = process.env, saved = readSettings()): Record<string, string | undefined> {
  return {
    ...env,
    // For pictures. The longer name says so, the shorter one is that of versions up to 0.11.
    DEFAULT_PROVIDER_ORDER: env.DEFAULT_IMAGE_PROVIDER_ORDER?.trim() || env.DEFAULT_PROVIDER_ORDER?.trim() || saved.preferredProvider,
    DEFAULT_VIDEO_PROVIDER_ORDER: env.DEFAULT_VIDEO_PROVIDER_ORDER?.trim() || saved.preferredVideoProvider,
    DISABLED_PROVIDERS: env.DISABLED_PROVIDERS?.trim() || saved.disabledProviders?.join(','),
    DISABLED_VIDEO_PROVIDERS: env.DISABLED_VIDEO_PROVIDERS?.trim() || saved.disabledVideoProviders?.join(','),
  };
}

/** WEB_IMAGE_OUTPUT_DIR > saved folder > Pictures/web-image-bridge. */
export function defaultOutputDir(saved = readSettings()): string {
  return process.env.WEB_IMAGE_OUTPUT_DIR || process.env.WIB_OUTPUT_DIR || saved.outputDir || path.join(os.homedir(), 'Pictures', 'web-image-bridge');
}

/**
 * Where videos go. WEB_VIDEO_OUTPUT_DIR counts for every channel. Without it those of Flow go to Videos/web-image-bridge;
 * Muse and Gemini go on using the folder of the pictures, where their users have found them so far.
 */
export function defaultVideoDir(provider?: ProviderName, saved = readSettings()): string {
  if (process.env.WEB_VIDEO_OUTPUT_DIR) return process.env.WEB_VIDEO_OUTPUT_DIR;
  return provider === 'flow' ? path.join(os.homedir(), 'Videos', 'web-image-bridge') : defaultOutputDir(saved);
}
