/** Claude: the page may call the tools of the local MCP server, nothing else. */
import { toolHost } from './tool-host.js';
import { failure, OpError, type Host } from './host.js';

const SERVER = 'host:web-image-bridge';
interface Mcp {
  callTool(server: string, tool: string, input: unknown, options: { cache: false }): Promise<{ payload: unknown; content?: { type: string; text?: string }[] }>;
}
/** Written in by scripts/build.mjs. */
declare const PAGE_VERSION: string;
declare global {
  interface Window {
    claude?: { use(name: 'mcp'): Promise<Mcp | null> };
  }
}

function explain(e: unknown): OpError {
  if (e instanceof OpError) return e;
  const { code = '', message = String(e) } = (e ?? {}) as { code?: string; message?: string };
  switch (code) {
    case 'server_not_connected':
    case 'server_unavailable':
      return failure('NOT_CONNECTED', 'Claude 还没有连上本机的 web-image-bridge。', []);
    case 'capability_disabled':
      return failure('NOT_CONNECTED', 'Claude 在这里不让页面使用本机的生图工具。', ['从 Claude 左侧栏打开「生图工作室」。']);
    case 'cancelled':
    case 'approval_required':
      return new OpError({ code: 'NOT_ALLOWED', reason: '这一步需要你在 Claude 弹出的窗口里点「允许」。', recovery: ['勾选「不再询问」后，以后就不会再弹出。'] }, true);
    case 'rate_limited':
      return new OpError({ code: 'BUSY', reason: '操作太频繁，Claude 要求稍等一会儿。', recovery: ['大约一分钟后再试。'] }, true);
    case 'tool_error': {
      // "[CODE] reason\nrecovery…" from errors.ts
      const m = /\[(\w+)\] ([^\n]+)\n?([\s\S]*)/.exec(message);
      if (m) return failure(m[1], m[2], m[3].split('\n').map((l) => l.replace(/^[\s\-•\d.]+/, '').trim()).filter((l) => l && !/^恢复方法/.test(l)));
    }
  }
  return failure(code || 'CLAUDE', message);
}

/** null: this page is not running inside the Claude desktop app. */
export async function claudeHost(): Promise<Host | null> {
  const mcp = await window.claude?.use('mcp').catch(() => null);
  if (!mcp) return null;

  async function tool<T>(name: string, input: unknown): Promise<T> {
    try {
      const { payload, content } = await mcp!.callTool(SERVER, name, input, { cache: false });
      const value = payload ?? content?.find((c) => c.type === 'text')?.text;
      return (typeof value === 'string' ? JSON.parse(value) : value) as T;
    } catch (e) {
      throw explain(e);
    }
  }
  return toolHost(tool, 'claude', PAGE_VERSION);
}
