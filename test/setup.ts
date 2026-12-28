/** Import before any module that reads APP_HOME. Even a simulated update opens its own log. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after } from 'node:test';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wib-test-home-'));
const originalHome = os.homedir;
os.homedir = () => home;
// Processes that a test starts have it, too, also those that start only because something is broken.
const prelude = path.join(home, 'home.cjs');
fs.writeFileSync(prelude, "require('node:os').homedir = () => __dirname;\n", 'utf-8');
process.env.NODE_OPTIONS = '--require ' + JSON.stringify(prelude);
after(() => {
  os.homedir = originalHome;
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
});

process.env.LOG_LEVEL = 'error';
for (const name of [
  'DEFAULT_PROVIDER_ORDER', 'DEFAULT_IMAGE_PROVIDER_ORDER', 'DEFAULT_VIDEO_PROVIDER_ORDER', 'QUOTA_COOLDOWN_MINUTES', 'WIB_SELECTORS', 'WEB_VIDEO_OUTPUT_DIR',
  'BROWSER_IDLE_MS', 'BROWSER_IDLE_CLOSE_MS', 'FLOW_PROJECT_URL', 'FLOW_MAX_CREDITS_PER_CALL', 'FLOW_ALLOW_VIDEO_SPEND',
]) delete process.env[name];
