/** Frame of the page: tabs, connection problems, dialogs. */
import { render } from 'preact';
import { AppContext, HostContext, isUsable, KINDS, useApp, useStudio, type App, type Tab } from './app.js';
import type { Host } from './host.js';
import { Picker, Library } from './library.js';
import { Favorites, Offline, Settings } from './pages.js';
import { channelStatus, Icon, QuestionDialog, Toasts, type IconName } from './parts.js';
import styles from './styles.css';
import generationStyles from './generation.css';
import { UpdateNotice } from './update.js';
import { Workbench } from './workbench.js';

declare const BRAND_ICON: string;

const TABS: readonly (readonly [Tab, string, IconName])[] = [
  ['library', '素材库', 'library'], ['image', '图片工作台', 'image'], ['video', '视频工作台', 'film'], ['favorites', '收藏', 'star'], ['settings', '设置', 'settings'],
];
const PAGES = { library: Library, image: () => <Workbench kind="image" />, video: () => <Workbench kind="video" />, favorites: Favorites, settings: Settings };

const Loading = ({ text }: { text: string }) => <div class="page"><div class="empty"><span class="spinner" /><strong>{text}</strong></div></div>;

function Trouble({ app }: { app: App }) {
  const { host, problem } = app;
  if (!problem) return <Loading text="正在启动工作室…" />;
  if (host.kind === 'claude' && problem.report.code === 'NOT_CONNECTED') {
    return <Offline icon="login" title="Claude 还没有连上生图工作室" steps={[
      '在电脑上打开 web-image-bridge 文件夹，双击 install.bat，选择「接入 AI 客户端」，接入 Claude 桌面版。',
      '完全退出 Claude（右下角托盘图标 → 退出），再重新打开。',
      '回到这个页面，会自动连上。',
    ]} />;
  }
  if (host.kind === 'web' && problem.report.code === 'HTTP_401') {
    return <Offline title="这个页面已经过期" steps={['请重新打开工作室：双击 install.bat，选择「打开生图工作室」；也可以从 Claude 或 DeepSeek Harness 的设置页打开。']} />;
  }
  return <Offline title={problem.report.reason} steps={problem.report.recovery} />;
}

function Studio({ host }: { host: Host }) {
  const app = useStudio(host);
  const { state, tab, go } = app;
  const channels = state?.channels.filter((c) => KINDS.some((kind) => isUsable(c, kind))) ?? [];
  const statuses = channels.map((c) => ({ label: c.label, ...channelStatus(c, c.on.image ? 'image' : 'video') }));
  const ready = statuses.filter((s) => s.tone === 'ok').length;
  const Page = PAGES[tab];
  return (
    <HostContext.Provider value={host}><AppContext.Provider value={app}>
      <div class="app">
        <header class="top">
          <div class="brand"><img src={BRAND_ICON} width={36} height={36} alt="" draggable={false} />生图工作室</div>
          <nav aria-label="页面">
            {TABS.map(([t, label, icon]) => <button type="button" key={t} aria-label={label} aria-current={t === tab ? 'page' : undefined} onClick={() => go(t)}><Icon name={icon} />{label}</button>)}
          </nav>
          {state && (
            <button type="button" class="channels-now" title={statuses.map((s) => `${s.label} · ${s.text}`).join('\n') || '渠道状态'} onClick={() => go('settings')}>
              <span class="status" data-tone={!statuses.length ? 'idle' : ready === statuses.length ? 'ok' : 'warn'} data-busy={channels.some((c) => c.busy) || undefined}>
                {statuses.length ? `可用渠道 ${ready} / ${statuses.length}` : '管理渠道'}
              </span>
              <Icon name="right" size={14} />
            </button>
          )}
        </header>
        {state && app.problem && <p class="offline" role="status">{app.problem.report.reason} 正在重试…</p>}
        {state && <UpdateNotice />}
        <main>{state ? <Page /> : <Trouble app={app} />}</main>
        <Overlays />
      </div>
    </AppContext.Provider></HostContext.Provider>
  );
}

function SettingsOnly({ host, onOpen }: { host: Host; onOpen?: () => void }) {
  const app = useStudio(host);
  return (
    <HostContext.Provider value={host}><AppContext.Provider value={app}>
      <div class="app plain">
        {app.state ? <Settings onOpen={onOpen} /> : <Trouble app={app} />}
        <Overlays />
      </div>
    </AppContext.Provider></HostContext.Provider>
  );
}

function Overlays() {
  const { picking, state } = useApp();
  return <>{picking && state && <Picker kind={picking} />}<QuestionDialog /><Toasts /></>;
}

/** Inside a shadow root: neither the page around it nor this one can change the other's look. */
function show(el: HTMLElement, content: preact.ComponentChild): () => void {
  const root = el.shadowRoot ?? el.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = styles + generationStyles;
  const box = document.createElement('div');
  box.className = 'root';
  root.replaceChildren(style, box);
  render(content, box);
  return () => {
    render(null, box);
    root.replaceChildren();
  };
}

export const showStudio = (el: HTMLElement, host: Host) => show(el, <Studio host={host} />);
export const showSettings = (el: HTMLElement, host: Host, onOpen?: () => void) => show(el, <SettingsOnly host={host} onOpen={onOpen} />);
export const showLoading = (el: HTMLElement, text: string) => show(el, <div class="app"><main><Loading text={text} /></main></div>);
export const showMessage = (el: HTMLElement, title: string, steps: string[]) => show(el, <div class="app"><main><Offline title={title} steps={steps} /></main></div>);
