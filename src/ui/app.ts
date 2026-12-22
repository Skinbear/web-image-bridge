/** State and actions that all parts of the page share. */
import { createContext } from 'preact';
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { Channel, ChannelChoice, GenerateRequest, ImageView, Job, OpName, Ops, StudioState } from '../studio/types.js';
import { failure, OpError, type Host } from './host.js';

export type Tab = 'library' | 'workbench' | 'favorites' | 'settings';

/** What the generation panel holds. undefined = as in the settings. */
export interface Draft {
  kind: 'text' | 'image';
  prompt: string;
  provider: ChannelChoice;
  allowFallback?: boolean;
  aspectRatio?: string;
  mode?: string;
  reasoning?: GenerateRequest['reasoning'];
  references: ImageView[];
  count: number;
}
const EMPTY: Draft = { kind: 'text', prompt: '', provider: 'auto', references: [], count: 1 };
const DRAFT_KEY = 'web-image-studio:draft';
export const MAX_REFERENCES = 10;

/** On the canvas: a job (progress, results or failure) or one image of the library. */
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
  };
}

/** Earlier pages stored the ChatGPT reasoning choice in the model field. */
function pickerValues({ provider, mode, reasoning }: Pick<GenerateRequest, 'provider' | 'mode' | 'reasoning'>) {
  if (provider === 'chatgpt' && (mode === 'instant' || mode === 'thinking')) {
    return { mode: undefined, reasoning: reasoning ?? (mode === 'instant' ? 'instant' : 'medium') } as const;
  }
  return { mode, reasoning };
}

function readDraft(): Draft {
  try {
    const saved = JSON.parse(localStorage.getItem(DRAFT_KEY) ?? '{}') as Partial<Draft>;
    return { ...EMPTY, ...saved, ...pickerValues(saved), references: Array.isArray(saved.references) ? saved.references : [] };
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
        if (rev && document.hidden && host.kind !== 'web') await new Promise((resolve) => document.addEventListener('visibilitychange', resolve, { once: true }));
        if (gone) return;
        try {
          const next = await host.call('state', rev ? { since: rev, waitMs: 25_000 } : {});
          if (gone) return;
          if (next.rev !== rev) setState((old) => keepState(old, next));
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
let lastTab: Tab = 'workbench';

export function useStudio(host: Host) {
  const { state, problem, submitted, wake } = useStudioState(host);
  const [tab, setTab] = useState(lastTab);
  lastTab = tab;
  const [values] = useState(() => ({ draft: changing(readDraft()), toasts: changing<Toast[]>([]), question: changing<Question | null>(null) }));
  const [shown, show] = useState<Shown>(null);
  const [picking, setPicking] = useState(false);
  const lastToast = useRef(0);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const stop = values.draft.watch(() => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        try {
          localStorage.setItem(DRAFT_KEY, JSON.stringify(values.draft.get()));
        } catch {
          /* no storage here: the draft lives as long as the page */
        }
      }, 300);
    });
    return stop;
  }, [values]);

  const actions = useMemo(() => {
    const { set: setToasts } = values.toasts;
    const { set: setWholeDraft } = values.draft;
    const closeToast = (id: number) => setToasts((all) => all.filter((t) => t.id !== id));
    function toast(t: Omit<Toast, 'id'> | string) {
      const added = { ...(typeof t === 'string' ? { text: t } : t), id: ++lastToast.current };
      setToasts((all) => [...all.filter((o) => o.text !== added.text).slice(-2), added]);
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
    const setDraft = (patch: Partial<Draft>) => setWholeDraft((d) => ({ ...d, ...patch }));
    function addReferences(images: ImageView[]) {
      setWholeDraft((d) => {
        const all = [...d.references, ...images.filter((i) => !d.references.some((r) => r.id === i.id))];
        if (all.length > MAX_REFERENCES) toast({ text: `最多 ${MAX_REFERENCES} 张参考图，多出的没有加入。`, bad: true });
        return { ...d, kind: 'image', references: all.slice(0, MAX_REFERENCES) };
      });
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
      toast, closeToast, fail, run, ask, setDraft, addReferences, upload, show,
      setPicking,
      go: setTab,
      clearDraft: () => setWholeDraft((d) => ({ ...d, prompt: '', references: [] })),
      openImage(image: ImageView) {
        show({ image });
        setTab('workbench');
      },
      async update(images: ImageView[], change: Omit<Ops['update_images'][0], 'ids'>, done?: string): Promise<boolean> {
        const updated = await run('update_images', { ids: images.map((i) => i.id), ...change }, done);
        const fresh = (old: ImageView) => updated?.find((i) => i.id === old.id) ?? old;
        show((s) => (s && 'image' in s ? { image: fresh(s.image) } : s));
        return !!updated;
      },
      /** true when the images are gone. */
      async remove(images: ImageView[]): Promise<boolean> {
        const one = images.length === 1;
        let done: Ops['delete_images'][1] | undefined;
        const a = await ask({
          title: one ? '删除这张图片？' : `删除这 ${images.length} 张图片？`,
          text: '文件会移到系统回收站，可以从那里还原。',
          ok: '删除', danger: true, option: '只从素材库移除，文件留在原文件夹',
          work: async ({ option }) => {
            done = await run('delete_images', { ids: images.map((i) => i.id), keepFiles: option }, option ? '已从素材库移除' : '已移到回收站');
          },
        });
        if (!a || !done) return false;
        const gone = (i: ImageView) => images.some((o) => o.id === i.id);
        setWholeDraft((d) => ({ ...d, references: d.references.filter((r) => !gone(r)) }));
        show((s) => (s && 'image' in s && gone(s.image) ? null : s));
        return true;
      },
      /** Put the choices of an earlier image back into the panel. */
      async reuse(from: Pick<GenerateRequest, 'prompt' | 'provider' | 'aspectRatio' | 'references' | 'mode' | 'reasoning' | 'allowFallback'>) {
        const ids = from.references ?? [];
        // Library results are newest first. "First picture" in the prompt must keep its meaning.
        const items = ids.length ? (await run('list_images', { ids }))?.items ?? [] : [];
        const references = ids.map((id) => items.find((item) => item.id === id)).filter((item) => item !== undefined);
        if (references.length < ids.length) toast({ text: '有参考图已不在素材库里。', bad: true });
        setWholeDraft((d) => ({
          ...d, prompt: from.prompt, provider: from.provider ?? 'auto', aspectRatio: from.aspectRatio, ...pickerValues(from),
          allowFallback: from.allowFallback, references, kind: ids.length ? 'image' : 'text',
        }));
        setTab('workbench');
      },
      async generate(request: GenerateRequest) {
        const jobs = await run('generate', request);
        if (jobs?.length) {
          submitted(jobs);
          show({ job: jobs[0].id, index: 0 });
          setTab('workbench');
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

  return useMemo(() => ({ host, state, problem, tab, shown, picking, values, ...actions }), [host, state, problem, tab, shown, picking, values, actions]);
}

export type App = ReturnType<typeof useStudio>;
export const AppContext = createContext<App>(null as unknown as App);
export const useApp = () => useContext(AppContext);
/** Never changes. A picture needs only this, and is not drawn again with every news. */
export const HostContext = createContext<Host>(null as unknown as Host);
export const useDraft = () => useApp().values.draft.use();
/** For parts that are only shown once the state has arrived. */
export function useReady(): App & { state: StudioState } {
  return useApp() as App & { state: StudioState };
}

/** Error reports also serve the command line. A page has buttons for those steps. */
export const hints = (recovery: readonly string[]) => recovery.filter((l) => !/终端运行|PowerShell|CLI|config\/|timeout_ms/.test(l));

export const isActive = (job: Job) => job.status === 'queued' || job.status === 'running';
export const CHANNEL: Record<Channel, string> = { chatgpt: 'ChatGPT', gemini: 'Gemini' };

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

export const fileSize = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);
