/** New versions of the program: the notice on every tab and the section on the settings page. */
import { useState } from 'preact/hooks';
import { ago, useReady } from './app.js';
import type { Host } from './host.js';
import { Button, Icon } from './parts.js';

const LATER_KEY = 'web-image-studio:update-later';
/** A page without storage remembers it for as long as it is open. */
let later = '';
try {
  later = localStorage.getItem(LATER_KEY) ?? '';
} catch {
  /* no storage here */
}

const RESTART: Record<Host['kind'], string> = {
  web: '已接入的 Claude、DeepSeek Harness 重启后生效。',
  dsh: '重启 DeepSeek Harness 后全部生效，其他已接入的客户端也要重启。',
  claude: '完全退出 Claude（右下角托盘图标 → 退出）再打开后生效，其他已接入的客户端也要重启。',
};

function useUpdate() {
  const { state, host, run } = useReady();
  const [starting, setStarting] = useState(false);
  async function start() {
    setStarting(true);
    // The page in the browser ends with the old service: the new one opens it again.
    await run('update', { reopen: host.kind === 'web' });
    setStarting(false);
  }
  return { update: state.update, version: state.version, host, run, starting, start };
}

export function UpdateNotice() {
  const { update, version, host, starting, start } = useUpdate();
  const [hidden, setHidden] = useState(later);
  if (!update) return null;
  const { step, done, failed, latest } = update;
  const about = done ? `done ${done}` : failed ? `failed ${failed}` : latest ?? '';
  if (!step && (!about || about === hidden)) return null;
  function hide() {
    later = about;
    setHidden(about);
    try {
      localStorage.setItem(LATER_KEY, about);
    } catch {
      /* see above */
    }
  }
  return (
    <div class="update" role="status" data-bad={!step && !done && !!failed || undefined}>
      {step ? <><span class="spinner" /><p>{step}…<small>更新完成前请不要生成图片，也不要关掉电脑。{host.kind === 'web' && '完成后会自动打开新页面。'}</small></p></>
        : done ? <><Icon name="check" /><p>已更新到 {done}<small>{RESTART[host.kind]}</small></p><Button icon="close" look="plain" label="知道了" onClick={hide} /></>
          : <>
              <Icon name={failed ? 'alert' : 'download'} />
              <p>{failed ? '更新没有完成' : `有新版本 ${latest}`}<small>{failed ?? `现在是 ${version}。登录、设置和图片都会保留。`}</small></p>
              <Button look="primary" disabled={starting} onClick={() => void start()}>{starting ? '正在开始…' : failed ? '再试一次' : '更新'}</Button>
              <Button look="plain" onClick={hide}>以后再说</Button>
            </>}
    </div>
  );
}

export function UpdateSection() {
  const { update, version, run, starting, start } = useUpdate();
  if (!update) return null;
  const { step, latest, failed, problem, checkedAt, checking } = update;
  return (
    <section>
      <header><h2>版本更新</h2><p class="note">使用工作室时会自动到 GitHub 查看有没有新版本。</p></header>
      <div class="row">
        <p class="version">当前版本 {version}<small data-bad={!step && !!(failed ?? problem) || undefined}>{
          step ? `${step}…` : failed ? `上次更新没有完成：${failed}` : latest ? `有新版本 ${latest}` : problem ? `没有查到新版本：${problem}` : checkedAt ? `已是最新版（${ago(checkedAt)}检查）` : '还没有检查过'
        }</small></p>
        <Button icon="again" disabled={checking || !!step} onClick={() => void run('check_update', {})}>{checking ? '正在检查…' : '检查更新'}</Button>
        {(latest || failed) && <Button look="primary" disabled={starting || !!step} onClick={() => void start()}>{step ? '正在更新…' : latest ? `更新到 ${latest}` : '再试一次'}</Button>}
      </div>
    </section>
  );
}
