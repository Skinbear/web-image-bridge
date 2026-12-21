#!/usr/bin/env node
/**
 * Browser keeper (spawned detached by broker.ensureSharedBrowser; stdio is ignored).
 *
 * - starts the browser as a PLAIN process on the bridge profile with --remote-debugging-port=0
 *   (no Playwright launch flags such as --enable-automation / --no-sandbox), headless by default
 * - keeps an "anchor" about:blank tab so task tabs can be closed freely
 * - publishes run/browser-<id>.json once CDP answers
 * - closes the browser gracefully after BROWSER_IDLE_MS without work (work = a held task lock;
 *   every task runs under one, so tabs left behind by a crashed process never keep it alive)
 * - the browser is a NON-detached child, so Windows (libuv job object) kills it together with the
 *   keeper; the keeper itself is detached from CLI/MCP processes and survives their crashes
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { chromium, type Browser } from 'playwright-core';
import { createLogger } from '../utils/logger.js';
import { cdpAlive, keeperErrorFile, removeRunInfo, RUN_DIR, writeRunInfo, type KeeperTarget } from './broker.js';
import { clearDownloadDir } from './downloads.js';
import { heldLocks } from './queue.js';
import { executableFor, profileDirFor, STEALTH_ARGS, type BrowserTarget } from './session.js';
import { normalUserAgent, parseVisibility, visibilityArgs, type Visibility } from './visibility.js';

const log = createLogger('keeper');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const IDLE_MS = Number(process.env.BROWSER_IDLE_MS || 5 * 60_000);

// ----- headless user agent ---------------------------------------------------------------
// Headless reports "HeadlessChrome/…". The normal UA can only be set by a launch switch if it is
// to cover every tab and worker, but the version is only certain once the browser runs (the
// install folder may already hold the next version) — so it is remembered between launches and
// checked after each one.

const uaFile = (id: string) => path.join(RUN_DIR, `user-agent-${id}.txt`);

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

async function closeAndWait(child: ChildProcess, port: number): Promise<void> {
  const gone = new Promise<void>((r) => (child.exitCode !== null ? r() : child.once('exit', () => r())));
  try {
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 10_000 });
    const s = await browser.newBrowserCDPSession();
    await s.send('Browser.close').catch(() => undefined);
  } catch {
    child.kill();
  }
  await Promise.race([gone, sleep(10_000).then(() => void child.kill())]);
}

async function main(): Promise<void> {
  const target = JSON.parse(process.env.WIB_KEEPER_TARGET || '{}') as KeeperTarget & BrowserTarget;
  const visibility: Visibility = parseVisibility(process.env.WIB_KEEPER_VISIBILITY) ?? 'headless';
  const errFile = keeperErrorFile(target.id);
  const fail = (msg: string) => {
    log.error(msg);
    fs.mkdirSync(path.dirname(errFile), { recursive: true });
    fs.writeFileSync(errFile, msg, 'utf-8');
    process.exit(1);
  };

  const profileDir = profileDirFor(target);
  const exe = executableFor(target);
  if (!exe) return fail(`Cannot find the executable for ${target.label}; set BROWSER_PATH.`);
  fs.mkdirSync(profileDir, { recursive: true });
  const portFile = path.join(profileDir, 'DevToolsActivePort');
  clearDownloadDir();
  fs.rmSync(portFile, { force: true });

  const args = [`--user-data-dir=${profileDir}`, '--remote-debugging-port=0', ...STEALTH_ARGS];
  // Edge relaunches itself on the first run of a profile when started from a detached process;
  // the relaunched instance never opens the DevTools port. Playwright passes the same switch.
  if (target.id === 'msedge' || /msedge/i.test(exe)) args.push('--edge-skip-compat-layer-relaunch');
  const proxy = process.env.PROXY_SERVER?.trim();
  if (proxy) args.push(`--proxy-server=${proxy}`);

  // Start the browser and wait for its DevTools port. One retry: a browser that comes up
  // without ever opening the port (seen on the very first run of a profile) is killed and restarted.
  let userAgent = visibility === 'headless' ? rememberedUserAgent(target.id) : undefined;
  const launch = async (): Promise<{ child: ChildProcess; port: number } | { error: string }> => {
    fs.rmSync(portFile, { force: true });
    const child = spawn(exe, [...args, ...visibilityArgs(visibility, userAgent), ...(visibility === 'offscreen' ? [] : ['about:blank'])], { stdio: 'ignore', windowsHide: false, detached: false });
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
      try {
        const n = Number(fs.readFileSync(portFile, 'utf-8').split(/\r?\n/)[0]);
        if (n > 0 && (await cdpAlive(n))) return { child, port: n };
      } catch {
        /* not yet */
      }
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
  const browser: Browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 30_000 });
  const context = browser.contexts()[0];
  if (visibility === 'offscreen') {
    // The anchor window; --window-position already puts it (and every later one) off-screen.
    const s = await browser.newBrowserCDPSession();
    await s.send('Target.createTarget', { url: 'about:blank', newWindow: true, background: true });
    await s.detach();
  }
  if (visibility === 'minimized' && context) {
    for (const page of context.pages()) {
      try {
        const cdp = await context.newCDPSession(page);
        const { windowId } = (await cdp.send('Browser.getWindowForTarget')) as { windowId: number };
        await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
        await cdp.detach();
      } catch {
        /* ignore */
      }
    }
  }

  writeRunInfo({
    keeperPid: process.pid,
    browserPid,
    port,
    browserId: target.id,
    profileDir,
    visibility,
    startedAt: new Date().toISOString(),
  });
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

  let lastBusy = Date.now();
  let failures = 0;
  while (!finished) {
    await sleep(5000);
    const busy = heldLocks().length > 0;
    if (await cdpAlive(port)) failures = 0;
    else if (++failures >= 3) return finish('DevTools endpoint unreachable');
    if (busy) lastBusy = Date.now();
    else if (Date.now() - lastBusy > IDLE_MS) {
      log.info(`idle for ${Math.round(IDLE_MS / 1000)}s, closing browser`);
      try {
        const s = await browser.newBrowserCDPSession();
        await s.send('Browser.close');
      } catch {
        child.kill();
      }
      await sleep(3000);
      return finish('idle timeout');
    }
  }
}

main().catch((e) => {
  log.error('keeper crashed', e);
  process.exit(1);
});
