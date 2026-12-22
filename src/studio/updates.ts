/**
 * New versions of this program. scripts/setup.mjs looks for them on GitHub and installs them, as from
 * its menu; it writes down what it found and how far it is. This starts it and reports from that file:
 * an update replaces the service while it runs, and the next one has to know how it ended.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PROJECT_ROOT } from '../providers/config.js';
import { pidAlive } from '../utils/file-lock.js';
import { readJson } from '../utils/json.js';
import { APP_HOME, createLogger } from '../utils/logger.js';
import type { UpdateView } from './types.js';

const log = createLogger('updates');
const SETUP = path.join(PROJECT_ROOT, 'scripts', 'setup.mjs');
const LOG_FILE = path.join(APP_HOME, 'logs', 'update.log');
const CHECK_EVERY_MS = 12 * 3600_000;
/** How long "updated" stays on the page: the user still has to restart the clients. */
const NEWS_MS = 3600_000;

/** Written by scripts/setup.mjs. */
interface UpdateFile {
  latest?: string;
  checkedAt?: number;
  /** Why the last check found nothing out. */
  problem?: string;
  run?: { pid: number; status: 'running' | 'done' | 'failed'; at: number; step?: string; version?: string; problem?: string };
}

export const isNewer = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true }) > 0;

export class Updates {
  private check?: Promise<void>;
  private starting?: Promise<void>;

  constructor(readonly file: string, private readonly version: string, private readonly onChange: () => void, private readonly script = SETUP) {}

  private read(): UpdateFile {
    try {
      const value = readJson(this.file);
      return value && typeof value === 'object' ? value as UpdateFile : {};
    } catch {
      return {}; // never checked
    }
  }

  get running(): boolean {
    return this.active(this.read().run);
  }

  private active(run: UpdateFile['run']): boolean {
    return !!this.starting || (run?.status === 'running' && pidAlive(run.pid));
  }

  view(): UpdateView {
    const { latest, checkedAt, problem, run } = this.read();
    const running = this.active(run);
    return {
      ...(latest && isNewer(latest, this.version) ? { latest } : {}),
      checkedAt, problem,
      checking: !!this.check,
      ...(running ? { step: run?.step ?? '正在准备' } : {}),
      ...(run && !running && run.status !== 'done' ? { failed: run.problem ?? '更新中途停止了。' } : {}),
      ...(run?.status === 'done' && Date.now() - run.at < NEWS_MS ? { done: run.version } : {}),
    };
  }

  /** In the background, now and then while the studio is in use. WIB_UPDATE_CHECK=0 turns it off. */
  checkIfDue(): void {
    if (/^(0|false|no|off)$/i.test(process.env.WIB_UPDATE_CHECK ?? '')) return;
    if (Date.now() - (this.read().checkedAt ?? 0) > CHECK_EVERY_MS) void this.look();
  }

  look(): Promise<void> {
    if (this.running) return Promise.resolve();
    this.check ??= this.spawn(['check-update'], 'ignore')
      .then((child) => new Promise<void>((resolve) => child.once('exit', () => resolve())))
      .catch((e) => log.warn('could not look for a new version', e))
      .finally(() => {
        this.check = undefined;
        this.onChange();
      });
    this.onChange();
    return this.check;
  }

  /** Resolves once the update is on its way. `reopen`: open the studio in the browser afterwards. */
  start(reopen = false): Promise<void> {
    if (this.starting) return this.starting;
    if (this.running) return Promise.resolve();
    // The detached process takes a moment to publish its PID. Reserve that gap, too.
    this.starting = this.launch(reopen).finally(() => {
      this.starting = undefined;
      this.onChange();
    });
    this.onChange();
    return this.starting;
  }

  private async launch(reopen: boolean): Promise<void> {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    const out = fs.openSync(LOG_FILE, 'w');
    let child: ChildProcess;
    try {
      child = await this.spawn(['update', ...(reopen ? ['--reopen'] : [])], out);
    } finally {
      fs.closeSync(out);
    }
    let ended = false;
    child.once('exit', () => {
      ended = true;
      this.onChange();
    });
    for (let i = 0; i < 100 && this.read().run?.pid !== child.pid; i++) {
      if (ended) throw new Error(`The update did not start (see ${LOG_FILE})`);
      await new Promise((r) => setTimeout(r, 100));
    }
    if (this.read().run?.pid !== child.pid) throw new Error(`The update did not report its status (see ${LOG_FILE})`);
  }

  /** Detached: it goes on when this service is replaced. npm lies next to Node, which need not be on this PATH. */
  private spawn(args: string[], out: number | 'ignore'): Promise<ChildProcess> {
    const env = { ...process.env, PATH: [path.dirname(process.execPath), process.env.PATH].join(path.delimiter) };
    const child = spawn(process.execPath, [this.script, ...args], { detached: true, windowsHide: true, stdio: ['ignore', out, out], env, cwd: os.homedir() });
    child.unref();
    return new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('spawn', () => resolve(child));
    });
  }
}
