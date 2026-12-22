/** The image library: search, filters, details, several images at once. */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { Channel, ImageView, LibraryPage, LibraryQuery } from '../studio/types.js';
import { ago, CHANNEL, fileSize, keepAll, MAX_REFERENCES, useApp, useDraft, useReady } from './app.js';
import type { Host } from './host.js';
import { Button, Choice, Dialog, Empty, FileButton, Icon, memo, Spinner, Submit, Thumb, useDrop, useWorking } from './parts.js';

const PAGE = 90;
/** The service gives at most this many at once. */
const MOST = 200;

interface Loaded extends LibraryPage {
  key: string;
  rev: string;
  scroll?: number;
}
/** What each search showed last. Coming back to it shows that at once, and asks again only when the library has changed. */
const remembered = new WeakMap<Host, Map<string, Loaded>>();
function memoryOf(host: Host): Map<string, Loaded> {
  if (!remembered.has(host)) remembered.set(host, new Map());
  return remembered.get(host)!;
}

function useLibrary(query: LibraryQuery) {
  const { host, state, fail } = useReady();
  const { libraryRev: rev } = state;
  const memory = memoryOf(host);
  const key = JSON.stringify(query);
  const [result, setResult] = useState<Loaded | undefined>();
  const [wanted, setWanted] = useState({ key, size: 0 });
  const [loading, setLoading] = useState(false);
  const known = memory.get(key);
  const size = Math.max(PAGE, wanted.key === key ? wanted.size : 0, known?.items.length ?? 0);
  useEffect(() => {
    const complete = (l: Loaded | undefined) => l?.rev === rev && l.items.length >= Math.min(size, l.total);
    if (complete(memory.get(key))) return setLoading(false);
    let gone = false;
    const load = async () => {
      const old = memory.get(key);
      // More of the same list: only what is missing.
      const items = old?.rev === rev ? [...old.items] : [];
      let page: LibraryPage;
      do {
        page = await host.call('list_images', { ...query, offset: items.length, limit: Math.min(MOST, size - items.length) });
        items.push(...page.items);
      } while (!gone && page.items.length && items.length < Math.min(size, page.total));
      if (gone) return;
      const next = { ...page, items: keepAll(old?.items ?? [], items), key, rev, scroll: old?.scroll };
      memory.delete(key);
      memory.set(key, next);
      if (memory.size > 12) memory.delete(memory.keys().next().value!);
      setResult(next);
      setLoading(false);
    };
    setLoading(true);
    // A short pause: the search text is still being typed.
    const timer = setTimeout(() => void load().catch((e) => {
      if (gone) return;
      setLoading(false);
      fail(e);
    }), result && result.key !== key ? 250 : 0);
    return () => {
      gone = true;
      clearTimeout(timer);
    };
  }, [key, size, rev]);
  const shown = known ?? result;
  return {
    items: shown?.items ?? [], total: shown?.total ?? 0, tags: shown?.tags ?? [], ready: !!shown, loading, known,
    more: () => setWanted({ key, size: (shown?.items.length ?? 0) + PAGE }),
  };
}

/** Reports when the end of the list comes into view. */
function End({ onSeen }: { onSeen: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const seen = useRef(onSeen);
  seen.current = onSeen;
  useEffect(() => {
    const observer = new IntersectionObserver((all) => all.some((e) => e.isIntersecting) && seen.current(), { rootMargin: '600px' });
    observer.observe(ref.current!);
    return () => observer.disconnect();
  }, []);
  return <div class="end" ref={ref}><Spinner />正在加载更多…</div>;
}

const Cell = memo(function Cell({ image, chosen, pressed, onClick }: { image: ImageView; chosen: boolean; pressed: boolean; onClick: (i: ImageView, e: MouseEvent) => void }) {
  return (
    <li data-chosen={chosen || undefined}>
      <button type="button" class="cell" aria-pressed={pressed} title={image.prompt ?? image.name} onClick={(e) => onClick(image, e)}>
        <Thumb image={image} />
        <span class="name">{image.name}</span>
      </button>
      {chosen && <span class="mark"><Icon name="check" size={14} /></span>}
      {image.favorite && <span class="fav"><Icon name="star" size={14} filled /></span>}
    </li>
  );
});

function Grid({ items, chosen, current, onClick }: { items: ImageView[]; chosen?: ReadonlySet<string>; current?: string; onClick: (i: ImageView, e: MouseEvent) => void }) {
  const latest = useRef(onClick);
  latest.current = onClick;
  const click = useCallback((i: ImageView, e: MouseEvent) => latest.current(i, e), []);
  return (
    <ul class="grid">
      {items.map((i) => <Cell key={i.id} image={i} chosen={!!chosen?.has(i.id)} pressed={chosen?.size ? chosen.has(i.id) : i.id === current} onClick={click} />)}
    </ul>
  );
}

/** In place of the pictures while the first of them are on their way. */
const Placeholders = () => <ul class="grid" aria-hidden="true">{Array.from({ length: 12 }, (_, i) => <li key={i}><span class="cell"><span class="thumb" data-wait /></span></li>)}</ul>;

function Tags({ image }: { image: ImageView }) {
  const { update } = useApp();
  const [text, setText] = useState('');
  const tags = image.tags ?? [];
  function add() {
    const added = text.split(/[,，、\s]+/).filter(Boolean).map((t) => t.slice(0, 30));
    setText('');
    if (added.length) void update([image], { addTags: added });
  }
  return (
    <div class="tags">
      {tags.map((t) => <span class="tag" key={t}>{t}<button type="button" aria-label={`移除标签 ${t}`} onClick={() => void update([image], { tags: tags.filter((o) => o !== t) })}><Icon name="close" size={12} /></button></span>)}
      <input aria-label="添加标签" placeholder="加标签，回车确认" value={text} onInput={(e) => setText(e.currentTarget.value)} onBlur={add} onKeyDown={(e) => {
        if (e.key !== 'Enter' || e.isComposing) return;
        e.preventDefault();
        add();
      }} />
    </div>
  );
}

function Details({ image, onClose, onOther }: { image: ImageView; onClose: () => void; onOther: (i: ImageView) => void }) {
  const app = useReady();
  const [from, setFrom] = useState<ImageView[]>([]);
  const sources = image.references?.join();
  useEffect(() => {
    let gone = false;
    setFrom([]);
    if (image.references?.length) void app.host.call('list_images', { ids: image.references }).then((p) => gone || setFrom(p.items), () => undefined);
    return () => {
      gone = true;
    };
  }, [image.id, sources]);
  const { prompt } = image;
  return (
    <aside class="details" aria-label="图片详情">
      <header>
        <input class="title" aria-label="名称" key={image.id + image.name} defaultValue={image.name} maxLength={100} onKeyDown={(e) => e.key === 'Enter' && !e.isComposing && e.currentTarget.blur()} onBlur={(e) => {
          const name = e.currentTarget.value.trim();
          if (!name) e.currentTarget.value = image.name;
          else if (name !== image.name) void app.update([image], { name });
        }} />
        <Button icon="close" label="关闭详情" look="plain" onClick={onClose} />
      </header>
      <button type="button" class="preview" title="在工作台打开" onClick={() => app.openImage(image)}><Thumb image={image} contain /></button>
      {image.missing && <p class="note" data-bad>找不到这张图片的文件，它可能已被移动或删除。</p>}
      <div class="row">
        <Button icon="open" look="primary" onClick={() => app.openImage(image)}>在工作台打开</Button>
        <Button icon="reference" onClick={() => {
          app.addReferences([image]);
          app.go('workbench');
        }}>设为参考图</Button>
      </div>
      <div class="row icons">
        <Button icon="star" filled={image.favorite} pressed={!!image.favorite} label={image.favorite ? '取消收藏' : '收藏'} onClick={() => void app.update([image], { favorite: !image.favorite })} />
        {app.host.download && !image.missing && <a class="button round" href={app.host.download(image)} download title="下载" aria-label="下载"><Icon name="download" /></a>}
        <Button icon="folder" label="打开所在文件夹" onClick={() => app.run('open', { target: 'image', id: image.id })} />
        <Button icon="copy" label="复制文件路径" onClick={() => void app.copy(image.path)} />
        <Button icon="trash" label="删除" onClick={() => void app.remove([image]).then((gone) => gone && onClose())} />
      </div>
      {prompt && (
        <section>
          <div class="field-head"><h3>提示词</h3>
            <Button look="plain" onClick={() => void app.copy(prompt)}>复制</Button>
            <Button look="plain" onClick={() => app.reuse({ ...image, prompt })}>沿用</Button>
          </div>
          <p class="quote long">{prompt}</p>
        </section>
      )}
      {from.length > 0 && <section><h3>参考图</h3><div class="strip">{from.map((i) => <button type="button" key={i.id} title={i.name} onClick={() => onOther(i)}><Thumb image={i} /></button>)}</div></section>}
      <section><h3>标签</h3><Tags image={image} key={image.id} /></section>
      <dl>
        <dt>来源</dt><dd>{image.source === 'imported' ? '导入' : image.provider ? `${CHANNEL[image.provider]} 生成` : '生成'}</dd>
        {image.width && image.height && <><dt>尺寸</dt><dd>{image.width} × {image.height}</dd></>}
        <dt>大小</dt><dd>{fileSize(image.bytes)}</dd>
        <dt>时间</dt><dd>{ago(image.createdAt)}</dd>
        <dt>文件</dt><dd class="path">{image.path}</dd>
      </dl>
    </aside>
  );
}

type Filter = NonNullable<LibraryQuery['filter']>;

export function Library({ favorites }: { favorites?: boolean }) {
  const app = useReady();
  const [query, setQuery] = useState<LibraryQuery>({ filter: favorites ? 'favorite' : 'all', sort: 'newest' });
  const change = (patch: LibraryQuery) => setQuery((q) => ({ ...q, ...patch }));
  const { items, total, tags, ready, loading, known, more } = useLibrary(query);
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (known?.scroll) list.current!.scrollTop = known.scroll;
  }, []);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [several, setSeveral] = useState(false);
  const [open, setOpen] = useState<ImageView | null>(null);
  const [tagging, setTagging] = useState(false);
  const last = useRef<string | null>(null);
  const picked = items.filter((i) => chosen.has(i.id));
  const shown = open && (items.find((i) => i.id === open.id) ?? open);
  const drop = useDrop(add);

  async function add(files: File[]) {
    const added = await app.upload(files);
    if (added.length) app.toast(`已导入 ${added.length} 张图片`);
  }
  function click(i: ImageView, e: MouseEvent) {
    if (!several && !e.ctrlKey && !e.metaKey && !e.shiftKey) return setOpen(i);
    const next = new Set(chosen);
    const [a, b] = [items.findIndex((o) => o.id === last.current), items.indexOf(i)];
    if (e.shiftKey && a >= 0) for (const o of items.slice(Math.min(a, b), Math.max(a, b) + 1)) next.add(o.id);
    else next.has(i.id) ? next.delete(i.id) : next.add(i.id);
    last.current = i.id;
    setSeveral(true);
    setOpen(null);
    setChosen(next);
  }
  function leave() {
    setSeveral(false);
    setChosen(new Set());
  }
  async function scan() {
    const found = await app.run('scan_folder', {});
    if (found) app.toast(found.added ? `从输出文件夹加入了 ${found.added} 张图片` : '输出文件夹里没有新图片');
  }

  const filtered = !!(query.query || query.provider || query.tag || (!favorites && query.filter !== 'all'));
  return (
    <div class="library" {...drop}>
      <div class="browse">
        <div class="bar">
          <label class="search" data-busy={(loading && ready) || undefined}>{loading && ready ? <Spinner /> : <Icon name="search" />}<input type="search" aria-label="搜索素材" placeholder="搜索名称、提示词、标签" value={query.query ?? ''} onInput={(e) => change({ query: e.currentTarget.value || undefined })} /></label>
          {!favorites && <Choice<Filter> name="来源" value={query.filter ?? 'all'} options={[['all', '全部'], ['generated', '生成'], ['imported', '导入'], ['favorite', '收藏']]} onChange={(filter) => change({ filter })} />}
          <select aria-label="渠道" value={query.provider ?? ''} onChange={(e) => change({ provider: (e.currentTarget.value || undefined) as Channel | undefined })}>
            <option value="">所有渠道</option><option value="chatgpt">ChatGPT</option><option value="gemini">Gemini</option>
          </select>
          <select aria-label="排序" value={query.sort} onChange={(e) => change({ sort: e.currentTarget.value as 'newest' | 'oldest' })}>
            <option value="newest">最新在前</option><option value="oldest">最早在前</option>
          </select>
          <span class="gap" />
          <Button icon="check" pressed={several} onClick={() => (several ? leave() : (setSeveral(true), setOpen(null)))}>多选</Button>
          {!favorites && <Button icon="folder" onClick={scan} label="把输出文件夹里还没收录的图片加进来">扫描文件夹</Button>}
          {!favorites && <FileButton look="primary" onFiles={add}>导入图片</FileButton>}
        </div>
        {tags.length > 0 && (
          <div class="tags filter" role="group" aria-label="标签">
            {tags.slice(0, 30).map((t) => <button type="button" class="tag" key={t.name} aria-pressed={query.tag === t.name} onClick={() => change({ tag: query.tag === t.name ? undefined : t.name })}>{t.name}<small>{t.count}</small></button>)}
          </div>
        )}
        {several && (
          <div class="bar chosen">
            <strong>已选 {picked.length} 张</strong>
            <Button look="plain" onClick={() => setChosen(new Set(items.map((i) => i.id)))}>全选</Button>
            <span class="gap" />
            <Button icon="star" disabled={!picked.length} onClick={() => app.update(picked, { favorite: !picked.every((i) => i.favorite) }).then(leave)}>{picked.length && picked.every((i) => i.favorite) ? '取消收藏' : '收藏'}</Button>
            <Button icon="tag" disabled={!picked.length} onClick={() => setTagging(true)}>加标签</Button>
            <Button icon="reference" disabled={!picked.length} onClick={() => {
              app.addReferences(picked);
              app.go('workbench');
            }}>设为参考图</Button>
            <Button icon="trash" disabled={!picked.length} onClick={() => void app.remove(picked).then((gone) => gone && leave())}>删除</Button>
            <Button icon="close" label="退出多选" look="plain" onClick={leave} />
          </div>
        )}
        <div class="scroll" ref={list} onScroll={(e) => known && (known.scroll = e.currentTarget.scrollTop)}>
          {!ready && <Placeholders />}
          {items.length > 0 && <Grid items={items} chosen={several ? chosen : undefined} current={shown?.id} onClick={click} />}
          {items.length > 0 && items.length < total && <End onSeen={more} key={items.length} />}
          {ready && !items.length && (filtered
            ? <Empty icon="search" title="没有符合条件的图片"><Button onClick={() => setQuery({ filter: favorites ? 'favorite' : 'all', sort: query.sort })}>清除筛选</Button></Empty>
            : favorites
              ? <Empty icon="star" title="还没有收藏的图片"><p>在工作台或素材库里点星标，图片就会出现在这里。</p></Empty>
              : <Empty icon="library" title="素材库还是空的"><p>生成的图片会自动出现在这里。也可以拖入图片，或点「导入图片」。</p></Empty>)}
        </div>
        {items.length > 0 && <p class="note bar">共 {total} 张</p>}
      </div>
      {shown && <Details image={shown} onClose={() => setOpen(null)} onOther={setOpen} />}
      {drop['data-over'] && <div class="drop-hint">松开鼠标，导入到素材库</div>}
      {tagging && <TagDialog images={picked} onClose={(done) => {
        setTagging(false);
        if (done) leave();
      }} />}
    </div>
  );
}

function TagDialog({ images, onClose }: { images: ImageView[]; onClose: (done: boolean) => void }) {
  const { update } = useApp();
  const [text, setText] = useState('');
  const [saving, track] = useWorking();
  const tags = [...new Set(text.split(/[,，、\s]+/).filter(Boolean).map((t) => t.slice(0, 30)))];
  return (
    <Dialog title={`给 ${images.length} 张图片加标签`} onClose={() => onClose(false)}>
      <form onSubmit={(e) => {
        e.preventDefault();
        if (tags.length) track(update(images, { addTags: tags }, '标签已添加').then(onClose));
      }}>
        <input autofocus aria-label="标签" placeholder="多个标签用逗号或空格分开" value={text} onInput={(e) => setText(e.currentTarget.value)} />
        <footer><Button onClick={() => onClose(false)}>取消</Button><Submit busy={saving} disabled={!tags.length}>添加</Submit></footer>
      </form>
    </Dialog>
  );
}

/** Choose reference images from the library. */
export function Picker() {
  const { addReferences, setPicking } = useReady();
  const draft = useDraft();
  const [query, setQuery] = useState<LibraryQuery>({});
  const { items, total, ready, more } = useLibrary(query);
  const [chosen, setChosen] = useState<ReadonlyMap<string, ImageView>>(new Map());
  const free = MAX_REFERENCES - draft.references.length;
  return (
    <Dialog title="从素材库选择参考图" wide onClose={() => setPicking(false)}>
      <label class="search"><Icon name="search" /><input type="search" aria-label="搜索素材" placeholder="搜索名称、提示词、标签" value={query.query ?? ''} onInput={(e) => setQuery({ query: e.currentTarget.value || undefined })} /></label>
      <div class="scroll">
        {!ready && <Placeholders />}
        <Grid items={items} chosen={new Set(chosen.keys())} onClick={(i) => {
          const next = new Map(chosen);
          if (!next.delete(i.id) && next.size < free) next.set(i.id, i);
          setChosen(next);
        }} />
        {items.length > 0 && items.length < total && <End onSeen={more} key={items.length} />}
        {ready && !items.length && <Empty icon="library" title={query.query ? '没有找到' : '素材库还是空的'} />}
      </div>
      <footer>
        <span class="note">还可以加 {free - chosen.size} 张</span>
        <Button onClick={() => setPicking(false)}>取消</Button>
        <Button look="primary" disabled={!chosen.size} onClick={() => {
          addReferences([...chosen.values()]);
          setPicking(false);
        }}>加入 {chosen.size || ''} 张</Button>
      </footer>
    </Dialog>
  );
}
