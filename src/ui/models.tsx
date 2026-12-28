/** The same per-account list in settings and on the picture workbench. No requests on mount. */
import { useEffect, useState } from 'preact/hooks';
import { FLOW_IMAGE_MODELS, FLOW_VIDEO_MODELS, flowVideoModel, hasModelPicker, type FlowImageModel, type FlowVideoModel } from '../providers/types.js';
import type { Channel, ChannelChoice, Reasoning } from '../studio/types.js';
import { isActive, useReady, type Draft } from './app.js';
import { Button, memo } from './parts.js';

// Available immediately in a sidebar. A successful refresh replaces these for this session.
const MODELS: Partial<Record<Channel, readonly string[]>> = {
  chatgpt: ['GPT-6.3 Astra', 'GPT-6.2 Sol', 'GPT-6.1 Terra', 'GPT-6 Luna'],
  gemini: ['自动', '氦', 'Neon'],
  flow: FLOW_IMAGE_MODELS,
};
const FLOW_LABEL: Record<FlowImageModel | FlowVideoModel, string> = {
  'nano-banana-3': 'Nano Banana 3', 'nano-banana-2.1': 'Nano Banana 2.1', 'nano-banana-2-lite': 'Nano Banana 2 Lite',
  'veo-3.1-lite': 'Veo 3.1 Lite', 'omni-flash-1.2': 'Omni Flash 1.2',
};
const LEVELS: Partial<Record<Channel, [Reasoning, string][]>> = {
  chatgpt: [['instant', '1 · 即时'], ['low', '2 · 较低'], ['medium', '3 · 中等'], ['high', '4 · 较高'], ['max', '5 · 最高']],
  gemini: [['low', '低'], ['medium', '中'], ['high', '高']],
};

export const automaticModel = (provider: ChannelChoice, mode?: string) =>
  provider === 'gemini' && /^(自动|auto)$/i.test(mode ?? '');

export function ModelSelect({ provider, mode, settings, onChange }: {
  provider: ChannelChoice;
  mode?: string;
  settings?: boolean;
  onChange: (mode: string, channel?: Channel) => void;
}) {
  const { state, values, run, toast } = useReady();
  const lists = values.models.use();
  const [refreshed, setRefreshed] = useState<Channel>();
  useEffect(() => {
    if (!refreshed) return;
    const timer = setTimeout(() => setRefreshed(undefined), 2000);
    return () => clearTimeout(timer);
  }, [refreshed]);
  const auto = provider === 'auto';
  const flow = provider === 'flow';
  const channel = state.channels.find((c) => c.id === provider);
  const busy = channel?.busy || state.jobs.some((j) => isActive(j) && (state.serial ||
    (j.request.kind !== 'video' && [provider, 'auto', undefined].includes(j.provider ?? j.request.provider))));
  const name = settings ? `${channel?.label} 默认生图模型` : '模型';
  const prefix = settings ? `${channel?.label} ` : '';
  const done = refreshed === provider;
  async function refresh() {
    if (auto || busy) return;
    setRefreshed(undefined);
    const names = await run('list_models', { provider });
    if (!names) return;
    if (!names.length) return toast({ text: '网页的模型菜单里没有可选的模型，请稍后再刷新。', bad: true });
    values.models.set((old) => ({ ...old, [provider]: names }));
    setRefreshed(provider);
  }
  const options = (id: Channel) => {
    const choices = lists[id] ?? MODELS[id] ?? [];
    const saved = state.settings.imageModels?.[id] ?? (id === 'flow' ? FLOW_IMAGE_MODELS[0] : undefined);
    const current = auto ? saved : mode;
    const names = [...new Set([...choices, saved, current])].filter((m): m is string => !!m);
    return names.map((m) => <option key={m} value={m} data-channel={id}>
      {id === 'flow' ? FLOW_LABEL[m as FlowImageModel] ?? m : m}{!settings && m === saved ? '（默认）' : !choices.includes(m) ? '（上次选择）' : ''}
    </option>);
  };
  return (
    <div class="model-control">
      <select id={settings ? `wib-model-${provider}` : 'wib-mode'} aria-label={name}
        value={auto ? '' : mode ?? (flow ? FLOW_IMAGE_MODELS[0] : '')} onChange={(e) => {
          const select = e.currentTarget;
          onChange(select.value, select.selectedOptions[0]?.dataset.channel as Channel | undefined);
        }}>
        {!flow && <option value="">{auto ? '使用各渠道默认模型' : '跟随网页'}</option>}
        {auto ? state.channels.filter((c) => c.on.image && hasModelPicker(c.id)).map((c) => (
          <optgroup label={c.label} key={c.id}>{options(c.id)}</optgroup>
        )) : options(provider)}
      </select>
      {!auto && !flow && <Button key={provider} icon={done ? 'check' : 'again'} look="plain" class={done ? 'refreshed' : ''}
        label={prefix + (busy ? '请在任务结束后刷新模型' : done ? '模型列表已更新' : '从网页刷新模型')}
        disabled={!!busy} onClick={refresh} />}
    </div>
  );
}

export const ModelPicker = memo(function ModelPicker({ provider, mode, reasoning }: Pick<Draft, 'provider' | 'mode' | 'reasoning'>) {
  const { state, setDraft, chooseChannel } = useReady();
  const auto = provider === 'auto';
  const saved = auto ? undefined : state.settings.imageModels?.[provider] ?? (provider === 'flow' ? FLOW_IMAGE_MODELS[0] : undefined);
  const levels = auto || automaticModel(provider, mode) ? undefined : LEVELS[provider];
  return (
    <div class="model-picker" data-levels={!!levels || undefined}>
      <div class="field">
        <label for="wib-mode">模型</label>
        <ModelSelect provider={provider} mode={mode} onChange={(value, channel) => {
          if (auto && channel) return chooseChannel('image', channel, value);
          setDraft('image', { mode: value === (saved ?? '') ? undefined : value, reasoning: undefined });
        }} />
      </div>
      {levels && <div class="field">
        <label for="wib-reasoning">推理强度</label>
        <select id="wib-reasoning" value={reasoning ?? ''}
          onChange={(e) => setDraft('image', { reasoning: e.currentTarget.value as Reasoning || undefined })}>
          <option value="">跟随网页</option>
          {levels.map(([value, title]) => <option key={value} value={value}>{title}</option>)}
        </select>
      </div>}
    </div>
  );
});

export function FlowVideoPicker({ value }: { value?: FlowVideoModel }) {
  const { setDraft } = useReady();
  return (
    <div class="field">
      <label for="wib-video-model">视频模型</label>
      <select id="wib-video-model" value={value ?? ''}
        onChange={(e) => setDraft('video', { flowVideoModel: flowVideoModel(e.currentTarget.value) })}>
        <option value="">自动选择</option>
        {FLOW_VIDEO_MODELS.map((id) => <option value={id} key={id}>{FLOW_LABEL[id]}</option>)}
      </select>
    </div>
  );
}
