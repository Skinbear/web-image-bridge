/**
 * The workbench of Google Flow up to the click that sends a request: the project, whatever lies on top of it, the
 * options, the files, the prompt and the price. What follows that click is in flow-results.ts.
 *
 * Nothing has been sent yet, so every problem here says `charged: 'no'`. Nothing is guessed either: an option that is
 * not there, or does not stay as it was chosen, ends the task before it costs anything.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import type { Locator, Page } from 'playwright-core';
import { detectImageExt } from '../utils/image.js';
import { InvalidInputError } from '../utils/input.js';
import type { Logger } from '../utils/logger.js';
import type { FlowControl, ProviderConfig, Workbench } from './config.js';
import { flowPause } from './flow-pause.js';
import { anyVisible, firstVisible, jitter, sleep } from './locators.js';
import { PROVIDER_ERROR_CODES, ProviderError, type MediaKind, type ProviderErrorCode } from './types.js';

const CLICK_MS = 10_000;
/** What the site takes: the types of its file dialog, and no larger ones than this (2026-12-27). */
const PICTURE_TYPES: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', heic: 'image/heic', heif: 'image/heif',
};
const PICTURE_MB = 20;

/** What the site would turn away is said before its page is opened. */
export async function readPicture(file: string): Promise<{ buffer: Buffer; ext: string; mimeType: string }> {
  const buffer = await fs.promises.readFile(file);
  const ext = detectImageExt(buffer) ?? '';
  const mimeType = PICTURE_TYPES[ext];
  if (!mimeType) throw new InvalidInputError(`Flow 不能使用这张图片：${file}`, ['换成 PNG、JPG、WebP、GIF 或 HEIC。']);
  if (buffer.length > PICTURE_MB * 1024 * 1024) throw new InvalidInputError(`Flow 不接受超过 ${PICTURE_MB} MB 的图片：${file}`, ['缩小图片后再试。']);
  return { buffer, ext, mimeType };
}

/** Before the request has been sent. */
export const trouble = (code: ProviderErrorCode, message: string, reply?: string): ProviderError =>
  Object.assign(new ProviderError(code, `flow: ${message}`), { charged: 'no' as const, ...(reply ? { reply: reply.slice(0, 300) } : {}) });

export const matches = (patterns: readonly string[] | undefined, text: string): boolean => (patterns ?? []).some((p) => new RegExp(p, 'i').test(text));
/** The code of what the site says, when it is something that is known. */
export const codeOf = (text: string, { messages }: Workbench): ProviderErrorCode | undefined => messages.find(({ patterns }) => matches(patterns, text))?.code;

/** The one number in a sentence. Two numbers, for example an old and a new price, are none. */
export function numberIn(text: string): number | undefined {
  const [number, ...more] = (text.match(/\d[\d.,]*/g) ?? []).map((n) => n.replace(/[.,]+$/, ''));
  return number !== undefined && !more.length && /^\d+$|^\d{1,3}(,\d{3})+$/.test(number) ? Number(number.replaceAll(',', '')) : undefined;
}

/** Letters and digits only: the page breaks lines in its own way. */
export const squash = (text: string): string => text.normalize('NFC').replace(/[^\p{L}\p{N}]+/gu, '');

/** What the page has to be set to. */
export interface Setup {
  kind: MediaKind;
  /** For a video: what its files are. */
  type?: 'frames' | 'ingredients';
  /** The first one that can do it is taken. */
  models: readonly string[];
  ratio: string;
  /** As the page writes it: 1K, 720p. */
  resolution: string;
  seconds?: number;
  count: number;
}

/** Something that has to be so. `names`: the icon or the text of the option. */
type Demand =
  | { what: 'option' | 'ratio' | 'model'; names: readonly string[]; optional?: boolean }
  | { what: 'length'; seconds: number };

/** A control as it can be read. Angular Material writes the name of an icon as its text. */
export interface Label {
  icons: string[];
  text: string;
  caption: string;
  on: boolean;
  off: boolean;
}

export type Place = 'home' | 'project' | 'gone';

const isCode = (value: string | undefined): value is ProviderErrorCode => PROVIDER_ERROR_CODES.some((code) => code === value);
/** The names of the picture models begin with a banana. */
const plain = (text: string): string => text.replace(/^[^\p{L}\p{N}]+/u, '');
const say = (names: readonly string[]) => `"${names.at(-1)}"`;

export class FlowPage {
  readonly flow: Workbench;
  openedAt = 0;

  constructor(readonly page: Page, readonly cfg: ProviderConfig, readonly log: Logger) {
    this.flow = cfg.flow!;
  }

  // ----- controls ----------------------------------------------------------------------

  /** The first visible one. */
  find(name: FlowControl, timeoutMs = 0, within: Page | Locator = this.page): Promise<Locator | null> {
    return firstVisible(within, this.flow.controls[name], timeoutMs);
  }

  /** For a task that cannot go on without it. */
  async need(name: FlowControl, within: Page | Locator = this.page): Promise<Locator> {
    const found = await this.find(name, this.cfg.timeouts.controlsMs, within);
    if (found) return found;
    throw await this.dialogProblem() ?? trouble('SELECTOR_DRIFT', `"${name}" is not on the page (config/selectors.json, flow.controls)`);
  }

  /** All that are visible. */
  async all(name: FlowControl, within: Page | Locator = this.page): Promise<Locator> {
    const lists = this.flow.controls[name].map((selector) => within.locator(selector).filter({ visible: true }));
    for (const list of lists) if (await list.count()) return list;
    return lists[0];
  }

  labels(controls: Locator): Promise<Label[]> {
    const { itemLabel, itemCaption } = this.flow.controls;
    return controls.evaluateAll((all, [label, caption]) => all.map((el) => {
      const copy = el.cloneNode(true) as Element;
      const icons = [...copy.querySelectorAll('mat-icon')].map((icon) => (icon.remove(), icon.textContent!.trim()));
      const textOf = (part: Element | null) => (part?.textContent ?? '').replace(/\s+/g, ' ').trim();
      return {
        icons, text: textOf(copy.querySelector(label) ?? copy), caption: textOf(copy.querySelector(caption)),
        on: el.getAttribute('aria-checked') === 'true', off: el.matches(':disabled, [aria-disabled=true], .disabled'),
      };
    }), [itemLabel.join(), itemCaption.join()]);
  }

  private async labelOf(control: Locator): Promise<Label> {
    return (await this.labels(control))[0];
  }

  rest(times = 1): Promise<unknown> {
    return sleep(jitter(times * this.cfg.timeouts.pauseMs));
  }

  async press(target: Locator, what: string): Promise<void> {
    try {
      await target.click({ timeout: CLICK_MS });
    } catch (e) {
      if (this.page.isClosed()) throw e;
      this.log.warn(`could not click ${what}`, e);
      throw await this.dialogProblem() ?? trouble('SELECTOR_DRIFT', `${what} could not be clicked`);
    }
    await this.rest();
  }

  // ----- what lies on top --------------------------------------------------------------

  /** The dialog in front of the page: the name of its element, and what it says. */
  async dialog(): Promise<{ name: string; text: string } | undefined> {
    const box = await this.find('dialog');
    return box?.evaluate((el) => {
      const inner = [...el.querySelectorAll('*')].find(({ localName }) => /^(flow|app)-.*dialog/.test(localName));
      const copy = el.cloneNode(true) as Element;
      copy.querySelectorAll('mat-icon').forEach((icon) => icon.remove());
      return { name: (inner ?? el).localName, text: copy.textContent!.replace(/\s+/g, ' ').trim() };
    }).catch(() => undefined);
  }

  private async dialogProblem(): Promise<ProviderError | undefined> {
    const dialog = await this.dialog();
    if (dialog && codeOf(dialog.text, this.flow) === 'RECAPTCHA_UNUSUAL_ACTIVITY') return trouble('RECAPTCHA_UNUSUAL_ACTIVITY', 'unusual activity', dialog.text);
    return dialog && trouble('PROMPT_NOT_FOUND', `"${dialog.name}" is open in front of the page`, dialog.text);
  }

  /** Closes menus, the options and what the site shows by itself, one layer at a time. This never accepts anything. */
  async dismissOverlays(): Promise<void> {
    const open = async () => await this.find('backdrop') ?? await this.find('options') ?? await this.find('dialog');
    // It fades out.
    const closes = async () => { for (let i = 0; i < 10 && await open(); i++) await sleep(100); };
    for (let layer = 0; layer < 6 && await open(); layer++) {
      await this.page.keyboard.press('Escape');
      await closes();
      // The panel of the account knows only a click beside it. Nothing else of the page is in this corner.
      const beside = (await this.all('backdrop')).last();
      if (await beside.count()) {
        await beside.click({ position: { x: 3, y: 3 }, timeout: 1000 }).catch(() => undefined);
        await closes();
      }
    }
    if (await open()) throw await this.dialogProblem() ?? trouble('SELECTOR_DRIFT', 'a menu stays open in front of the page');
  }

  // ----- where we are ------------------------------------------------------------------

  /** Behind a proxy the connection drops now and then (2026-12-27). Loading a page once more sends nothing. */
  private async load(url: string): Promise<void> {
    for (let tries = 1; ; tries++) {
      try {
        await this.page.goto(url, { waitUntil: 'domcontentloaded', timeout: this.cfg.timeouts.navigationMs });
        return;
      } catch (e) {
        const problem = /net::ERR_\w+/.exec(String(e))?.[0];
        if (!problem) throw e;
        if (tries === 4) throw new Error(`flow: the page cannot be loaded: ${problem}`, { cause: e });
        this.log.warn(`${problem}: loading the page again`);
        await this.rest(6 * tries);
      }
    }
  }

  /** Opens an address and waits for what the site shows there. "gone": no such project, or that of another account. */
  async open(url: string): Promise<Place> {
    const { promptReadyMs } = this.cfg.timeouts;
    for (let tries = 1; ; tries++) {
      await this.load(url);
      this.openedAt = Date.now();
      const place = await this.arrive(promptReadyMs);
      if (place) return place;
      const problem = await this.dialogProblem();
      if (problem || tries === 2) throw problem ?? trouble('PROMPT_NOT_FOUND', `the page did not load within ${promptReadyMs} ms`);
      // Its scripts can get lost on the way as well. Then it stays empty.
      this.log.warn('the page shows nothing that is known: loading it again');
    }
  }

  private async arrive(timeoutMs: number): Promise<Place | undefined> {
    let last: Place | ProviderErrorCode | undefined;
    let since = 0;
    for (const end = Date.now() + timeoutMs; Date.now() < end; await sleep(300)) {
      const place = await this.place();
      if (place !== last) [last, since] = [place, Date.now()];
      if (place && !isCode(place)) return place;
      // A page can pass through another one on its way.
      if (place && Date.now() - since > 1500) throw trouble(place, `the site leads to ${this.page.url().replace(/[?#].*/, '').slice(0, 120)}`);
    }
    return undefined;
  }

  private async place(): Promise<Place | ProviderErrorCode | undefined> {
    const { href, hostname, pathname } = new URL(this.page.url());
    if (matches(this.cfg.captchaUrlPatterns, href)) return 'CAPTCHA_REQUIRED';
    if (hostname === 'accounts.google.com') return 'AUTH_REQUIRED';
    const where = pathname.replace(/^\/u\/\d+(?=\/)/, ''); // one of several accounts
    const elsewhere = this.flow.places.find(({ paths }) => paths.some((p) => where.startsWith(p)));
    if (elsewhere) return elsewhere.code;
    if (await anyVisible(this.page, this.cfg.loggedOutIndicators)) return 'AUTH_REQUIRED';
    if (where.startsWith('/404') || await this.find('projectError')) return 'gone';
    if (where.startsWith('/project/')) return await this.find('promptBox') ? 'project' : undefined;
    return await this.find('signedIn') && (await this.find('projectsTab') || await this.find('newProject')) ? 'home' : undefined;
  }

  /** The address of our project, from the list on the home page. */
  async findProject(name: string): Promise<string | undefined> {
    const tab = await this.find('projectsTab', this.cfg.timeouts.controlsMs);
    if (tab && await tab.getAttribute('aria-selected') !== 'true') await this.press(tab, 'the list of projects');
    // The cards follow the button for a new one.
    await this.find('projectCard', 5000);
    const cards = await this.all('projectCard');
    for (let i = 0; i < await cards.count(); i++) {
      const [title, link] = [await this.find('projectTitle', 0, cards.nth(i)), await this.find('projectLink', 0, cards.nth(i))];
      if ((await title?.innerText())?.trim().toLowerCase() !== name) continue;
      const href = await link?.getAttribute('href');
      if (href) return new URL(href, this.page.url()).href;
    }
    return undefined;
  }

  /** On the home page. Its address is known as soon as this returns. */
  async createProject(): Promise<void> {
    await this.press(await this.need('newProject'), 'the button for a new project');
    await this.page.waitForURL(/\/project\/[\w-]+/, { timeout: this.cfg.timeouts.promptReadyMs, waitUntil: 'commit' });
  }

  /** The site calls a new project after the date. By this name it is found again. */
  async nameProject(name: string): Promise<void> {
    await this.need('promptBox');
    const title = await this.find('projectName', 5000);
    if (!title) return this.log.warn('the new project keeps the name that the site has given it');
    await title.click({ timeout: CLICK_MS });
    await title.fill(name);
    await title.press('Enter');
    await this.rest(3);
  }

  /** Switches the Agent off: it decides by itself what to make, and what that costs. */
  async ensureManualMode(): Promise<void> {
    for (const end = Date.now() + this.cfg.timeouts.controlsMs; Date.now() < end; await sleep(300)) {
      if (await this.find('optionsButton')) return;
      // The switch is not on the page while the chat of the Agent is open next to it.
      const button = await this.find('agentPanelClose') ?? await this.find('agentOn');
      if (!button) continue;
      await this.press(button, 'the switch of the Agent');
      // No second click before the first has had its effect: it would switch the Agent on again.
      await button.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => undefined);
    }
    throw await this.dialogProblem() ?? trouble('AGENT_UI_UNSUPPORTED', 'this project shows only the chat of the Agent, without any options');
  }

  // ----- options -----------------------------------------------------------------------

  private async openOptions(): Promise<Locator> {
    const open = await this.find('options');
    if (open) return open;
    await this.press(await this.need('optionsButton'), 'the button of the options');
    return this.need('options');
  }

  /** What the button of the options says about them: "720p · 8 s x1". */
  private async summary(): Promise<Label> {
    return this.labelOf(await this.need('optionsButton'));
  }

  private names(option: string): readonly string[] {
    return this.flow.options[option] ?? [option];
  }

  private demands(setup: Setup, model: string): Demand[] {
    const video = setup.kind === 'video';
    return [
      { what: 'option', names: this.names(setup.kind) },
      ...(setup.type ? [{ what: 'option' as const, names: this.names(setup.type) }] : []),
      // It decides what else can be chosen.
      { what: 'model', names: this.flow.models[model] ?? [model] },
      { what: video ? 'option' : 'ratio', names: video ? this.names(setup.ratio) : [setup.ratio] },
      // Only one of the models for pictures lets one choose. The file tells what it has become.
      { what: 'option', names: [setup.resolution], optional: !video },
      ...(setup.seconds ? [{ what: 'length' as const, seconds: setup.seconds }] : []),
      { what: 'option', names: [`x${setup.count}`] },
    ];
  }

  /** Sets everything, whatever was chosen the last time. Returns the model that can do it. */
  async choose(setup: Setup): Promise<string> {
    for (const [i, model] of setup.models.entries()) {
      try {
        const panel = await this.openOptions();
        for (const demand of this.demands(setup, model)) {
          if (await this.holds(panel, demand)) continue;
          await this.fulfil(panel, demand);
          for (const end = Date.now() + 5000; !await this.holds(panel, demand); await sleep(200)) {
            if (Date.now() > end) throw trouble('SELECTOR_DRIFT', `${JSON.stringify(demand)} was chosen, but the page does not show it`);
          }
        }
        await this.dismissOverlays();
        return model;
      } catch (e) {
        if (i + 1 === setup.models.length || !(e instanceof ProviderError) || e.code !== 'FEATURE_UNAVAILABLE') throw e;
        this.log.info(`${e.message}; trying ${setup.models[i + 1]}`);
        await this.dismissOverlays();
      }
    }
    throw new Error('no model to choose from');
  }

  /** Reads everything back, right before the request is sent, and the price with it. undefined: the page does not say. */
  async check(setup: Setup, model: string): Promise<number | undefined> {
    const panel = await this.openOptions();
    for (const demand of this.demands(setup, model)) {
      if (!await this.holds(panel, demand)) throw trouble('SELECTOR_DRIFT', `the page has not kept ${JSON.stringify(demand)}`);
    }
    const read = async () => numberIn(await (await this.find('price', 3000, panel))?.innerText() ?? '');
    const price = await read();
    // It follows the options, perhaps with some delay.
    await sleep(600);
    const again = await read();
    await this.dismissOverlays();
    return price === again ? price : undefined;
  }

  private async option(panel: Locator, names: readonly string[]): Promise<{ button: Locator; label: Label } | undefined> {
    const buttons = await this.all('option', panel);
    const hits = (await this.labels(buttons)).flatMap((label, i) => ([label.text, ...label.icons].some((name) => names.includes(name)) ? [{ button: buttons.nth(i), label }] : []));
    if (hits.length > 1) throw trouble('SELECTOR_DRIFT', `${say(names)} is there ${hits.length} times`);
    return hits[0];
  }

  private async holds(panel: Locator, demand: Demand): Promise<boolean> {
    if (demand.what === 'length') return await this.shownSeconds(panel) === demand.seconds;
    const { what, names } = demand;
    if (what !== 'option') return names.includes(plain((await this.labelOf(await this.need(`${what}Menu`, panel))).text));
    const hit = await this.option(panel, names);
    if (hit) return hit.label.on;
    // A model that leaves no choice says so only in the summary.
    return demand.optional || (await this.summary()).text.split(/[\s·]+/).some((word) => names.includes(word));
  }

  private async fulfil(panel: Locator, demand: Demand): Promise<void> {
    if (demand.what === 'length') return this.setLength(panel, demand.seconds);
    const { what, names } = demand;
    if (what === 'option') {
      const hit = await this.option(panel, names);
      if (!hit) throw trouble('SELECTOR_DRIFT', `the option ${say(names)} is not on the page`);
      if (hit.label.off) throw trouble('FEATURE_UNAVAILABLE', `the option ${say(names)} cannot be chosen with this account or model`);
      return this.press(hit.button, `the option ${say(names)}`);
    }
    await this.press(await this.need(`${what}Menu`, panel), `the menu for the ${what}`);
    await this.need(what);
    const items = await this.all(what);
    const labels = await this.labels(items);
    const at = labels.findIndex(({ text }) => names.includes(plain(text)));
    if (at < 0 || labels[at].off) throw trouble('FEATURE_UNAVAILABLE', `${say(names)} is not offered here, only ${labels.filter((l) => !l.off).map((l) => plain(l.text)).join(', ')}`);
    await this.press(items.nth(at), say(names));
  }

  /** The slider counts its steps from 0: only the text next to it tells the seconds. */
  private async shownSeconds(panel: Locator): Promise<number | undefined> {
    const value = await this.find('lengthValue', 0, panel);
    if (value) return numberIn(await value.innerText());
    const seconds = /(?:^|[^\d.])(\d{1,2})\s*(?:s\b|sec|秒)/i.exec((await this.summary()).text)?.[1];
    return seconds ? Number(seconds) : undefined;
  }

  private async setLength(panel: Locator, seconds: number): Promise<void> {
    const slider = await this.find('length', 0, panel);
    for (let i = 0, shown = await this.shownSeconds(panel); slider && shown && i < 20; i++) {
      if (shown === seconds) return;
      await slider.press(shown < seconds ? 'ArrowRight' : 'ArrowLeft');
      await this.rest(0.3);
      const next = await this.shownSeconds(panel);
      if (next === shown) break; // the end of the scale
      shown = next;
    }
    throw trouble('FEATURE_UNAVAILABLE', `a length of ${seconds} s is not offered here, only ${await this.shownSeconds(panel) ?? '?'} s`);
  }

  // ----- files -------------------------------------------------------------------------

  /** Takes off whatever hangs on the prompt already. */
  async removeFiles(): Promise<void> {
    for (let left = 30; left; left--) {
      const chip = await this.find('chip');
      if (!chip) return;
      await this.press(await this.need('chipButton', chip), 'an attached file');
    }
    throw trouble('UPLOAD_FAILED', 'an attached file could not be taken off');
  }

  /** Hands over a picture. `frame`: 0 for the first, 1 for the last one. The site keeps it among the files of the project. */
  async attach(file: string, frame: 0 | 1 | undefined, requestedAt: number): Promise<void> {
    const { buffer, ext, mimeType } = await readPicture(file);
    // By this name it is found again in the list, and nobody learns what the file is called here.
    const name = `wib-${randomBytes(5).toString('hex')}`;
    const before = await (await this.all('chip')).count();
    if (frame !== undefined) await this.need('frame');
    // Both places stay where they are when one of them is filled.
    const opener = frame === undefined ? await this.need('add') : await this.need('frameButton', (await this.all('frame')).nth(frame));
    await this.press(opener, 'the button that adds a file');
    const upload = await this.need('upload');
    const old = await this.oldComplaints();
    const chooser = this.page.waitForEvent('filechooser', { timeout: CLICK_MS }).catch(() => undefined);
    await this.press(upload, 'the button that uploads a file');
    const dialog = await chooser;
    if (!dialog) throw trouble('UPLOAD_FAILED', 'no file dialog opened');
    flowPause.check(requestedAt);
    await dialog.setFiles({ name: `${name}.${ext}`, mimeType, buffer });

    const started = Date.now();
    let searched = false;
    for (;;) {
      await sleep(300);
      await this.handleUploadRightsModal();
      const chips = await this.all('chip');
      if (await chips.count() > before && !await this.find('chipBusy', 0, chips.nth(before))) break;
      const complaint = await this.complaint(old);
      if (complaint) {
        const unusual = codeOf(complaint, this.flow) === 'RECAPTCHA_UNUSUAL_ACTIVITY';
        throw trouble(unusual ? 'RECAPTCHA_UNUSUAL_ACTIVITY' : 'UPLOAD_FAILED', `the site did not take the file: ${complaint}`, complaint);
      }
      if (Date.now() - started > this.cfg.timeouts.uploadMs) throw trouble('UPLOAD_FAILED', `the file did not arrive within ${this.cfg.timeouts.uploadMs} ms`);
      const item = (await this.all('asset')).filter({ hasText: name }).first();
      if (await item.isVisible().catch(() => false)) {
        // Chosen first, then added: a click on a chosen one adds it, too.
        if (await item.getAttribute('aria-selected') !== 'true') await this.press(item, 'the file in the list');
        const use = await this.find('useAsset', 2000);
        if (use && await use.isEnabled().catch(() => false)) await this.press(use, 'the button that attaches the file');
      } else if (!searched && Date.now() - started > 8000) {
        // Not among the first ones.
        searched = true;
        await (await this.find('assetSearch'))?.fill(name).catch(() => undefined);
      }
    }
    await this.dismissOverlays();
    if (await (await this.all('chip')).count() !== before + 1) throw trouble('UPLOAD_FAILED', 'more was attached than was handed over');
    if (await this.find('chipRefused')) throw trouble('FEATURE_UNAVAILABLE', 'the chosen model does not take this file');
  }

  /** "You have the rights to this file": the user has said so by handing it over. No other dialog is ever accepted. */
  async handleUploadRightsModal(): Promise<void> {
    const dialog = await this.find('rightsDialog');
    if (!dialog) return;
    this.log.info('confirming the rights to the uploaded file');
    // The last button agrees this once. The one before it, for videos, agrees for ever.
    await this.press((await this.all('rightsAgree', dialog)).last(), 'the button that confirms the rights to the file');
    await dialog.waitFor({ state: 'hidden', timeout: CLICK_MS }).catch(() => undefined);
  }

  // ----- prompt ------------------------------------------------------------------------

  async typePrompt(prompt: string): Promise<void> {
    const input = await firstVisible(this.page, this.cfg.promptInput, this.cfg.timeouts.controlsMs);
    if (!input) throw await this.dialogProblem() ?? trouble('PROMPT_NOT_FOUND', 'the box for the prompt is not on the page');
    await this.press(input, 'the box for the prompt');
    // Whatever is in it is replaced: this editor does not empty itself on Backspace.
    await this.page.keyboard.press('ControlOrMeta+A');
    await this.page.keyboard.insertText(prompt);
    await this.rest();
    // An "@" in it can open a list.
    await this.dismissOverlays();
    const typed = await input.innerText();
    if (squash(typed) !== squash(prompt)) throw trouble('PROMPT_NOT_FOUND', `the box does not hold the prompt as it was written: "${typed.slice(0, 80)}"`);
  }

  /** The button that sends the request, once it can be used. Otherwise the reason that the page gives. */
  async sendButton(): Promise<Locator> {
    const button = await firstVisible(this.page, this.cfg.sendButton, this.cfg.timeouts.controlsMs);
    if (!button) throw trouble('SELECTOR_DRIFT', 'the button that sends the request is not on the page');
    const warning = await this.find('warning');
    for (const end = Date.now() + 8000; !warning && Date.now() < end; await sleep(200)) if (await button.isEnabled()) return button;
    await warning?.hover({ timeout: 2000 }).catch(() => undefined);
    await button.hover({ timeout: 2000, force: true }).catch(() => undefined);
    // A hint is on the page for screen readers, too, whether or not it is shown.
    const hints = await Promise.all([warning, button].map((el) => el?.evaluate((start) => {
      const near = [start, ...start.querySelectorAll('[aria-describedby]')];
      for (let el = start.parentElement, i = 0; el && i < 3; el = el.parentElement, i++) near.push(el);
      const ids = near.flatMap((el) => (el.getAttribute('aria-describedby') ?? '').split(/\s+/)).filter(Boolean);
      return ids.map((id) => document.getElementById(id)?.textContent?.trim() ?? '').filter(Boolean).join(' ');
    }).catch(() => '')));
    const names = warning ? await warning.evaluate((el) => el.localName).catch(() => '') : '';
    const reason = [...new Set(hints.filter(Boolean))].join(' ');
    const code = codeOf(reason, this.flow) ?? (/credit/.test(names) ? 'INSUFFICIENT_CREDITS' : /high-demand/.test(names) ? 'PEAK_HOURS_RESTRICTED' : 'SUBMIT_FAILED');
    throw trouble(code, `the page does not let the request be sent${reason ? `: ${reason}` : ''}`, reason);
  }

  // ----- messages and credits ----------------------------------------------------------

  /** The short messages in the corner. `bad`: something has gone wrong. */
  async toasts(): Promise<{ text: string; bad: boolean }[]> {
    const toasts = await this.all('toast');
    const labels = await this.labels(toasts).catch(() => []);
    const classes = await toasts.evaluateAll((all) => all.map((el) => el.className)).catch(() => []);
    return labels.map(({ text, icons }, i) => ({ text, bad: /\berror\b/.test(classes[i] ?? '') || icons.includes('error') }));
  }

  /** Before something is done: complaints about what was done before go away by themselves. Returns those that stay. */
  async oldComplaints(): Promise<ReadonlySet<string>> {
    for (const end = Date.now() + 8000; ; await sleep(300)) {
      const complaints = (await this.toasts()).filter(({ bad }) => bad).map(({ text }) => text);
      if (!complaints.length || Date.now() > end) return new Set(complaints);
    }
  }

  async complaint(old: ReadonlySet<string>): Promise<string | undefined> {
    const fresh = (await this.toasts()).filter(({ text, bad }) => bad && !old.has(text));
    return (fresh.find(({ text }) => codeOf(text, this.flow) === 'RECAPTCHA_UNUSUAL_ACTIVITY') ?? fresh[0])?.text;
  }

  /** What is left on the account, from its panel. Everything else there is left alone. */
  async credits(): Promise<{ credits: number; plan?: string } | undefined> {
    await this.press(await this.need('account'), 'the picture of the account');
    const count = await this.find('credits', this.cfg.timeouts.controlsMs);
    const credits = numberIn(await count?.innerText() ?? '');
    const plan = (await (await this.find('plan'))?.innerText())?.trim();
    await this.dismissOverlays();
    return credits === undefined ? undefined : { credits, ...(plan ? { plan } : {}) };
  }
}
