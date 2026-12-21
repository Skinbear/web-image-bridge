/**
 * Choices the user made in the setup menu (scripts/setup.mjs) or with `config`:
 * ~/.web-image-bridge/settings.json. Shared by CLI and MCP server; environment variables win.
 */
import fs from 'node:fs';
import path from 'node:path';
import { APP_HOME } from './logger.js';

export interface Settings {
  /** Platform that auto routing tries first. */
  preferredProvider?: 'chatgpt' | 'gemini';
  /** Let the web app expand short prompts before drawing. undefined = never chosen. */
  promptPolish?: boolean;
}

export const SETTINGS_FILE = path.join(APP_HOME, 'settings.json');

export function readSettings(file = SETTINGS_FILE): Settings {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf-8').replace(/^\uFEFF/, '')) as Settings;
    return {
      ...(v?.preferredProvider === 'chatgpt' || v?.preferredProvider === 'gemini' ? { preferredProvider: v.preferredProvider } : {}),
      ...(typeof v?.promptPolish === 'boolean' ? { promptPolish: v.promptPolish } : {}),
    };
  } catch {
    return {};
  }
}

/** Merge into the saved settings; an explicit undefined removes the key. */
export function saveSettings(patch: Settings, file = SETTINGS_FILE): Settings {
  const next = JSON.parse(JSON.stringify({ ...readSettings(file), ...patch })) as Settings;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(next, null, 2) + '\n', 'utf-8');
  return next;
}

/** PROMPT_POLISH=1/0 > saved setting > undefined (never chosen). */
export function polishSetting(env: Record<string, string | undefined> = process.env, saved = readSettings()): boolean | undefined {
  const v = env.PROMPT_POLISH?.trim();
  if (v) return /^(1|true|yes|on)$/i.test(v);
  return saved.promptPolish;
}

/** Environment for the router: the saved platform choice applies unless DEFAULT_PROVIDER_ORDER is set. */
export function routeEnv(env: Record<string, string | undefined> = process.env, saved = readSettings()): Record<string, string | undefined> {
  return env.DEFAULT_PROVIDER_ORDER?.trim() ? env : { ...env, DEFAULT_PROVIDER_ORDER: saved.preferredProvider };
}
