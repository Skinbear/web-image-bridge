/**
 * What `inspect -P flow` saves of a page that nobody has calibrated yet. It only looks: nothing is clicked, typed or
 * sent. What it looks for is HTML, ARIA and the Angular CDK; there is no guess about Flow itself in here.
 *
 * Menus are on the page only while they are open. With `watch` the window stays open: whoever sits in front of it opens
 * them by hand, and every state with controls that no earlier copy shows is saved, too, also in a tab that a link has
 * opened. Nothing is saved of another site.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Frame, Page } from 'playwright-core';
import { shorten } from './base.js';
import { flowPageOf } from './flow-rules.js';
import { sleep } from './locators.js';

const POLL_MS = 600;
/** Whoever watches for longer has seen everything, or the page never stands still. */
const MAX_COPIES = 60;
const MAX_HTML = 3_000_000;

/** Something that can be clicked or filled in. */
export interface Control {
  role: string;
  label: string;
  /** Its aria-pressed, aria-expanded and so on. */
  state: Record<string, string>;
  /** Custom elements, ids and roles around it, to find it again in the saved page. */
  where: string;
  /** x, y, width, height */
  box: number[];
}

export interface Look {
  controls: Control[];
  /** Mostly invisible, so they are not among the controls. */
  fileInputs: { accept: string; multiple: boolean; where: string }[];
  overlays: { element: string; class: string; text: string; where: string }[];
  backdrops: string[];
  /** `height`: what is shown of it, and all of it. */
  scrollers: { element: string; class: string; virtual: boolean; height: number[]; where: string }[];
  /** `size`: of the file, `shown`: on the page. */
  media: { tag: string; src: string; size: number[]; shown: number[]; label: string; where: string }[];
}

export interface Survey extends Look {
  url: string;
  title: string;
  /** Of the page, and of the browser. */
  language: string[];
  /** Width, height and pixel ratio. */
  viewport: number[];
  /** Whether this profile has a Google sign-in. Nothing of it is saved. */
  signedIn: boolean;
  frames: ({ url: string } & Look)[];
  /** Method, status, type and address of what the page has asked for, and how often. No parameters, no contents. */
  requests: Record<string, number>;
}

/** Runs in the page. The site enforces Trusted Types, so nothing here may write HTML. */
function look(withHtml: boolean): Look & { html: string } {
  const CONTROL = 'button, a[href], input:not([type=hidden], [type=file]), select, textarea, summary, [contenteditable]:not([contenteditable=false]), ' +
    'button link switch checkbox radio tab menuitem menuitemradio menuitemcheckbox option combobox slider spinbutton textbox searchbox treeitem'
      .split(' ').map((role) => `[role=${role}]`).join();
  const OVERLAY = '.cdk-overlay-pane, dialog, [popover], [role=dialog], [role=alertdialog], [role=menu], [role=listbox]';
  const VIRTUAL = 'cdk-virtual-scroll-viewport, .cdk-virtual-scroll-viewport, .cdk-virtual-scrollable';
  const STATES = ['pressed', 'checked', 'selected', 'expanded', 'haspopup', 'current', 'disabled', 'busy', 'valuenow'];
  const ROLES: Record<string, string> = {
    button: 'button', a: 'link', select: 'combobox', textarea: 'textbox', summary: 'button',
    checkbox: 'checkbox', radio: 'radio', range: 'slider', number: 'spinbutton', submit: 'button', reset: 'button', image: 'button',
  };

  const clean = (text: string | null | undefined, max = 120) => (text ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
  /** An address can carry a key. Only the names of its parameters are kept. */
  const address = (value: string) => {
    if (value.startsWith('data:')) return value.split(/[;,]/, 1)[0];
    const [plain, query] = value.split('#', 1)[0].split('?');
    return query ? `${plain}?${query.split('&').map((p) => p.split('=', 1)[0]).join('&')}` : plain;
  };
  const above = (el: Element) => el.parentElement ?? (el.getRootNode() as ShadowRoot).host ?? null;
  const nameOf = (el: Element) => el.localName + (el.id && `#${el.id}`);
  const where = (el: Element) => {
    const names = [nameOf(el)];
    for (let at = above(el); at && names.length < 7; at = above(at)) {
      const role = at.getAttribute('role');
      if (at.localName.includes('-') || at.id || role) names.unshift(nameOf(at) + (role ? `[role=${role}]` : ''));
    }
    return names.join(' > ');
  };
  const boxOf = (el: Element) => {
    const { x, y, width, height } = el.getBoundingClientRect();
    return [x, y, width, height].map(Math.round);
  };
  const shown = (el: Element, faint = false) => {
    const [, , width, height] = boxOf(el);
    return width > 0 && height > 0 && el.checkVisibility({ visibilityProperty: true, opacityProperty: !faint });
  };
  /** Material puts the real check box, invisible, on top of the one that it draws. */
  const isControl = (el: Element) => el.matches(CONTROL) && shown(el, el.matches('input'));
  const roleOf = (el: Element) => el.getAttribute('role') || ROLES[(el.localName === 'input' && el.getAttribute('type')) || el.localName] || 'textbox';
  const labelOf = (el: Element) => {
    const root = el.getRootNode() as Document | ShadowRoot;
    const { labels, placeholder } = el as HTMLInputElement;
    // What somebody has typed is no label.
    const own = /^(text|search)box$/.test(roleOf(el)) ? '' : (el as HTMLElement).innerText;
    return clean((el.getAttribute('aria-labelledby') ?? '').split(/\s+/).map((id) => (id && root.getElementById(id)?.textContent) || '').join(' '))
      || clean(el.getAttribute('aria-label')) || clean(labels?.[0]?.textContent) || clean(own) || clean(el.getAttribute('title'))
      || clean(placeholder || el.getAttribute('data-placeholder')) || clean(el.querySelector('img[alt]')?.getAttribute('alt'));
  };
  const stateOf = (el: Element) => {
    const state: Record<string, string> = {};
    for (const name of STATES) {
      const value = el.getAttribute(`aria-${name}`);
      if (value !== null) state[name] = value;
    }
    if (el.matches(':disabled')) state.disabled = 'true';
    if (el.matches('input:checked')) state.checked = 'true';
    return state;
  };

  const elements: Element[] = [];
  const collect = (root: ParentNode) => {
    for (const el of root.children) {
      elements.push(el);
      if (el.shadowRoot) collect(el.shadowRoot);
      collect(el);
    }
  };
  collect(document);

  // A tooltip follows the mouse and says nothing new.
  const overlays = elements.filter((el) => el.matches(OVERLAY) && shown(el) && !el.querySelector('[role=tooltip], mat-tooltip-component'));
  const inOther = (el: Element) => {
    for (let at = above(el); at; at = above(at)) if (overlays.includes(at)) return true;
    return false;
  };
  const scrolls = (el: Element) => el.matches(VIRTUAL) || (el.clientHeight > 100 && el.scrollHeight > el.clientHeight + 40
    && (el === document.scrollingElement || /auto|scroll/.test(getComputedStyle(el).overflowY)));

  // ----- a copy of the page to read -----
  const lines: string[] = [];
  const quoted = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
  const LEFT_OUT = /^(script|style|noscript|link|meta)$/;
  /** Made by the framework at every build, scripts, and long lists that say nothing. A style only counts when it holds a picture. */
  const NO_ATTRIBUTE = /^(_ng|ng-reflect|on|jslog$|jsaction$|nonce$|srcset$|sizes$)/;
  const attributes = (el: Element, hidden: boolean) => {
    const all = [...el.attributes].filter(({ name, value }) => !NO_ATTRIBUTE.test(name) && (name !== 'style' || value.includes('url('))).map(({ name, value }) => {
      const short = /^(href|src|poster|action)$/.test(name) ? address(value) : value.replace(/(https?:\/\/[^\s"'()?]+)\?[^\s"'()]*/g, '$1?…');
      return ` ${name}="${quoted(clean(short, 300))}"`;
    });
    if (hidden) all.push(' wib-hidden');
    else if (el.matches('img, video, canvas, iframe') || isControl(el)) all.push(` wib-box="${boxOf(el)}"`);
    return all.join('');
  };
  const write = (node: Node, depth: number, hiddenAbove: boolean) => {
    const pad = ' '.repeat(Math.min(depth, 80));
    if (node.nodeType === Node.TEXT_NODE) {
      const text = clean(node.nodeValue, 300);
      if (text) lines.push(pad + quoted(text));
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as Element;
    if (LEFT_OUT.test(el.localName)) return;
    const hidden = hiddenAbove || (!el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && getComputedStyle(el).display !== 'contents');
    const start = `${pad}<${el.localName}${attributes(el, hidden && !hiddenAbove)}>`;
    const first = lines.length;
    if (el.shadowRoot) {
      lines.push(`${pad} <template shadowrootmode="open">`);
      el.shadowRoot.childNodes.forEach((child) => write(child, depth + 2, hidden));
      lines.push(`${pad} </template>`);
    }
    if (el.localName !== 'svg') el.childNodes.forEach((child) => write(child, depth + 1, hidden));
    const inside = lines.splice(first);
    const end = `</${el.localName}>`;
    if (!inside.length) lines.push(start + end);
    else if (inside.length === 1 && el.childNodes.length === 1 && el.firstChild!.nodeType === Node.TEXT_NODE) lines.push(start + inside[0].trim() + end);
    else {
      lines.push(start);
      for (const line of inside) lines.push(line);
      lines.push(pad + end);
    }
  };
  if (withHtml) write(document.documentElement, 0, false);

  return {
    controls: elements.filter(isControl).map((el) => ({ role: roleOf(el), label: labelOf(el), state: stateOf(el), where: where(el), box: boxOf(el) })),
    fileInputs: elements.filter((el) => el.matches('input[type=file]')).map((el) => {
      const { accept, multiple } = el as HTMLInputElement;
      return { accept, multiple, where: where(el) };
    }),
    overlays: overlays.filter((el) => !inOther(el)).map((el) => ({
      element: nameOf(el), class: clean(el.getAttribute('class')), text: clean((el as HTMLElement).innerText, 300), where: where(el),
    })),
    backdrops: elements.filter((el) => el.matches('.cdk-overlay-backdrop')).map((el) => clean(el.getAttribute('class'))),
    scrollers: elements.filter(scrolls).map((el) => ({
      element: nameOf(el), class: clean(el.getAttribute('class')), virtual: el.matches(VIRTUAL), height: [el.clientHeight, el.scrollHeight], where: where(el),
    })),
    media: elements.filter((el) => el.matches('img, video, audio, canvas')).map((el) => {
      const [, , width, height] = boxOf(el);
      const file = el as HTMLImageElement & HTMLVideoElement;
      return {
        tag: el.localName, src: address(file.currentSrc || el.getAttribute('src') || ''),
        size: [file.naturalWidth ?? file.videoWidth ?? 0, file.naturalHeight ?? file.videoHeight ?? 0], shown: [width, height],
        label: clean(el.getAttribute('alt') || el.getAttribute('aria-label')), where: where(el),
      };
    }),
    html: lines.join('\n'),
  };
}

/** The account menu shows whose it is, and nobody needs that to find a button. */
export const withoutMail = (text: string): string => text.replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '(e-mail)');

/** `/v1/projects/<id>/media`: the same for every project and picture. */
export const withoutIds = (address: string): string => address.replace(/[\w-]{16,}/g, (part) => (/\d/.test(part) ? '<id>' : part));

function countRequests(page: Page, seen: Map<string, number>): void {
  page.on('response', (response) => {
    const request = response.request();
    const { protocol, host, pathname } = new URL(response.url());
    if (!/^https?:$/.test(protocol) || !/^(xhr|fetch|media|image|eventsource)$/.test(request.resourceType())) return;
    const key = `${request.method()} ${response.status()} ${request.resourceType()} ${host}${withoutIds(pathname)}`;
    if (seen.has(key) || seen.size < 500) seen.set(key, (seen.get(key) ?? 0) + 1);
  });
}

async function lookAt(page: Page, withHtml: boolean, requests: Map<string, number>): Promise<{ survey: Survey; html: string }> {
  const addressOf = (frame: Frame) => frame.url().split(/[?#]/, 1)[0];
  const main = page.mainFrame();
  const [{ html, ...top }, inside, about, cookies] = await Promise.all([
    main.evaluate(look, withHtml),
    // Google's check for robots is left alone. A frame that never answers must not hold up the rest.
    Promise.all(page.frames().filter((frame) => frame !== main && !/\/recaptcha\//.test(frame.url())).map((frame) => Promise.race([
      frame.evaluate(look, withHtml).then((seen) => [{ url: addressOf(frame), ...seen }]),
      sleep(3000).then(() => []),
    ]).catch(() => []))),
    page.evaluate(() => ({
      title: document.title, language: [document.documentElement.lang, navigator.language], viewport: [innerWidth, innerHeight, devicePixelRatio],
    })),
    page.context().cookies('https://flow.google.com/'),
  ]);
  const frames = inside.flat();
  return {
    survey: {
      url: addressOf(main), ...about, signedIn: cookies.some(({ name }) => /^(__Secure-1P)?SID$/.test(name)), ...top,
      frames: frames.map(({ html: _, ...frame }) => frame), requests: Object.fromEntries([...requests].sort()),
    },
    html: ['<!DOCTYPE html>', shorten(html, MAX_HTML), ...frames.map((frame) => `<!-- frame ${frame.url} -->\n${shorten(frame.html, MAX_HTML)}`)].join('\n'),
  };
}

/** What tells two states of a page apart. Numbers do not count: a progress of 12 % is no other state than one of 13 %. */
export function stateOf(look: Look & { frames?: Look[] }): Map<string, string> {
  const plain = (text: string) => text.replace(/\d+/g, '#');
  const seen = new Map<string, string>();
  for (const { controls, overlays, media } of [look, ...look.frames ?? []]) {
    for (const c of controls) seen.set(plain(['control', c.role, c.label, JSON.stringify(c.state)].join('|')), c.label || c.role);
    for (const o of overlays) seen.set(plain(`overlay|${o.text}`), o.text.slice(0, 40));
    for (const m of media) seen.set(plain(`${m.tag}|${/^\w+:\/\/[^/]*/.exec(m.src)?.[0] ?? ''}`), m.tag);
  }
  return seen;
}

const PAGES = { project: '项目页', home: '不是项目页', 'sign-in': 'Google 登录页', other: '不是 Flow 的网页' };

const some = (list: readonly string[], max = 40): string =>
  (list.length ? `${list.length} 个：${list.slice(0, max).join('、')}${list.length > max ? ' ……' : ''}` : '没有找到');

function named({ role, label, state }: Control): string {
  const more = Object.entries(state).map(([key, value]) => `${key}=${value}`).join(' ');
  return `${role}「${label.slice(0, 40)}」${more && `(${more})`}`;
}

/** The report for the terminal. */
export function describeSurvey(s: Survey): string[] {
  const all = [s, ...s.frames];
  const controls = all.flatMap((l) => l.controls);
  const fields = controls.filter((c) => /^(text|search)box$/.test(c.role));
  const hosts = new Set(all.flatMap((l) => l.media).map((m) => /^\w+:\/\/([^/]+)/.exec(m.src)?.[1]).filter(Boolean));
  const large = all.flatMap((l) => l.media).filter((m) => Math.min(...m.shown) >= 100);
  return [
    `地址        ${s.url}（${PAGES[flowPageOf(s.url)]}，语言 ${s.language.filter(Boolean).join(' / ')}）`,
    `Google 登录 ${s.signedIn ? '有' : '没有：先运行 login flow'}`,
    `Agent 开关  ${some(controls.filter((c) => /\bagent\b|智能体|代理/i.test(c.label)).map(named))}`,
    `输入框      ${some(fields.map(named))}`,
    `按钮和菜单  ${some([...new Set(controls.filter((c) => !fields.includes(c)).map(named))])}`,
    `文件上传    ${some(all.flatMap((l) => l.fileInputs).map((f) => `${f.where}${f.multiple ? '（可多选）' : ''}`))}`,
    `浮层        ${some(all.flatMap((l) => l.overlays).map((o) => `${o.element}「${o.text.slice(0, 60)}」`))}；遮罩 ${all.flatMap((l) => l.backdrops).length} 个`,
    `滚动区域    ${some(all.flatMap((l) => l.scrollers).map((x) => `${x.element}${x.virtual ? '（CDK 虚拟滚动）' : ''} ${x.height.join('/')}px`))}`,
    `媒体基线    图片 ${large.filter((m) => m.tag === 'img').length} 张，视频 ${large.filter((m) => m.tag === 'video').length} 个（只算显示边长 100px 以上的）；来自 ${[...hosts].join('、') || '无'}`,
  ];
}

export interface SurveyOptions {
  url: string;
  navigationMs: number;
  /** Made when there is something to save. */
  dir: string;
  /** Go on until the window is closed. */
  watch?: boolean;
  say: (line: string) => void;
}

/** Open the page, wait until it stands still, save and describe it; then, with `watch`, everything new that shows up. */
export async function survey(page: Page, { url, navigationMs, dir, watch, say }: SurveyOptions): Promise<Survey> {
  const requests = new Map<string, number>();
  /** The tab, and those that its links have opened, the newest last. */
  const tabs: Page[] = [];
  const gone = new Promise<void>((resolve) => {
    const follow = (tab: Page) => {
      tabs.push(tab);
      countRequests(tab, requests);
      tab.on('popup', follow);
      tab.once('close', () => {
        tabs.splice(tabs.indexOf(tab), 1);
        if (!tabs.length) resolve();
      });
    };
    follow(page);
    page.context().browser()?.once('disconnected', () => resolve());
  });
  const hosts = [url, 'https://flow.google.com/'].map((address) => new URL(address).host);
  const newest = () => [...tabs].reverse().find((tab) => URL.canParse(tab.url()) && hosts.includes(new URL(tab.url()).host));
  const save = async (tab: Page, image: string, dom: string, report: string): Promise<Survey> => {
    // First what is on the page: something that is only there under the mouse may be gone after the picture.
    const { survey: seen, html } = await lookAt(tab, true, requests);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, dom), withoutMail(html), 'utf-8');
    const clean = JSON.parse(withoutMail(JSON.stringify(seen))) as Survey;
    fs.writeFileSync(path.join(dir, report), JSON.stringify(clean, null, 2), 'utf-8');
    await tab.screenshot({ path: path.join(dir, image), timeout: 15_000 }).catch(() => say(`（没能保存截图 ${image}）`));
    return clean;
  };
  const now = async (tab: Page) => stateOf((await lookAt(tab, false, requests)).survey);

  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: navigationMs });
  const start = Date.now();
  // The app draws itself long after the page has loaded.
  for (let last = '', since = start; Date.now() - start < 45_000 && !page.isClosed();) {
    const state = [...(await now(page).catch(() => new Map<string, string>())).keys()].join('\n');
    if (state !== last) [last, since] = [state, Date.now()];
    else if (state && Date.now() - since > 2000 && Date.now() - start > 5000) break;
    await sleep(POLL_MS);
  }
  const first = await save(page, 'page.png', 'dom.html', 'report.json');
  describeSurvey(first).forEach(say);
  const inProject = flowPageOf(first.url) === 'project';
  if (!watch) {
    if (!inProject) say('\n要保存项目页：用 --url 指定项目地址，或者加上 --watch，在窗口里打开项目。');
    return first;
  }

  say(`\n窗口会一直开着。请在里面${inProject ? '' : '打开你的项目，再'}依次点开各个菜单，每出现新的控件就自动保存一份。看完后关闭这个窗口。`);
  const known = new Set(stateOf(first).keys());
  let before = new Set<string>();
  for (let copy = 2; copy <= MAX_COPIES && tabs.length;) {
    await Promise.race([gone, sleep(POLL_MS)]);
    const tab = newest();
    // It fails while the page moves on to another address, and for good when the window has been closed.
    const state = tab && await now(tab).catch(() => undefined);
    if (!state) {
      if (!page.context().browser()?.isConnected()) break;
      continue;
    }
    const news = [...state].filter(([key]) => !known.has(key));
    // A menu that is still being drawn is not worth a copy.
    const settled = news.some(([key]) => before.has(key));
    before = new Set(news.map(([key]) => key));
    if (!settled) continue;
    const name = `step-${String(copy).padStart(2, '0')}`;
    const saved = await save(tab, `${name}.png`, `${name}.html`, `${name}.json`).catch(() => undefined);
    if (!saved) continue;
    for (const key of [...state.keys(), ...stateOf(saved).keys()]) known.add(key);
    say(withoutMail(`已保存 ${name}：${[...new Set(news.map(([, label]) => label))].slice(0, 6).join('、')}`));
    if (copy++ === MAX_COPIES) say('份数已经够多，不再继续保存。');
  }
  return first;
}
