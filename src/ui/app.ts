/** State and actions that all parts of the page share. */
import { createContext } from 'preact';
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { flowImageModel, flowVideoModel, MAX_REFERENCES, PROVIDER_LABEL, type FlowVideoModel } from '../providers/types.js';
import type { Channel, ChannelChoice, ChannelView, FlowVideos, GenerateRequest, ImageView, Job, Kind, OpName, Ops, StudioState } from '../studio/types.js';
import { failure, OpError, type Host } from './host.js';
export { MAX_REFERENCES, PROVIDER_LABEL as CHANNEL };
export { isActive } from '../studio/types.js';

export const KINDS = ['image', 'video'] as const satisfies readonly Kind[];
export const NOUN: Record<Kind, string> = { image: '图片', video: '视频' };
export const UNIT: Record<Kind, string> = { image: '张', video: '段' };
export const CHANNELS: Record<Kind, string> = { image: '生图渠道', video: '视频渠道' };
/** Of a library item, a request or a saved prompt. */
export const kindOf = (x: { kind?: Kind }): Kind => x.kind ?? 'image';
export const canReference = (item: ImageView) => !item.missing && !(item.kind === 'video' && /\.webm$/i.test(item.path));

/** Pictures and videos have a workbench each, with its own form, history and canvas. */
export type Tab = 'library' | Kind | 'favorites' | 'settings';

/** What the form of a workbench holds. undefined = as in the settings. */
export interface Draft {
  /** A picture comes from words or from other pictures. A video needs no such choice. */
  kind: 'text' | 'image';
  prompt: string;
  provider: ChannelChoice;
  allowFallback?: boolean;
  aspectRatio?: string;
  mode?: string;
  reasoning?: GenerateRequest['reasoning'];
  /** Temporary overrides for the other channels of this picture draft. */
  choices?: Partial<Record<Channel, Pick<Draft, 'mode' | 'reasoning'>>>;
  /** Of a video. */
  durationSec?: number;
  flowVideoModel?: FlowVideoModel;
  references: ImageView[];
  count: number;
}
const EMPTY: Draft = { kind: 'text', prompt: '', provider: 'auto', references: [], count: 1 };
const DRAFT_KEY: Record<Kind, string> = { image: 'web-image-studio:draft', video: 'web-image-studio:draft-video' };
/** Of a video, in seconds. The first and the last are those of VIDEO_SECONDS. */
export const LENGTHS = [3, 4, 5, 6, 8, 10, 12, 15, 20, 25, 30];

/** On a canvas: a job (progress, results or failure) or one picture or video of the library. */
export type Shown = { job: string; index: number; detail?: boolean } | { image: ImageView } | null;

export interface Toast {
  id: number;
  text: string;
  detail?: string;
  bad?: boolean;
  action?: { label: string; run: () => void };
}
export interface Question {
  title: string;
  text?: string;
  ok: string;
  danger?: boolean;
  /** An extra choice with a check box. */
  option?: string;
  /** Runs before the dialog closes, which shows that it is working. */
  work?: (a: { option: boolean }) => Promise<unknown>;
  answer: (a: { option: boolean } | null) => void;
}

/** A value that changes often, like a text that is being typed. Only what uses it is drawn again, not the page. */
function changing<T>(first: T) {
  let value = first;
  const watchers = new Set<() => void>();
  function watch(changed: () => void) {
    watchers.add(changed);
    return () => void watchers.delete(changed);
  }
  return {
    watch,
    get: () => value,
    set(next: (old: T) => T) {
      const old = value;
      value = next(old);
      if (value !== old) for (const changed of [...watchers]) changed();
    },
    use(): T {
      const [, draw] = useState({});
      const drawn = value;
      useLayoutEffect(() => {
        const changed = () => draw({});
        if (value !== drawn) changed();
        return watch(changed);
      }, []);
      return value;
    },
  };
}

/** What did not change stays the same object: a part that shows it need not be drawn again. */
export const keep = <T>(old: T | undefined, next: T): T => (old !== undefined && JSON.stringify(old) === JSON.stringify(next) ? old : next);
export function keepAll<T extends { id: string }>(old: readonly T[], next: T[]): T[] {
  const known = new Map(old.map((o) => [o.id, o]));
  const all = next.map((n) => keep(known.get(n.id), n));
  return all.length === old.length && all.every((n, i) => n === old[i]) ? (old as T[]) : all;
}
function keepState(old: StudioState | null, next: StudioState): StudioState {
  if (!old) return next;
  return {
    ...next,
    jobs: keepAll(old.jobs, next.jobs),
    images: Object.fromEntries(Object.entries(next.images).map(([id, i]) => [id, keep(old.images[id], i)])),
    channels: keepAll(old.channels, next.channels),
    prompts: keepAll(old.prompts, next.prompts),
    settings: keep(old.settings, next.settings),
    flow: keep(old.flow, next.flow),
  };
}

/** Earlier pages stored the ChatGPT reasoning choice in the model field. */
function pickerValues({ provider, mode, reasoning }: Pick<GenerateRequest, 'provider' | 'mode' | 'reasoning'>) {
  if (provider === 'chatgpt' && (mode === 'instant' || mode === 'thinking')) {
    return { mode: undefined, reasoning: reasoning ?? (mode === 'instant' ? 'instant' : 'medium') } as const;
  }
  return { mode, reasoning };
}

function readDraft(kind: Kind): Draft {
  try {
    const saved = JSON.parse(localStorage.getItem(DRAFT_KEY[kind]) ?? '{}') as Partial<Draft>;
    const references = Array.isArray(saved.references) ? saved.references.filter((i) => i && typeof i.id === 'string') : [];
    return {
      ...EMPTY, ...saved, ...pickerValues(saved), references,
      prompt: typeof saved.prompt === 'string' ? saved.prompt : '',
      count: [1, 2, 3, 4].includes(saved.count ?? 0) ? saved.count! : 1,
    };
  } catch {
    return EMPTY;
  }
}

/** Long poll: the service answers as soon as something changes. */
function useStudioState(host: Host) {
  const [state, setState] = useState<StudioState | null>(null);
  const [problem, setProblem] = useState<OpError | null>(null);
  const wake = useRef<() => void>(() => undefined);
  useEffect(() => {
    let gone = false;
    let rev: string | undefined;
    let wait = 0;
    const sleep = (ms: number) => new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      wake.current = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    void (async () => {
      while (!gone) {
        // A hidden browser page goes on asking: the service ends when nobody does, and the page with it.
        if (rev && document.hidden && host.kind !== 'web') await new Promise<void>((resolve) => {
          const resume = () => {
            document.removeEventListener('visibilitychange', resume);
            resolve();
          };
          wake.current = resume;
          document.addEventListener('visibilitychange', resume);
        });
        if (gone) return;
        try {
          const next = await host.call('state', { muse: true, flow: true, ...(rev ? { since: rev, waitMs: 25_000 } : {}) });
          if (gone) return;
          setState((old) => {
            if (!old || old.rev !== next.rev) return keepState(old, next);
            // Cooldowns and the update notice expire without a file change.
            const channels = old.channels.some((c) => c.cooldown || c.videoCooldown) ? keepAll(old.channels, next.channels) : old.channels;
            const update = old.update?.done ? keep(old.update, next.update) : old.update;
            return channels === old.channels && update === old.update ? old : { ...old, channels, update };
          });
          rev = next.rev;
          wait = 0;
          setProblem(null);
          await sleep(host.pollGapMs);
        } catch (e) {
          if (gone) return;
          setProblem(e instanceof OpError ? e : failure('UNKNOWN', String(e)));
          wait = Math.min(15_000, wait * 2 || Math.max(1000, host.pollGapMs));
          await sleep(wait);
        }
      }
    })();
    return () => {
      gone = true;
      wake.current();
    };
  }, [host]);
  // Show the accepted jobs immediately, even during Claude's pause between state calls.
  const submitted = useCallback((jobs: Job[]) => {
    setState((previous) => {
      if (!previous || previous.jobs.some((j) => j.id === jobs[0].id)) return previous;
      return { ...previous, jobs: [...jobs].reverse().concat(previous.jobs) };
    });
  }, []);
  return { state, problem, submitted, wake: useCallback(() => wake.current(), []) };
}

/** DeepSeek Harness takes the page down when another panel is opened: come back to the same tab. */
let lastTab: Tab = 'image';

export function useStudio(host: Host) {
  const { state, problem, submitted, wake } = useStudioState(host);
  const [tab, setTab] = useState(lastTab);
  lastTab = tab;
  const [values] = useState(() => ({
    drafts: { image: changing(readDraft('image')), video: changing(readDraft('video')) },
    models: changing<Partial<Record<Channel, string[]>>>({}),
    toasts: changing<Toast[]>([]),
    question: changing<Question | null>(null),
  }));
  const [shown, setShown] = useState<Record<Kind, Shown>>({ image: null, video: null });
  /** The workbench that is choosing references from the library. */
  const [picking, setPicking] = useState<Kind | null>(null);
  const lastToast = useRef(0);

  useEffect(() => {
    const stops = KINDS.map((kind) => {
      const draft = values.drafts[kind];
      let timer: ReturnType<typeof setTimeout> | undefined;
      const save = () => {
        timer = undefined;
        try {
          localStorage.setItem(DRAFT_KEY[kind], JSON.stringify(draft.get()));
        } catch {
          /* no storage here: the draft lives as long as the page */
        }
      };
      const stop = draft.watch(() => {
        clearTimeout(timer);
        timer = setTimeout(save, 300);
      });
      const flush = () => {
        if (!timer) return;
        clearTimeout(timer);
        save();
      };
      window.addEventListener('pagehide', flush);
      return () => {
        window.removeEventListener('pagehide', flush);
        stop();
        flush();
      };
    });
    return () => stops.forEach((stop) => stop());
  }, [values]);

  const actions = useMemo(() => {
    const { set: setToasts } = values.toasts;
    const closeToast = (id: number) => setToasts((all) => all.filter((t) => t.id !== id));
    function toast(t: Omit<Toast, 'id'> | string) {
      const added = { ...(typeof t === 'string' ? { text: t } : t), id: ++lastToast.current };
      // Keep actionable errors, but do not stack old confirmations over the next controls.
      setToasts((all) => [...all.filter((o) => o.bad && o.text !== added.text).slice(-1), added]);
      setTimeout(() => closeToast(added.id), added.bad ? 12_000 : 4000);
    }
    function fail(e: unknown, again?: () => void) {
      const report = e instanceof OpError ? e.report : { reason: String(e), recovery: [] };
      const retry = e instanceof OpError && e.retry && again;
      toast({ text: report.reason, detail: hints(report.recovery).join(' '), bad: true, ...(retry ? { action: { label: '重试', run: again } } : {}) });
    }
    /** undefined when it failed; the user has been told. */
    async function run<K extends OpName>(op: K, params: Ops[K][0], done?: string): Promise<Ops[K][1] | undefined> {
      try {
        const result = await host.call(op, params);
        if ((op === 'login' || op === 'logout') && 'provider' in params && params.provider && params.provider !== 'auto') {
          const provider = params.provider;
          values.models.set((old) => ({ ...old, [provider]: undefined }));
        }
        if (done) toast(done);
        wake();
        return result;
      } catch (e) {
        fail(e, () => void run(op, params, done));
        return undefined;
      }
    }
    const ask = (q: Omit<Question, 'answer'>) => new Promise<{ option: boolean } | null>((resolve) => {
      values.question.set(() => ({ ...q, answer: (a) => {
        values.question.set(() => null);
        resolve(a);
      } }));
    });
    const setDraft = (kind: Kind, patch: Partial<Draft>) => values.drafts[kind].set((d) => ({ ...d, ...patch }));
    function chooseChannel(kind: Kind, provider: ChannelChoice, mode?: string) {
      if (kind === 'video') return setDraft(kind, { provider });
      values.drafts.image.set((d) => {
        const choices = { ...d.choices };
        if (d.provider !== 'auto') choices[d.provider] = { mode: d.mode, reasoning: d.reasoning };
        const saved = provider !== 'auto' && !mode ? choices[provider] : undefined;
        return { ...d, provider, choices, mode: mode ?? saved?.mode, reasoning: saved?.reasoning };
      });
    }
    const show = (kind: Kind, next: Shown) => setShown((all) => ({ ...all, [kind]: next }));
    const eachShown = (change: (s: Shown) => Shown) => setShown((all) => ({ image: change(all.image), video: change(all.video) }));
    function setReferences(kind: Kind, images: ImageView[]) {
      const unique = [...new Map(images.map((i) => [i.id, i])).values()];
      const usable = unique.filter(canReference);
      if (usable.length !== unique.length) toast({ text: '已跳过缺失的文件或 WebM 视频。参考文件支持图片、MP4 和 MOV。', bad: true });
      if (!usable.length) return;
      if (usable.length > MAX_REFERENCES) toast({ text: `参考最多 ${MAX_REFERENCES} 个，多出的没有加入。`, bad: true });
      setDraft(kind, { kind: 'image', references: usable.slice(0, MAX_REFERENCES) });
      setTab(kind);
    }
    /** To those a workbench has already. */
    function addReferences(kind: Kind, images: ImageView[]) {
      // Only a video can be made from a video.
      const to = images.some((i) => i.kind === 'video') ? 'video' : kind;
      if (to !== kind) toast('视频只能用来生成视频，已放到视频工作台。');
      const { references } = values.drafts[to].get();
      setReferences(to, [...references, ...images]);
    }
    async function upload(files: Iterable<File>): Promise<ImageView[]> {
      const list = [...files];
      if (!list.length) return [];
      const results = await Promise.allSettled(host.upload(list));
      wake();
      const failed = results.find((r) => r.status === 'rejected');
      if (failed) fail(failed.reason);
      return results.flatMap((r) => (r.status === 'fulfilled' ? r.value : []));
    }
    return {
      toast, closeToast, fail, run, ask, setDraft, chooseChannel, addReferences, upload, show,
      setPicking,
      dropReference: (kind: Kind, id: string) => values.drafts[kind].set((d) => ({ ...d, references: d.references.filter((r) => r.id !== id) })),
      go: setTab,
      /** A new video from these alone: pictures that begin to move, or a clip to continue or change. */
      videoFrom: (images: ImageView[]) => setReferences('video', images),
      openImage(image: ImageView) {
        show(kindOf(image), { image });
        setTab(kindOf(image));
      },
      async update(images: ImageView[], change: Omit<Ops['update_images'][0], 'ids'>, done?: string): Promise<boolean> {
        const updated = await run('update_images', { ids: images.map((i) => i.id), ...change }, done);
        const fresh = (old: ImageView) => updated?.find((i) => i.id === old.id) ?? old;
        eachShown((s) => (s && 'image' in s ? { image: fresh(s.image) } : s));
        return !!updated;
      },
      /** true when the images are gone. */
      async remove(images: ImageView[]): Promise<boolean> {
        const one = images.length === 1;
        let done: Ops['delete_images'][1] | undefined;
        const a = await ask({
          title: !one ? `删除这 ${images.length} 个文件？` : kindOf(images[0]) === 'video' ? '删除这个视频？' : '删除这张图片？',
          text: '文件会移到系统回收站，可以从那里还原。',
          ok: '删除', danger: true, option: '只从素材库移除，文件留在原文件夹',
          work: async ({ option }) => {
            done = await run('delete_images', { ids: images.map((i) => i.id), keepFiles: option }, option ? '已从素材库移除' : '已移到回收站');
          },
        });
        if (!a || !done) return false;
        const gone = (i: ImageView) => images.some((o) => o.id === i.id);
        for (const kind of KINDS) values.drafts[kind].set((d) => ({ ...d, references: d.references.filter((r) => !gone(r)) }));
        eachShown((s) => (s && 'image' in s && gone(s.image) ? null : s));
        return true;
      },
      /** Put the choices of an earlier picture or video back into the form of its workbench. */
      async reuse(from: Pick<GenerateRequest, 'kind' | 'prompt' | 'provider' | 'aspectRatio' | 'durationSec' | 'references' | 'mode' | 'model' | 'reasoning' | 'allowFallback'>) {
        const ids = from.references ?? [];
        // Library results are newest first. "First picture" in the prompt must keep its meaning.
        const items = ids.length ? (await run('list_images', { ids }))?.items ?? [] : [];
        const references = ids.map((id) => items.find((item) => item.id === id && canReference(item))).filter((item) => item !== undefined);
        if (references.length < ids.length) toast({ text: '有参考文件已不可用，请重新选择。', bad: true });
        const { prompt, aspectRatio } = from;
        const kind = kindOf(from);
        // The length of a finished video is measured: 4.04 seconds were four in the request.
        const seconds = from.durationSec && Math.min(LENGTHS.at(-1)!, Math.max(LENGTHS[0], Math.round(from.durationSec)));
        setDraft(kind, {
          prompt, aspectRatio, references, provider: from.provider ?? 'auto',
          ...(kind === 'video' ? { durationSec: seconds, flowVideoModel: flowVideoModel(from.model) } : {
            ...pickerValues(from), ...(from.provider === 'flow' ? { mode: flowImageModel(from.model) } : {}),
            allowFallback: from.allowFallback, kind: ids.length ? 'image' : 'text',
          }),
        });
        setTab(kind);
      },
      async generate(request: GenerateRequest) {
        const jobs = await run('generate', request);
        if (jobs?.length) {
          submitted(jobs);
          show(kindOf(request), { job: jobs[0].id, index: 0 });
        }
        return !!jobs;
      },
      login: (provider: Channel) => run('login', { provider }, '正在打开登录窗口。请在窗口里登录，完成后关掉它。'),
      async copy(text: string) {
        try {
          await navigator.clipboard.writeText(text);
          toast('已复制');
        } catch {
          toast({ text: '这里不允许复制，请手动选中文字。', bad: true });
        }
      },
    };
  }, [host, submitted, wake, values]);

  // A saved draft outlives the service that issued the image keys. Refresh both drafts in one request.
  useEffect(() => {
    if (!state) return;
    const drafts = KINDS.map((kind) => values.drafts[kind]);
    const ids = [...new Set(drafts.flatMap((d) => d.get().references.map((r) => r.id)))];
    if (!ids.length) return;
    let gone = false;
    void host.call('list_images', { ids }).then(({ items }) => {
      if (gone) return;
      const byId = new Map(items.map((i) => [i.id, i]));
      for (const draft of drafts) draft.set((d) => {
        const references = d.references.map((r) => byId.get(r.id) ?? (ids.includes(r.id) ? { ...r, missing: true } : r));
        const next = keepAll(d.references, references);
        return next === d.references ? d : { ...d, references: next };
      });
    }, (e) => { if (!gone) actions.fail(e); });
    return () => { gone = true; };
  }, [!!state, host, values, actions]);

  return useMemo(() => ({ host, state, problem, tab, shown, picking, values, ...actions }), [host, state, problem, tab, shown, picking, values, actions]);
}

export type App = ReturnType<typeof useStudio>;
export const AppContext = createContext<App>(null as unknown as App);
export const useApp = () => useContext(AppContext);
/** Never changes. A picture needs only this, and is not drawn again with every news. */
export const HostContext = createContext<Host>(null as unknown as Host);
/** For one kind as long as the part is shown. */
export const useDraft = (kind: Kind) => useApp().values.drafts[kind].use();
/** For parts that are only shown once the state has arrived. */
export function useReady(): App & { state: StudioState } {
  return useApp() as App & { state: StudioState };
}

/** Error reports also serve the command line. A page has buttons for those steps. */
export const hints = (recovery: readonly string[]) => recovery.filter((l) => !/终端运行|PowerShell|CLI|config\/|timeout_ms/.test(l));

/** Flow and Muse are additions: until the user has signed in to them, the other channels do the work. */
export const isUsable = (c: ChannelView, kind: Kind) => !!c.on[kind] && !c.needsConnection;
/** muse.ai */
export const siteName = (c: ChannelView) => c.site.replace(/^https?:\/\/([^/]+).*$/, '$1');

/** What a video of Flow takes, for whoever is about to make one. */
export function creditsNote({ most, left }: FlowVideos): string {
  if (!most) return '每段视频都要用账号里的积分，现在的设置不允许（环境变量 FLOW_MAX_CREDITS_PER_CALL 和 FLOW_ALLOW_VIDEO_SPEND）。';
  return `每段视频都要用账号里的积分，提交前会先看网页上的报价，超过 ${most} 积分就不提交。${left === undefined ? '' : `上次查到还剩 ${left} 积分。`}`;
}

export function ago(time: number): string {
  const date = new Date(time);
  const now = new Date();
  const clock = date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  const days = Math.round((new Date(now).setHours(0, 0, 0, 0) - new Date(time).setHours(0, 0, 0, 0)) / 86_400_000);
  if (now.getTime() - time < 60_000) return '刚刚';
  if (days === 0) return clock;
  if (days === 1) return `昨天 ${clock}`;
  const day = `${date.getMonth() + 1}月${date.getDate()}日`;
  return date.getFullYear() === now.getFullYear() ? `${day} ${clock}` : `${date.getFullYear()}年${day}`;
}

/** 0:04 */
export function clock(seconds: number): string {
  const s = Math.round(seconds);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export const fileSize = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);
