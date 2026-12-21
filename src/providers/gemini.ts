/**
 * Google Gemini web image generation: https://gemini.google.com/image
 *
 * Calibrated facts (inspect 2026-12-20, zh-CN):
 * - prompt: rich-textarea > div.ql-editor[contenteditable][role=textbox], aria-label "为 Gemini 输入提示",
 *   data-placeholder "描述你的图片"
 * - no send button while empty (mic button instead) -> base.submit waits for it, Enter fallback
 * - "+" = button[aria-label="添加文件"].menu-placeholder-button (lazy) -> menu "上传文件" -> filechooser;
 *   there is NO persistent <input type=file>
 * - an idle [role=progressbar] lives in a shadow root outside the composer, so upload-pending
 *   indicators are scoped to uploader-file-preview / input-area-v2 and compared to the idle baseline
 * - 宽高比 / 格式 / 分辨率 chips (input-companion-chip) sit in a zero-height row until the composer is focused;
 *   宽高比 menu = menuitemradio with aria-label "1:1" | "9:16" | "3:4" | "4:3" | "16:9" (others -> prompt text);
 *   分辨率 menu = "1K" | "2K"
 * - original resolution comes from the per-image "下载完整尺寸的图片" button (nativeDownload: true,
 *   scoped to <single-image>: overflow "更多选项" -> download item; verified 1512x2688 vs 756x1344 displayed), with =s0 URL rewrite and captured responses as fallback
 */
import type { Page } from 'playwright-core';
import { BaseProvider, type ImageCandidate } from './base.js';

export class GeminiProvider extends BaseProvider {
  readonly name = 'gemini' as const;

  constructor() {
    super();
    this.init();
  }

  /** Gemini renders a low-res placeholder first; the final <img> is ~1024px. */
  protected override isFinalImage(img: ImageCandidate): boolean {
    return img.complete && img.width >= 384 && img.height >= 384;
  }

  /** /image may land on the generic app with a "new chat" state; nothing extra needed, but dismiss promo banners. */
  protected override async openFresh(page: Page): Promise<void> {
    await super.openFresh(page);
    for (const sel of ["button[aria-label='关闭']", "button[aria-label='Close' i]", "button:has-text('知道了')", "button:has-text('Got it')"]) {
      const b = page.locator(`mat-dialog-container ${sel}, .cdk-overlay-container ${sel}`).first();
      if (await b.isVisible().catch(() => false)) await b.click().catch(() => undefined);
    }
  }
}
