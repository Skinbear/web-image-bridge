/** The form of a workbench. Pictures and videos have one each: what is written in one does not touch the other. */
import { useCallback, useState } from 'preact/hooks';
import { ASPECT_RATIO, FLOW_PAUSE_MINUTES, flowImageModel, flowLengths, hasModelPicker, VIDEO_LIMITS, VIDEO_RATIOS, VIDEO_SECONDS, type VideoLimits } from '../providers/types.js';
import type { ChannelChoice, ChannelView, ImageView, Kind } from '../studio/types.js';
import { canReference, CHANNELS, creditsNote, isUsable, LENGTHS, MAX_REFERENCES, siteName, UNIT, useDraft, useReady, type Draft } from './app.js';
import { automaticModel, FlowVideoPicker, ModelPicker } from './models.js';
import { Button, channelStatus, Choice, FileButton, mediaFiles, memo, Submit, Switch, Thumb, useWorking } from './parts.js';
const RATIOS = ['1:1', '4:3', '3:4', '3:2', '2:3', '16:9', '9:16'];
/** As long as no channel is chosen that could make the video. */
const ANY_VIDEO: VideoLimits = { ratios: VIDEO_RATIOS, seconds: VIDEO_SECONDS };
const NO_RATIOS: readonly string[] = [];

/** `ofVideo`: those that its channel makes. None: a clip among the reference files decides. */
const Ratio = memo(function Ratio({ value, ofVideo, onChange }: { value?: string; ofVideo?: readonly string[]; onChange: (v?: string) => void }) {
  const [typing, setTyping] = useState(false);
  // Keep the input mounted through intermediate values like "1:1" on the way to "1:12".
  const open = !ofVideo && (typing || (value !== undefined && !RATIOS.includes(value)));
  const bad = open && value !== undefined && !ASPECT_RATIO.test(value);
  return (
    <fieldset class="field">
      <legend>画面比例</legend>
      <div class="ratios" data-video={(ofVideo && ofVideo.length > 2) || undefined}>
        <button type="button" aria-pressed={!value && !open} onClick={() => {
          setTyping(false);
          onChange(undefined);
        }}>{!ofVideo ? '不限' : ofVideo.length ? '默认' : '跟随参考视频'}</button>
        {(ofVideo ?? RATIOS).map((r) => (
          <button type="button" key={r} aria-pressed={value === r} onClick={() => {
            setTyping(false);
            onChange(r);
          }}><i style={{ aspectRatio: r.replace(':', '/'), [Number(r.split(':')[0]) >= Number(r.split(':')[1]) ? 'width' : 'height']: '14px' }} />{r}</button>
        ))}
        {ofVideo ? null : open
          ? <input class="ratio-input" aria-label="自定义比例" placeholder="21:9" value={value ?? ''} maxLength={5} aria-invalid={bad || undefined}
              autofocus={value === ''} onInput={(e) => onChange(e.currentTarget.value.replace('：', ':').trim())} />
          : <button type="button" onClick={() => { setTyping(true); onChange(''); }}>其他</button>}
      </div>
      {bad && <small class="note" data-bad role="status">宽和高都应为 1 到 99 的整数，例如 21:9。</small>}
    </fieldset>
  );
});

/** What a channel does not take. */
function tooMany(images: ImageView[], most: VideoLimits['references']): boolean {
  const clips = images.filter((i) => i.kind === 'video').length;
  return !!most && (clips > most.clips || images.length - clips > most.pictures);
}

const References = memo(function References({ kind, images, most }: { kind: Kind; images: ImageView[]; most?: VideoLimits['references'] }) {
  const { host, dropReference, addReferences, upload, setPicking } = useReady();
  const video = kind === 'video';
  // Only the HTTP hosts can transfer full video files.
  const videos = video && !!host.video;
  const now = !images.length ? !video ? '可拖入或粘贴图片' : most?.clips === 0 ? '可不加；只能用图片' : '可不加；可用图片，也可用视频'
    : most ? `最多 ${most.pictures} 张图片${most.clips ? `和 ${most.clips} 段视频` : '，不能用视频'}` : `${images.length} / ${MAX_REFERENCES}`;
  return (
    <fieldset class="field">
      <legend>{video ? '参考' : '参考图'} <small data-bad={tooMany(images, most) || undefined}>{now}</small></legend>
      {images.length > 0 && (
        <ul class="references">
          {images.map((r) => (
            <li key={r.id} title={r.name}>
              <Thumb image={r} />
              <Button icon="close" label={`移除 ${r.name}`} onClick={() => dropReference(kind, r.id)} />
            </li>
          ))}
        </ul>
      )}
      <div class="row reference-choices">
        <FileButton videos={videos} references onFiles={(files) => upload(files).then((added) => added.length && addReferences(kind, added))}>从电脑选择</FileButton>
        <Button icon="library" disabled={images.length >= MAX_REFERENCES} onClick={() => setPicking(kind)}>从素材库选择</Button>
      </div>
    </fieldset>
  );
});

/** A missing login is said before a request fails for the lack of it. */
function ChannelLogin({ channel }: { channel: ChannelView }) {
  const { login } = useReady();
  const { id, label } = channel;
  return (
    <div class="channel-login">
      <p class="note" data-warn>{label} 还没有登录，请先登录 {siteName(channel)} 的账号。</p>
      <Button icon="login" busy={channel.busy === 'login'} disabled={!!channel.busy} onClick={() => login(id)}>登录 {label}</Button>
    </div>
  );
}

export function Composer({ kind }: { kind: Kind }) {
  const app = useReady();
  const draft = useDraft(kind);
  const { state } = app;
  const { settings, channels } = state;
  const { count, references } = draft;
  const setDraft = useCallback((patch: Partial<Draft>) => app.setDraft(kind, patch), []);
  const setRatio = useCallback((aspectRatio?: string) => setDraft({ aspectRatio }), []);
  const [sending, track] = useWorking();
  const enabled = channels.filter((c) => c.on[kind]);
  const usable = channels.filter((c) => isUsable(c, kind));
  const video = kind === 'video';
  const withImages = !video && draft.kind === 'image';
  // A saved draft or a reused job may still name a channel the user has since turned off.
  const selected = channels.find((c) => c.id === draft.provider);
  const unavailable = draft.provider !== 'auto' && !selected?.on[kind];
  /** The only one that "auto" can mean. */
  const only = usable.length === 1 ? usable[0] : enabled.length === 1 ? enabled[0] : undefined;
  // The one whose turn it is, when that is certain. A picture may go on with another channel. For a video the service says which one makes it.
  const withClip = video && references.some((r) => r.kind === 'video');
  const auto = video ? enabled.find((c) => c.id === ((withClip && state.clipChannel) || state.videoChannel)) ?? enabled[0] : only;
  const channel = unavailable ? undefined : draft.provider !== 'auto' ? selected : auto;
  const turn = channel ?? (draft.provider === 'auto' && !video ? enabled.find((c) => c.id === state.imageChannel) : undefined);
  const paused = turn?.pausedAt ? turn : undefined;
  const showModels = !video && !unavailable && (channel ? hasModelPicker(channel.id) : enabled.some((c) => hasModelPicker(c.id)));
  const mode = showModels && draft.provider !== 'auto' ? draft.mode ?? settings.imageModels?.[draft.provider] : undefined;
  const reasoning = !showModels || draft.provider === 'auto' || draft.provider === 'flow' || automaticModel(draft.provider, mode) ? undefined : draft.reasoning;
  const videoModel = video && draft.provider === 'flow' ? draft.flowVideoModel : undefined;
  const imageModel = !video && draft.provider === 'flow' ? flowImageModel(draft.mode) : undefined;
  const allowFallback = !imageModel && usable.length > 1 && (draft.allowFallback ?? settings.allowFallback);
  // What this channel cannot do is not offered and not sent. The draft keeps it for another one.
  const limits = (channel && VIDEO_LIMITS[channel.id]) ?? ANY_VIDEO;
  const ofVideo = !video ? undefined : limits.clipKeepsRatio && withClip ? NO_RATIOS : limits.ratios;
  const aspectRatio = ofVideo && !ofVideo.some((r) => r === draft.aspectRatio) ? undefined : draft.aspectRatio;
  const creditInfo = video && limits.credits ? state.flow : undefined;
  const choices = video && channel?.id === 'flow' ? flowLengths(videoModel, references.length > 1) : undefined;
  const fits = (seconds: number) => choices ? choices.includes(seconds) : !!limits.seconds && seconds >= limits.seconds.min && seconds <= limits.seconds.max;
  const theirs = `由${channel ? ` ${channel.label} ` : '渠道'}决定`;
  const usual = limits.seconds ? `默认（${limits.seconds.usual ? `${limits.seconds.usual} 秒` : theirs}）` : `${theirs}，不能指定`;
  const durationSec = draft.durationSec && fits(draft.durationSec) ? draft.durationSec : undefined;
  const badRatio = aspectRatio !== undefined && !ASPECT_RATIO.test(aspectRatio);
  const lengths = choices ?? [...new Set([...LENGTHS, ...(draft.durationSec ? [draft.durationSec] : [])])].filter(fits).sort((a, b) => a - b);
  const missing = state.update?.step ? '请等待更新完成'
    : !enabled.length ? `请先启用${CHANNELS[kind]}`
    : unavailable ? '请重新选择渠道'
    : paused ? 'Flow 已暂停提交'
    : channel?.needsConnection ? `请先登录 ${channel.label}`
    : video && limits.credits && !creditInfo?.most ? '视频积分支出已关闭'
    : badRatio ? '请检查画面比例'
    : (video || withImages) && references.some((r) => !canReference(r)) ? '请移除失效的参考文件'
    : video && tooMany(references, limits.references) ? '请减少参考文件'
    : !draft.prompt.trim() ? '先写提示词' : withImages && !references.length ? '先添加参考图' : '';
  const placeholder = video
    ? references.length ? '说明画面怎样动起来，或怎样续写、修改这段视频…' : '描述主体和动作、镜头怎样移动、风格和声音…'
    : withImages ? '说明要怎样改这张图，例如换背景、改风格、加入某个物体…' : '描述画面主体、构图、风格和光线…';

  function generate() {
    if (missing || sending) return;
    track(app.generate({
      prompt: draft.prompt.trim(),
      provider: draft.provider,
      // Only opt into a paid automatic route after showing the credit limit.
      ...(video ? { kind, durationSec, model: videoModel, ...(creditInfo?.most ? { paid: true } : {}) } : {
        allowFallback,
        ...(draft.provider === 'flow' ? { model: imageModel } : { mode, reasoning }),
      }),
      aspectRatio,
      references: video || withImages ? references.map((r) => r.id) : [],
      count,
    }));
  }

  return (
    <form class="composer" aria-label={video ? '生成视频' : '生成图片'} onSubmit={(e) => {
      e.preventDefault();
      void generate();
    }} onPaste={(e) => {
      const files = mediaFiles(e.clipboardData);
      if (!files.length) return;
      e.preventDefault();
      void app.upload(files).then((added) => added.length && app.addReferences(kind, added));
    }}>
      <div class="fields">
        {!video && <Choice name="生成方式" value={draft.kind} options={[['text', '文生图'], ['image', '图生图']]} onChange={(kind) => setDraft({ kind })} />}
        <div class="field">
          <div class="field-head">
            <label for="wib-prompt">提示词 <small class="counter">{draft.prompt.length} / 8000</small></label>
            <Button icon="star" look="plain" disabled={badRatio || !draft.prompt.trim()} onClick={() => app.run('save_prompt', { kind, text: draft.prompt.trim(), aspectRatio }, '提示词已收藏')}>收藏</Button>
            <Button look="plain" disabled={!draft.prompt && !references.length} onClick={() => setDraft({ prompt: '', references: [] })}>清空</Button>
          </div>
          <textarea id="wib-prompt" rows={4} maxLength={8000} value={draft.prompt} placeholder={placeholder}
            onInput={(e) => setDraft({ prompt: e.currentTarget.value })}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey) || e.isComposing) return;
              e.preventDefault();
              void generate();
            }} />
        </div>
        {(withImages || video) && <References kind={kind} images={references} most={video ? limits.references : undefined} />}
        <div class="field">
          <div class="field-head">
            <label for="wib-provider">渠道</label>
            <Button icon="settings" look="plain" onClick={() => app.go('settings')}>管理渠道</Button>
          </div>
          <select id="wib-provider" value={draft.provider} disabled={!enabled.length} onChange={(e) => app.chooseChannel(kind, e.currentTarget.value as ChannelChoice)}>
            <option value="auto">{enabled.length ? `自动选择（${only ? `仅用 ${only.label}` : video ? `用 ${auto!.label}` : '按渠道设置'}）` : '没有启用的渠道'}</option>
            {unavailable && <option value={draft.provider} disabled>{selected?.label ?? '原渠道'}（已停用）</option>}
            {enabled.map((c) => {
              const s = channelStatus(c, kind);
              return <option key={c.id} value={c.id}>{c.label}{c.needsConnection || s.tone === 'bad' || s.tone === 'warn' ? `（${s.text}）` : ''}</option>;
            })}
          </select>
        </div>
        {!enabled.length ? (
          <div class="channel-login">
            <p class="note" data-warn role="status">{CHANNELS[kind]}都已停用，启用后才能生成。</p>
            <Button icon="settings" onClick={() => app.go('settings')}>去设置</Button>
          </div>
        ) : unavailable ? <p class="note" data-warn role="status">该渠道已停用，请重新选择渠道。</p>
          : paused ? <p class="note" data-warn role="status">Flow 报告了异常活动，已暂停提交{paused.resumesAt ? `，${FLOW_PAUSE_MINUTES} 分钟内自动恢复，不用操作。` : '。手动确认网页恢复后，可在「管理渠道」里恢复提交。'}</p>
          : channel?.login === 'logged_out' && <ChannelLogin channel={channel} />}
        {creditInfo && <p class="note" data-warn role="status">{creditsNote(creditInfo)}</p>}
        {video && !unavailable && draft.provider === 'flow' && <FlowVideoPicker value={videoModel} />}
        {showModels &&
          <ModelPicker provider={draft.provider} mode={mode} reasoning={reasoning} />}
        <Ratio value={aspectRatio} ofVideo={ofVideo} onChange={setRatio} />
        {video && (
          <div class="field">
            <label for="wib-length">时长</label>
            <select id="wib-length" disabled={!limits.seconds} value={durationSec ?? ''} onChange={(e) => setDraft({ durationSec: Number(e.currentTarget.value) || undefined })}>
              <option value="">{usual}</option>
              {lengths.map((s) => <option key={s} value={s}>{s} 秒</option>)}
            </select>
          </div>
        )}
        <fieldset class="field">
          <legend>数量 {count > 1 && <small>{state.serial ? '已开启串行模式' : '本批并行生成'}</small>}</legend>
          <Choice name="数量" value={String(count)} options={(['1', '2', '3', '4'] as const).map((n) => [n, `${n} ${UNIT[kind]}`] as const)} onChange={(n) => setDraft({ count: Number(n) })} />
        </fieldset>
        {!video && usable.length > 1 && !imageModel && (
          <Switch checked={allowFallback} onChange={(allowFallback) => setDraft({ allowFallback })} note="额度用完、未登录或要人机验证时">自动换其他渠道</Switch>
        )}
      </div>
      <footer>
        <Submit icon={video ? 'film' : 'draw'} busy={sending} disabled={!!missing}>{missing || (sending ? '正在提交…' : '开始生成')}</Submit>
        <small>按 Ctrl + Enter 也可以开始</small>
      </footer>
    </form>
  );
}
