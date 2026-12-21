/**
 * Logger: writes ONLY to stderr and a local log file.
 * stdout is reserved for the MCP JSON-RPC stream — never write to it here.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';

export const APP_HOME = path.join(os.homedir(), '.web-image-bridge');
const LOG_DIR = path.join(APP_HOME, 'logs');

type Level = 'debug' | 'info' | 'warn' | 'error';
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const threshold: number = ORDER[(process.env.LOG_LEVEL as Level) || 'info'] ?? ORDER.info;

let stream: fs.WriteStream | null = null;
function getStream(): fs.WriteStream | null {
  if (stream) return stream;
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    const day = new Date().toISOString().slice(0, 10);
    stream = fs.createWriteStream(path.join(LOG_DIR, `${day}.log`), { flags: 'a', encoding: 'utf-8' });
  } catch {
    stream = null;
  }
  return stream;
}

function fmt(arg: unknown): string {
  if (arg instanceof Error) return arg.stack || arg.message;
  if (typeof arg === 'string') return arg;
  try {
    return JSON.stringify(arg);
  } catch {
    return String(arg);
  }
}

function write(level: Level, scope: string, args: unknown[]): void {
  if (ORDER[level] < threshold) return;
  const line = `${new Date().toISOString()} [${level.toUpperCase()}] [${scope}] ${args.map(fmt).join(' ')}`;
  process.stderr.write(line + '\n');
  getStream()?.write(line + '\n');
}

export interface Logger {
  debug(...a: unknown[]): void;
  info(...a: unknown[]): void;
  warn(...a: unknown[]): void;
  error(...a: unknown[]): void;
}

export function createLogger(scope: string): Logger {
  return {
    debug: (...a) => write('debug', scope, a),
    info: (...a) => write('info', scope, a),
    warn: (...a) => write('warn', scope, a),
    error: (...a) => write('error', scope, a),
  };
}

/** Redirect accidental console.log / console.info to stderr (MCP safety net). */
/**
 * MCP mode: stdout must carry JSON-RPC only. Redirects console.* AND any direct
 * process.stdout.write (from us or a dependency) to stderr, and returns the one stream that
 * still reaches fd 1 — hand it to the transport.
 */
export function guardStdout(): Writable {
  const toErr = (...a: unknown[]) => process.stderr.write(a.map(fmt).join(' ') + '\n');
  console.log = toErr;
  console.info = toErr;
  console.debug = toErr;
  const realWrite = process.stdout.write.bind(process.stdout) as (chunk: Uint8Array | string, cb?: (err?: Error | null) => void) => boolean;
  process.stdout.write = ((chunk: Uint8Array | string, ...rest: unknown[]) =>
    (process.stderr.write as (c: Uint8Array | string, ...r: unknown[]) => boolean)(chunk, ...rest)) as typeof process.stdout.write;
  return new Writable({
    write(chunk: Buffer, _encoding, callback) {
      realWrite(chunk, callback);
    },
  });
}
