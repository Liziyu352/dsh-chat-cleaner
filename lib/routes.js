/**
 * HTTP 面（设置页的数据源）。
 *
 * 铁律沿用 dsh-global-todo-connector/modpack 的结论：宿主 exact 表只按
 * path 键控，一条 path 只注册一条路由，handler 内按 request.method 分发，
 * 其它 method 一律 405。auth 用默认 required（会话数据敏感，不做匿名）。
 *
 * @module dsh-chat-cleaner/routes
 */
import { chatStats } from './textproc.js'
import { listBackups } from './cache.js'
import { CODES } from './errors.js'
import { DEFAULT_INSTRUCTION } from './prompt.js'

export const ROUTE_BASE = '/api/dsh-chat-cleaner'

function json(res, status, value) {
  if (!res.headersSent) res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(value))
}

/** 读 JSON body；超限直接 413（UI 的请求都很小，这个上限只是防呆）。 */
async function readBody(req, res, limit = 1 << 20) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) { json(res, 413, { ok: false, error: 'body too large' }); return null }
    chunks.push(chunk)
  }
  if (size === 0) return {}
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  catch { json(res, 400, { ok: false, error: 'bad JSON body' }); return null }
}

/** provider→models 目录缓存（60s），避免每次进设置页都打一轮 listModels。 */
const modelCatalog = new Map()

export function createRoutes({ ctx, env, runs, log }) {
  // 默认 required（会话数据敏感）；隔离/回环测试环境可经配置 anonymousApi 打开匿名。
  const auth = env.config.anonymousApi === true ? 'anonymous' : 'required'
  async function configPayload() {
    const llm = typeof ctx?.get === 'function' ? ctx.get('llm') : ctx?.llm
    const providers = []
    try {
      const list = llm?.listProviders?.() ?? []
      for (const p of list) {
        // provider 展示名(name)与路由 id 可能不同；stream() 只认路由 id，两个都给 UI。
        const routeId = typeof p === 'string' ? p : p?.provider ?? p?.id ?? p?.name
        const name = routeId
        if (!name) continue
        let models = modelCatalog.get(name)
        const cachedAt = modelCatalog.get(name + ':at') ?? 0
        if (models === undefined || Date.now() - cachedAt > 60_000) {
          // 单 provider 的 listModels 可能因网络不可达而长时间挂起（实测），
          // 用 2.5s 竞速兜底：拿不到目录就先空着，别让整个设置页卡死。
          const listed = await Promise.race([
            Promise.resolve(llm.listModels?.(name)).catch(() => []),
            new Promise(r => setTimeout(() => r([]), 2500)),
          ])
          try { models = (listed ?? []).map(m => typeof m === 'string' ? m : m?.id ?? m?.model).filter(Boolean) ?? [] }
          catch { models = [] }
          modelCatalog.set(name, models)
          modelCatalog.set(name + ':at', Date.now())
        }
        providers.push({ provider: routeId, label: typeof p === 'object' ? p?.name ?? routeId : routeId, models })
      }
    } catch (error) { log?.warn?.(`chat-cleaner: listProviders failed: ${error?.message ?? error}`) }
    return {
      providers,
      defaults: { provider: env.config.provider, model: env.config.model, instruction: DEFAULT_INSTRUCTION },
      config: { maxTurns: env.config.maxTurns, dryRunDefault: env.config.dryRunDefault, confirmTtlMinutes: env.config.confirmTtlMinutes, backupRetentionDays: env.config.backupRetentionDays },
      pending: env.confirm.summary(),
      catalog: env.catalogStatus ?? null,
      run: runs.state(),

    }
  }

  return [
    {
      kind: 'exact',
      path: `${ROUTE_BASE}/run`,
      auth,
      async handler(req, res) {
        if (req.method === 'POST') {
          const body = await readBody(req, res)
          if (body === null) return
          try {
            const state = runs.start(body)
            json(res, 202, { ok: true, run: state })
          } catch (error) {
            json(res, error?.code === CODES.runAlreadyActive ? 409 : 400, { ok: false, code: error?.code, error: error?.message })
          }
          return
        }
        if (req.method === 'GET') {
          const wantsSse = String(req.headers.accept ?? '').includes('text/event-stream')
          if (!wantsSse) { json(res, 200, { ok: true, run: runs.state() }); return }
          // SSE：状态小（步骤已截断），整包推送；终态后补一条 done 并收尾。
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
          const push = () => {
            try { res.write(`data: ${JSON.stringify(runs.state())}\n\n`) } catch { /* 客户端断开 */ }
          }
          push()
          const unsubscribe = runs.subscribe(push)
          const timer = setInterval(push, 1500)
          const finishCheck = setInterval(() => {
            const s = runs.state()
            if (s && s.status !== 'running') {
              clearInterval(timer); clearInterval(finishCheck); unsubscribe()
              try { res.write('event: done\ndata: {}\n\n'); res.end() } catch { /* 已断开 */ }
            }
          }, 1000)
          req.on('close', () => { clearInterval(timer); clearInterval(finishCheck); unsubscribe() })
          return
        }
        json(res, 405, { ok: false, error: 'method not allowed' })
      },
    },
    {
      kind: 'exact',
      path: `${ROUTE_BASE}/run/stop`,
      auth,
      async handler(req, res) {
        if (req.method !== 'POST') { json(res, 405, { ok: false, error: 'method not allowed' }); return }
        json(res, 200, { ok: true, run: runs.stop() })
      },
    },
    {
      kind: 'exact',
      path: `${ROUTE_BASE}/config`,
      auth,
      async handler(req, res) {
        if (req.method !== 'GET') { json(res, 405, { ok: false, error: 'method not allowed' }); return }
        json(res, 200, await configPayload())
      },
    },
    {
      kind: 'exact',
      path: `${ROUTE_BASE}/backups`,
      auth,
      async handler(req, res) {
        if (req.method === 'GET') { json(res, 200, { ok: true, items: await listBackups(50) }); return }
        if (req.method === 'POST') {
          const body = await readBody(req, res)
          if (body === null) return
          try { json(res, 200, await env.mutate.restoreBackup(String(body.backupId ?? ''))) }
          catch (error) { json(res, 400, { ok: false, code: error?.code, error: error?.message }) }
          return
        }
        json(res, 405, { ok: false, error: 'method not allowed' })
      },
    },
    {
      kind: 'exact',
      path: `${ROUTE_BASE}/stats`,
      auth,
      async handler(req, res) {
        if (req.method !== 'GET') { json(res, 405, { ok: false, error: 'method not allowed' }); return }
        try { json(res, 200, await chatStats()) }
        catch (error) { json(res, 500, { ok: false, error: error?.message }) }
      },
    },
  ]
}
