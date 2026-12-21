import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from '../utils/json.js';

// Signing in to ChatGPT with Google can also sign the browser in to Google. Only
// an explicit Gemini login lets the bridge use that session. Never infer this
// choice from cookies, earlier status checks, or the last successful generation.
export const GEMINI_ORIGIN = 'https://gemini.google.com';
const marker = (dir: string) => path.join(dir, 'wib-gemini-connected.json');

/** External CDP browsers and custom sites manage their own sign-in. */
export function needsGeminiLogin(profileDir: string | null, site: string): boolean {
  return !!profileDir && !!site && new URL(site).origin === GEMINI_ORIGIN && !fs.existsSync(marker(profileDir));
}

/** Records a choice, never an account identity, credential or claim that login succeeded. */
export function setGeminiConnection(profileDir: string, connected: boolean): void {
  if (connected) writeJsonAtomic(marker(profileDir), true);
  else fs.rmSync(marker(profileDir), { force: true });
}
