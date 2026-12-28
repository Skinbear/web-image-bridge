/** Verify the source and the optional precompiled release. Works before npm ci. */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const stamp = path.join('scripts', 'release.sha256');
const bundleStamp = path.join('dist', 'prebuilt.sha256');
const stat = (file) => fs.lstatSync(file, { throwIfNoEntry: false });
const git = (root, ...args) => execFileSync('git', args, {
  cwd: root, encoding: 'utf-8', windowsHide: true, timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'],
});

function fingerprint(root, files, skip = stamp) {
  const hash = createHash('sha256');
  const excluded = path.join(root, skip);
  for (const name of files.map((s) => s.replaceAll(path.sep, path.posix.sep)).sort()) {
    const file = path.join(root, name);
    if (file === excluded) continue;
    hash.update(name).update('\0').update(createHash('sha256').update(fs.readFileSync(file)).digest());
  }
  return hash.digest('hex');
}

/** Release step. Include tracked source files only, never output or personal files. */
export function stampRelease(root) {
  const files = git(root, 'ls-files', '-z').split('\0').filter(Boolean);
  fs.writeFileSync(path.join(root, stamp), fingerprint(root, files) + '\n', 'utf-8');
}

/** Only a freshly extracted release may skip the compiler. Repairs and updates rebuild locally. */
export function stampBundle(root) {
  const digest = treeFingerprint(root, bundleStamp);
  if (!digest) throw new Error('Incomplete release directory');
  fs.writeFileSync(path.join(root, bundleStamp), digest + '\n', 'utf-8');
}

export function hasPrebuiltBundle(root) {
  try {
    const manifest = path.join(root, bundleStamp);
    if (!stat(manifest)?.isFile() || stat(path.join(root, '.git')) || stat(path.join(root, 'node_modules'))) return false;
    return treeFingerprint(root, bundleStamp) === fs.readFileSync(manifest, 'utf-8').trim();
  } catch {
    return false;
  }
}

function cleanClone(root) {
  const run = (...args) => git(root, ...args).trim();
  return /^https:\/\/github\.com\/Skinbear\/web-image-bridge(?:\.git)?$/i.test(run('remote', 'get-url', 'origin')) &&
    run('branch', '--show-current') === 'main' &&
    run('for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/stash') === 'refs/heads/main' &&
    run('worktree', 'list', '--porcelain').split('\n').filter((s) => s.startsWith('worktree ')).length === 1 &&
    !run('rev-list', '--max-count=1', 'HEAD', '--not', 'origin/main') &&
    !run('status', '--porcelain', '--untracked-files=all', '--ignored');
}

/** Also count ignored files and empty directories. Never traverse a junction or a Git worktree link. */
export function sourceToRecycle(root, home) {
  const resolved = fs.realpathSync(root);
  const relative = path.relative(resolved, fs.realpathSync(home));
  if (!relative || (!path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..') ||
      resolved === path.parse(resolved).root || !stat(root)?.isDirectory()) return false;
  const manifest = path.join(root, stamp);
  if (!stat(manifest)?.isFile() || !stat(path.join(root, 'install.bat'))?.isFile() ||
      !stat(path.join(root, 'scripts', 'setup.mjs'))?.isFile() || !stat(path.join(root, 'package.json'))?.isFile()) return false;
  if (JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf-8').replace(/^\uFEFF/, '')).name !== 'web-image-bridge') return false;
  const expected = fs.readFileSync(manifest, 'utf-8').trim();
  if (!/^[a-f0-9]{64}$/.test(expected)) return false;
  const repo = stat(path.join(root, '.git'));
  if (repo && (!repo.isDirectory() || !cleanClone(root))) return false;
  return treeFingerprint(root, stamp) === expected;
}

function treeFingerprint(root, skip) {
  const files = [];
  function visit(dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    if (!entries.length) return false;
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (dir === root && entry.name === '.git') continue;
      if (entry.isDirectory()) {
        if (!visit(full)) return false;
      } else if (entry.isFile() && fs.statSync(full).size < 16 * 1024 * 1024) {
        files.push(path.relative(root, full));
      } else return false;
    }
    return true;
  }
  return visit(root) ? fingerprint(root, files, skip) : null;
}
