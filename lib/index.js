/**
 * dsh-chat-cleaner —— 插件入口。
 *
 * 契约（与 dsh-modpack/dsh-global-todo-connector 一致）：
 *   1. 一切注册可释放（ctx.effect 返回 disposer），Loader 可随时卸载；
 *   2. 模块顶层不 import @deepseek-ai/*（profile node_modules 没有）；
 *   3. 服务缺失时优雅降级：tools/webServer/systemPrompt 任何一个缺失
 *      只少一块功能，插件照常加载。
 *
 * @module dsh-chat-cleaner
 */
import { createToolSpecs, toRegistryDefinition } from './tools.js'
import { createRunRegistry } from './agent.js'
import { createRoutes } from './routes.js'
import { createConfirmStore } from './confirm.js'
import { createMutations } from './mutate.js'
import { pruneBackups } from './cache.js'
import { ensureOpsCatalog, CATALOG_RELATIVE } from './ops-catalog.js'
import { SYSTEM_PROMPT } from './prompt.js'

import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)

export const name = 'dsh-chat-cleaner'
export const VERSION = '0.1.1'
/** 全部服务都是可选的：tools/webServer/systemPrompt 任一缺失时各自降级。 */
export const inject = []

/**
 * 设置页 schema：schemastery 可达才暴露（缺失时 Config=undefined，
 * 只是少一个可编辑的设置表单，功能不受影响——modpack 同款降级策略）。
 * 为什么不能用裸 String.default：那要求 schemastery 增强过全局构造器，
 * 首次启动曾因没有 import 而直接炸掉插件加载（2026-12-21 实测）。
 */
let Schema = undefined
try { Schema = require('@deepseek-ai/schemastery') } catch { /* 无设置页 */ }

export const Config = Schema === undefined ? undefined : Schema.object({
  provider: Schema.string().default('').description('清理代理默认 provider（留空跟宿主默认模型）'),
  model: Schema.string().default('').description('清理代理默认 model'),
  maxTurns: Schema.number().default(24).description('清理循环最大轮数'),
  confirmTtlMinutes: Schema.number().default(15).description('二次确认 token 有效期（分钟）'),
  dryRunDefault: Schema.boolean().default(false).description('界面默认预演模式'),
  backupRetentionDays: Schema.number().default(0).description('备份保留天数，0=永久'),
  anonymousApi: Schema.boolean().default(false).description('匿名访问 API（仅限本机测试环境，生产勿开）'),
  opsCatalog: Schema.boolean().default(true).description('把 15 个工具写进 ops-ptc 的 host 目录（surface lock 下唯一可达通道）'),
})

/** 宿主没有 schemastery 时的兜底：只取字段并夹住取值范围。 */
function resolveConfig(raw) {
  const num = (v, d, min, max) => { const n = Number(v); return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : d }
  return {
    provider: typeof raw?.provider === 'string' ? raw.provider : '',
    model: typeof raw?.model === 'string' ? raw.model : '',
    maxTurns: num(raw?.maxTurns, 24, 1, 64),
    confirmTtlMinutes: num(raw?.confirmTtlMinutes, 15, 1, 120),
    dryRunDefault: raw?.dryRunDefault === true,
    backupRetentionDays: num(raw?.backupRetentionDays, 0, 0, 3650),
    // 环境变量旁路：隔离测试实例用（生产 profile 不设即恒为 false）。
    anonymousApi: raw?.anonymousApi === true || process.env.DSH_CHAT_CLEANER_ANONYMOUS === '1',
    // ops-ptc 目录接入默认开启：这是插件在 ops-ptc 预设下唯一可达的通道（docs/hacks.md H6）。
    opsCatalog: raw?.opsCatalog !== false,
  }
}

/** 给主聊天模型的工具使用指引（挂在 systemPrompt 的一个 section）。 */
const GUIDANCE = [
  'dsh-chat-cleaner（会话清理）：',
  '- 用户要清理/整理会话列表时：先 read_workspace_list 与 chat_stats 摸底；search_chats 做全文检索（只回计数）；read_chat_history 必须带 grep 或 offset/limit，不要整段读。',
  '- 变更全部自动备份：move_chat/archive_chat/unarchive_chat/archive_workspace 单步执行；delete_chat/delete_workspace/merge_workspace 是两步确认——第一次调用返回 confirmToken，用相同参数带 token 重调才执行。',
  '- 每个变更结果里有 cacheRef，list_backups + restore_backup 可撤销任何一步。',
  '- 活动会话会被拒绝（SESSION_ACTIVE），跳过即可。',
  '  - 在 ops-ptc 预设下这些工具默认被 surface lock 隐藏：先 ops_discover_tool({query: "chat-cleaner"}) 选中条目，下一个模型步骤即可调用。',
].join('\n')

export function apply(ctx, rawConfig = {}) {
  const log = ctx.logger?.('dsh-chat-cleaner')
  const config = resolveConfig(rawConfig)
  const confirm = createConfirmStore(config.confirmTtlMinutes)
  const mutate = createMutations({ ctx, cache: undefined, log })
  const env = { ctx, config, log, confirm, mutate, runs: null }
  // tools.js 的注册表投影经 globalThis 取 env，避免 tools↔index 循环 import；
  // 插件进程内只有一个实例，冲突风险可忽略（docs/hacks.md H2）。
  globalThis.__chatCleanerEnv = env
  const specs = createToolSpecs(env)
  const runs = createRunRegistry({ ctx, specs, config, log })
  env.runs = runs

  ctx.inject(['tools'], (toolCtx) => {
    toolCtx.effect(() => {
      const disposers = []
      try {
        for (const spec of specs) disposers.push(toolCtx.tools.register(toRegistryDefinition(spec)))
        log?.info?.(`chat-cleaner: registered ${specs.length} tools`)
      } catch (error) {
        log?.error?.(`chat-cleaner: tool registration failed: ${error?.message ?? error}`)
      }
      return () => { for (const d of disposers) { try { d?.() } catch { /* 清理失败不掩盖下一个 */ } } }
    }, 'chat-cleaner:tools')
  })

  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => {
      const disposers = []
      try {
        for (const route of createRoutes({ ctx, env, runs, log })) disposers.push(webCtx.webServer.register(route))
        log?.info?.('chat-cleaner: routes registered')
      } catch (error) {
        log?.error?.(`chat-cleaner: route registration failed: ${error?.message ?? error}`)
      }
      return () => { for (const d of disposers) { try { d?.() } catch { /* ignore */ } } }
    }, 'chat-cleaner:routes')
  })

  ctx.inject(['systemPrompt'], (promptCtx) => {
    promptCtx.effect(() => {
      try {
        return promptCtx.systemPrompt.section({ name: 'dsh-chat-cleaner:guidance', order: 3050, text: GUIDANCE })
      } catch (error) {
        log?.warn?.(`chat-cleaner: systemPrompt section failed: ${error?.message ?? error}`)
        return undefined
      }
    }, 'chat-cleaner:guidance')
  })

  // ops-ptc 目录接入放后台：写文件 + 首次配置 toolIndexFile；结果挂到 env 供 /config 展示。
  env.catalogStatus = { file: CATALOG_RELATIVE, written: false, configured: false, note: 'pending' }
  Promise.resolve(ensureOpsCatalog({ ctx, specs, config, log }))
    .then((status) => { env.catalogStatus = status; log?.info?.(`chat-cleaner: ops-ptc catalog ${status.configured ? 'active' : 'inactive'} (${status.note ?? 'ok'})`) })
    .catch((error) => { env.catalogStatus = { file: CATALOG_RELATIVE, note: `failed: ${error?.message ?? error}` }; log?.warn?.(`chat-cleaner: catalog ensure failed: ${error?.message ?? error}`) })

  // 备份清理放后台：失败只记日志，不影响启动。
  Promise.resolve(pruneBackups(config.backupRetentionDays)).catch((error) => {
    log?.warn?.(`chat-cleaner: backup prune failed: ${error?.message ?? error}`)
  })
  // SYSTEM_PROMPT 仅被 agent.js 使用，这里引用一次避免被 tree-shake 误删（纯 JS 无此问题，保留显式引用以便 grep）。
  void SYSTEM_PROMPT
}
