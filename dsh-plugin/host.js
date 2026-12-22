/**
 * Runs inside DeepSeek Harness (Node or Electron). Passes the requests of client.js on to the studio
 * service of web-image-bridge, which this starts when needed, and adds the service's access token:
 * the page never sees it. DeepSeek Harness has checked who asks before a request gets here.
 */
import { pipeline } from 'node:stream/promises'

const BASE = '/web-image-bridge'
const OPEN = /^\/(?:api\/\w+|upload|image\/[^/]+\/[a-z]+|ui\/studio\.js)$/
/** Between two looks whether the service still runs. */
const TRUST_MS = 5000

/** Not at the top: without a finished installation the page can still say what is missing. */
const bridge = () => import('../dist/studio/client.js')
let service = null

async function findService() {
  if (service && Date.now() - service.at < TRUST_MS) return service.info
  const { ensureStudio } = await bridge()
  service = { info: await ensureStudio(), at: Date.now() }
  return service.info
}

function fail(res, status, code, reason, recovery = []) {
  const body = JSON.stringify({ error: { code, reason, recovery } })
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(body)
}

const some = (headers, names) => Object.fromEntries(names.filter((n) => headers[n]).map((n) => [n, headers[n]]))

async function pass(req, res) {
  const url = new URL(req.url, 'http://localhost')
  const path = url.pathname.slice(BASE.length)
  if (!OPEN.test(path) || !['GET', 'POST'].includes(req.method)) return fail(res, 404, 'NOT_FOUND', '地址不对。')
  // Pages of other sites cannot send this header without being asked first.
  if (req.method === 'POST' && req.headers['x-wib'] !== '1') return fail(res, 403, 'FORBIDDEN', '没有访问权限。')
  const left = new AbortController()
  res.once('close', () => left.abort())
  let answer
  try {
    const info = await findService()
    const { studioRequest } = await bridge()
    answer = await studioRequest(info, req.method, path + url.search, {
      headers: some(req.headers, ['content-type', 'content-length', 'range']),
      body: req.method === 'POST' ? req : undefined,
      signal: left.signal,
    })
  } catch (error) {
    service = null
    if (left.signal.aborted) return
    if (error?.code === 'ERR_MODULE_NOT_FOUND') {
      return fail(res, 503, 'NOT_INSTALLED', 'web-image-bridge 还没有安装完整。', ['打开 web-image-bridge 文件夹，双击 install.bat，选择「重新安装 / 修复」。'])
    }
    return fail(res, 503, 'STUDIO_UNAVAILABLE', `工作室服务没有启动：${error?.message ?? error}`, ['稍等几秒会自动重试。', '一直不行时，双击 install.bat，选择「重新安装 / 修复」。'])
  }
  // A player asks for the parts of a video that it needs.
  const kept = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'content-disposition', 'cache-control', 'x-content-type-options']
  res.writeHead(answer.statusCode, some(answer.headers, kept))
  await pipeline(answer, res).catch(() => res.destroy())
}

export function apply(ctx) {
  ctx.inject(['webServer'], (web) => {
    web.effect(() => web.webServer.register({ kind: 'prefix', path: BASE, handler: pass, auth: 'required' }), 'dsh-web-image-bridge: studio')
  })
}
