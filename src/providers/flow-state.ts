/**
 * What is remembered about Google Flow: ~/.web-image-bridge/flow-state.json
 *   { "projectUrl": "https://flow.google.com/project/<id>", "credits": { "amount": 1050, "plan": "PRO", "at": "2026-12-27T08:00:00.000Z" } }
 * Shared by all processes. Losing the file costs one look at the list of projects.
 */
import path from 'node:path';
import { withFileLock } from '../utils/file-lock.js';
import { readJson, writeJsonAtomic } from '../utils/json.js';
import { APP_HOME, createLogger } from '../utils/logger.js';

const log = createLogger('flow');

export interface FlowCredits {
  amount: number;
  /** As the site calls it: PRO, ULTRA. */
  plan?: string;
  /** When they were read. */
  at: string;
}

export interface FlowState {
  /** The project that is used again and again, when the user has not named one. */
  projectUrl?: string;
  credits?: FlowCredits;
}

export class FlowMemory {
  constructor(private readonly file = path.join(APP_HOME, 'flow-state.json')) {}

  read(): FlowState {
    try {
      const { projectUrl, credits } = readJson(this.file) as FlowState;
      return {
        ...(typeof projectUrl === 'string' ? { projectUrl } : {}),
        ...(Number.isFinite(credits?.amount) && Number.isFinite(Date.parse(credits!.at)) ? { credits } : {}),
      };
    } catch {
      return {};
    }
  }

  /** `undefined` forgets an entry. */
  async save(changes: FlowState): Promise<void> {
    try {
      await withFileLock(this.file + '.lock', async () => writeJsonAtomic(this.file, { ...this.read(), ...changes }), 3000);
    } catch (e) {
      log.warn('could not save the state of Flow (ignored)', e);
    }
  }
}
