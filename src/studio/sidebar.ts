/** Messages from embedded pages go to the same authenticated local service as the CLI. */
import { createLogger } from '../utils/logger.js';
import { callStudio, StudioError, studioImages } from './client.js';
import { READ_OPS, WRITE_OPS, type OpName, type Ops } from './types.js';

const log = createLogger('sidebar');
/** The last cause in the log. The page asks again every few seconds, and need not fill it with the same one. */
let noted = '';

async function readPictures(params: Record<string, unknown>) {
  const { ids, size } = params;
  if (!Array.isArray(ids) || !ids.length || ids.length > 4 || ids.some((id) => typeof id !== 'string' || !id || id.length > 40) ||
      (size !== 'thumb' && size !== 'view')) throw new Error('图片参数无效');
  const images = await studioImages(ids, size);
  return Object.fromEntries(ids.map((id, i) => {
    const image = images[i];
    return [id, image ? `data:${image.mimeType};base64,${image.data}` : null];
  }));
}

export async function sidebarCall(name: string, op: string, params: Record<string, unknown> = {}) {
  try {
    const allowed: readonly string[] = name === 'studio_read' ? [...READ_OPS, 'images'] : name === 'studio_write' ? WRITE_OPS : [];
    if (!allowed.includes(op)) throw new Error('工作室不支持此操作');
    const value = op === 'images' ? await readPictures(params) : await callStudio(op as OpName, params as Ops[OpName][0]);
    noted = '';
    return { content: [{ type: 'text' as const, text: JSON.stringify(value ?? null) }] };
  } catch (err) {
    // What the service itself reports is in the log already.
    if (!(err instanceof StudioError) && String(err) !== noted) {
      noted = String(err);
      log.error(`${op} failed`, err);
    }
    const error = err instanceof StudioError ? err.report : { code: 'INTERNAL_ERROR', reason: '工作室请求失败，请重新打开侧栏。', recovery: [] };
    return { isError: true, content: [{ type: 'text' as const, text: error.reason }], structuredContent: { error } };
  }
}
