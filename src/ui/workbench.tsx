/** History, canvas and form. Pictures and videos have a workbench each. */
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { ImageView, Job, Kind } from '../studio/types.js';
import { ago, CHANNEL, isActive, kindOf, NOUN, UNIT, useReady, type App } from './app.js';
import { Canvas } from './canvas.js';
import { Composer } from './composer.js';
import { Button, Icon, memo, Thumb, useDrop } from './parts.js';

/** The service lists jobs newest first. Keep batches in that order, but pictures in submission order. */
function historyOf(jobs: Job[]) {
  const groups = new Map<string, Job[]>();
  for (const job of jobs) {
    const key = job.batchId ?? job.id;
    const group = groups.get(key);
    if (group) group.unshift(job);
    else groups.set(key, [job]);
  }
  return groups;
}

/** Drawn again only for news about this submission. `when` is given as text: it changes with the clock. */
const Entry = memo(function Entry({ jobs, images, when, current, show }: { jobs: Job[]; images: (ImageView | undefined)[]; when: string; current: boolean; show: App['show'] }) {
  const first = jobs[0];
  const { prompt } = first.request;
  const kind = kindOf(first.request);
  const unit = UNIT[kind];
  const failed = jobs.filter((j) => j.status === 'failed').length;
  const channel = first.provider && jobs.every((j) => j.provider === first.provider) && CHANNEL[first.provider];
  let status = jobs.every((j) => j.status === 'canceled') ? '已取消' : channel;
  if (jobs.some(isActive)) status = jobs.some((j) => j.status === 'running') ? '生成中' : '排队中';
  else if (failed) status = jobs.length > 1 ? `${failed} ${unit}失败` : '失败';
  const info = [jobs.length > 1 && `${jobs.length} ${unit}`, status, when].filter(Boolean).join(' · ');
  return (
    <li>
      <button type="button" aria-current={current || undefined} title={prompt}
        aria-label={`${prompt}，${info}${jobs.some(isActive) ? '，生成中' : ''}`} onClick={() => show(kind, { job: first.id, index: 0 })}>
        <span class="history-images" data-count={jobs.length}>
          {jobs.map((job, i) => job.images.length
            ? <Thumb key={job.id} image={images[i]} />
            : <span key={job.id} class="thumb" data-busy={isActive(job) || undefined}><Icon name={isActive(job) ? kind === 'video' ? 'film' : 'draw' : job.status === 'failed' ? 'alert' : 'close'} /></span>)}
        </span>
        <span class="words"><span>{prompt}</span><small data-bad={!!failed || undefined}>{info}</small></span>
      </button>
    </li>
  );
});

function History({ kind, groups, current }: { kind: Kind; groups: Map<string, Job[]>; current?: string }) {
  const { state, show, run, ask } = useReady();
  const [open, setOpen] = useState(true);
  // Keep partially completed batches intact when clearing past submissions.
  const finished = [...groups.values()].filter((jobs) => !jobs.some(isActive)).flat();
  async function clear() {
    await ask({ title: `清空${NOUN[kind]}的生成历史？`, text: `只清除当前列出的已结束任务，较早的记录可能会重新显示。${NOUN[kind]}仍在素材库里。`, ok: '清空', work: () => run('delete_jobs', { ids: finished.map((j) => j.id) }) });
  }
  return (
    <aside class="history" data-open={open || undefined} aria-label="生成历史">
      <header>
        <Button icon={open ? 'left' : 'right'} label={open ? '收起历史' : '展开历史'} look="plain" pressed={open} onClick={() => setOpen(!open)} />
        <h2>历史 <small>{groups.size}</small></h2>
        {finished.length > 0 && <Button icon="trash" label="清空历史" look="plain" onClick={() => void clear()} />}
      </header>
      <ul>
        {[...groups].map(([id, jobs]) => <Entry key={id} jobs={jobs} images={jobs.map((j) => state.images[j.images[0]])} when={ago(jobs[0].createdAt)} current={id === current} show={show} />)}
      </ul>
    </aside>
  );
}

export function Workbench({ kind }: { kind: Kind }) {
  const app = useReady();
  const { state } = app;
  const shown = app.shown[kind];
  const bench = useRef<HTMLDivElement>(null);
  const jobs = useMemo(() => state.jobs.filter((j) => kindOf(j.request) === kind), [state.jobs]);
  const groups = useMemo(() => historyOf(jobs), [jobs]);
  const chosen = shown && 'job' in shown ? jobs.find((j) => j.id === shown.job) : undefined;
  // Nothing chosen yet, or the job is no longer listed: the newest one.
  const job = shown && 'image' in shown ? undefined : chosen ?? jobs[0];
  const current = job?.batchId ?? job?.id;
  const batch = current ? groups.get(current) : undefined;
  const detail = chosen && shown && 'job' in shown && shown.detail;
  const overview = batch && batch.length > 1 && !detail ? batch : undefined;
  const index = chosen && shown && 'index' in shown ? Math.min(shown.index, Math.max(0, chosen.images.length - 1)) : 0;
  const image = shown && 'image' in shown ? shown.image : !overview && job ? state.images[job.images[index]] : undefined;
  const drop = useDrop((files) => void app.upload(files).then((added) => added.length && app.addReferences(kind, added)));
  // In a narrow sidebar the form sits below the canvas. Bring a new submission into view.
  useEffect(() => bench.current?.scrollTo({ top: 0 }), [current]);
  return (
    <div class="workbench" ref={bench} data-history={!!groups.size || undefined} {...drop}>
      {groups.size > 0 && <History kind={kind} current={current} groups={groups} />}
      <Canvas kind={kind} image={image} job={job} index={index} overview={overview} canGoBack={!!detail && !!batch && batch.length > 1} />
      <Composer kind={kind} />
      {drop['data-over'] && <div class="drop-hint">松开鼠标，作为参考加入</div>}
    </div>
  );
}
