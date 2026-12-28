#!/usr/bin/env node
/** Assemble a clean Windows release and verify the ZIP after extraction. Run after npm ci. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hasPrebuiltBundle, sourceToRecycle, stampBundle } from './lib/source.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (...parts) => JSON.parse(fs.readFileSync(path.join(root, ...parts), 'utf-8').replace(/^\uFEFF/, ''));
const { version } = read('package.json');
const lock = read('package-lock.json');
assert.match(version, /^\d+\.\d+\.\d+$/);
for (const other of [lock.version, lock.packages[''].version, read('dsh-plugin', 'package.json').version]) {
  assert.equal(other, version, 'Release versions disagree');
}
if (process.env.GITHUB_REF_TYPE === 'tag') {
  assert.equal(process.env.GITHUB_REF_NAME, 'v' + version, 'The tag must match package.json');
}

const out = path.join(root, 'output', 'release');
const name = 'web-image-bridge';
const archive = path.join(out, `${name}-${version}.zip`);
fs.mkdirSync(out, { recursive: true });
const temp = fs.mkdtempSync(path.join(out, 'stage-'));
const bundle = path.join(temp, name);
const dist = path.join(bundle, 'dist');
const run = (exe, args, cwd = root) => execFileSync(exe, args, { cwd, windowsHide: true, stdio: 'inherit' });
try {
  // Never copy the checkout as a directory: it may contain local builds and private files.
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, windowsHide: true, encoding: 'utf-8' });
  for (const file of tracked.split('\0').filter(Boolean)) {
    const target = path.join(bundle, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(root, file), target);
  }
  assert(sourceToRecycle(bundle, root), 'Source differs from scripts/release.sha256. Run node scripts/stamp-release.mjs');
  const bat = fs.readFileSync(path.join(bundle, 'install.bat'), 'utf-8');
  assert(!/^\uFEFF|(?<!\r)\n/.test(bat), 'install.bat must be UTF-8 without BOM and use CRLF');

  run(process.execPath, [path.join('scripts', 'build.mjs'), '--portable', '--outDir', dist]);
  for (const entry of ['cli.js', 'mcp-server.js', 'sidebar-server.js', ...['index.html', 'studio.js', 'claude.html', 'sidebar.html'].map(f => path.join('ui', f))]) {
    assert(fs.statSync(path.join(dist, entry)).size > 0, 'Missing entry: ' + entry);
  }
  stampBundle(bundle);
  const zip = path.join(temp, path.basename(archive));
  const unpacked = path.join(temp, 'check');
  fs.mkdirSync(unpacked);
  if (process.platform === 'win32') {
    const tar = path.join(process.env.SystemRoot, 'System32', 'tar.exe');
    run(tar, ['-a', '-cf', zip, name], temp);
    run(tar, ['-xf', zip, '-C', unpacked], temp);
  } else {
    run('zip', ['-qr', zip, name], temp);
    run('unzip', ['-q', zip, '-d', unpacked], temp);
  }
  assert(hasPrebuiltBundle(path.join(unpacked, name)), 'Extracted ZIP differs from the build');
  fs.copyFileSync(zip, archive);
  const digest = createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
  fs.writeFileSync(archive + '.sha256', digest + '  ' + path.basename(archive) + '\n', 'utf-8');
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
