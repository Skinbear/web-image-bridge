/** The generation panel on the right of the workbench. */
import { useCallback, useEffect, useState } from 'preact/hooks';
import type { Channel, ChannelChoice, ImageView, Reasoning } from '../studio/types.js';
import { isActive, MAX_REFERENCES, useDraft, useReady, type Draft } from './app.js';
import { Button, channelStatus, Choice, FileButton, imageFiles, memo, Submit, Switch, Thumb } from './parts.js';

const RATIOS = ['1:1', '4:3', '3:4', '3:2', '2:3', '16:9', '9:16'];
const RATIO = /^[1-9]\d?:[1-9]\d?$/;

// Available immediately, even in an offline sidebar. Refresh reads the signed-in web picker.
const MODELS: Record<Channel, string[]> = {
  chatgpt: ['GPT-6.3 Astra', 'GPT-6.2 Sol', 'GPT-6.1 Terra', 'GPT-6 Luna'],
  gemini: ['自动', '氦', 'Neon'],
};
const LEVELS: Record<Channel, [Reasoning, string][]> = {
  chatgpt: [['instant', '1 · 即时'], ['low', '2 · 较低'], ['medium', '3 · 中等'], ['high', '4 · 较高'], ['max', '5 · 最高']],
  gemini: [['low', '低'], ['medium', '中'], ['high', '高']],
};

const ModelPicker = memo(function ModelPicker({ provider, mode, reasoning }: Pick<Draft, 'provider' | 'mode' | 'reasoning'>) {
  const { state, setDraft, run, toast } = useReady();
  const [models, setModels] = useState(MODELS);
  const [loading, setLoading] = useState<Channel>();
  const [refreshed, setRefreshed] = useState<Channel>();
  useEffect(() => {
    if (!refreshed) return;
    const timer = setTimeout(() => setRefreshed(undefined), 2000);
    return () => clearTimeout(timer);
  }, [refreshed]);
  const auto = provider === 'auto';
  const disabled = auto || (provider === 'gemini' && /^(自动|auto)$/i.test(mode ?? ''));
  const choices = auto ? [] : models[provider];
  const busy = state.channels.some((c) => c.busy) || state.jobs.some(isActive);
  async function refresh() {
    if (auto || loading || busy) return;
    setLoading(provider);
    setRefreshed(undefined);
    const names = await run('list_models', { provider });
    setLoading(undefined);
    if (!names) return;
    if (!names.length) return toast({ text: '网页的模型菜单里没有可选的模型，请稍后再刷新。', bad: true });
    setModels((old) => ({ ...old, [provider]: names }));
    setRefreshed(provider);
  }
  return (
    <div class="model-picker">
      <div class="field">
        <div class="field-head">
          <label for="wib-mode">模型</label>
          {!auto && <Button icon={refreshed === provider ? 'check' : 'again'} look="plain"
            class={refreshed === provider ? 'refreshed' : ''} busy={loading === provider}
            label={busy ? '请在任务结束后刷新模型' : refreshed === provider ? '模型列表已更新' : '从网页刷新模型'}
            disabled={!!loading || busy} onClick={refresh} />}
        </div>
        <select id="wib-mode" value={auto ? '' : mode ?? ''} onChange={(e) => {
          const select = e.currentTarget;
          const channel = select.selectedOptions[0]?.dataset.channel as Channel | undefined;
          setDraft({ provider: channel ?? provider, mode: select.value || undefined, reasoning: undefined });
        }}>
          <option value="">{auto ? '随渠道选择' : '跟随网页'}</option>
          {auto ? state.channels.filter((c) => c.enabled).map((c) => (
            <optgroup label={c.label} key={c.id}>
              {models[c.id].map((m) => <option key={m} value={m} data-channel={c.id}>{m}</option>)}
            </optgroup>
          )) : <>
            {mode && !choices.includes(mode) && <option value={mode}>{mode}（上次选择）</option>}
            {choices.map((m) => <option key={m} value={m}>{m}</option>)}
          </>}
        </select>
      </div>
      <div class="field">
        <label for="wib-reasoning">推理强度</label>
        <select id="wib-reasoning" disabled={disabled} value={disabled ? '' : reasoning ?? ''}
          onChange={(e) => setDraft({ reasoning: e.currentTarget.value as Reasoning || undefined })}>
          <option value="">{disabled ? '自动' : '跟随网页'}</option>
          {!disabled && LEVELS[provider].map(([value, title]) => <option key={value} value={value}>{title}</option>)}
        </select>
      </div>
    </div>
  );
});

const Ratio = memo(function Ratio({ value, onChange }: { value?: string; onChange: (v?: string) => void }) {
  const custom = !!value && !RATIOS.includes(value);
  const [typing, setTyping] = useState(false);
  const [text, setText] = useState(custom ? value : '');
  const open = typing || custom;
  return (
    <fieldset class="field">
      <legend>比例</legend>
      <div class="ratios">
        <button type="button" aria-pressed={!value && !open} onClick={() => {
          setTyping(false);
          onChange(undefined);
        }}>不限</button>
        {RATIOS.map((r) => (
          <button type="button" key={r} aria-pressed={value === r} onClick={() => {
            setTyping(false);
            onChange(r);
          }}><i style={{ aspectRatio: r.replace(':', '/'), [Number(r.split(':')[0]) >= Number(r.split(':')[1]) ? 'width' : 'height']: '14px' }} />{r}</button>
        ))}
        {open
          ? <input class="ratio-input" aria-label="自定义比例" placeholder="21:9" value={text} maxLength={5} aria-invalid={(!!text && !RATIO.test(text)) || undefined}
              onInput={(e) => {
                const v = e.currentTarget.value.replace('：', ':').trim();
                setText(v);
                onChange(RATIO.test(v) ? v : undefined);
              }} />
          : <button type="button" onClick={() => setTyping(true)}>其他</button>}
      </div>
    </fieldset>
  );
});

const References = memo(function References({ images }: { images: ImageView[] }) {
  const { setDraft, addReferences, upload, setPicking } = useReady();
  return (
    <fieldset class="field">
      <legend>参考图 <small>{images.length ? `${images.length} / ${MAX_REFERENCES}` : '可拖入或粘贴图片'}</small></legend>
      {images.length > 0 && (
        <ul class="references">
          {images.map((r) => (
            <li key={r.id} title={r.name}>
              <Thumb image={r} />
              <Button icon="close" label={`移除 ${r.name}`} onClick={() => setDraft({ references: images.filter((o) => o.id !== r.id) })} />
            </li>
          ))}
        </ul>
      )}
      <div class="row">
        <FileButton onFiles={(files) => upload(files).then(addReferences)}>从电脑选择</FileButton>
        <Button icon="library" onClick={() => setPicking(true)}>从素材库选择</Button>
      </div>
    </fieldset>
  );
});

export function Composer() {
  const app = useReady();
  const draft = useDraft();
  const { state, setDraft } = app;
  const setRatio = useCallback((aspectRatio?: string) => setDraft({ aspectRatio }), [setDraft]);
  const { settings, channels } = state;
  const [sending, setSending] = useState(false);
  const usable = channels.filter((c) => c.enabled);
  // A saved draft or a reused job may still name a channel the user has since turned off.
  const selected = channels.find((c) => c.id === draft.provider);
  const unavailable = draft.provider !== 'auto' && !selected?.enabled;
  const allowFallback = usable.length > 1 && (draft.allowFallback ?? settings.allowFallback);
  const withImages = draft.kind === 'image';
  const missing = unavailable ? '请重新选择渠道' : !draft.prompt.trim() ? '先写提示词' : withImages && !draft.references.length ? '先添加参考图' : '';

  async function generate() {
    if (missing || sending) return;
    setSending(true);
    await app.generate({
      prompt: draft.prompt.trim(),
      provider: draft.provider,
      allowFallback,
      aspectRatio: draft.aspectRatio,
      mode: draft.provider === 'auto' ? undefined : draft.mode?.trim() || undefined,
      reasoning: draft.provider === 'auto' ? undefined : draft.reasoning,
      references: withImages ? draft.references.map((r) => r.id) : [],
      count: draft.count,
    });
    setSending(false);
  }

  return (
    <form class="composer" aria-label="生成面板" onSubmit={(e) => {
      e.preventDefault();
      void generate();
    }} onPaste={(e) => {
      const files = imageFiles(e.clipboardData);
      if (!files.length) return;
      e.preventDefault();
      void app.upload(files).then(app.addReferences);
    }}>
      <div class="fields">
        <Choice name="生成方式" value={draft.kind} options={[['text', '文生图'], ['image', '图生图']]} onChange={(kind) => setDraft({ kind })} />
        <div class="field">
          <div class="field-head">
            <label for="wib-prompt">提示词</label>
            <Button look="plain" disabled={!draft.prompt.trim()} onClick={() => app.run('save_prompt', { text: draft.prompt.trim(), aspectRatio: draft.aspectRatio }, '提示词已收藏')}>收藏</Button>
            <Button look="plain" disabled={!draft.prompt && !draft.references.length} onClick={app.clearDraft}>清空</Button>
          </div>
          <textarea id="wib-prompt" rows={7} maxLength={8000} value={draft.prompt} placeholder={withImages ? '说明要怎样改这张图，例如换背景、改风格、加入某个物体…' : '描述主体、构图、风格、光线，以及要出现的文字…'}
            onInput={(e) => setDraft({ prompt: e.currentTarget.value })}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey) || e.isComposing) return;
              e.preventDefault();
              void generate();
            }} />
        </div>
        {withImages && <References images={draft.references} />}
        <div class="field">
          <label for="wib-provider">渠道</label>
          <select id="wib-provider" value={draft.provider} onChange={(e) => setDraft({ provider: e.currentTarget.value as ChannelChoice, mode: undefined, reasoning: undefined })}>
            <option value="auto">自动选择（{usable.length === 1 ? `仅用 ${usable[0].label}` : '按渠道设置'}）</option>
            {unavailable && <option value={draft.provider} disabled>{selected?.label ?? '原渠道'}（已停用）</option>}
            {usable.map((c) => {
              const s = channelStatus(c);
              return <option key={c.id} value={c.id}>{c.label}{s.tone === 'bad' || s.tone === 'warn' ? `（${s.text}）` : ''}</option>;
            })}
          </select>
        </div>
        {unavailable ? <p class="note" data-warn role="status">该渠道已停用，请重新选择渠道。</p> : <ModelPicker provider={draft.provider} mode={draft.mode} reasoning={draft.reasoning} />}
        <Ratio key={draft.aspectRatio && !RATIOS.includes(draft.aspectRatio) ? 'custom' : 'listed'} value={draft.aspectRatio} onChange={setRatio} />
        <fieldset class="field">
          <legend>数量 {draft.count > 1 && <small>{state.serial ? '已开启串行模式' : '本批并行生成'}</small>}</legend>
          <Choice name="数量" value={String(draft.count)} options={[['1', '1 张'], ['2', '2 张'], ['3', '3 张'], ['4', '4 张']]} onChange={(n) => setDraft({ count: Number(n) })} />
        </fieldset>
        {usable.length > 1 && (
          <Switch checked={allowFallback} onChange={(allowFallback) => setDraft({ allowFallback })} note="额度用完、未登录或要人机验证时">自动换另一个渠道</Switch>
        )}
      </div>
      <footer>
        <Submit icon="draw" busy={sending} disabled={!!missing}>{missing || (sending ? '正在提交…' : '开始生成')}</Submit>
        <small>按 Ctrl + Enter 也可以开始</small>
      </footer>
    </form>
  );
}
