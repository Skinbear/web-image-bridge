/** Favourites and settings. */
import { useState } from 'preact/hooks';
import { FIRST_FOR_VIDEOS } from '../providers/types.js';
import type { Channel, ChannelChoice, ChannelView, Kind, SavedPrompt, SettingsPatch } from '../studio/types.js';
import { ago, CHANNELS, isUsable, KINDS, kindOf, NOUN, siteName, useReady } from './app.js';
import { Library } from './library.js';
import { Button, Choice, Empty, Status, Submit, Switch, useWorking } from './parts.js';
import { UpdateSection } from './update.js';

function Prompt({ prompt }: { prompt: SavedPrompt }) {
  const app = useReady();
  const [edit, setEdit] = useState<{ title: string; text: string } | null>(null);
  const [saving, track] = useWorking();
  const kind = kindOf(prompt);
  if (edit) {
    return (
      <li>
        <form onSubmit={(e) => {
          e.preventDefault();
          track(app.run('save_prompt', { id: prompt.id, ...edit, aspectRatio: prompt.aspectRatio }, '已保存').then((ok) => ok && setEdit(null)));
        }}>
          <input aria-label="标题" placeholder="标题（可以不填）" maxLength={60} value={edit.title} onInput={(e) => setEdit({ ...edit, title: e.currentTarget.value })} />
          <textarea aria-label="提示词" rows={6} maxLength={8000} value={edit.text} onInput={(e) => setEdit({ ...edit, text: e.currentTarget.value })} />
          <div class="row"><Submit busy={saving} disabled={!edit.text.trim()}>保存</Submit><Button onClick={() => setEdit(null)}>取消</Button></div>
        </form>
      </li>
    );
  }
  return (
    <li>
      {prompt.title && <h3>{prompt.title}</h3>}
      <small>{[NOUN[kind], prompt.aspectRatio, ago(prompt.createdAt)].filter(Boolean).join(' · ')}</small>
      <p>{prompt.text}</p>
      <div class="row">
        <Button look="primary" onClick={() => {
          app.setDraft(kind, { prompt: prompt.text, ...(prompt.aspectRatio ? { aspectRatio: prompt.aspectRatio } : {}) });
          app.go(kind);
        }}>使用</Button>
        <Button icon="copy" label="复制" onClick={() => app.copy(prompt.text)} />
        <Button icon="edit" label="编辑" onClick={() => setEdit({ title: prompt.title ?? '', text: prompt.text })} />
        <Button icon="trash" label="删除" onClick={() => void app.ask({ title: '删除这条提示词？', text: prompt.title ?? prompt.text.slice(0, 60), ok: '删除', danger: true, work: () => app.run('delete_prompts', { ids: [prompt.id] }, '已删除') })} />
      </div>
    </li>
  );
}

export function Favorites() {
  const app = useReady();
  const [kind, setKind] = useState<'images' | 'prompts'>('images');
  const { prompts } = app.state;
  return (
    <div class="page" data-fill={kind === 'images' || undefined}>
      <div class="bar"><Choice name="收藏" value={kind} options={[['images', '图片和视频'], ['prompts', `提示词 ${prompts.length || ''}`]]} onChange={setKind} /></div>
      {kind === 'images' ? <Library favorites />
        : prompts.length ? <ul class="prompts">{prompts.map((p) => <Prompt key={p.id} prompt={p} />)}</ul>
          : <Empty icon="star" title="还没有收藏的提示词"><p>在工作台写好提示词，点「收藏」就能保存在这里。</p><div class="row"><Button icon="image" onClick={() => app.go('image')}>去图片工作台</Button><Button icon="film" onClick={() => app.go('video')}>去视频工作台</Button></div></Empty>}
    </div>
  );
}

/** Who makes pictures and videos has a card in both groups: a switch in each, and the same login. */
/** Asked for by the site itself, before it makes a video. */
const FOR_VIDEOS: Partial<Record<Channel, string>> = { gemini: '按 Google 的说明，个人账号要有 Google AI 会员才能生成视频。' };

function ChannelCard({ channel, kind, enabled, onEnabled }: { channel: ChannelView; kind: Kind; enabled: boolean; onEnabled: (v: boolean) => void }) {
  const { run, login, state, ask } = useReady();
  const { id, busy } = channel;
  async function logout() {
    await ask({
      title: `退出 ${channel.label} 登录？`,
      text: `仅退出 ${channel.label} 专用浏览器里的账号。日常浏览器、其他渠道和已保存的文件不受影响。`,
      ok: '退出登录', danger: true,
      work: () => run('logout', { provider: id }),
    });
  }
  // The quota is remembered for pictures only.
  const cooldown = kind === 'image' && channel.cooldown;
  const other = state.settings.allowFallback && state.channels.some((c) => c.id !== id && c.on.image && !c.cooldown && c.login !== 'logged_out');
  const site = siteName(channel);
  const video = kind === 'video';
  const elsewhere = KINDS.find((k) => k !== kind && k in channel.on);
  const shared = elsewhere ? `登录和${CHANNELS[elsewhere]}共用，启用分开设置。` : '';
  return (
    <li class="channel" data-off={!enabled || undefined}>
      <div class="head">
        <strong>{channel.label}</strong><Status channel={channel} kind={kind} time />
        <label class="check"><input type="checkbox" role="switch" checked={enabled} disabled={!!state.settings.fixedBy[SWITCHES[kind]]} onChange={(e) => onEnabled(e.currentTarget.checked)} />启用</label>
      </div>
      <p class="note">{busy === 'login' ? '请在弹出的浏览器窗口里登录，完成后关掉那个窗口，这里会自动更新。'
        : !channel.needsConnection ? `使用你在 ${site} 的网页账号，不需要 API Key。${video ? FOR_VIDEOS[id] ?? '' : ''}${shared}`
          : video ? `登录 ${site} 后就能生成视频。${shared}` : `可选。登录 ${site} 后，图片多一个备用渠道。不登录不影响其他渠道。${shared}`}</p>
      {cooldown && <p class="note" data-warn>{cooldown}。{other && '这段时间会先用其他渠道。'}</p>}
      {channel.problem && <p class="note" data-bad>{channel.problem}</p>}
      <div class="row">
        <Button icon="login" look={channel.login === 'logged_in' ? undefined : 'primary'} busy={busy === 'login'} disabled={!!busy} onClick={() => login(id)}>{channel.login === 'logged_in' ? '重新登录' : channel.login === 'captcha_required' ? '完成验证' : '登录'}</Button>
        <Button icon="again" busy={busy === 'checking'} disabled={!!busy} onClick={() => run('check_login', { provider: id })}>{busy === 'checking' ? '正在检查…' : '检查状态'}</Button>
        {channel.login !== 'logged_out' && <Button icon="logout" label="退出登录" look="plain" busy={busy === 'logout'} disabled={!!busy} onClick={() => void logout()} />}
        {cooldown && <Button onClick={() => run('clear_cooldown', { provider: id }, '已解除，下次会先试这个渠道')}>额度已恢复</Button>}
      </div>
    </li>
  );
}

const SWITCHES = { image: 'enabled', video: 'enabledForVideo' } as const satisfies Record<Kind, keyof SettingsPatch>;
/** The channel for requests that name none. */
const DEFAULTS = { image: 'preferredProvider', video: 'preferredVideoProvider' } as const satisfies Record<Kind, keyof SettingsPatch>;

/** Only "save" writes the settings; leaving the page drops what was not saved. */
export function Settings({ onOpen }: { onOpen?: () => void }) {
  const app = useReady();
  const { channels, settings } = app.state;
  const [patch, setPatch] = useState<SettingsPatch>({});
  const [saving, setSaving] = useState(false);
  const change = (p: SettingsPatch) => setPatch((old) => ({ ...old, ...p }));
  const now = { ...settings, ...patch };
  const isOn = (c: ChannelView, kind: Kind) => patch[SWITCHES[kind]]?.[c.id] ?? !!c.on[kind];
  /** Those that pictures or videos can come from. */
  const usable = (kind: Kind) => channels.filter((c) => isUsable({ ...c, on: { [kind]: isOn(c, kind) } }, kind));
  const several = usable('image').length > 1;
  const savedFolder = settings.customOutputDir || settings.fixedBy.outputDir ? settings.outputDir : '';
  const folder = patch.outputDir === undefined ? savedFolder : patch.outputDir ?? '';
  const [typed, setTyped] = useState<string>();
  const seconds = typed ?? (settings.timeoutMs === null ? '' : String(Math.round(settings.timeoutMs / 1000)));
  const badTime = !!seconds && !(Number(seconds) >= 30 && Number(seconds) <= 900);
  const dirty = badTime || folder !== savedFolder || now.timeoutMs !== settings.timeoutMs
    || now.allowFallback !== settings.allowFallback || now.promptPolish !== settings.promptPolish
    || KINDS.some((kind) => now[DEFAULTS[kind]] !== settings[DEFAULTS[kind]] || channels.some((c) => isOn(c, kind) !== !!c.on[kind]));
  const fixed = (name: keyof typeof settings.fixedBy) => settings.fixedBy[name] && <small>由环境变量 {settings.fixedBy[name]} 决定。</small>;

  function discard() {
    setTyped(undefined);
    setPatch({});
  }

  async function save() {
    setSaving(true);
    if (await app.run('save_settings', patch, '设置已保存')) discard();
    setSaving(false);
  }

  return (
    <div class="page settings">
      <fieldset disabled={saving} aria-label="渠道">
        <header>
          <h2>渠道</h2>
          <p class="note">登录你自己的网页账号，再启用要用的渠道。没有启用的渠道，工作台、AI 对话和命令行都不会用。每个渠道使用自己的专用浏览器，登录互不影响，登录信息只保存在这台电脑上。</p>
        </header>
        {KINDS.map((kind) => <div class="channel-group" key={kind}>
          <h3 id={`wib-channels-${kind}`}>{CHANNELS[kind]}</h3>
          {fixed(SWITCHES[kind])}
          <ul class="channels" aria-labelledby={`wib-channels-${kind}`}>
            {channels.filter((c) => kind in c.on).map((c) => <ChannelCard key={c.id} channel={c} kind={kind} enabled={isOn(c, kind)}
              onEnabled={(v) => change({ [SWITCHES[kind]]: { ...patch[SWITCHES[kind]], [c.id]: v } })} />)}
          </ul>
        </div>)}
      </fieldset>
      <fieldset disabled={saving} aria-label="生成设置">
        <header><h2>生成设置</h2><p class="note">对工作室、AI 对话和命令行都有效。</p></header>
        {KINDS.map((kind) => {
          const name = DEFAULTS[kind];
          const chosen = now[name];
          // Services up to 0.11.0 know no default for videos.
          if (!chosen) return null;
          const on = usable(kind);
          const video = kind === 'video';
          const auto = (video && on.find((c) => c.id === FIRST_FOR_VIDEOS)) || on[0];
          return (
            <div class="field line" key={kind}>
              <label for={`wib-first-${kind}`}>{NOUN[kind]}默认渠道{fixed(name)}</label>
              <select id={`wib-first-${kind}`} disabled={!!settings.fixedBy[name]} value={on.some((c) => c.id === chosen) ? chosen : 'auto'} onChange={(e) => change({ [name]: e.currentTarget.value as ChannelChoice })}>
                <option value="auto">{!auto || settings.fixedBy[name] ? '自动' : video ? `自动（用 ${auto.label}）` : `自动（${auto.label} 优先）`}</option>
                {channels.filter((c) => kind in c.on).map((c) => <option key={c.id} value={c.id} disabled={!on.includes(c)}>{c.label}</option>)}
              </select>
            </div>
          );
        })}
        <Switch checked={now.allowFallback!} disabled={!several} onChange={(allowFallback) => change({ allowFallback })} note={several ? '图片：额度用完、未登录或要人机验证时，换其他渠道继续' : '启用两个生图渠道后可用'}>自动换渠道</Switch>
        <Switch checked={now.promptPolish!} disabled={!!settings.fixedBy.promptPolish} onChange={(promptPolish) => change({ promptPolish })} note={<>只对 AI 对话有效。工作台会原样发送你写的提示词。{fixed('promptPolish')}</>}>AI 对话润色提示词</Switch>
        <div class="field line">
          <label for="wib-time">图片最长等待时间<small data-bad={badTime || undefined}>每个渠道可等 30 到 900 秒。留空使用渠道默认值，内置配置为 240 秒。</small></label>
          <input id="wib-time" inputMode="numeric" value={seconds} placeholder="240" aria-invalid={badTime || undefined} onInput={(e) => {
            const v = e.currentTarget.value.replace(/\D/g, '').slice(0, 3);
            setTyped(v);
            if (!v) change({ timeoutMs: null });
            else if (Number(v) >= 30 && Number(v) <= 900) change({ timeoutMs: Number(v) * 1000 });
          }} />
        </div>
        <div class="field">
          <label for="wib-folder">保存位置{fixed('outputDir') || <small>留空时保存到：{settings.customOutputDir ? '「图片」里的 web-image-bridge 文件夹' : settings.outputDir}</small>}</label>
          <div class="row">
            <input id="wib-folder" class="wide" value={folder} maxLength={400} disabled={!!settings.fixedBy.outputDir} placeholder="例如 D:\图片\AI 生图" spellcheck={false} onInput={(e) => change({ outputDir: e.currentTarget.value.trim() ? e.currentTarget.value : null })} />
            <Button icon="folder" onClick={() => app.run('open', { target: 'folder' })}>打开当前文件夹</Button>
          </div>
        </div>
      </fieldset>
      <UpdateSection />
      <footer class="save">
        <Button look="primary" busy={saving} disabled={!dirty || badTime} onClick={save}>{saving ? '正在保存…' : '保存设置'}</Button>
        {dirty && <Button disabled={saving} onClick={discard}>放弃修改</Button>}
        <span class="gap" />
        {onOpen && <Button icon="image" onClick={onOpen}>打开工作室</Button>}
        {app.host.kind !== 'web' && <Button icon="open" onClick={() => app.run('open', { target: 'studio' })}>在浏览器里打开</Button>}
      </footer>
      {app.host.pageVersion && app.host.pageVersion !== app.state.version && (
        <p class="note" data-warn>这个页面是 {app.host.pageVersion} 版，电脑上的程序已是 {app.state.version} 版。在 Claude 的 Code 页新建会话，说「更新侧栏里的生图工作室」就能换成新版。</p>
      )}
      <p class="note">web-image-bridge {app.state.version} · 使用 {app.state.browser} · 素材库共 {app.state.imageCount} 个文件</p>
    </div>
  );
}

export function Offline({ icon = 'alert', title, steps }: { icon?: 'alert' | 'login'; title: string; steps: string[] }) {
  return (
    <div class="page">
      <Empty icon={icon} title={title}>
        <ol>{steps.map((s) => <li key={s}>{s}</li>)}</ol>
      </Empty>
    </div>
  );
}
