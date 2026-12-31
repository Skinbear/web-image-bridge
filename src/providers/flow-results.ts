/**
 * Google Flow from the click on: whether the request was taken, which cards are its results, and their files.
 *
 * A project is used again and again, and the user may work in it, too. So a new card is no proof. It belongs to a
 * request when it carries the id that the site has given to the result, or when it shows the same prompt.
 */
import { createHash } from 'node:crypto';
import type { Locator, Page, Request, Response } from 'playwright-core';
import { armDownload, fetchWhole, type ArmedDownload } from '../browser/downloads.js';
import type { Look } from '../jobs/manager.js';
import type { Held } from './base.js';
import { codeOf, matches, numberIn, squash, type FlowPage, type Label } from './flow-page.js';
import { flowPause } from './flow-pause.js';
import { sleep } from './locators.js';
import { ProviderError, type Charged, type MediaKind, type ProviderErrorCode } from './types.js';

/** A card that stays this long is no longer only drawn in advance. */
const PENDING_MS = 8000;
/** To enlarge a clip. The transfer comes on top. */
const HANDOVER_MS = 90_000;
const DOWNLOAD_MS = 280_000;
/** The names that FlowPage.attach() gives to files. */
const UPLOADED = /^wib-[0-9a-f]{10}\b/;

/** A result, or what will become one, as the project shows it. */
export interface Card {
  kind?: MediaKind;
  /** Names that stay the same when the page is opened again. */
  keys: string[];
  /** Its prompt, or the name that it was given. */
  label: string;
  /** loading: the page does not show the file (yet). */
  state: 'ready' | 'pending' | 'failed' | 'loading';
  /** What the site says about a failure. */
  error: string;
}

/** What was asked for, and how its results are recognised. */
export interface Wish {
  kind: MediaKind;
  prompt: string;
  count: number;
  /** Keys of what was in the project before. */
  before: readonly string[];
  /** Ids from the answer of the site to the request. */
  ids: readonly string[];
}

// ----- rules, without a page ---------------------------------------------------------------

const UUID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi;
const uuidsIn = (text: string): string[] => (text.match(UUID) ?? []).map((id) => id.toLowerCase());

/** What stays the same in the address of a file: the id in it, else its path. The signature is a new one every ten minutes. */
export function mediaKey(address: string): string | undefined {
  if (!URL.canParse(address)) return address.toLowerCase() || undefined; // an id
  const { protocol, hostname, pathname } = new URL(address);
  if (!/^https?:$/.test(protocol)) return undefined;
  return uuidsIn(pathname).at(-1) ?? hostname + pathname.split('=')[0];
}

const words = (text: string): string => squash(text) || text.trim();
const same = (shown: string | undefined, prompt: string): boolean => !!shown && words(shown) === words(prompt);

/** The cards of a request, the newest first. `promptOf`: the prompt of a card, once it has been looked up ('' for none). */
export function cardsOf(cards: readonly Card[], wish: Wish, promptOf: (card: Card) => string | undefined = () => undefined) {
  const before = new Set(wish.before);
  const fresh = cards.filter((c) => (c.kind ?? wish.kind) === wish.kind && !c.keys.some((key) => before.has(key)) && !UPLOADED.test(c.label));
  const mine = (c: Card) => same(c.label, wish.prompt) || same(promptOf(c), wish.prompt);
  const finished = fresh.filter((c) => c.state === 'ready');
  const named = finished.filter((c) => c.keys.some((key) => wish.ids.includes(key)));
  const pending = fresh.some((c) => c.state === 'pending' && (!c.label || mine(c)));
  return {
    // The same prompt may have been used before. As long as a card is pending, that is ours.
    ready: named.length ? named : pending ? [] : finished.filter(mine),
    pending,
    failed: fresh.filter((c) => c.state === 'failed' && mine(c)),
    /** Finished, but nobody has looked up yet, or could find out, what they show. */
    unknown: named.length || pending ? [] : finished.filter((c) => !mine(c) && !promptOf(c)),
  };
}

/** The same for a text and for the text inside JSON, however deep: no escapes, line breaks and repeated spaces. */
const flat = (text: string): string => text
  .replace(/\\+u([0-9a-f]{4})/gi, (_, code) => String.fromCharCode(parseInt(code, 16)))
  .replace(/\\+[nrt]/g, ' ').replaceAll('\\', '').replace(/\s+/g, ' ').replace(/ ?" ?/g, '"');

const formText = (body: string): string => {
  try {
    return decodeURIComponent(body.replaceAll('+', ' '));
  } catch {
    return ''; // not a form
  }
};

/** Whether the body of a request holds exactly this prompt: in JSON, or in a form with JSON inside JSON. */
export function mentions(body: string, prompt: string): boolean {
  const wanted = `"${flat(prompt).trim()}"`;
  return [body, formText(body)].some((text) => flat(text).includes(wanted));
}

/** What a size costs, as its caption says: "1080p", "Upscaled · 50 credits". undefined: it cannot be told, so it is not free. */
export function costOf(caption: string, models: readonly string[]): number | undefined {
  const rest = models.reduce((text, name) => text.replaceAll(name, ''), caption).replace(/\d+[pk]\b/gi, '');
  return /\d/.test(rest) ? numberIn(rest) : 0;
}

interface Size {
  /** Its place in the menu. */
  at: number;
  name: string;
  /** Larger for a larger one. 0: the page does not say. */
  scale: number;
  cost?: number;
}

const scaleOf = (name: string): number => {
  const [, number, unit] = /^(\d+)\s*([pk])$/i.exec(name) ?? [];
  return number ? Number(number) * (unit.toLowerCase() === 'k' ? 1000 : 1) : 0;
};

/** What can be downloaded, without the animated picture (270p) that comes first in the list. */
export function sizesOf(labels: readonly Label[], models: readonly string[]): Size[] {
  return labels.flatMap(({ text, caption, off }, at) => (off || /^270p$/i.test(text) || /gif/i.test(text + caption) ? [] : [{ at, name: text, scale: scaleOf(text), cost: costOf(caption, models) }]));
}

const listed = (sizes: readonly Size[]) => sizes.map(({ name, cost }) => (cost === 0 ? name : `${name} (${cost ?? '?'} credits)`)).join(', ') || 'nothing';

/** Exactly this size. One that costs something only after `spend` has allowed it. */
export function exactSize(sizes: readonly Size[], wanted: string, spend?: (credits: number) => void): Size {
  const hits = sizes.filter(({ scale }) => scale === scaleOf(wanted));
  const free = hits.find(({ cost }) => cost === 0);
  if (free) return free;
  const paid = hits.find(({ cost }) => cost !== undefined);
  if (!paid || !spend) throw new NotOffered(`${wanted} is not to be had for free here, only ${listed(sizes)}`);
  spend(paid.cost!);
  return paid;
}

/** The largest one that costs nothing, up to the wanted size when there is such a one. */
export function bestFreeSize(sizes: readonly Size[], wanted: string): Size {
  const free = sizes.filter(({ cost }) => cost === 0).sort((a, b) => b.scale - a.scale);
  const size = free.find(({ scale }) => scale && scale <= scaleOf(wanted)) ?? free.at(-1);
  if (!size) throw new NotOffered(`nothing is to be had for free here, only ${listed(sizes)}`);
  return size;
}

// ----- the page ----------------------------------------------------------------------------

/** The site does not offer it. Nothing is wrong with the page. */
class NotOffered extends Error {}

export class FlowResults {
  /** The prompts of finished cards, by their first key. '' when a card shows none. */
  private readonly prompts = new Map<string, string>();
  /** A failed card can stay visible while another result of the same request is still pending. */
  private reportedActivity = false;
  /** The page as it was when a download failed. */
  debugDir?: string;

  constructor(
    private readonly ui: FlowPage,
    /** Reads the file that the page holds (Held). */
    private readonly takeFile: (size: number) => Promise<Buffer>,
    private readonly saveDebugArtifacts: (e: unknown) => Promise<string | undefined>,
  ) {}

  private get page(): Page {
    return this.ui.page;
  }

  get closed(): boolean {
    return this.page.isClosed();
  }

  // ----- cards -------------------------------------------------------------------------

  private async tiles(): Promise<Locator> {
    const lists = this.ui.flow.controls.tile.map((selector) => this.page.locator(selector));
    for (const list of lists) if (await list.count()) return list;
    return lists[0];
  }

  /** The cards that are in the page: it holds only those near the visible part. The newest come first. */
  async cards(): Promise<Card[]> {
    const { tileImage, tileVideo, tilePending, tilePrompt, tileError, tileErrorText, tileErrorEnd, tileLabel, tileMedia } = this.ui.flow.controls;
    const seen = await (await this.tiles()).evaluateAll((tiles, css) => {
      const pick = (root: Element, list: string[]) => list.map((selector) => root.querySelector(selector)).find(Boolean);
      const textOf = (el?: Element | null) => {
        const copy = el?.cloneNode(true) as Element | undefined;
        copy?.querySelectorAll('mat-icon').forEach((icon) => icon.remove());
        return copy?.textContent!.replace(/\s+/g, ' ').trim() ?? '';
      };
      return tiles.map((tile) => {
        const [video, pending, error] = [pick(tile, css.tileVideo), pick(tile, css.tilePending), pick(tile, css.tileError)];
        const media = css.tileMedia.flatMap((selector) => [...tile.querySelectorAll<HTMLImageElement | HTMLVideoElement>(selector)]);
        return {
          kind: video ? 'video' as const : pick(tile, css.tileImage) ? 'image' as const : undefined,
          label: textOf(pending && pick(pending, css.tilePrompt)) || tile.getAttribute('aria-label')?.trim() || textOf(pick(tile, css.tileLabel)),
          pending: !!pending,
          error: error ? textOf(pick(error, css.tileErrorText) ?? error) || 'error' : '',
          // Without it only the file could not be shown.
          ended: !!error && !!pick(error, css.tileErrorEnd),
          media: media.map((el) => el.dataset.mediaId || el.currentSrc || el.src),
        };
      });
    }, { tileImage, tileVideo, tilePending, tilePrompt, tileError, tileErrorText, tileErrorEnd, tileLabel, tileMedia });
    const failures = new Map<string, number>();
    return seen.map(({ kind, label, pending, error, ended, media }): Card => {
      const keys = pending || error ? [] : [...new Set(media.flatMap((address) => mediaKey(address) ?? []))];
      return { kind, label, keys, error, state: pending ? 'pending' : ended ? 'failed' : keys.length ? 'ready' : 'loading' };
    }).reverse().map((card) => {
      if (card.state !== 'failed') return card;
      // Nothing names a failure. So they are counted for each prompt, from the oldest on: a new one gets a new number.
      const about = createHash('sha256').update(card.label).digest('hex').slice(0, 12);
      failures.set(about, (failures.get(about) ?? 0) + 1);
      return { ...card, keys: [`failed-${about}-${failures.get(about)}`] };
    }).reverse();
  }

  /** What is in the project already. All of it would be taken for new if it were read too early. */
  async baseline(): Promise<string[]> {
    const { controlsMs, stableMs } = this.ui.cfg.timeouts;
    await this.away();
    await this.scroll(0);
    let last = '';
    let since = 0;
    for (const end = Date.now() + controlsMs; Date.now() < end; await sleep(300)) {
      const cards = await this.cards();
      if (!cards.length && !await this.ui.find('emptyProject')) continue;
      const now = JSON.stringify(cards.map(({ keys, state }) => [keys, state]));
      if (now !== last) [last, since] = [now, Date.now()];
      // A file that does not load does not hold up everything.
      const loading = cards.some(({ state }) => state === 'loading') && Date.now() < end - controlsMs / 2;
      if (!loading && Date.now() - since >= stableMs) return cards.flatMap(({ keys }) => keys);
    }
    throw Object.assign(new ProviderError('SELECTOR_DRIFT', 'flow: the page shows neither results nor that the project is empty'), { charged: 'no' });
  }

  /** The mouse on a card changes it: a player takes the place of the picture. */
  private away(): Promise<void> {
    return this.page.mouse.move(0, 0);
  }

  /** 0: to the newest ones, 1: further down. false when it cannot go on. */
  private async scroll(by: 0 | 1): Promise<boolean> {
    const moved = await (await this.tiles()).first().evaluate((tile, by) => {
      let list = tile.parentElement;
      while (list && !(list.scrollHeight > list.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(list).overflowY))) list = list.parentElement;
      if (!list) return false;
      const { scrollTop } = list;
      list.scrollTop = by ? scrollTop + list.clientHeight * 0.8 : 0;
      return list.scrollTop !== scrollTop;
    }, by, { timeout: 1000 }).catch(() => false);
    if (moved) await sleep(500);
    return moved;
  }

  /** From the newest card down, until `enough`. `whole`: nothing is left further down that nobody has looked at. */
  private async scan(enough: (cards: Card[]) => boolean): Promise<{ all: Card[]; whole: boolean }> {
    await this.scroll(0);
    let all = await this.cards();
    for (let screens = 0; !enough(all) && await this.scroll(1); screens++) {
      if (screens === 20) return { all, whole: false };
      const known = new Set(all.flatMap(({ keys }) => keys));
      // Failures are counted from the oldest one in view, so further down their numbers mean nothing.
      all = [...all, ...(await this.cards()).filter(({ state, keys }) => state !== 'failed' && !keys.some((key) => known.has(key)))];
    }
    return { all, whole: true };
  }

  /** One look at what has become of a request. */
  async look(wish: Wish): Promise<Look> {
    await this.away();
    const promptOf = ({ keys }: Card) => this.prompts.get(keys[0]);
    // Older ones than those of before cannot be ours.
    const isOld = ({ keys }: Card) => keys.some((key) => wish.before.includes(key));
    const { all: cards, whole } = await this.scan((all) => {
      const { ready, pending, failed } = cardsOf(all, wish, promptOf);
      return ready.length > 0 || pending || failed.length > 0 || all.some(isOld);
    });
    // A different job may already be preparing its files. Pause before looking up any other cards' prompts.
    const initial = cardsOf(cards, wish, promptOf);
    const failed = this.firstFailure(initial.failed);
    const problem = failed && this.failure(failed.error);
    if (problem?.code === 'RECAPTCHA_UNUSUAL_ACTIVITY' && !this.reportedActivity) {
      this.reportedActivity = true;
      await flowPause.pause();
    }
    for (const card of initial.unknown.slice(0, 8)) {
      if (cardsOf(cards, wish, promptOf).ready.length >= wish.count) break;
      if (promptOf(card) === undefined) await this.readPrompt(card.keys[0]);
    }
    const { ready, pending, unknown } = cardsOf(cards, wish, promptOf);
    // Nobody can say what these show. As many as were asked for, and nothing else is there: they are ours.
    const found = ready.length || pending || failed || unknown.length > wish.count ? ready : unknown;
    const busy = pending || (!found.length && !failed);
    // A card whose file does not load may be anything, if it is a new one.
    const newer = cards.some(isOld) ? cards.slice(0, cards.findIndex(isOld)) : cards;
    const missing = busy && !pending && !unknown.length && whole && !newer.some(({ state }) => state === 'loading')
      // A page that has not loaded its list shows no cards, either.
      && (cards.length > 0 || !!await this.ui.find('emptyProject'));
    return {
      ready: found.slice(0, wish.count).map(({ keys }) => keys[0]),
      busy,
      ...(missing ? { missing } : {}),
      ...(problem ? { failed: problem } : {}),
    };
  }

  /** The panel next to a card shows its whole prompt. */
  private async readPrompt(key: string): Promise<void> {
    try {
      await this.ui.dismissOverlays();
      const card = await this.hover(key);
      await (await this.ui.find('infoButton', 1000, card))?.hover({ timeout: 3000 });
      const panel = await this.ui.find('infoPanel', 2500);
      const prompt = panel && await this.ui.find('infoPrompt', 500, panel);
      this.prompts.set(key, (await prompt?.innerText())?.trim() ?? '');
    } catch (e) {
      this.ui.log.warn('could not look up the prompt of a result', e);
    } finally {
      await this.away();
      for (let i = 0; i < 10 && await this.ui.find('infoPanel'); i++) await sleep(100);
    }
  }

  /** Puts the mouse on a card and makes sure that it is this one: a new result moves all others. */
  private async hover(key: string): Promise<Locator> {
    for (let tries = 0; tries < 3; tries++) {
      const has = ({ keys }: Card) => keys.includes(key);
      let cards = await this.cards();
      if (!cards.some(has)) {
        await this.scan((all) => all.some(has));
        cards = await this.cards();
      }
      const at = cards.findIndex(has);
      if (at < 0) throw new Error('the result is no longer in the project');
      const card = (await this.tiles()).nth(at);
      await card.hover({ timeout: 10_000 });
      await sleep(300);
      // Its own keys can be others now, see away().
      const order = (list: Card[]) => JSON.stringify(list.map(({ kind, label, keys }, i) => [kind, label, i === at ? '' : keys]));
      if (order(await this.cards()) === order(cards)) return card;
      await this.away();
      await sleep(500);
    }
    throw new Error('the results in the project keep changing places');
  }

  // ----- sending -----------------------------------------------------------------------

  private firstFailure(failures: Card[]): Card | undefined {
    return failures.find((card) => codeOf(card.error, this.ui.flow) === 'RECAPTCHA_UNUSUAL_ACTIVITY') ?? failures[0];
  }

  /** What the site says instead of a result. `charged`: as far as this is known. */
  private failure(text: string, charged?: Charged, otherwise: ProviderErrorCode = 'NO_IMAGES'): ProviderError {
    const { flow } = this.ui;
    const code = codeOf(text, flow) ?? otherwise;
    return Object.assign(new ProviderError(code, `flow: the site says: ${text.slice(0, 300)}`), {
      reply: text.slice(0, 300),
      ...(matches(flow.notCharged, text) ? { charged: 'no' as const } : charged ? { charged } : {}),
    });
  }

  /**
   * The one click that sends the request, and what follows it. Returns the ids of the results, as far as the site tells
   * them. An error with `charged: 'no'` is a refusal. After any other one nobody knows whether something is being made.
   */
  async send(wish: Wish & { requestedAt: number }): Promise<string[]> {
    const { ui, page } = this;
    const button = await ui.sendButton();
    await this.away();
    const old = await ui.oldComplaints();
    await button.click({ trial: true, timeout: 10_000 }).catch((e) => {
      throw Object.assign(new ProviderError('SELECTOR_DRIFT', `flow: the button that sends the request cannot be clicked: ${e instanceof Error ? e.message.split('\n')[0] : e}`), { charged: 'no' });
    });

    /** Those with our prompt in them, and whether they have been answered. */
    const requests = new Map<Request, boolean>();
    /** Those that the site has not even begun to answer, or is turning down. */
    const unheard = new Set<Request>();
    const answer = { at: 0, problem: '', certain: false, good: false, ids: new Set<string>() };
    /** Another request with the prompt in it may have been fine: then nobody can say which one was ours. */
    const refused = () => answer.certain && !answer.good;
    const onRequest = (request: Request) => {
      if (request.method() !== 'POST' || !mentions(request.postData() ?? '', wish.prompt)) return;
      requests.set(request, false);
      unheard.add(request);
    };
    const onFailed = (request: Request) => {
      requests.delete(request);
      unheard.delete(request);
    };
    const onResponse = async (response: Response) => {
      const request = response.request();
      if (!requests.has(request)) return;
      if (response.ok()) unheard.delete(request);
      const text = await response.text().catch(() => '');
      const status = response.status();
      const problem = /PUBLIC_ERROR_[A-Z_]+/.exec(text)?.[0] ?? (status === 429 ? 'REQUESTS_THROTTLED (HTTP 429)' : status >= 400 ? `HTTP ${status}` : '');
      if (problem) {
        if (!answer.problem || codeOf(problem, ui.flow) === 'RECAPTCHA_UNUSUAL_ACTIVITY') answer.problem = problem;
        // A gateway that has lost patience does not know what happens behind it.
        answer.certain ||= status < 500;
      } else {
        answer.good = true;
        const asked = new Set(uuidsIn(request.postData() ?? ''));
        for (const id of uuidsIn(text)) if (!asked.has(id)) answer.ids.add(id);
      }
      requests.set(request, true);
      unheard.delete(request);
      answer.at = Date.now();
    };
    page.on('request', onRequest);
    page.on('requestfailed', onFailed);
    page.on('response', onResponse);
    try {
      const { stableMs, submitMs } = ui.cfg.timeouts;
      const started = Date.now();
      // A previously accepted picture or video may have failed while this form was being prepared.
      flowPause.check(wish.requestedAt);
      await button.click({ timeout: 10_000 });
      let pendingSince = 0;
      let drawn = false;
      for (;; await sleep(250)) {
        const now = Date.now();
        // The page draws the cards before it has an answer.
        const [cards, complaint, dialog] = await Promise.all([this.cards(), ui.complaint(old), ui.dialog()]);
        const { pending, failed: failures } = cardsOf(cards, wish);
        const failed = this.firstFailure(failures);
        pendingSince = pending ? pendingSince || now : 0;
        drawn ||= pending;
        const settled = answer.at > 0 && now - answer.at >= stableMs && ![...requests.values()].includes(false);
        const taken = settled && (answer.ids.size > 0 || (drawn && !answer.problem));
        // The page can leave a placeholder up while the only warning is a brief message.
        const warning = [failed?.error, complaint, dialog?.text].find((text) => text && codeOf(text, ui.flow) === 'RECAPTCHA_UNUSUAL_ACTIVITY');
        if (warning) throw this.failure(warning, refused() ? 'no' : undefined);
        // A generic message or a pending placeholder must not hide the explicit rejection of our POST.
        if (answer.problem && codeOf(answer.problem, ui.flow) === 'RECAPTCHA_UNUSUAL_ACTIVITY') {
          if (!settled && now - started < submitMs) continue;
          throw this.failure(answer.problem, settled && refused() ? 'no' : undefined);
        }
        if (pending) {
          // On a slow connection a refusal comes long after the page has drawn the card, and then the card is gone.
          const waiting = unheard.size > 0 && now - started < submitMs;
          if (taken || (!waiting && now - pendingSince >= PENDING_MS)) break;
          continue;
        }
        if (failed) throw this.failure(failed.error, refused() ? 'no' : undefined);
        const said = dialog ? `${dialog.name}: ${dialog.text}` : complaint;
        // The request never began, unless it broke a rule while it was being worked on.
        const known = codeOf(said ?? answer.problem, ui.flow);
        if (known && (said || settled)) throw this.failure(said ?? answer.problem, known === 'REFUSED' && !refused() ? undefined : 'no');
        if (taken) break;
        if (settled && answer.problem) throw this.failure(said ?? answer.problem, refused() ? 'no' : undefined, 'SUBMIT_FAILED');
        if (now - started >= submitMs) {
          throw Object.assign(new ProviderError('SUBMIT_FAILED', `flow: nothing on the page shows within ${submitMs} ms that the request was taken${said ? `: ${said}` : ''}`), said ? { reply: said.slice(0, 300) } : {});
        }
      }
      return [...answer.ids];
    } finally {
      page.off('request', onRequest);
      page.off('requestfailed', onFailed);
      page.off('response', onResponse);
    }
  }

  // ----- files -------------------------------------------------------------------------

  /** Downloads a result as a visitor does. `pick` chooses among the sizes, or throws. */
  async fromMenu(key: string, pick: (sizes: Size[]) => Size): Promise<Buffer> {
    const { ui } = this;
    await ui.dismissOverlays();
    const card = await this.hover(key);
    const old = await ui.oldComplaints();
    const armed = await armDownload(this.page, DOWNLOAD_MS);
    try {
      const more = await ui.find('menuButton', 2000, card);
      if (more) await ui.press(more, 'the menu of the result');
      else await card.click({ button: 'right', timeout: 10_000 });
      const item = await ui.need('downloadItem');
      const list = await item.getAttribute('aria-haspopup');
      await ui.press(item, 'the download in the menu of the result');
      // With only one size there is no list, and the download has begun.
      if (list) {
        const items = await this.submenu();
        const size = pick(sizesOf(await ui.labels(items), Object.values(ui.flow.models).flat()));
        ui.log.info(`downloading ${size.name}`);
        await ui.press(items.nth(size.at), `the size ${size.name}`);
      }
      return await this.arrival(armed, old);
    } catch (e) {
      // While the menu is still open.
      if (!(e instanceof NotOffered) && !this.closed) this.debugDir ??= await this.saveDebugArtifacts(e).catch(() => undefined);
      throw e;
    } finally {
      await armed.dispose();
      await ui.dismissOverlays().catch(() => undefined);
      await this.away();
    }
  }

  private async submenu(): Promise<Locator> {
    for (const end = Date.now() + 5000; Date.now() < end; await sleep(150)) {
      const menus = await this.ui.all('menu');
      if (await menus.count() < 2) continue;
      const items = await this.ui.all('menuItem', menus.last());
      if (await items.count()) return items;
    }
    throw new Error('the list of sizes did not open');
  }

  private async arrival(armed: ArmedDownload, old: ReadonlySet<string>): Promise<Buffer> {
    for (const end = Date.now() + HANDOVER_MS; ;) {
      const done = await Promise.race([armed.result.then((file) => ({ file })), sleep(500)]) as { file: Buffer | null } | undefined;
      if (done?.file) return done.file;
      if (done) throw new Error('the browser did not get the file');
      const complaint = await this.ui.complaint(old);
      if (complaint) throw new Error(`the site says: ${complaint}`);
      if (!armed.begun() && Date.now() > end) throw new Error(`the site did not hand the file over within ${HANDOVER_MS / 1000} s`);
    }
  }

  /** The address that the page itself uses to show a result. */
  async address(key: string): Promise<string> {
    await this.ui.dismissOverlays();
    try {
      const file = await this.ui.find('tileFile', 3000, await this.hover(key));
      const address = await file?.evaluate((el) => (el as HTMLImageElement | HTMLVideoElement).currentSrc || (el as HTMLImageElement).src);
      if (!address) throw new Error('the page shows no address of the file');
      return address;
    } finally {
      await this.away();
    }
  }

  /** Asks for the whole file, with the cookies of the browser. */
  async fromAddress(address: string): Promise<Buffer> {
    if (!/^https?:/.test(address)) throw new Error(`only the page can read ${address.slice(0, 40)}`);
    return fetchWhole(this.page.context(), address);
  }

  /** Lets the page itself fetch the file: a blob: address, or a server that wants to know where the request comes from. */
  async fromPage(address: string): Promise<Buffer> {
    const size = await this.page.evaluate(async (address) => {
      const response = await fetch(address).catch(() => fetch(address, { credentials: 'include' }));
      if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
      const file = (window as Held).wibFile = await response.blob();
      return file.size;
    }, address);
    return this.takeFile(size);
  }
}
