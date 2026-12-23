/** The version of the running code, and whether an update has replaced the program on disk since. */
import path from 'node:path';
import { PROJECT_ROOT } from '../providers/config.js';
import { readJson } from './json.js';

function installed(): string {
  try {
    return (readJson(path.join(PROJECT_ROOT, 'package.json')) as { version?: string }).version ?? '';
  } catch {
    return ''; // being replaced at this moment, or removed
  }
}

/** Read once, when the process starts. */
export const VERSION = installed() || '0.0.0';

/** The version that an update has installed since this process started, which goes on with the old code until it ends. */
export function replacedBy(): string | undefined {
  const now = installed();
  return now && now !== VERSION ? now : undefined;
}
