/** Small building blocks. */
import { Component, h, type ComponentChildren, type FunctionComponent } from 'preact';
import { useContext, useEffect, useRef, useState } from 'preact/hooks';
import type { ChannelView, ImageSize, ImageView, Kind } from '../studio/types.js';
import { ago, clock, HostContext, useApp } from './app.js';

const ICONS = {
  library: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z',
  image: 'M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zM3 16.5l5-5 4 4 3-3 6 6M15.5 9h.01',
  play: 'M8 5.5v13l10.5-6.5z',
  film: 'M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zM10 9.2v5.6l4.8-2.8z',
  star: 'M12 3.6l2.6 5.2 5.8.9-4.2 4.1 1 5.8-5.2-2.8-5.2 2.8 1-5.8-4.2-4.1 5.8-.9z',
  settings: 'M4 7h9.5M18.5 7H20M4 17h1.5M10.5 17H20M13.5 7a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0-5 0M5.5 17a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0-5 0',
  search: 'M11 4.5a6.5 6.5 0 1 0 0 13a6.5 6.5 0 0 0 0-13zM20 20l-4.3-4.3',
  plus: 'M12 5v14M5 12h14',
  minus: 'M5 12h14',
  left: 'M15 6l-6 6 6 6',
  right: 'M9 6l6 6-6 6',
  close: 'M6 6l12 12M18 6L6 18',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  download: 'M12 4v11.5M7.5 11l4.5 4.5 4.5-4.5M5 20h14',
  upload: 'M12 16V4.5M7.5 9L12 4.5 16.5 9M5 20h14',
  folder: 'M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  trash: 'M5 7h14M10 7V4.5h4V7M7 7l.8 12a1 1 0 0 0 1 1h6.4a1 1 0 0 0 1-1L17 7M10.3 11v5M13.7 11v5',
  copy: 'M9 9h10a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1V9zM15.5 6V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v9.5a1 1 0 0 0 1 1h1',
  again: 'M4 4.5V9h4.5M4.5 9a8 8 0 0 1 15 1.5M20 19.5V15h-4.5M19.5 15a8 8 0 0 1-15-1.5',
  reference: 'M13 5H4a1 1 0 0 0-1 1v12a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-6M3 16.5l4.5-4.5 4 4 2.5-2.5 4.8 4.8M18.5 3v6M15.5 6h6',
  expand: 'M9 4H4v5M15 4h5v5M20 15v5h-5M4 15v5h5',
  shrink: 'M4 9h5V4M20 9h-5V4M15 20v-5h5M9 20v-5H4',
  thirds: 'M9 4v16M15 4v16M4 9h16M4 15h16',
  tag: 'M4 4h7.5l8.5 8.5-7.5 7.5L4 11.5zM8.2 8.2h.01',
  edit: 'M4 20h4L19 9l-4-4L4 16zM13 7l4 4',
  login: 'M14 4h5a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-5M4 12h11M11 8l4 4-4 4',
  logout: 'M10 4H5a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h5M9 12h11M16 8l4 4-4 4',
  draw: 'M5 19L14.5 9.5M17.5 3v4M15.5 5h4M19 12v3M17.5 13.5h3M8 4v3M6.5 5.5h3',
  clock: 'M12 4a8 8 0 1 0 0 16a8 8 0 0 0 0-16zM12 8v4.2l2.8 1.8',
  alert: 'M12 4.5L3 19.5h18zM12 10.5v4M12 17h.01',
  open: 'M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5',
} as const;
export type IconName = keyof typeof ICONS;

export function Icon({ name, size = 18, filled }: { name: IconName; size?: number; filled?: boolean }) {
  return (
    <svg class="icon" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" data-filled={filled || undefined}>
      <path d={ICONS[name]} />
    </svg>
  );
}

const same = (a: unknown, b: unknown) => a === b || (Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]));
/** Draws the part again only when something it was given has changed (lists: one of their members). */
export function memo<P extends object>(part: FunctionComponent<P>): FunctionComponent<P> {
  return class extends Component<P> {
    override shouldComponentUpdate(next: P) {
      const names = new Set([...Object.keys(this.props), ...Object.keys(next)]) as Set<keyof P>;
      return [...names].some((name) => !same((this.props as P)[name], next[name]));
    }
    render() {
      return h(part, this.props as P);
    }
  } as unknown as FunctionComponent<P>;
}

/** Shorter than this, a sign of work is only a flicker. */
const WORKING_MS = 500;
/** true while the last promise given to the function is not settled. */
export function useWorking(): [boolean, (work: unknown) => void] {
  const [working, setWorking] = useState(false);
  const last = useRef<unknown>(null);
  return [working, (work) => {
    if (!(work instanceof Promise)) return;
    last.current = work;
    setWorking(true);
    void Promise.allSettled([work, new Promise((resolve) => setTimeout(resolve, WORKING_MS))]).then(() => last.current === work && setWorking(false));
  }];
}

export const Spinner = () => <span class="spinner small" aria-hidden="true" />;

interface ButtonProps {
  icon?: IconName;
  /** An icon alone needs a name: shown as tooltip and read aloud. */
  label?: string;
  children?: ComponentChildren;
  look?: 'primary' | 'plain' | 'danger';
  pressed?: boolean;
  disabled?: boolean;
  filled?: boolean;
  /** Its work goes on, for example in the service. */
  busy?: boolean;
  class?: string;
  /** The button shows that it is working until a promise it gets back is settled. */
  onClick: (e: MouseEvent) => unknown;
}
export function Button({ icon, label, children, look, pressed, disabled, filled, busy, onClick, ...rest }: ButtonProps) {
  const [working, track] = useWorking();
  const active = busy || working;
  return (
    <button type="button" class={`button ${look ?? ''} ${children ? '' : 'round'} ${rest.class ?? ''}`} title={label} aria-label={label} aria-pressed={pressed}
      aria-busy={active || undefined} disabled={(disabled && !active) || undefined} aria-disabled={active || undefined} onClick={(e) => active || track(onClick(e))}>
      {active && icon !== 'again' ? <Spinner /> : icon && <Icon name={icon} filled={filled} />}
      {children}
    </button>
  );
}

/** Sends a form. */
export function Submit({ icon, busy, disabled, children }: { icon?: IconName; busy?: boolean; disabled?: boolean; children: ComponentChildren }) {
  return (
    <button type="submit" class="button primary" aria-busy={busy || undefined} disabled={disabled || busy}>
      {busy ? <Spinner /> : icon && <Icon name={icon} />}{children}
    </button>
  );
}

export function Choice<T extends string>({ name, value, options, onChange }: {
  name: string;
  value: T;
  options: readonly (readonly [T, string])[];
  onChange: (v: T) => void;
}) {
  return (
    <div class="choice" role="group" aria-label={name}>
      {options.map(([v, label]) => <button type="button" key={v} aria-pressed={v === value} onClick={() => onChange(v)}>{label}</button>)}
    </div>
  );
}

export function Switch({ checked, disabled, onChange, children, note }: {
  checked: boolean;
  disabled?: boolean;
  onChange: (v: boolean) => void;
  children: ComponentChildren;
  note?: ComponentChildren;
}) {
  return (
    <label class="switch" data-disabled={disabled || undefined}>
      <span>{children}{note && <small>{note}</small>}</span>
      <input type="checkbox" role="switch" checked={checked} disabled={disabled} onChange={(e) => onChange(e.currentTarget.checked)} />
    </label>
  );
}

/** Address of an image: at once over HTTP, after a while in Claude. null = not available. */
export function useImage(image: ImageView | undefined, size: ImageSize): string | null | undefined {
  const host = useContext(HostContext);
  const source = image && !image.missing ? host.image(image, size) : null;
  const [loaded, setLoaded] = useState<{ source: unknown; url: string | null }>();
  useEffect(() => {
    if (typeof source === 'string' || !source) return;
    let gone = false;
    void source.then((url) => gone || setLoaded({ source, url }));
    return () => {
      gone = true;
    };
  }, [source]);
  if (typeof source === 'string' || !source) return source;
  return loaded?.source === source ? loaded.url : undefined;
}

/** The service makes small copies in the background. Until then an address answers "later". */
const AGAIN_MS = [300, 300, 400, 500, 700, 1000, 1500, 2500, 5000, 10_000, 20_000, 40_000, 60_000];

/** Fills its box. The box keeps its size while the picture is on its way. */
export const Thumb = memo(function Thumb({ image, contain }: { image?: ImageView; contain?: boolean }) {
  const url = useImage(image, 'thumb');
  const [tried, setTried] = useState<{ url: string; failed: number; waiting: boolean }>();
  const [ready, setReady] = useState<string>();
  const now = url && tried?.url === url ? tried : undefined;
  const lost = url === null || (now && now.failed > AGAIN_MS.length);
  const failed = now?.failed ?? 0;
  useEffect(() => {
    if (!now?.waiting || lost) return;
    const timer = setTimeout(() => setTried({ ...now, waiting: false }), AGAIN_MS[failed - 1]);
    return () => clearTimeout(timer);
  }, [now]);
  return (
    <span class="thumb" data-contain={contain || undefined} data-wait={(!lost && ready !== url) || undefined}>
      {lost ? <Icon name={image?.missing ? 'alert' : 'image'} />
        : url && !now?.waiting && <img src={failed ? `${url}&try=${failed}` : url} alt="" loading="lazy" decoding="async" draggable={false} onLoad={() => setReady(url)}
          // Only the service can do better the next time. A picture that is part of the page cannot.
          onError={() => setTried({ url, failed: /^(data|blob):/.test(url) ? Infinity : failed + 1, waiting: true })} />}
      {image?.kind === 'video' && <span class="length"><Icon name="play" size={12} filled />{!!image.durationSec && <b>{clock(image.durationSec)}</b>}</span>}
    </span>
  );
});

export function Empty({ icon, title, children, illustration }: { icon: IconName; title: string; children?: ComponentChildren; illustration?: ComponentChildren }) {
  return (
    <div class="empty">
      {illustration ?? <Icon name={icon} size={32} />}
      <strong>{title}</strong>
      {children}
    </div>
  );
}

/** A modal <dialog>; Esc and a click beside it close it. */
export function Dialog({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ComponentChildren; wide?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog ref={ref} class={wide ? 'wide' : ''} aria-label={title} onCancel={(e) => {
      e.preventDefault();
      onClose();
    }} onMouseDown={(e) => e.target === ref.current && onClose()}>
      <div class="dialog">
        <header><h2>{title}</h2><Button icon="close" label="关闭" look="plain" onClick={onClose} /></header>
        {children}
      </div>
    </dialog>
  );
}

export function QuestionDialog() {
  const question = useApp().values.question.use();
  const [option, setOption] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setOption(false);
    setBusy(false);
  }, [question]);
  if (!question) return null;
  const cancel = () => busy || question.answer(null);
  async function agree() {
    setBusy(true);
    await question!.work?.({ option });
    question!.answer({ option });
  }
  return (
    <Dialog title={question.title} onClose={cancel}>
      {question.text && !option && <p>{question.text}</p>}
      {question.option && <label class="check"><input type="checkbox" checked={option} disabled={busy} onChange={(e) => setOption(e.currentTarget.checked)} />{question.option}</label>}
      <footer>
        <Button disabled={busy} onClick={cancel}>取消</Button>
        <Button look={question.danger && !option ? 'danger' : 'primary'} busy={busy} onClick={() => void agree()}>{option ? '移除' : question.ok}</Button>
      </footer>
    </Dialog>
  );
}

export function Toasts() {
  const { values, closeToast } = useApp();
  const toasts = values.toasts.use();
  return (
    <div class="toasts" role="status" aria-live="polite">
      {toasts.map((t) => (
        <div class="toast" key={t.id} data-bad={t.bad || undefined}>
          <Icon name={t.bad ? 'alert' : 'check'} />
          <span>{t.text}{t.detail && <small>{t.detail}</small>}</span>
          {t.action && <Button onClick={() => {
            closeToast(t.id);
            t.action!.run();
          }}>{t.action.label}</Button>}
          <Button icon="close" label="关闭提示" look="plain" onClick={() => closeToast(t.id)} />
        </div>
      ))}
    </div>
  );
}

/** One short word about a channel as a maker of pictures or of videos, with its colour. */
export function channelStatus(c: ChannelView, kind: Kind): { tone: 'ok' | 'warn' | 'bad' | 'idle'; text: string } {
  if (c.busy === 'login') return { tone: 'warn', text: '登录窗口已打开' };
  if (c.busy === 'logout') return { tone: 'idle', text: '正在退出…' };
  if (c.busy === 'checking') return { tone: 'idle', text: '正在检查…' };
  if (!c.on[kind]) return { tone: 'idle', text: '已停用' };
  if (c.pausedAt) return { tone: 'warn', text: '已暂停提交' };
  // Who does without Flow or Muse has nothing to repair.
  if (c.login === 'logged_out') return { tone: c.needsConnection ? 'idle' : 'bad', text: '未登录' };
  if (c.login === 'captcha_required') return { tone: 'bad', text: '需要人机验证' };
  if (kind === 'image' ? c.cooldown : c.videoCooldown) return { tone: 'warn', text: '额度用完' };
  if (c.login === 'logged_in') return { tone: 'ok', text: '已登录' };
  return { tone: 'idle', text: '未检查' };
}

export function Status({ channel, kind, time }: { channel: ChannelView; kind: Kind; time?: boolean }) {
  const { tone, text } = channelStatus(channel, kind);
  return <span class="status" data-tone={tone} data-busy={!!channel.busy || undefined}>{text}{time && channel.checkedAt && !channel.busy ? <small> · {ago(channel.checkedAt)}</small> : null}</span>;
}

/** A hidden file field behind a normal button. */
export function FileButton({ children, look, videos, references, onFiles }: { children: ComponentChildren; look?: 'primary'; videos?: boolean; references?: boolean; onFiles: (files: File[]) => unknown }) {
  const input = useRef<HTMLInputElement>(null);
  const [working, track] = useWorking();
  const clips = videos ? ',video/mp4,video/quicktime' + (references ? '' : ',video/webm') : '';
  return (
    <>
      <Button icon="upload" look={look} busy={working} onClick={() => input.current!.click()}>{children}</Button>
      <input ref={input} type="file" accept={`image/png,image/jpeg,image/webp,image/gif,image/avif${clips}`} multiple hidden onChange={(e) => {
        const files = [...(e.currentTarget.files ?? [])];
        e.currentTarget.value = '';
        if (files.length) track(onFiles(files));
      }} />
    </>
  );
}

/** The pictures and videos of a drop or a paste. */
export const mediaFiles = (data: DataTransfer | null) => [...(data?.files ?? [])].filter((f) => /^(image|video)\//.test(f.type));

/** Files may be dropped on the element these handlers are given to. */
export function useDrop(onFiles: (files: File[]) => void) {
  const [over, setOver] = useState(false);
  const hasFiles = (e: DragEvent) => !!e.dataTransfer?.types.includes('Files');
  return {
    'data-over': over || undefined,
    onDragOver: (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      setOver(true);
    },
    onDragLeave: (e: DragEvent) => {
      if (!(e.currentTarget as Element).contains(e.relatedTarget as Node | null)) setOver(false);
    },
    onDrop: (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.stopPropagation();
      setOver(false);
      onFiles(mediaFiles(e.dataTransfer));
    },
  };
}
