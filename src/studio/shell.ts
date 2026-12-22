/** The few things a page cannot do by itself: recycle bin, file manager, default browser. */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLogger } from '../utils/logger.js';

const log = createLogger('shell');
const WIN = process.platform === 'win32';
const MAC = process.platform === 'darwin';

function run(command: string, args: string[], env: Record<string, string> = {}): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'ignore', windowsHide: true, env: { ...process.env, ...env } });
    child.once('error', reject);
    child.once('exit', resolve);
  });
}

/** Start a program and leave it alone. */
function launch(command: string, args: string[], verbatim = false): void {
  const child = spawn(command, args, { stdio: 'ignore', detached: true, windowsVerbatimArguments: verbatim });
  child.once('error', (e) => log.warn(`could not start ${command}`, e));
  child.unref();
}

/** Callers check which files are gone: a file in use stays where it is. */
export async function moveToTrash(files: readonly string[]): Promise<void> {
  if (WIN) {
    // Paths travel in an environment variable (limited size), never inside the script.
    for (let i = 0; i < files.length; i += 40) {
      await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        "Add-Type -AssemblyName Microsoft.VisualBasic; foreach ($f in $env:WIB_TRASH -split '\\|') { " +
        "try { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($f, 'OnlyErrorDialogs', 'SendToRecycleBin') } catch { } }"],
      { WIB_TRASH: files.slice(i, i + 40).join('|') });
    }
    return;
  }
  for (const file of files) {
    if (MAC) {
      const { name, ext } = path.parse(file);
      fs.renameSync(file, path.join(os.homedir(), '.Trash', `${name}-${randomBytes(3).toString('hex')}${ext}`));
    } else await run('gio', ['trash', file]);
  }
}

export function revealFile(file: string): void {
  // Explorer parses its own command line: quotes belong around the path only.
  if (WIN) launch('explorer.exe', [`/select,"${file}"`], true);
  else if (MAC) launch('open', ['-R', file]);
  else launch('xdg-open', [path.dirname(file)]);
}

export function openFolder(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  launch(WIN ? 'explorer.exe' : MAC ? 'open' : 'xdg-open', [dir]);
}

/** With the program that the user has chosen for this kind of file. */
export function openFile(file: string): void {
  launch(WIN ? 'explorer.exe' : MAC ? 'open' : 'xdg-open', WIN ? [`"${file}"`] : [file], WIN);
}

export function openUrl(url: string): void {
  if (WIN) launch('rundll32.exe', ['url.dll,FileProtocolHandler', url]);
  else launch(MAC ? 'open' : 'xdg-open', [url]);
}
