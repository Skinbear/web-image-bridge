/**
 * Claude Desktop and DeepSeek Harness as programs: where they are, whether they run, restart them.
 * Windows only; elsewhere, or when PowerShell cannot be started, nothing is found and nothing is closed.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const WIN = process.platform === 'win32';

/** Paths and names travel in environment variables, never inside the script. */
export function powershell(script, env = {}) {
  if (!WIN) return { ok: false, out: '' };
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false; ${script}`], {
    encoding: 'utf-8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env },
  });
  return { ok: r.status === 0, out: (r.stdout ?? '').trim() };
}

/** The command line of Claude Code is a claude.exe, too: only the desktop app counts. */
const CLAUDE_APP = String.raw`\\WindowsApps\\Claude_|\\AnthropicClaude\\`;
/** `folder`: where DeepSeek Harness is installed. Only processes from there count. */
const processes = (app, folder) => app === 'claude'
  ? { WIB_APP: 'claude', WIB_APP_PATH: CLAUDE_APP }
  : { WIB_APP: 'DeepSeek Harness', WIB_APP_PATH: `^${folder.replace(/[^\w\s]/g, '\\$&')}` };
const FIND = 'Get-Process -Name $env:WIB_APP -ErrorAction SilentlyContinue | Where-Object { $_.Path -match $env:WIB_APP_PATH }';

/** 'inside': this process was started from a window of the program, and would end with it. */
export function appState(app, folder) {
  return powershell(
    `if (-not (${FIND})) { 'stopped'; exit }; $all = @{}; Get-CimInstance Win32_Process | ForEach-Object { $all[[int]$_.ProcessId] = $_ }; ` +
    '$id = [int]$env:WIB_PID; for ($i = 0; $i -lt 40 -and $all[$id]; $i++) { ' +
    "if ($all[$id].Name -eq ($env:WIB_APP + '.exe') -and $all[$id].ExecutablePath -match $env:WIB_APP_PATH) { 'inside'; exit }; $id = [int]$all[$id].ParentProcessId }; 'running'",
    { ...processes(app, folder), WIB_PID: String(process.pid) },
  ).out || null;
}

/** Asks the windows to close first. What stays (in the tray) is ended. The user has agreed to this. */
export function closeApp(app, folder) {
  return powershell(
    `$all = @(${FIND}); $all | ForEach-Object { [void]$_.CloseMainWindow() }; ` +
    'for ($i = 0; $i -lt 16 -and @($all | Where-Object { -not $_.HasExited }).Count; $i++) { Start-Sleep -Milliseconds 500 }; ' +
    `${FIND} | Stop-Process -Force; Start-Sleep -Milliseconds 800; if (-not (${FIND})) { 'closed' }`,
    processes(app, folder),
  ).out.endsWith('closed');
}

export function launch(program, args = []) {
  const child = spawn(program, args, { detached: true, stdio: 'ignore' });
  child.once('error', () => undefined);
  child.unref();
}
export const openLink = (url) => launch('rundll32.exe', ['url.dll,FileProtocolHandler', url]);

/** Ends what this installation still has running in the background, also where a client started it. */
export const stopOwn = (dist) => powershell(
  "Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $env:WIB_PID -and ('node.exe', 'DeepSeek Harness.exe') -contains $_.Name -and $_.CommandLine } | ForEach-Object { " +
  "$line = $_.CommandLine.Replace('/', '\\'); foreach ($entry in 'mcp-server.js', 'sidebar-server.js', 'cli.js', 'studio\\server.js', 'browser\\keeper.js') { " +
  "if ($line.IndexOf($env:WIB_DIST + '\\' + $entry, [StringComparison]::OrdinalIgnoreCase) -ge 0) { Stop-Process -Id $_.ProcessId -Force; break } } }",
  { WIB_PID: String(process.pid), WIB_DIST: dist },
);

/** Its installer leaves "dsh" off the PATH, so the program is looked up where Windows has it registered. */
export function findHarness() {
  const found = powershell(
    "$ErrorActionPreference = 'SilentlyContinue'; " +
    "$c = (Get-ItemProperty 'HKCU:\\Software\\Classes\\dsh\\shell\\open\\command').'(default)'; if ($c) { Split-Path $c.Split([char]34)[1] }; " +
    "'HKCU:\\Software', 'HKLM:\\Software', 'HKLM:\\Software\\WOW6432Node' | ForEach-Object { Get-ItemProperty ($_ + '\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*') } | " +
    "Where-Object { $_.DisplayName -like 'DeepSeek Harness*' } | ForEach-Object { if ($_.InstallLocation) { $_.InstallLocation } else { Split-Path $_.DisplayIcon.Split(',')[0].Trim([char]34) } }",
  ).out.split(/\r?\n/);
  const local = process.env.LOCALAPPDATA;
  const dirs = [...found, ...(local ? [path.join(local, 'Programs', 'DeepSeek Harness'), path.join(local, 'Programs', 'DeepSeekHarness')] : [])];
  for (const dir of dirs.map((d) => d.trim()).filter(Boolean)) {
    const cli = path.join(dir, 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd');
    const exe = path.join(dir, 'DeepSeek Harness.exe');
    if (fs.existsSync(cli) || fs.existsSync(exe)) return { cli: fs.existsSync(cli) ? cli : null, exe };
  }
  return null;
}
