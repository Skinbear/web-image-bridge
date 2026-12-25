/** Import before any module that reads APP_HOME. Even a simulated update opens its own log. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after } from 'node:test';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wib-test-home-'));
const originalHome = os.homedir;
os.homedir = () => home;
after(() => {
  os.homedir = originalHome;
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
});

process.env.LOG_LEVEL = 'error';
delete process.env.DEFAULT_PROVIDER_ORDER;
delete process.env.DEFAULT_VIDEO_PROVIDER_ORDER;
delete process.env.QUOTA_COOLDOWN_MINUTES;
delete process.env.WIB_SELECTORS;
