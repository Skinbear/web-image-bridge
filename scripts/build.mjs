#!/usr/bin/env node
/**
 * node scripts/build.mjs [--outDir <folder>]
 *
 * tsc for the programs, esbuild for the studio page:
 *   <out>/ui/studio.js     the page as a module (browser page, DeepSeek Harness plugin)
 *   <out>/ui/index.html    the browser page
 *   <out>/ui/claude.html   the same page as one file, for a Claude artifact
 *   <out>/ui/sidebar.html  the self-contained MCP App for desktop sidebars
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';
import { CHATGPT_MIN_VERSION } from './lib/sidebars.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { outDir, portable } = parseArgs({ options: { outDir: { type: 'string', default: 'dist' }, portable: { type: 'boolean' } } }).values;
const out = path.resolve(root, outDir);
const ui = path.join(root, 'src', 'ui');

const tsc = path.join(path.dirname(createRequire(import.meta.url).resolve('typescript/package.json')), 'bin', 'tsc');
const { status } = spawnSync(process.execPath, [tsc, '-p', path.join(root, 'tsconfig.json'), '--outDir', out, ...(portable ? ['--sourceMap', 'false'] : [])], { stdio: 'inherit' });
if (status !== 0) process.exit(status ?? 1);

const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf-8'));
// The browser tab and both embedded pages use the same mark without an extra HTTP route.
const brand = 'data:image/webp;base64,' + fs.readFileSync(path.join(ui, 'brand.webp')).toString('base64');
const bundle = async (entry, format) => {
  const { outputFiles } = await build({
    entryPoints: [path.join(ui, entry)], tsconfig: path.join(ui, 'tsconfig.json'), format,
    bundle: true, minify: true, write: false, target: 'es2022', charset: 'utf8', legalComments: 'none', loader: { '.css': 'text' },
    define: { PAGE_VERSION: JSON.stringify(version), BRAND_ICON: JSON.stringify(brand), CHATGPT_MIN_VERSION: JSON.stringify(CHATGPT_MIN_VERSION) },
  });
  return outputFiles[0].text;
};
const [studio, claude, sidebar] = await Promise.all([bundle('main.tsx', 'esm'), bundle('claude.tsx', 'iife'), bundle('sidebar.tsx', 'iife')]);
const page = (name) => fs.readFileSync(path.join(ui, name), 'utf-8');
fs.mkdirSync(path.join(out, 'ui'), { recursive: true });
fs.writeFileSync(path.join(out, 'ui', 'studio.js'), studio, 'utf-8');
const browserPage = page('index.html').replace('href="brand.webp"', `href="${brand}"`);
fs.writeFileSync(path.join(out, 'ui', 'index.html'), browserPage, 'utf-8');
// A replacement function: "$&" and the like in the program must stay as they are.
const inline = (js) => () => `<script>${js.replaceAll('</script', '<\\/script')}</script>`;
fs.writeFileSync(path.join(out, 'ui', 'claude.html'), page('claude.html').replace('<script src="claude.js"></script>', inline(claude)), 'utf-8');
fs.writeFileSync(path.join(out, 'ui', 'sidebar.html'), browserPage.replace('<script type="module" src="/ui/studio.js"></script>', inline(sidebar)), 'utf-8');

// DeepSeek Harness runs plugins inside its own program: studio/client.js starts the service with this Node.
if (!portable) fs.writeFileSync(path.join(out, 'node-path.txt'), process.execPath, 'utf-8');
