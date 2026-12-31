/** A made-up site that sells videos. It lives in a folder, so that several processes see the same one. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { heldLocks } from '../src/browser/queue.js';
import { JobManager, type JobTimes, type VideoDriver } from '../src/jobs/manager.js';
import { JobStore } from '../src/jobs/store.js';
import type { GenerateVideoOptions, ProviderError } from '../src/providers/types.js';
import { mp4 } from './media.js';

export const PROJECT = 'https://flow.google.com/project/test';
export const QUICK: JobTimes = { render: 3000, look: 250, poll: 20, gap: [0, 0], page: 1000, long: 1000 };

type Moment = 'prepare' | 'click' | 'clicked' | 'open' | 'look' | 'download';

export class Site {
  price: number | undefined = 10;
  /** Milliseconds until a request has become a video. */
  after = 0;
  failed?: ProviderError;
  /** Its project holds nothing that could be the video, or become it. */
  gone = false;
  /** Called at that moment. "click" comes before the site has the request, "clicked" when it has it. */
  on: Partial<Record<Moment, () => unknown>> = {};
  /** What each way to download makes of the file. `spend` pays for a larger one. */
  ways: ((bytes: Buffer, spend: (credits: number) => void) => Buffer)[] = [(bytes) => bytes];
  /** The copies of its page that were kept. */
  readonly copies: string[] = [];
  /** The moments so far, and how many pages are open. */
  readonly log: Moment[] = [];
  pages = 0;
  readonly store: JobStore;
  private readonly requests: string;

  constructor(readonly dir: string) {
    this.store = new JobStore(path.join(dir, 'jobs'));
    this.requests = path.join(dir, 'requests.jsonl');
  }

  /** What was sent to it: this is what costs credits. */
  get sent(): { key: string; prompt: string; at: number }[] {
    if (!fs.existsSync(this.requests)) return [];
    return fs.readFileSync(this.requests, 'utf-8').trim().split('\n').map((line) => JSON.parse(line));
  }

  /** The video that a request becomes. */
  video(key: string): Buffer {
    return mp4({ bytes: 60 * 1024, fill: 1 + this.sent.findIndex((r) => r.key === key) });
  }

  request(prompt = 'a red boat', more: Partial<GenerateVideoOptions> = {}): GenerateVideoOptions {
    return { prompt, outputDir: path.join(this.dir, 'videos'), durationSeconds: 4, ...more };
  }

  private async moment(name: Moment): Promise<void> {
    this.log.push(name);
    await this.on[name]?.();
  }

  private driver(): VideoDriver {
    let prompt = '';
    return {
      provider: 'flow',
      prepare: async (_page, request) => {
        prompt = request.prompt;
        await this.moment('prepare');
        return { projectUrl: PROJECT, estimatedCredits: this.price, baselineMediaKeys: this.sent.map((r) => r.key) };
      },
      send: async () => {
        await this.moment('click');
        const key = `v${process.pid}-${this.log.length}`;
        fs.appendFileSync(this.requests, JSON.stringify({ key, prompt, at: Date.now() }) + '\n', 'utf-8');
        await this.moment('clicked');
        return [key];
      },
      open: async (_page, job) => {
        assert.equal(job.projectUrl, PROJECT);
        await this.moment('open');
      },
      look: async (_page, job) => {
        await this.moment('look');
        if (this.gone) return { ready: [], busy: true, missing: true };
        const mine = this.sent.filter((r) => r.prompt === job.prompt && !job.baselineMediaKeys!.includes(r.key));
        const ready = this.failed ? [] : mine.filter((r) => Date.now() - r.at >= this.after).map((r) => r.key);
        return { ready, busy: !this.failed && ready.length < mine.length, failed: this.failed };
      },
      copy: async (_page, e) => {
        this.copies.push(e.code);
        return path.join(this.dir, `copy-${this.copies.length}`);
      },
      downloads: this.ways.map((way) => async (_page: Page, key: string, _job: unknown, spend: (credits: number) => void) => {
        await this.moment('download');
        return way(this.video(key), spend);
      }),
    };
  }

  /** Each one is like a new process. */
  manager(times: Partial<JobTimes> = {}): JobManager {
    return new JobManager({
      store: this.store, driver: this.driver(), times: { ...QUICK, ...times },
      withPage: async (key, work) => {
        assert.ok(heldLocks().some((l) => l.key === key), 'without a lock the browser counts as idle and is closed');
        this.pages++;
        try {
          return await work({} as Page);
        } finally {
          this.pages--;
        }
      },
    });
  }
}
