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
import { BaseProvider } from './base.js';

export class GeminiProvider extends BaseProvider {
  constructor() {
    super('gemini', 384); // Skip the low-resolution placeholder.
  }
}
