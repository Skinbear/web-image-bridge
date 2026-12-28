#!/usr/bin/env node
/**
 * The studio service process (started detached by client.ensureStudio; stdio is ignored).
 * It ends by itself when no page, client or job has used it for a while.
 */
import fs from 'node:fs';
import { closeSharedSessions } from '../browser/session.js';
import { closeJobs } from '../runner.js';
import { readJson, writeJsonAtomic } from '../utils/json.js';
import { createLogger } from '../utils/logger.js';
import { ERROR_FILE, RUN_FILE, thisBuild, type StudioInfo } from './client.js';
import { startService } from './service.js';

const log = createLogger('studio');
const IDLE_MS = 10 * 60_000;

async function main(): Promise<void> {
  const service = await startService({ onShutdown: () => void quit('asked to stop') });
  const info: StudioInfo = { pid: process.pid, port: service.port, token: service.token, ...thisBuild() };
  writeJsonAtomic(RUN_FILE, info, 0o600);
  log.info(`studio service ready on port ${service.port} (pid ${process.pid})`);
  service.studio.start().catch((e) => log.warn('could not search the output folder', e));

  let ending = false;
  async function quit(reason: string): Promise<void> {
    if (ending) return;
    ending = true;
    log.info(`studio service ends: ${reason}`);
    try {
      if ((readJson(RUN_FILE) as StudioInfo).pid === process.pid) fs.rmSync(RUN_FILE, { force: true });
    } catch {
      /* already gone */
    }
    // The keepers close the shared browsers when nobody needs them.
    const work = service.close().then(closeJobs).then(closeSharedSessions).catch((e) => log.warn('shutdown', e));
    await Promise.race([work, new Promise((r) => setTimeout(r, 5000))]);
    process.exit(0);
  }
  setInterval(() => {
    if (!service.studio.busy && Date.now() - service.lastUsed() > IDLE_MS) void quit('idle');
  }, 30_000);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => void quit(signal));
  process.on('uncaughtException', (e) => {
    log.error('unexpected error', e);
    void quit('crash');
  });
}

main().catch((e) => {
  log.error('the studio service could not start', e);
  fs.writeFileSync(ERROR_FILE, e instanceof Error ? e.message : String(e), 'utf-8');
  process.exit(1);
});
