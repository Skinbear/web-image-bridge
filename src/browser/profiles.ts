/**
 * Each platform has a browser of its own: the same program, on a profile for this platform only. Signing in to ChatGPT
 * with Google does not sign anybody in to Gemini, and signing out of one platform leaves the others alone.
 *
 * The id of a browser names its profile folder, run file and launch lock. ChatGPT has the one without a suffix, which
 * all platforms shared up to 0.9. A browser of the user's own (BROWSER_CDP_URL) stays one for all platforms.
 */
import fs from 'node:fs';
import path from 'node:path';
import { PROVIDERS, type ProviderName } from '../providers/types.js';
import { writeJsonAtomic } from '../utils/json.js';
import { APP_HOME } from '../utils/logger.js';

export const browserIdFor = (program: string, provider: ProviderName): string =>
  provider === 'chatgpt' || program === 'cdp' ? program : `${program}-${provider}`;

export const platformOf = (browserId: string): ProviderName => PROVIDERS.find((p) => browserId.endsWith(`-${p}`)) ?? 'chatgpt';
/** `msedge` of `msedge-gemini` */
export const programOf = (browserId: string): string => browserId.replace(new RegExp(`-${platformOf(browserId)}$`), '');

export const profileDirFor = (browserId: string): string => path.join(APP_HOME, 'profiles', browserId);

const ORIGIN: Record<ProviderName, string> = { chatgpt: 'https://chatgpt.com', gemini: 'https://gemini.google.com', muse: 'https://muse.ai' };
/** Custom sites manage their own sign-in. */
const isOfficial = (provider: ProviderName, site: string): boolean => !!site && new URL(site).origin === ORIGIN[provider];

/**
 * Muse is an addition to the other two: who has not signed in to it never notices it. This marker in its profile says
 * that the user has, until Muse signs the user out. Never infer that from cookies, earlier checks or the last success.
 */
const marker = (profileDir: string, provider: ProviderName) => path.join(profileDir, `wib-${provider}-connected.json`);

/** Nobody can be signed in, which is known without starting a browser: its sign-in window has never been open. */
export function neverSignedIn(provider: ProviderName, profileDir: string | null, site: string): boolean {
  if (!profileDir || !isOfficial(provider, site)) return false;
  return !fs.existsSync(provider === 'muse' ? marker(profileDir, provider) : profileDir);
}

/** Signed in with a version up to 0.9, in the profile that is ChatGPT's now, and not yet in the platform's own. */
export function signedInBefore(program: string, provider: ProviderName): boolean {
  const own = browserIdFor(program, provider);
  return own !== program && !fs.existsSync(profileDirFor(own)) && fs.existsSync(marker(profileDirFor(program), provider));
}

/** Records a choice, never an account identity, credential or claim that login succeeded. Only Muse needs it. */
export function setConnection(provider: ProviderName, profileDir: string, site: string, connected: boolean): void {
  if (provider !== 'muse' || !isOfficial(provider, site)) return;
  if (connected) writeJsonAtomic(marker(profileDir, provider), true);
  else fs.rmSync(marker(profileDir, provider), { force: true });
}
