/** Single-file MCP App, served over stdio. No HTTP token or local port enters the iframe. */
import { App } from '@modelcontextprotocol/ext-apps';
import { failure, OpError } from './host.js';
import { showLoading, showMessage, showStudio } from './shell.js';
import { toolHost, type StudioTool } from './tool-host.js';
import type { JobError } from '../studio/types.js';

declare const PAGE_VERSION: string;
declare const CHATGPT_MIN_VERSION: string;
const root = document.getElementById('web-image-studio')!;
const app = new App({ name: 'web-image-bridge-studio', version: PAGE_VERSION }, {}, { autoResize: false });
let dispose = showLoading(root, '正在连接生图工作室…');
let closed = false;

// A state poll occupies one slot for up to 25 s. Antigravity allows four calls per view.
const waiting: (() => void)[] = [];
let active = 0;
const tool: StudioTool = async <T,>(name: string, input: Record<string, unknown>) => {
  if (active >= 4) await new Promise<void>((resolve) => waiting.push(resolve));
  else active++;
  try {
    if (closed) throw failure('OFFLINE', '页面已关闭');
    const reply = await app.callServerTool({
      name: name === 'query_web_image_studio' ? 'studio_read' : 'studio_write', arguments: input,
    });
    const text = reply.content.find(c => c.type === 'text')?.text;
    if (reply.isError) {
      const report = reply.structuredContent?.error as JobError | undefined;
      if (report?.reason) throw new OpError(report);
      throw failure('NOT_ALLOWED', text ?? '客户端没有允许这次操作。');
    }
    return JSON.parse(text ?? 'null') as T;
  } catch (error) {
    if (error instanceof OpError) throw error;
    throw failure('OFFLINE', '客户端没有返回工作室数据。', ['请检查侧栏插件是否启用，再重新打开工作室。']);
  } finally {
    const next = waiting.shift();
    if (next) next();
    else active--;
  }
};

function theme() {
  const context = app.getHostContext();
  document.documentElement.style.colorScheme = context?.theme ?? 'light dark';
}
app.onhostcontextchanged = theme;
app.onteardown = async () => {
  closed = true;
  dispose();
  return {};
};
app.ontoolresult = () => {}; // Opening a tab never starts a job.
app.ontoolinput = () => {};
void app.connect().then(() => {
  if (closed) return;
  theme();
  const host = app.getHostVersion();
  if (host && /chatgpt|codex/i.test(host.name) && /^\d{2}\.\d{3,4}\./.test(host.version) &&
      host.version.localeCompare(CHATGPT_MIN_VERSION, 'en', { numeric: true }) < 0) {
    dispose = showMessage(root, '请更新 ChatGPT 桌面版', ['当前版本无法显示工作室侧栏。']);
    return;
  }
  dispose = showStudio(root, toolHost(tool, 'sidebar'));
}).catch(() => {
  if (!closed) dispose = showMessage(root, '无法连接工作室', ['请从桌面客户端的插件栏重新打开生图工作室。']);
});
