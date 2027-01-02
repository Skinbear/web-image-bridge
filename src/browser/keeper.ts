#!/usr/bin/env node
/**
 * Browser keeper (spawned detached by broker.ensureSharedBrowser; stdio is ignored).
 *
 * - starts the browser as a PLAIN process on the bridge profile with --remote-debugging-port=0
 *   (no Playwright launch flags such as --enable-automation / --no-sandbox), headless by default
 * - keeps an "anchor" about:blank tab so task tabs can be closed freely
 * - publishes run/browser-<id>.json once CDP answers
 * - closes the browser gracefully after idleTimeoutMs without work (work = a held lock of a task in this
 *   browser; every task runs under one, so tabs left behind by a crashed process never keep it alive)
 * - the browser is a NON-detached child, so Windows (libuv job object) kills it together with the
 *   keeper; the keeper itself is detached from CLI/MCP processes and survives their crashes
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import type { Browser } from 'playwright-core';
import { createLogger } from '../utils/logger.js';
import {
  cdpAlive, idleTimeoutMs, keeperErrorFile, readRunInfo, removeRunInfo, RUN_DIR,
  unpublishIfIdle, withLaunchLock, writeRunInfo, type KeeperTarget, type RunInfo,
} from './broker.js';
import { connect, withCdp } from './cdp.js';
import { pruneDownloads, setDownloadFolder } from './downloads.js';
import { profileDirFor, programOf } from './profiles.js';
import { locksOn } from './queue.js';
import { minimizeWindow, noDownloadsPanelArgs, sameProcessArgs, STEALTH_ARGS } from './session.js';
import { normalUserAgent, parseVisibility, visibilityArgs, type Visibility } from './visibility.js';

const log = createLogger('keeper');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * So many questions in a row without an answer, one every 5 to 7 seconds, and the browser counts as hung. It is ended then,
 * and its tasks with it. So it gets about two minutes while there are any: a computer with a lot to do is only slow.
 */
const HUNG_AFTER = { idle: 3, busy: 20 };

// ----- headless user agent ---------------------------------------------------------------
// Headless reports "HeadlessChrome/…". The normal UA can only be set by a launch switch if it is
// to cover every tab and worker, but the version is only certain once the browser runs (the
// install folder may already hold the next version) — so it is remembered between launches and
// checked after each one. All platforms use the same program, so it is the same for their browsers.

const uaFile = (browserId: string) => path.join(RUN_DIR, `user-agent-${programOf(browserId)}.txt`);

function rememberedUserAgent(id: string): string | undefined {
  try {
    return fs.readFileSync(uaFile(id), 'utf-8').trim() || undefined;
  } catch {
    return undefined;
  }
}

/** The UA this browser should be using, or null when it already does. */
async function wrongUserAgent(port: number): Promise<string | null> {
  const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(5000) });
  const v = (await res.json()) as { Browser: string; 'User-Agent': string };
  const want = normalUserAgent(v['User-Agent'], v.Browser);
  return want === v['User-Agent'] ? null : want;
}

async function closeAndWait(child: ChildProcess, port: number, connected?: Browser): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const gone = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  const timer = setTimeout(() => child.kill(), 10_000);
  try {
    const browser = connected ?? await connect(`http://127.0.0.1:${port}`, 10_000);
    const s = await browser.newBrowserCDPSession();
    await s.send('Browser.close').catch(() => undefined);
  } catch {
    child.kill();
  }
  await gone;
  clearTimeout(timer);
}

async function main(): Promise<void> {
  const target = JSON.parse(process.env.WIB_KEEPER_TARGET || '{}') as KeeperTarget;
  const visibility: Visibility = parseVisibility(process.env.WIB_KEEPER_VISIBILITY) ?? 'headless';
  const errFile = keeperErrorFile(target.id);
  const fail = (msg: string) => {
    log.error(msg);
    fs.mkdirSync(path.dirname(errFile), { recursive: true });
    fs.writeFileSync(errFile, msg, 'utf-8');
    process.exit(1);
  };

  const profileDir = profileDirFor(target.id);
  const exe = target.executablePath;
  if (!exe) return fail(`Cannot find the executable for ${target.label}; set BROWSER_PATH.`);
  fs.mkdirSync(profileDir, { recursive: true });
  /** The browser writes its port and a new id into this file when it is ready. */
  const readPort = () => {
    try {
      return fs.readFileSync(path.join(profileDir, 'DevToolsActivePort'), 'utf-8');
    } catch {
      return ''; // not yet
    }
  };
  pruneDownloads();

  const args = [`--user-data-dir=${profileDir}`, '--remote-debugging-port=0', ...STEALTH_ARGS, ...sameProcessArgs(target), ...noDownloadsPanelArgs(target)];
  const proxy = process.env.PROXY_SERVER?.trim();
  if (proxy) args.push(`--proxy-server=${proxy}`);

  // Start the browser and wait for its DevTools port. One retry: a browser that comes up
  // without ever opening the port (seen on the very first run of a profile) is killed and restarted.
  let userAgent = visibility === 'headless' ? rememberedUserAgent(target.id) : undefined;
  const launch = async (): Promise<{ child: ChildProcess; port: number } | { error: string }> => {
    // What an earlier one has written stays: should it still run, nobody could find it without that.
    const before = readPort();
    const child = spawn(exe, [...args, ...visibilityArgs(visibility, userAgent), ...(visibility === 'offscreen' ? [] : ['about:blank'])], { stdio: 'ignore', windowsHide: false, detached: false });
    child.once('error', (error) => fail(`Cannot start ${target.label} (BROWSER_PATH): ${error.message}`));
    let exited = false;
    child.on('exit', () => (exited = true));
    log.info(`browser started pid=${child.pid} visibility=${visibility}`);
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      if (exited) {
        return {
          error:
            `The browser exited right after start. The profile ${profileDir} is probably open in another window ` +
            '(e.g. a "web-image-bridge login" window). Close it and retry.',
        };
      }
      const now = readPort();
      const n = Number(now.split(/\r?\n/)[0]);
      if (now !== before && n > 0 && (await cdpAlive(n))) return { child, port: n };
      await sleep(250);
    }
    try {
      child.kill();
    } catch {
      /* ignore */
    }
    await sleep(1500);
    return { error: 'Timed out waiting for the browser DevTools port.' };
  };

  let started = await launch();
  if ('error' in started && started.error.startsWith('Timed out')) {
    log.warn('DevTools port did not open; restarting the browser once');
    started = await launch();
  }
  if (!('error' in started) && visibility === 'headless') {
    const want = await wrongUserAgent(started.port).catch(() => null);
    if (want) {
      // First headless run, or the browser was updated: start again with the right UA.
      log.info(`headless user agent -> ${want}`);
      userAgent = want;
      fs.mkdirSync(RUN_DIR, { recursive: true });
      fs.writeFileSync(uaFile(target.id), want, 'utf-8');
      await closeAndWait(started.child, started.port);
      started = await launch();
    }
  }
  if ('error' in started) return fail(started.error);
  const { child, port } = started;
  return keep(target, profileDir, visibility, port, child, child.pid ?? 0);
}

/** Publish the run file, then watch the browser and close it after the idle timeout. */
async function keep(
  target: KeeperTarget,
  profileDir: string,
  visibility: string,
  port: number,
  child: ChildProcess,
  browserPid: number,
): Promise<void> {
  const browser = await connect(`http://127.0.0.1:${port}`);
  const context = browser.contexts()[0];
  const downloads = await browser.newBrowserCDPSession();
  await setDownloadFolder(downloads);
  if (visibility === 'offscreen') {
    // The anchor window; --window-position already puts it (and every later one) off-screen.
    await withCdp(browser.newBrowserCDPSession(), (s) =>
      s.send('Target.createTarget', { url: 'about:blank', newWindow: true, background: true }));
  }
  if (visibility === 'minimized' && context) {
    for (const page of context.pages()) await minimizeWindow(context, page);
  }

  const own: RunInfo = {
    keeperPid: process.pid,
    browserPid,
    port,
    browserId: target.id,
    profileDir,
    visibility,
    startedAt: new Date().toISOString(),
    keepsDownloads: true,
  };
  writeRunInfo(own);
  log.info(`shared browser ready on 127.0.0.1:${port}`);

  let finished = false;
  const finish = (why: string) => {
    if (finished) return;
    finished = true;
    log.info(`keeper exiting: ${why}`);
    removeRunInfo(target.id, process.pid);
    setTimeout(() => process.exit(0), 200);
  };
  browser.on('disconnected', () => finish('browser disconnected'));
  child.on('exit', () => finish('browser process exited'));

  const idleMs = idleTimeoutMs(target.id);
  let lastBusy = Date.now();
  let failures = 0;
  while (!finished) {
    await sleep(5000);
    const busy = locksOn(target.id).length > 0;
    if (await cdpAlive(port)) failures = 0;
    else if (++failures >= HUNG_AFTER[locksOn(target.id).length ? 'busy' : 'idle']) return finish(`no answer from the browser, ${failures} times in a row`);
    // A client of an older version takes the folder away when it is done.
    void setDownloadFolder(downloads).catch(() => undefined);
    if (busy) lastBusy = Date.now();
    else if (Date.now() - lastBusy > idleMs) {
      // The CDP probe above can take seconds. Recheck task ownership under
      // the same lock used for a mode change or a client-initiated shutdown.
      const closed = await withLaunchLock(target.id, async () => {
        // No entry: a program has ended between taking it away and closing the browser. Nobody else would close it now.
        const info = readRunInfo(target.id) ?? own;
        if (info.keeperPid !== process.pid || !unpublishIfIdle(info)) return false;
        log.info(`idle for ${Math.round(idleMs / 1000)}s, closing browser`);
        await closeAndWait(child, port, browser);
        return true;
      });
      if (closed) return finish('idle timeout');
      lastBusy = Date.now();
    }
  }
}

main().catch((e) => {
  log.error('keeper crashed', e);
  process.exit(1);
});
