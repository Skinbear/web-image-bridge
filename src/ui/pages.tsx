/** Favourites and settings. */
import { useState } from 'preact/hooks';
import { FIRST_FOR_VIDEOS, FLOW_PAUSE_MINUTES, hasModelPicker, VIDEO_LIMITS } from '../providers/types.js';
import type { ChannelChoice, ChannelView, Kind, SavedPrompt, SettingsPatch } from '../studio/types.js';
import { ago, CHANNELS, creditsNote, isUsable, KINDS, kindOf, NOUN, useReady } from './app.js';
import { ModelSelect } from './models.js';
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

/** One login per channel. A switch is shown only for a kind the channel makes. */
function ChannelRow({ channel, patch, change }: {
  channel: ChannelView; patch: SettingsPatch; change: (p: SettingsPatch) => void;
}) {
  const { run, login, state, ask } = useReady();
  const { id, busy, label, cooldown, videoCooldown, pausedAt, resumesAt } = channel;
  const { settings } = state;
  const credits = VIDEO_LIMITS[id]?.credits && !channel.needsConnection ? state.flow : undefined;
  const kinds = KINDS.filter((k) => k in channel.on);
  const enabled = (kind: Kind) => patch[SWITCHES[kind]]?.[id] ?? !!channel.on[kind];
  const on = kinds.some(enabled);
  const choice = patch.imageModels?.[id];
  const model = choice === undefined ? settings.imageModels?.[id] : choice ?? undefined;
  async function logout() {
    await ask({
      title: `退出 ${channel.label} 登录？`,
      text: `仅退出 ${channel.label} 专用浏览器里的账号。日常浏览器、其他渠道和已保存的文件不受影响。`,
      ok: '退出登录', danger: true,
      work: () => run('logout', { provider: id }),
    });
  }
  return (
    <li class="channel" data-off={!on || undefined} aria-label={label}>
      <div class="identity" title={channel.checkedAt ? `上次检查 · ${ago(channel.checkedAt)}` : undefined}>
        <span class="monogram" aria-hidden="true" data-site={id}>{label[0]}</span>
        <div>
          <strong>{label}</strong>
          <Status channel={channel} kind={channel.on.image ? 'image' : 'video'} />
        </div>
      </div>
      <div class="channel-switches">
        {kinds.map((kind) => {
          const name = SWITCHES[kind];
          return <label key={kind} class="check">
            <input type="checkbox" role="switch" aria-label={`${label} ${CHANNELS[kind]}`} checked={enabled(kind)}
              disabled={!!settings.fixedBy[name]} onChange={(e) => change({ [name]: { ...patch[name], [id]: e.currentTarget.checked } })} />
            {NOUN[kind]}
          </label>;
        })}
      </div>
      {settings.imageModels && hasModelPicker(id) && 'image' in channel.on && (
        <div class="channel-model">
          <label for={`wib-model-${id}`}>生图模型</label>
          <ModelSelect provider={id} settings mode={model} onChange={(value) => change({ imageModels: { ...patch.imageModels, [id]: value || null } })} />
        </div>
      )}
      <div class="channel-actions">
        <Button icon="login" look={channel.login === 'logged_in' ? undefined : 'primary'} busy={busy === 'login'} disabled={!!busy} onClick={() => login(id)}>{channel.login === 'logged_in' ? '重新登录' : channel.login === 'captcha_required' ? '完成验证' : '登录'}</Button>
        <Button icon="again" look="plain" label="检查状态" busy={busy === 'checking'} disabled={!!busy} onClick={() => run('check_login', { provider: id })}><span>检查</span></Button>
        {channel.login !== 'logged_out' && <Button icon="logout" label="退出登录" look="plain" busy={busy === 'logout'} disabled={!!busy} onClick={() => void logout()} />}
      </div>
      {busy === 'login' && <p class="note" role="status">请在弹出的浏览器窗口里登录，完成后关闭窗口。</p>}
      {credits && <p class="note channel-credits" title={creditsNote(credits)}>
        图片不用积分 · {credits.most ? `视频每段上限 ${credits.most} 积分` : '视频积分支出已关闭'}
        {credits.left !== undefined && ` · 上次余额 ${credits.left} 积分`}
      </p>}
      {pausedAt && <div class="row">
        <p class="note" data-warn role="status">Flow 报告了异常活动，图片和视频已暂停提交{resumesAt ? `，${FLOW_PAUSE_MINUTES} 分钟内自动恢复，不用操作。` : '。请先手动打开 Flow，确认网页已恢复正常。'}</p>
        {!resumesAt && <Button disabled={!!busy} onClick={() => void ask({
          title: '恢复 Flow 提交？',
          text: '请确认你已手动检查过 Flow 网页。恢复后可以提交新的图片和视频任务，之前停止的任务不会重发。',
          ok: '确认恢复',
          work: () => run('resume_flow', { pausedAt }, '已恢复 Flow 提交，旧任务不会重发'),
        })}>恢复提交</Button>}
      </div>}
      {(cooldown || videoCooldown) && <div class="row">
        {cooldown && <p class="note" data-warn>图片 · {cooldown}</p>}
        {videoCooldown && <p class="note" data-warn>视频 · {videoCooldown}</p>}
        <Button onClick={() => run('clear_cooldown', { provider: id }, pausedAt ? '已清除额度记录，提交仍暂停' : '已解除，下次会先试这个渠道')}>额度已恢复</Button></div>}
      {channel.problem && <p class="note" role="status" data-bad>{channel.problem}</p>}
    </li>
  );
}

const SWITCHES = { image: 'enabled', video: 'enabledForVideo' } as const satisfies Record<Kind, keyof SettingsPatch>;
/** The channel for requests that name none. */
const DEFAULTS = { image: 'preferredProvider', video: 'preferredVideoProvider' } as const satisfies Record<Kind, keyof SettingsPatch>;

/** Only "save" writes the settings; leaving the page drops what was not saved. */
export function Settings({ onOpen }: { onOpen?: () => void }) {
  const app = useReady();
  const { channels, settings, flow } = app.state;
  const [patch, setPatch] = useState<SettingsPatch>({});
  const [saving, setSaving] = useState(false);
  const change = (p: SettingsPatch) => setPatch((old) => ({ ...old, ...p }));
  const now = { ...settings, ...patch };
  const isOn = (c: ChannelView, kind: Kind) => patch[SWITCHES[kind]]?.[c.id] ?? !!c.on[kind];
  /** Those that pictures or videos can come from. */
  const usable = (kind: Kind) => channels.filter((c) => isUsable({ ...c, on: { [kind]: isOn(c, kind) } }, kind));
  const several = usable('image').length > 1;
  const [filter, setFilter] = useState<'all' | Kind>('all');
  const many = channels.length > 4;
  const shown = !many || filter === 'all' ? channels : channels.filter((c) => filter in c.on);
  const savedFolder = settings.customOutputDir || settings.fixedBy.outputDir ? settings.outputDir : '';
  const folder = patch.outputDir === undefined ? savedFolder : patch.outputDir ?? '';
  const [typed, setTyped] = useState<string>();
  const seconds = typed ?? (settings.timeoutMs === null ? '' : String(Math.round(settings.timeoutMs / 1000)));
  const badTime = !!seconds && !(Number(seconds) >= 30 && Number(seconds) <= 900);
  const dirty = badTime || folder !== savedFolder || now.timeoutMs !== settings.timeoutMs
    || now.allowFallback !== settings.allowFallback || now.promptPolish !== settings.promptPolish
    || channels.some(({ id }) => patch.imageModels?.[id] !== undefined && patch.imageModels[id] !== (settings.imageModels?.[id] ?? null))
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
      <fieldset disabled={saving} aria-label="渠道" class="channel-panel">
        <header class="row">
          <h2>渠道管理</h2>
          <span class="gap" />
          {many && <Choice name="筛选渠道" value={filter} options={[['all', '全部'], ['image', '图片'], ['video', '视频']]} onChange={setFilter} />}
          <details class="channel-help">
            <summary>渠道说明</summary>
            <p class="note">账号只保存在本机。各渠道独立登录，同一渠道的图片和视频共用账号，开关分别生效。停用后工作室、AI 对话和命令行都会跳过该渠道。</p>
            {settings.imageModels && <p class="note">刷新生图模型可读取当前账号的选项。「跟随网页」沿用站点设置。工作台可以单独改选。</p>}
            {flow && channels.some((c) => VIDEO_LIMITS[c.id]?.credits && !c.needsConnection) &&
              <p class="note">Google Flow · {creditsNote(flow)}视频保存在 {flow.folder}。</p>}
            {channels.some((c) => c.id === 'gemini' && 'video' in c.on) && <p class="note">Gemini 视频需要账号具备相应的生成权限。</p>}
          </details>
        </header>
        {KINDS.map((kind) => settings.fixedBy[SWITCHES[kind]] && <small key={kind}>{CHANNELS[kind]}开关由环境变量 {settings.fixedBy[SWITCHES[kind]]} 决定。</small>)}
        <div class="channel-table">
          <div class="channel-head" aria-hidden="true"><span>渠道 / 状态</span><span>启用功能</span><span>{settings.imageModels && '默认生图模型'}</span><span>账号管理</span></div>
          <ul class="channels" aria-label="渠道列表" data-many={many || undefined}>
            {shown.map((c) => <ChannelRow key={c.id} channel={c} patch={patch} change={change} />)}
          </ul>
        </div>
      </fieldset>
      <fieldset disabled={saving} aria-label="生成设置">
        <header class="row"><h2>生成设置</h2><p class="note">适用于工作室、AI 对话和命令行</p></header>
        <div class="defaults">
          {KINDS.map((kind) => {
            const name = DEFAULTS[kind];
            const chosen = now[name];
            // Services up to 0.11.0 know no default for videos.
            if (!chosen) return null;
            const on = usable(kind);
            const video = kind === 'video';
            const ready = video && flow && !flow.most ? on.filter((c) => !VIDEO_LIMITS[c.id]?.credits) : on;
            const auto = (video && FIRST_FOR_VIDEOS.map((id) => ready.find((c) => c.id === id)).find(Boolean)) || ready[0];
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
        </div>
        <Switch checked={now.allowFallback!} disabled={!several} onChange={(allowFallback) => change({ allowFallback })} note={several ? '图片额度用完、未登录或需要验证时切换' : '启用两个生图渠道后可用'}>自动换渠道</Switch>
        <Switch checked={now.promptPolish!} disabled={!!settings.fixedBy.promptPolish} onChange={(promptPolish) => change({ promptPolish })} note={<>仅 AI 对话生效，工作台始终使用原文。{fixed('promptPolish')}</>}>AI 对话润色提示词</Switch>
        <div class="field line">
          <label for="wib-time">图片最长等待时间<small data-bad={badTime || undefined}>每个渠道 30 到 900 秒，留空使用渠道默认值。</small></label>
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
