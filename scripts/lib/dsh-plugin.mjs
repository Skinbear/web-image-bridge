/**
 * The sidebar plugin inside a profile of DeepSeek Harness. Its own "dsh plugin" command does the work.
 * What that command leaves undone is finished here, because it reports success all the same:
 *   - a plugin that is recorded but switched off is not switched on again by "add";
 *   - "remove" leaves the link in node_modules behind.
 */
import fs from 'node:fs';
import path from 'node:path';

export const PLUGIN_NAME = 'dsh-web-image-bridge';

const manifestOf = (profile) => path.join(profile, 'package.json');
const linkOf = (profile) => path.join(profile, 'node_modules', PLUGIN_NAME);
const realpath = (p) => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return null;
  }
};
function readManifest(profile) {
  const text = fs.readFileSync(manifestOf(profile), 'utf-8').replace(/^\uFEFF/, '');
  const manifest = JSON.parse(text);
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error(`${manifestOf(profile)} 的结构和预期不同，没有改动它`);
  return manifest;
}
function saveManifest(profile, manifest) {
  const tmp = `${manifestOf(profile)}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2) + '\n', { encoding: 'utf-8', mode: 0o600 });
  fs.renameSync(tmp, manifestOf(profile));
}

/** ready: it will be loaded, from this folder. broken: something of it is there, but it does not work. */
export function pluginState(profile, folder) {
  let manifest;
  try {
    manifest = readManifest(profile);
  } catch {
    return 'none';
  }
  const recorded = !!manifest.dependencies?.[PLUGIN_NAME];
  const active = !!manifest.dsh?.profile?.bundles?.includes?.(PLUGIN_NAME);
  const link = fs.lstatSync(linkOf(profile), { throwIfNoEntry: false });
  if (!recorded && !active && !link) return 'none';
  const here = realpath(folder);
  return recorded && active && here && realpath(linkOf(profile)) === here ? 'ready' : 'broken';
}

/** Only a link: never a folder with files in it. */
function removeLink(profile) {
  const link = linkOf(profile);
  if (fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(link);
}

/** The entries that "dsh plugin" writes, for a harness without that command. Everything else in the file stays. */
function record(profile, folder) {
  const manifest = readManifest(profile);
  const bundles = manifest.dsh?.profile?.bundles;
  if (!Array.isArray(bundles)) throw new Error(`${manifestOf(profile)} 的结构和预期不同，没有改动它`);
  removeLink(profile);
  fs.mkdirSync(path.join(profile, 'node_modules'), { recursive: true });
  fs.symlinkSync(folder, linkOf(profile), 'junction');
  manifest.dependencies = { ...manifest.dependencies, [PLUGIN_NAME]: `link:${folder.replaceAll('\\', '/')}` };
  if (!bundles.includes(PLUGIN_NAME)) bundles.push(PLUGIN_NAME);
  saveManifest(profile, manifest);
}

function forget(profile) {
  const manifest = readManifest(profile);
  const bundles = manifest.dsh?.profile?.bundles;
  const listed = Array.isArray(bundles) && bundles.includes(PLUGIN_NAME);
  if (manifest.dependencies?.[PLUGIN_NAME] || listed) {
    delete manifest.dependencies?.[PLUGIN_NAME];
    if (listed) manifest.dsh.profile.bundles = bundles.filter((b) => b !== PLUGIN_NAME);
    saveManifest(profile, manifest);
  }
  removeLink(profile);
}

/** `dsh(args)` runs the command and returns whether it worked; null when this harness has none. */
export function installPlugin(profile, folder, dsh) {
  if (pluginState(profile, folder) === 'ready') return;
  if (pluginState(profile, folder) === 'broken') removePlugin(profile, dsh);
  // The plugin is a folder on this computer. Without a connection only the look at the registry fails.
  if (dsh) void (dsh(['add', folder]) || dsh(['add', folder, '--offline']));
  if (pluginState(profile, folder) !== 'ready') record(profile, folder);
  if (pluginState(profile, folder) !== 'ready') throw new Error('装好后仍然没有启用');
}

export function removePlugin(profile, dsh) {
  if (dsh && readManifest(profile).dependencies?.[PLUGIN_NAME]) dsh(['remove', PLUGIN_NAME]);
  forget(profile);
}
