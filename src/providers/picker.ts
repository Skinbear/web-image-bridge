/** Web model pickers. Discovery only opens the list, it never selects a model or moves a slider. */
import type { Locator, Page } from 'playwright-core';
import type { ProviderConfig } from './config.js';
import { firstVisible, sleep } from './locators.js';

function aliases(map: Record<string, string[]> | undefined, value: string): string[] {
  const key = value.toLowerCase();
  return map && Object.hasOwn(map, key) ? map[key] : [value];
}

export class ModelPicker {
  constructor(private readonly page: Page, private readonly input: Locator, private readonly cfg: ProviderConfig) {}

  /**
   * Waits for the picker's button. Gemini loads its composer controls after the prompt box: usually
   * within 3 seconds, on a slow connection 10 to 20 seconds later (measured 2026-12-21).
   */
  async ready(timeoutMs = this.cfg.timeouts.controlsMs): Promise<boolean> {
    const selectors = this.cfg.modeSwitch?.openButton;
    if (!selectors) return false;
    const until = Date.now() + timeoutMs;
    do {
      // A click right after loading may not take, so the composer is focused again.
      await this.input.click({ timeout: 1500 }).catch(() => undefined);
      if (await firstVisible(this.page, selectors, Math.max(0, Math.min(3000, until - Date.now())))) return true;
    } while (Date.now() < until);
    return false;
  }

  private async open(models: boolean): Promise<boolean> {
    const menu = this.cfg.modeSwitch;
    if (!menu) return false;
    await this.input.click({ timeout: 1500 }).catch(() => undefined);
    const button = await firstVisible(this.page, menu.openButton, 3000);
    if (!button) return false;
    await button.click({ timeout: 2500 });
    if (models && this.cfg.modelListButton) {
      const more = await firstVisible(this.page, this.cfg.modelListButton, 1200, 100);
      if (more) await more.click({ timeout: 2000 });
    }
    return true;
  }

  private async close(): Promise<void> {
    await this.page.keyboard.press('Escape').catch(() => undefined);
    // A second menu can remain open after leaving a submenu.
    const opener = await firstVisible(this.page, this.cfg.modeSwitch?.openButton ?? [], 0);
    if (await opener?.getAttribute('aria-expanded', { timeout: 500 }).catch(() => null) === 'true') {
      await this.page.keyboard.press('Escape').catch(() => undefined);
    }
  }

  private async rows(selectors: string[] = []): Promise<Locator | undefined> {
    if (!selectors.length) return;
    const until = Date.now() + 2400;
    do {
      for (const sel of selectors) {
        const items = this.page.locator(sel).filter({ visible: true });
        if (await items.count()) return items;
      }
      await sleep(100);
    } while (Date.now() < until);
  }

  async list(): Promise<string[]> {
    if (!await this.open(true)) return [];
    const rows = await this.rows(this.cfg.modelRows);
    if (!rows) return [];
    const labels = await rows.evaluateAll((els, selector) => els.map((el) => {
      const title = (el as HTMLElement).innerText.split('\n')[0].trim();
      const name = selector ? el.querySelector(selector)?.textContent?.trim() : '';
      return name && !/^(自动|auto)$/i.test(title) ? name : title;
    }), this.cfg.modelName);
    return [...new Set(labels.filter((label) => label && label.length <= 40))];
  }

  private async choose(rows: Locator, labels: string[]): Promise<boolean> {
    // Match a complete line so a short label cannot select a different model or a description.
    const wanted = labels.map((s) => s.toLowerCase());
    const i = (await rows.allInnerTexts()).findIndex((text) =>
      text.split('\n').some((line) => wanted.includes(line.trim().toLowerCase())));
    if (i < 0) return false;
    const row = rows.nth(i);
    if (await row.getAttribute('aria-checked') !== 'true') {
      await row.click({ timeout: 2200 });
      await sleep(400);
    }
    return true;
  }

  /** The page may still be loading when its button is there: a menu that fails is opened once more. */
  private async twice(choose: () => Promise<boolean>): Promise<boolean> {
    if (await choose()) return true;
    await sleep(1000);
    return choose();
  }

  selectModel(mode: string): Promise<boolean> {
    return this.twice(() => this.chooseModel(mode));
  }

  selectReasoning(level: string): Promise<boolean> {
    return this.twice(() => this.chooseReasoning(level));
  }

  private async chooseModel(mode: string): Promise<boolean> {
    try {
      if (!await this.open(true)) return false;
      const labels = aliases(this.cfg.modeAliases, mode);
      const rows = await this.rows(this.cfg.modelRows);
      if (rows) return await this.choose(rows, labels);
      if (this.cfg.modelRows?.length) return false;
      // Custom selector files predating the separate model and reasoning controls.
      const selectors = labels.flatMap((label) => this.cfg.modeSwitch!.option.map((s) =>
        s.replaceAll('{mode}', () => label.replace(/['"\\]/g, '\\$&'))));
      const option = await firstVisible(this.page, selectors, 1500);
      if (!option) return false;
      await option.click({ timeout: 2000 });
      return true;
    } catch {
      return false;
    } finally {
      await this.close();
    }
  }

  private async chooseReasoning(level: string): Promise<boolean> {
    try {
      if (!await this.open(false)) return false;
      const slider = await firstVisible(this.page, this.cfg.reasoningSlider ?? [], 2000);
      if (slider) return await this.adjustSlider(slider, level);
      const menu = await firstVisible(this.page, this.cfg.reasoningMenu ?? [], 2000);
      if (!menu) return false;
      await menu.hover({ timeout: 1500 });
      await sleep(350);
      if (await menu.getAttribute('aria-expanded') !== 'true') await menu.click({ timeout: 1500 });
      const rows = await this.rows(this.cfg.reasoningRows);
      return !!rows && await this.choose(rows, aliases(this.cfg.reasoningAliases, level));
    } catch {
      return false;
    } finally {
      await this.close();
    }
  }

  private async adjustSlider(slider: Locator, level: string): Promise<boolean> {
    const steps = this.cfg.reasoningSteps ?? [];
    const target = steps.indexOf(level);
    const value = await firstVisible(slider, this.cfg.reasoningValue ?? [], 1000);
    if (!value || target < 0) return false;
    const min = Number(await value.getAttribute('aria-valuemin') ?? NaN);
    const max = Number(await value.getAttribute('aria-valuemax') ?? NaN);
    if (max - min !== steps.length - 1) return false;
    const read = async () => Number(await value.getAttribute('aria-valuenow', { timeout: 500 }) ?? NaN) - min;
    for (let i = 0; i < steps.length; i++) {
      const current = await read();
      if (current === target) return true;
      if (!Number.isInteger(current) || current < 0 || current >= steps.length) return false;
      await slider.press(current < target ? 'ArrowRight' : 'ArrowLeft', { timeout: 1500 });
      await sleep(150);
    }
    return false;
  }
}
