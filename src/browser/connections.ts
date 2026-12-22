/** Platforms that are only used after an explicit login: a marker in the browser profile remembers the choice. */
import fs from 'node:fs';
import path from 'node:path';
import type { ProviderName } from '../providers/types.js';
import { writeJsonAtomic } from '../utils/json.js';

/**
 * Gemini: signing in to ChatGPT with Google can also sign the browser in to Google. Only an explicit
 * Gemini login lets the bridge use that session.
 * Muse: an addition to the other two. Who has not signed in to it never notices it.
 *
 * Never infer this choice from cookies, earlier status checks, or the last successful generation.
 */
const ORIGIN: Partial<Record<ProviderName, string>> = { gemini: 'https://gemini.google.com', muse: 'https://muse.ai' };
const marker = (dir: string, provider: ProviderName) => path.join(dir, `wib-${provider}-connected.json`);

const asks = (provider: ProviderName, site: string) => !!site && new URL(site).origin === ORIGIN[provider];

/** External CDP browsers and custom sites manage their own sign-in. */
export function needsConnection(provider: ProviderName, profileDir: string | null, site: string): boolean {
  return !!profileDir && asks(provider, site) && !fs.existsSync(marker(profileDir, provider));
}

/** Records a choice, never an account identity, credential or claim that login succeeded. */
export function setConnection(provider: ProviderName, profileDir: string, site: string, connected: boolean): void {
  if (!asks(provider, site)) return;
  if (connected) writeJsonAtomic(marker(profileDir, provider), true);
  else fs.rmSync(marker(profileDir, provider), { force: true });
}
