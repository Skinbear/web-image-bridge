/** The middle of the workbench: a batch in progress, or a single picture or video to inspect. */
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { ChannelView, ImageView, Job, JobStage, Kind } from '../studio/types.js';
import { ago, canReference, CHANNEL, CHANNELS, clock, hints, isActive, kindOf, NOUN, siteName, UNIT, useApp, useReady } from './app.js';
import { Button, Empty, Icon, Thumb, useImage } from './parts.js';

type Zoom = 'fit' | number;
const STEPS = [0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4];
const GROUNDS = [['checker', '棋盘格'], ['white', '白色'], ['black', '黑色']] as const;
const VIEW_KEY = 'web-image-studio:canvas';

interface View {
  ground: string;
  thirds: boolean;
}
function useView(): [View, (v: Partial<View>) => void] {
  const [view, setView] = useState<View>(() => {
    try {
      return { ground: 'checker', thirds: false, ...JSON.parse(localStorage.getItem(VIEW_KEY) ?? '{}') };
    } catch {
      return { ground: 'checker', thirds: false };
    }
  });
  return [view, (change) => {
    const next = { ...view, ...change };
    setView(next);
    try {
      localStorage.setItem(VIEW_KEY, JSON.stringify(next));
    } catch {
      /* only for this visit */
    }
  }];
}

/** Zoom, move and judge one picture. */
function Picture({ image, zoom, onZoom, onScale, view }: {
  image: ImageView; zoom: Zoom; onZoom: (z: Zoom) => void; onScale: (scale: number) => void; view: View;
}) {
  const url = useImage(image, 'full');
  const small = useImage(image, 'thumb');
  const stage = useRef<HTMLDivElement>(null);
  const picture = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState({ w: 0, h: 0 });
  const [loaded, setLoaded] = useState<{ url: string; w: number; h: number } | null>(null);
  const [broken, setBroken] = useState<string | null>(null);

  useLayoutEffect(() => {
    // The frame around the scrolling stage: scroll bars must not change the measure.
    const frame = stage.current!.parentElement!;
    const observer = new ResizeObserver(() => setRoom({ w: frame.clientWidth - 32, h: frame.clientHeight - 32 }));
    observer.observe(frame);
    return () => observer.disconnect();
  }, []);

  const size = image.width && image.height ? { w: image.width, h: image.height } : loaded?.url === url ? loaded : null;
  const fit = size ? Math.max(0.01, Math.min(1, room.w / size.w, room.h / size.h)) : 1;
  const scale = zoom === 'fit' ? fit : zoom;
  // Report the scale only. An effect that also handed the zoom back would undo a zoom that came in
  // before it ran, and the two would then overwrite each other for ever: the page freezes.
  useEffect(() => onScale(scale), [scale]);
  // A quick turn of the wheel sends several events before the next drawing: each one builds on the last.
  const target = useRef(scale);
  target.current = scale;

  /** Which point of the picture is at (x, y) of the window. */
  const pointAt = (x: number, y: number) => {
    const p = picture.current!.getBoundingClientRect();
    return { x, y, fx: (x - p.left) / p.width, fy: (y - p.top) / p.height };
  };
  const middle = () => {
    const s = stage.current!.getBoundingClientRect();
    return { x: s.left + s.width / 2, y: s.top + s.height / 2 };
  };
  // Zooming keeps the point under the pointer, or in the middle, where it is.
  const pointer = useRef<ReturnType<typeof pointAt> | null>(null);
  const seen = useRef({ fx: 0.5, fy: 0.5 });
  useLayoutEffect(() => {
    if (!picture.current) return;
    const a = pointer.current ?? { ...middle(), ...seen.current };
    pointer.current = null;
    const p = picture.current.getBoundingClientRect();
    stage.current!.scrollBy(p.left + a.fx * p.width - a.x, p.top + a.fy * p.height - a.y);
  }, [scale]);
  function wheel(e: WheelEvent) {
    if ((!e.ctrlKey && !e.metaKey) || !picture.current) return;
    e.preventDefault();
    target.current = Math.min(4, Math.max(Math.min(0.1, fit), target.current * Math.exp(-e.deltaY / 400)));
    pointer.current = pointAt(e.clientX, e.clientY);
    onZoom(target.current);
  }
  function drag(e: PointerEvent) {
    const el = stage.current!;
    if (e.button || e.pointerType === 'touch' || (el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight)) return;
    e.preventDefault();
    const start = { x: e.clientX + el.scrollLeft, y: e.clientY + el.scrollTop };
    const move = (m: PointerEvent) => el.scrollTo(start.x - m.clientX, start.y - m.clientY);
    el.setPointerCapture(e.pointerId);
    el.addEventListener('pointermove', move);
    el.addEventListener('lostpointercapture', () => el.removeEventListener('pointermove', move), { once: true });
  }

  const lost = image.missing || url === null || (url && broken === url);
  return (
    <div class="stage" ref={stage} data-free={zoom !== 'fit' || undefined} onWheel={wheel} onPointerDown={drag} onScroll={() => picture.current && (seen.current = pointAt(middle().x, middle().y))} onDblClick={() => onZoom(zoom === 'fit' ? 1 : 'fit')}>
      {lost
        ? <Empty icon="alert" title={image.missing ? '找不到这张图片的文件' : '这张图片暂时无法显示'}><p>{image.missing ? '它可能已被移动、改名或删除。' : '稍后再点一次试试。'}</p></Empty>
        : (
          <div class="picture" ref={picture} data-wait={!loaded || loaded.url !== url || undefined} style={size ? { width: `${size.w * scale}px`, height: `${size.h * scale}px` } : undefined}>
            {small && loaded?.url !== url && <img class="before" src={small} alt="" />}
            {url && <img src={url} alt={image.prompt ?? image.name} draggable={false} decoding="async" onError={() => setBroken(url)}
              onLoad={(e) => {
                // Shown once it is decoded, which happens beside the page: a large picture would stop it for a moment.
                const { naturalWidth: w, naturalHeight: h } = e.currentTarget;
                const show = () => setLoaded({ url, w, h });
                e.currentTarget.decode().then(show, show);
              }} />}
            {view.thirds && <span class="thirds" />}
          </div>
        )}
    </div>
  );
}

/** Films are played by the browser. Claude's page may not load one: a still there, and the user's own player. */
function Film({ video }: { video: ImageView }) {
  const { host, run } = useApp();
  const still = useImage(host.video ? undefined : video, 'view');
  const [broken, setBroken] = useState(false);
  const play = () => run('open', { target: 'player', id: video.id });
  if (video.missing || broken) {
    return (
      <Empty icon="alert" title={video.missing ? '找不到这个视频的文件' : '这个视频在这里播放不了'}>
        {video.missing ? <p>它可能已被移动、改名或删除。</p> : <Button icon="play" onClick={play}>用电脑上的播放器打开</Button>}
      </Empty>
    );
  }
  return (
    <div class="film">
      {host.video
        ? <video style={video.width && video.height ? { '--ratio': `${video.width / video.height}` } : undefined} src={host.video(video)} controls loop playsInline preload="metadata" aria-label={video.prompt ?? video.name} onError={() => setBroken(true)} />
        : <>
          {still && <img src={still} alt={video.prompt ?? video.name} />}
          <Button icon="play" look="primary" onClick={play}>用电脑上的播放器打开</Button>
        </>}
    </div>
  );
}

function ImageActions({ image, job }: { image: ImageView; job?: Job }) {
  const app = useApp();
  const { prompt } = image;
  const video = kindOf(image) === 'video';
  return (
    <div class="image-bar">
      <div class="about">
        <strong title={image.name}>{image.name}</strong>
        <small>{[image.width && image.height ? `${image.width} × ${image.height}` : '', image.durationSec ? clock(image.durationSec) : '', image.provider ? CHANNEL[image.provider] : '导入', ago(image.createdAt)].filter(Boolean).join(' · ')}</small>
      </div>
      <Button icon="star" filled={image.favorite} pressed={!!image.favorite} label={image.favorite ? '取消收藏' : '收藏'} look="plain" onClick={() => app.update([image], { favorite: !image.favorite }, image.favorite ? '已取消收藏' : '已加入收藏')} />
      {!video && <Button icon="reference" disabled={image.missing} label="设为参考图" look="plain" onClick={() => app.addReferences('image', [image])} />}
      <Button icon={video ? 'reference' : 'film'} disabled={!canReference(image)} label={video ? '续写或修改这个视频' : '用这张图生成视频'} look="plain" onClick={() => app.videoFrom([image])} />
      {prompt && <Button icon="again" label={`沿用这${video ? '个视频' : '张图'}的提示词和参数`} look="plain" onClick={() => app.reuse(job?.request ?? { ...image, prompt })} />}
      {prompt && <Button icon="copy" label="复制提示词" look="plain" onClick={() => app.copy(prompt)} />}
      {app.host.download && !image.missing && <a class="button plain round" href={app.host.download(image)} download title="下载" aria-label="下载"><Icon name="download" /></a>}
      <Button icon="folder" label="打开所在文件夹" look="plain" onClick={() => app.run('open', { target: 'image', id: image.id })} />
      <Button icon="trash" label="删除" look="plain" onClick={() => void app.remove([image])} />
    </div>
  );
}

const STAGES: Record<JobStage, string> = {
  queued: '排队中', opening: '打开网页', uploading: '上传参考文件', typing: '填写提示词', drawing: '正在生成', saving: '正在保存',
};

function Progress({ jobs }: { jobs: Job[] }) {
  const active = jobs.filter(isActive);
  const current = active.find((j) => j.status === 'running') ?? active[0];
  const done = jobs.filter((j) => j.status === 'done').length;
  const stage = current ? STAGES[current.stage ?? 'drawing'] : '已结束';
  return (
    <span class="progress" role="status" data-active={!!current || undefined}>
      {current && <span class="spinner small" />}
      {stage}{jobs.length > 1 && <span>成功 {done}/{jobs.length}</span>}
    </span>
  );
}

/** Try each column count so e.g. two portraits can sit side by side and two landscapes can stack. */
function tileSize(width: number, height: number, count: number, ratio: number, gap: number) {
  let w = 0;
  for (let columns = 1; columns <= count; columns++) {
    const rows = Math.ceil(count / columns);
    w = Math.max(w, Math.min((width + gap) / columns - gap, ((height + gap) / rows - gap) * ratio));
  }
  // Leave room for the cancel button, even for extreme custom ratios.
  return { width: `${Math.max(60, Math.floor(w))}px`, height: `${Math.max(60, Math.floor(w / ratio))}px` };
}

function Generation({ kind, jobs, thirds }: { kind: Kind; jobs: Job[]; thirds: boolean }) {
  const { state, run, show, ask } = useReady();
  const grid = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const box = grid.current!;
    const measure = () => {
      // clientWidth rounds to the nearest pixel. A fractional panel can wrap the last tile.
      const { width, height } = box.getBoundingClientRect();
      setRoom({ w: Math.floor(width), h: Math.floor(height) });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    return () => observer.disconnect();
  }, []);
  async function cancel(job: Job) {
    const work = () => run('cancel_job', { id: job.id });
    // Once it has been sent, only the waiting can be cancelled. One that waits for its turn was sent before the service was started again.
    if (!job.videoJob || !(job.status === 'queued' || job.stage === 'drawing' || job.stage === 'saving')) return work();
    await ask({
      title: '不再等待这个视频？', text: '它已经提交，网页会继续生成，用掉的积分不会退回。做好后只能到网页的项目里查看，不会保存到这台电脑。',
      ok: '不再等待', danger: true, work,
    });
  }
  const [x, y] = (jobs[0].request.aspectRatio ?? (kind === 'video' ? '16:9' : '1:1')).split(':').map(Number);
  const gap = 12;
  const size = tileSize(room.w, room.h, jobs.length, x / y, gap);
  return (
    <div ref={grid} class="generation" style={{ gap: `${gap}px` }}>
      {jobs.map((job, i) => {
        const label = `第 ${i + 1} ${UNIT[kind]}`;
        const image = state.images[job.images[0]];
        const failed = job.status === 'failed';
        const reason = failed
          ? job.error?.code === 'FLOW_PAUSED' ? '未提交' : job.error?.code === 'RECAPTCHA_UNUSUAL_ACTIVITY' ? '异常活动' : '生成失败'
          : job.status === 'canceled' ? '已取消' : job.images.length ? `${NOUN[kind]}已移除` : '已保存，未收录';
        return (
          <div class="generation-tile" key={job.id} style={{ ...size, '--delay': `${-i * 1.3}s` }}>
            {isActive(job) ? <>
              <div class="drawing" role="status" aria-label={`${label}，${STAGES[job.stage ?? 'drawing']}`}>
                {job.status === 'queued' ? <Icon name="clock" size={28} /> : (
                  <span class="sparkles" aria-hidden="true">
                    {[0, 1, 2].map((n) => <svg key={n} viewBox="0 0 48 48"><path d="M24 0Q27 21 48 24Q27 27 24 48Q21 27 0 24Q21 21 24 0Z" /></svg>)}
                  </span>
                )}
              </div>
              <Button class="cancel" label={jobs.length === 1 ? '取消任务' : `取消${label}`} icon="close" onClick={() => cancel(job)} />
            </> : (
              <button type="button" class="inspect" data-bad={failed || undefined} aria-label={image ? `查看${label}` : `${label}，${reason}，查看详情`}
                onClick={() => show(kind, { job: job.id, index: 0, detail: true })}>
                {image ? <Thumb image={image} contain /> : <><Icon name={failed ? 'alert' : 'close'} />{reason}</>}
              </button>
            )}
            {thirds && (image || isActive(job)) && <span class="thirds" />}
          </div>
        );
      })}
    </div>
  );
}

function Failure({ kind, job }: { kind: Kind; job: Job }) {
  const app = useReady();
  const { error } = job;
  const { provider = 'auto' } = job.request;
  const enabled = app.state.channels.some((c) => c.on[kind] && (provider === 'auto' || c.id === provider));
  const stopped = error?.code === 'RECAPTCHA_UNUSUAL_ACTIVITY' || error?.code === 'FLOW_PAUSED';
  /** Those that were tried. Nobody is told to sign in to a channel that had no part in it. */
  const asked = (c: ChannelView) => (error?.platforms ? error.platforms.some((p) => p.startsWith(c.label)) : c.id === (job.provider ?? provider));
  const signIn = !stopped && /AUTH|CAPTCHA|UNAVAILABLE/.test(error?.code ?? '') ? app.state.channels.filter((c) => asked(c) && ['logged_out', 'captcha_required'].includes(c.login)) : [];
  return (
    <div class="card job" data-bad={job.status === 'failed' || undefined}>
      <h2>{job.status === 'canceled' ? '任务已取消' : `没有生成${NOUN[kind]}`}</h2>
      {error && <p>{error.reason}</p>}
      {error?.platforms && <ul>{error.platforms.map((p) => <li key={p}>{p}</li>)}</ul>}
      {[error?.credits, job.note].map((text) => text && <p key={text}>{text}</p>)}
      {job.open && <p>视频可能还在网页里生成。过一会儿点「取回视频」，不会重新生成，也不会再用积分。</p>}
      {error && hints(error.recovery).map((r) => <p class="note" key={r}>{r}</p>)}
      <p class="quote">{job.request.prompt}</p>
      <div class="row">
        {signIn.map((c) => <Button key={c.id} icon="login" look="primary" disabled={!!c.busy} busy={c.busy === 'login'} onClick={() => app.login(c.id)}>{c.login === 'captcha_required' ? `去 ${c.label} 完成验证` : `登录 ${c.label}`}</Button>)}
        {job.open ? <Button icon="download" look={signIn.length ? undefined : 'primary'} onClick={() => app.run('resume_job', { id: job.id })}>取回视频</Button>
          : !stopped && enabled && <Button icon="again" onClick={() => app.generate(job.request)}>再试一次</Button>}
        {stopped && <Button icon="settings" onClick={() => app.go('settings')}>查看渠道</Button>}
        <Button icon="edit" onClick={() => app.reuse(job.request)}>{stopped ? '填回工作台' : '修改后再试'}</Button>
      </div>
    </div>
  );
}

export function Canvas({ kind, image, job, index, overview, canGoBack }: {
  kind: Kind; image?: ImageView; job?: Job; index: number; overview?: Job[]; canGoBack: boolean;
}) {
  const app = useReady();
  const [view, setView] = useView();
  const [zoom, setZoom] = useState<Zoom>('fit');
  const [scale, setScale] = useState(1);
  const frame = useRef<HTMLElement>(null);
  const [large, setLarge] = useState(false);
  useEffect(() => setZoom('fit'), [image?.id]);
  useEffect(() => {
    const changed = () => setLarge(document.fullscreenElement !== null);
    document.addEventListener('fullscreenchange', changed);
    return () => document.removeEventListener('fullscreenchange', changed);
  }, []);
  function toggleLarge() {
    if (document.fullscreenElement) void document.exitFullscreen();
    // Where the page may not use the whole screen, it uses its own area.
    else if (!large && document.fullscreenEnabled) frame.current!.requestFullscreen().catch(() => setLarge(true));
    else setLarge(!large);
  }
  const larger = STEPS.find((s) => s > scale + 0.005);
  const smaller = STEPS.findLast((s) => s < scale - 0.005);
  const percent = `${Math.round(scale * 100)}%`;
  // Background, lines and zoom are for judging a picture. A video has the controls of its player.
  const video = kind === 'video';
  const thirds = view.thirds && !video;
  const empty = !image && !job;
  const progress = overview ?? (job && isActive(job) ? [job] : undefined);

  return (
    <section class="canvas" ref={frame} data-large={large || undefined} aria-label="画布" onKeyDown={(e) => e.key === 'Escape' && setLarge(false)}>
      {!empty && <div class="tools">
        {canGoBack && job && <Button icon="library" label={`返回本批${NOUN[kind]}`} look="plain" onClick={() => app.show(kind, { job: job.id, index: 0 })} />}
        {!video && <div class="grounds" role="group" aria-label="背景">
          {GROUNDS.map(([g, label]) => <button type="button" key={g} class="ground" data-ground={g} title={`背景：${label}`} aria-label={`背景：${label}`} aria-pressed={view.ground === g} onClick={() => setView({ ground: g })} />)}
          <label class="ground" title="背景：自选颜色" data-pressed={view.ground.startsWith('#') || undefined}>
            <input type="color" aria-label="自选背景颜色" value={view.ground.startsWith('#') ? view.ground : '#7a8290'} onInput={(e) => setView({ ground: e.currentTarget.value })} />
          </label>
        </div>}
        {!video && <Button icon="thirds" label="九宫格构图线" look="plain" pressed={view.thirds} onClick={() => setView({ thirds: !view.thirds })} />}
        <span class="gap" />
        {progress && <Progress jobs={progress} />}
        {image && !video && <>
          <Button icon="minus" label="缩小" look="plain" disabled={!smaller} onClick={() => setZoom(smaller!)} />
          <select aria-label="缩放" value={zoom === 'fit' ? 'fit' : 'now'} onChange={(e) => setZoom(e.currentTarget.value === 'fit' ? 'fit' : Number(e.currentTarget.value))}>
            <option value="fit">适应窗口</option>
            {zoom !== 'fit' && <option value="now">{percent}</option>}
            {[0.25, 0.5, 1, 2, 4].map((s) => <option key={s} value={s}>{s * 100}%</option>)}
          </select>
          <Button icon="plus" label="放大" look="plain" disabled={!larger} onClick={() => setZoom(larger!)} />
        </>}
        <Button icon={large ? 'shrink' : 'expand'} label={large ? '退出全屏' : '全屏'} look="plain" onClick={toggleLarge} />
      </div>}
      <div class="frame" data-ground={empty ? 'empty' : video ? 'plain' : view.ground.startsWith('#') ? 'color' : view.ground} style={{ '--ground': view.ground }}>
        {image && video ? <Film key={image.id} video={image} />
          : image ? <Picture key={image.id} image={image} zoom={zoom} view={view} onZoom={setZoom} onScale={setScale} />
          : overview ? <Generation kind={kind} jobs={overview} thirds={thirds} />
          : job && isActive(job) ? <Generation kind={kind} jobs={[job]} thirds={thirds} />
            : job && job.status !== 'done' ? <Failure kind={kind} job={job} />
              : job && !job.images.length ? <Empty icon="folder" title={`${NOUN[kind]}已保存，素材库暂未收录`}>
                <p>可在素材库里点「扫描文件夹」重新收录。</p>
                <Button icon="folder" onClick={() => app.run('open', { target: 'folder', ...(video && job.provider ? { videosOf: job.provider } : {}) })}>打开保存文件夹</Button>
              </Empty>
              : job ? <Empty icon={video ? 'film' : 'image'} title={`${NOUN[kind]}已不在素材库里`}><p>它可能已被删除。</p></Empty>
                : <Welcome kind={kind} />}
      </div>
      {!overview && job && job.images.length > 1 && (
        <div class="strip">
          {job.images.map((id, i) => <button type="button" key={id} aria-label={`第 ${i + 1} 张`} aria-pressed={i === index} onClick={() => app.show(kind, { job: job.id, index: i, detail: true })}><Thumb image={app.state.images[id]} /></button>)}
        </div>
      )}
      {job?.fallbackReason && image && <p class="note bar">{job.fallbackReason}，这{video ? '个视频' : '张图'}由 {job.provider ? CHANNEL[job.provider] : '另一个渠道'} 完成。</p>}
      {job?.note && image && <p class="note bar" data-warn>{job.note}</p>}
      {image && <ImageActions image={image} job={job} />}
    </section>
  );
}

/** A small landscape print on the empty canvas, also available to offline sidebars. */
function Artboard({ video }: { video: boolean }) {
  return (
    <svg class="artboard" viewBox="0 0 246 158" aria-hidden="true">
      <defs>
        <linearGradient id="sky" x1="0" y1="0" x2=".25" y2="1">
          <stop stop-color="var(--sky)" /><stop offset=".55" stop-color="var(--dusk)" /><stop offset="1" stop-color="var(--peach)" />
        </linearGradient>
        <clipPath id="print"><rect x="54" y="29" width="138" height="98" rx="8" /></clipPath>
      </defs>
      <g class="prints">
        <rect x="41" y="22" width="145" height="113" rx="13" fill="var(--dusk)" transform="rotate(-13 114 79)" />
        <rect x="70" y="23" width="138" height="108" rx="13" fill="var(--peach)" transform="rotate(13 139 77)" />
        <rect x="47" y="22" width="152" height="112" rx="14" fill="var(--paper)" />
        <g clip-path="url(#print)">
          <path fill="url(#sky)" d="M54 29h138v98H54z" />
          <circle cx="146" cy="66" r="16" fill="var(--sun)" />
          <path fill="var(--dusk)" d="M54 90 80 70l18 9 12-4 36 15 37-23 10 4v58H54Z" />
          <path fill="var(--sky)" d="M54 78q15-10 39 3t43 10q35-4 56-17v56H54Z" />
          <path fill="var(--peach)" d="M54 95h138v35H54z" />
          <path fill="var(--sun)" d="M126 97h36l-22 2 18 2-38 1 20-3Zm5 8h27l-25 2Zm-8 6h17l-8 1Z" />
          <path fill="var(--ridge)" d="M54 76q25 6 41 17l25 3-41 7 37 4 15 9-35 12H54Zm139 7-23 12 15 7-32 13-7 14h47Z" />
          <path fill="var(--night)" d="M55 100q44 5 61 21l21 9H53Zm140-3q-13 10-30 12l-39 21h69Z" />
          <path stroke="var(--night)" stroke-linecap="round" fill="none" stroke-width="1.8" d="M87 56q4-1 7 3 2-5 6-5m6-7q3 0 5 3 1-4 4-4" />
          {video && <g><circle cx="123" cy="78" r="21" fill="var(--night)" opacity=".8" /><path fill="var(--sun)" d="M118 68v20l15-10Z" /></g>}
        </g>
      </g>
      <path fill="var(--accent)" d="M22 38q0-10-10-11 10 0 10-11 1 11 11 11-10 1-11 11m194 100q-1-8-9-9 8 0 9-9 1 9 9 9-8 1-9 9" />
      <path fill="var(--dusk)" d="M222 45q0-13-13-14 13 0 13-14 1 14 14 14-13 1-14 14" />
    </svg>
  );
}

/** Nothing made here yet. */
function Welcome({ kind }: { kind: Kind }) {
  const { state, login, run, go, setPicking } = useReady();
  const video = kind === 'video';
  const icon = video ? 'film' : 'image';
  const channels = state.channels.filter((c) => c.on[kind]);
  const only = channels.length === 1 ? channels[0] : undefined;
  const ready = channels.some((c) => c.login === 'logged_in');
  const checking = channels.some((c) => c.busy === 'checking');
  if (!channels.length) {
    return (
      <Empty icon={icon} title={`没有启用的${CHANNELS[kind]}`}>
        <p>在设置里启用一个，就能生成{NOUN[kind]}。</p>
        <Button icon="settings" onClick={() => go('settings')}>去设置</Button>
      </Empty>
    );
  }
  if (ready) {
    return (
      <Empty icon={icon} illustration={<Artboard video={video} />} title={video ? '创作第一段视频' : '创作第一张图片'}>
        <p>{video ? '描述镜头和动作，或拖入图片让它动起来。' : '描述想要的画面，或拖入图片作为参考。'}</p>
        <div class="row">
          <Button icon="edit" look="primary" onClick={(event) => {
            const root = (event.currentTarget as HTMLElement).getRootNode() as ShadowRoot;
            root.querySelector<HTMLTextAreaElement>('#wib-prompt')?.focus();
          }}>写提示词</Button>
          <Button icon="library" onClick={() => setPicking(kind)}>{video ? '选择参考文件' : '选择参考图'}</Button>
        </div>
      </Empty>
    );
  }
  return (
    <Empty icon={icon} illustration={<Artboard video={video} />} title={`先登录${only ? ` ${only.label}` : '一个渠道'}`}>
      <p>{NOUN[kind]}由你自己的{only ? ` ${siteName(only)} ` : ''}网页账号生成。登录一次就会记住。</p>
      <div class="row">
        {channels.map((c) => <Button key={c.id} icon="login" busy={c.busy === 'login'} disabled={!!c.busy} onClick={() => login(c.id)}>登录 {c.label}</Button>)}
      </div>
      {channels.some((c) => !c.needsConnection) && <Button look="plain" busy={checking} disabled={channels.every((c) => c.busy)} onClick={() => run('check_login', only ? { provider: only.id } : {})}>{checking ? '正在检查登录状态…' : '以前登录过？检查登录状态'}</Button>}
    </Empty>
  );
}
