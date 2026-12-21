/**
 * 工具面：15 个工具的定义与执行。
 *
 * 双投影设计：同一份 spec 同时派生成
 *   1) 注册表工具对象（给主聊天模型用，host:'independent'，纯对象——
 *      @deepseek-ai/dsh-tools 不在 profile 的 node_modules 里 import 不到，
 *      dsh-modpack 证明纯对象注册是可行契约）；
 *   2) LLM ToolSchema（给本插件自己的清理代理循环用）。
 * 两处共享同一份 execute：行为一致，纪律（缓存/确认）在 mutate 层保证，
 * 与调用方无关。
 * 返回约定：成功 {ok:true,...}；失败 {ok:false, code, error}；绝不 throw。
 *
 * @module dsh-chat-cleaner/tools
 */
import { scanSessions, readSessionFile, chatSummary, grepEvents, previewEvents, rangeEvents, truncate } from './store.js'
import { searchChats, chatStats } from './textproc.js'
import { listBackups } from './cache.js'
import { CODES } from './errors.js'

/**
 * 从参数表生成两种投影（dsh-tools 用 required 布尔，JSON Schema 用 required 数组）。
 * @param {Array<{name:string, type:string, required?:boolean, description:string}>} params
 */
function projections(params) {
  const registryForm = {}
  const properties = {}
  const required = []
  for (const p of params) {
    registryForm[p.name] = { type: p.type, ...(p.required ? { required: true } : {}), description: p.description }
    properties[p.name] = { type: p.type, description: p.description }
    if (p.required) required.push(p.name)
  }
  return { registryForm, jsonSchema: { type: 'object', properties, required, additionalProperties: false } }
}

/** 统一包装：throw 折叠为 {ok:false}。 */
async function attempt(run) {
  try { return { ok: true, ...(await run()) } }
  catch (error) {
    return { ok: false, code: error?.code ?? 'INTERNAL', error: error?.message ?? String(error) }
  }
}

/** 当前运行是否处于预演模式（运行级 mode=preview 或工具级 dryRun=true）。 */
function dryRunOf(env, args) {
  return Boolean(args?.dryRun) || env.runs?.active()?.mode === 'preview'
}

/**
 * @param {object} env - {ctx, config, log, confirm, mutate, runs}
 * @returns {Array<{name:string, kind:string, description:string, params:Array, execute:(args, env)=>Promise<object>}>}
 */
export function createToolSpecs(env) {
  const specs = [
    {
      name: 'read_chat_list',
      kind: 'read',
      description: '列出会话（标题/消息数/大小/最后活跃）。摸底第一步；用 project/titleGrep 缩小范围。',
      params: [
        { name: 'project', type: 'string', description: '只看这个项目目录（sessions 下的 slug 名），不填看全部。' },
        { name: 'titleGrep', type: 'string', description: '按标题正则过滤。' },
        { name: 'sort', type: 'string', description: "'recent'(默认) 或 'size'。" },
        { name: 'offset', type: 'number', description: '分页起点。' },
        { name: 'limit', type: 'number', description: '每页数量，默认 50。' },
      ],
      async execute(args) {
        const rows = await scanSessions()
        const out = []
        for (const row of rows) {
          let parsed
          try { parsed = await readSessionFile(row.dir) } catch { continue }
          const s = chatSummary(parsed)
          if (args.project && row.project !== args.project) continue
          if (args.titleGrep && !(new RegExp(args.titleGrep, 'i')).test(s.title ?? '')) continue
          out.push({
            sessionId: row.sessionId, title: s.title, project: row.project,
            messages: s.userMessages + s.assistantMessages, toolCalls: s.toolCalls,
            bytes: row.artifact.bytes, lastActive: s.lastTime, cwd: s.cwd, origin: s.origin,
          })
        }
        out.sort((a, b) => (args.sort === 'size' ? b.bytes - a.bytes : (b.lastActive ?? 0) - (a.lastActive ?? 0)))
        const offset = Math.max(0, args.offset ?? 0)
        const limit = Math.min(200, Math.max(1, args.limit ?? 50))
        return { total: out.length, offset, items: out.slice(offset, offset + limit), hint: '用 read_chat_metadata / read_chat_history(grep|range) 抽查，不要整段读' }
      },
    },
    {
      name: 'read_workspace_list',
      kind: 'read',
      description: '列出工作区（路径/标题/会话数）。move/merge 前必看。',
      params: [],
      async execute() {
        const reg = env.mutate.registry()
        const items = reg.list().map(ws => ({ workspaceId: ws.id, path: ws.path, title: ws.title, sessionCount: ws.sessionIds.length }))
        return { items, hint: 'move_chat 的 toWorkspaceId 用这里的 workspaceId' }
      },
    },
    {
      name: 'read_chat_metadata',
      kind: 'read',
      description: '单个会话的元信息（标题/消息数/时间跨度/归属/是否归档），不解压全文之外的多余内容。',
      params: [{ name: 'sessionId', type: 'string', required: true, description: '会话 id。' }],
      async execute(args) {
        const row = await env.mutate.requireSession(args.sessionId)
        const parsed = await readSessionFile(row.dir)
        const s = chatSummary(parsed)
        let workspace = null, archived = false
        try {
          const reg = env.mutate.registry()
          for (const ws of reg.list()) {
            if (ws.sessionIds.includes(row.sessionId)) workspace = { workspaceId: ws.id, path: ws.path, title: ws.title }
          }
          archived = reg.archivedSessionIds?.includes(row.sessionId) ?? false
        } catch { /* registry 不可用时元数据照常返回 */ }
        return { ...s, bytes: row.artifact.bytes, artifact: row.artifact.name, workspace, archived }
      },
    },
    {
      name: 'read_chat_history',
      kind: 'read',
      description: '按需读会话历史。给 grep 只回命中+上下文；给 offset/limit 分页；都不给则 preview 首尾各 4 条。禁止无范围整读。',
      params: [
        { name: 'sessionId', type: 'string', required: true, description: '会话 id。' },
        { name: 'grep', type: 'string', description: '正则；给了就只返回命中事件。' },
        { name: 'grepContext', type: 'number', description: '命中前后的上下文事件数，默认 0。' },
        { name: 'offset', type: 'number', description: '分页起点（事件序，不含 header）。' },
        { name: 'limit', type: 'number', description: '分页条数，默认 40，上限 200。' },
        { name: 'mode', type: 'string', description: "'preview'(默认) 或 'range'。" },
      ],
      async execute(args) {
        const row = await env.mutate.requireSession(args.sessionId)
        const parsed = await readSessionFile(row.dir)
        if (args.grep) {
          return { sessionId: row.sessionId, mode: 'grep', ...grepEvents(parsed.events, args.grep, { context: args.grepContext ?? 0 }), hint: '命中太多就换更精确的正则' }
        }
        if (args.mode === 'range' || args.offset !== undefined) {
          return { sessionId: row.sessionId, mode: 'range', ...rangeEvents(parsed.events, args.offset ?? 0, Math.min(200, args.limit ?? 40)) }
        }
        return { sessionId: row.sessionId, mode: 'preview', ...previewEvents(parsed.events, 4, 4) }
      },
    },
    {
      name: 'search_chats',
      kind: 'read',
      description: '跨全部会话 grep，只返回每会话命中数与极小样本（省 token 的主力工具）。',
      params: [
        { name: 'query', type: 'string', required: true, description: '正则。' },
        { name: 'ignoreCase', type: 'boolean', description: '默认 true。' },
      ],
      async execute(args) { return searchChats(args, env.log) },
    },
    {
      name: 'chat_stats',
      kind: 'read',
      description: '全库统计：按项目聚合、一次性会话候选（oneOffs）、最大会话。摸底第一步的另一半。',
      params: [],
      async execute() { return chatStats() },
    },
    {
      name: 'move_chat',
      kind: 'mutate',
      description: '把会话移动到另一个工作区（先备份；活动会话会被拒绝）。dryRun=true 只看计划。',
      params: [
        { name: 'sessionId', type: 'string', required: true, description: '会话 id。' },
        { name: 'toWorkspaceId', type: 'string', required: true, description: '目标工作区 id（read_workspace_list 里拿）。' },
        { name: 'dryRun', type: 'boolean', description: '只返回计划不执行。' },
      ],
      async execute(args) {
        const reg = env.mutate.registry()
        const target = env.mutate.requireWorkspace(reg, args.toWorkspaceId)
        if (dryRunOf(env, args)) {
          const row = await env.mutate.requireSession(args.sessionId)
          const parsed = await readSessionFile(row.dir)
          return { ok: true, planOnly: true, op: 'move_chat', sessionId: args.sessionId, title: chatSummary(parsed).title, from: parsed.header.cwd, to: { workspaceId: target.id, path: target.path } }
        }
        return env.mutate.moveChat(args.sessionId, args.toWorkspaceId)
      },
    },
    {
      name: 'archive_chat',
      kind: 'mutate',
      description: '归档会话（可逆，unarchive_chat 撤销）。不确定价值的会话一律归档而不是删除。',
      params: [
        { name: 'sessionId', type: 'string', required: true, description: '会话 id。' },
        { name: 'dryRun', type: 'boolean', description: '只返回计划不执行。' },
      ],
      async execute(args) {
        if (dryRunOf(env, args)) {
          const row = await env.mutate.requireSession(args.sessionId)
          const parsed = await readSessionFile(row.dir)
          return { ok: true, planOnly: true, op: 'archive_chat', sessionId: args.sessionId, title: chatSummary(parsed).title }
        }
        return env.mutate.archiveChat(args.sessionId)
      },
    },
    {
      name: 'unarchive_chat',
      kind: 'mutate',
      description: '解除归档（撤销 archive_chat）。',
      params: [{ name: 'sessionId', type: 'string', required: true, description: '会话 id。' }],
      async execute(args) { return env.mutate.unarchiveChat(args.sessionId) },
    },
    {
      name: 'archive_workspace',
      kind: 'mutate',
      description: '归档整个工作区的全部会话（可逆）。有活动会话会整体拒绝并列出名单。',
      params: [
        { name: 'workspaceId', type: 'string', required: true, description: '工作区 id。' },
        { name: 'dryRun', type: 'boolean', description: '只返回计划不执行。' },
      ],
      async execute(args) {
        const reg = env.mutate.registry()
        const ws = env.mutate.requireWorkspace(reg, args.workspaceId)
        if (dryRunOf(env, args)) {
          return { ok: true, planOnly: true, op: 'archive_workspace', workspaceId: ws.id, path: ws.path, members: [...ws.sessionIds] }
        }
        return env.mutate.archiveWorkspace(args.workspaceId)
      },
    },
    {
      name: 'delete_chat',
      kind: 'destructive',
      description: '删除会话。两步确认：第一次调用返回 confirmToken，必须带同一 token 再调一次才执行。执行前自动备份。',
      params: [
        { name: 'sessionId', type: 'string', required: true, description: '会话 id。' },
        { name: 'confirmToken', type: 'string', description: '第一步返回值里拿，第二步必填。' },
        { name: 'dryRun', type: 'boolean', description: '只返回计划不执行。' },
      ],
      async execute(args) {
        const row = await env.mutate.requireSession(args.sessionId)
        const parsed = await readSessionFile(row.dir)
        const s = chatSummary(parsed)
        const summary = { sessionId: args.sessionId, title: s.title, messages: s.userMessages + s.assistantMessages, bytes: row.artifact.bytes }
        if (dryRunOf(env, args)) return { ok: true, planOnly: true, op: 'delete_chat', ...summary }
        if (args.confirmToken === undefined) {
          const { token, ttlMinutes } = env.confirm.issue('delete_chat', { sessionId: args.sessionId }, null)
          return { status: 'pending_confirmation', op: 'delete_chat', confirmToken: token, ttlMinutes, summary, instruction: '确认无误就用相同参数再次调用并携带 confirmToken' }
        }
        const consumed = env.confirm.consume(args.confirmToken, 'delete_chat')
        const result = await env.mutate.deleteChat(consumed.args.sessionId)
        return { ...result, summary }
      },
    },
    {
      name: 'delete_workspace',
      kind: 'destructive',
      description: '删除工作区（默认仅空工作区；force:true 连成员会话一起删）。两步确认，先备份。',
      params: [
        { name: 'workspaceId', type: 'string', required: true, description: '工作区 id。' },
        { name: 'force', type: 'boolean', description: '成员会话一并删除。' },
        { name: 'confirmToken', type: 'string', description: '第二步必填。' },
        { name: 'dryRun', type: 'boolean', description: '只返回计划不执行。' },
      ],
      async execute(args) {
        const reg = env.mutate.registry()
        const ws = env.mutate.requireWorkspace(reg, args.workspaceId)
        const summary = { workspaceId: ws.id, path: ws.path, title: ws.title, members: [...ws.sessionIds] }
        if (dryRunOf(env, args)) return { ok: true, planOnly: true, op: 'delete_workspace', ...summary }
        if (args.confirmToken === undefined) {
          const { token, ttlMinutes } = env.confirm.issue('delete_workspace', { workspaceId: args.workspaceId, force: Boolean(args.force) }, null)
          return { status: 'pending_confirmation', op: 'delete_workspace', confirmToken: token, ttlMinutes, summary, instruction: '确认无误就用相同参数再次调用并携带 confirmToken' }
        }
        const consumed = env.confirm.consume(args.confirmToken, 'delete_workspace')
        const result = await env.mutate.deleteWorkspace(consumed.args.workspaceId, consumed.args.force)
        return { ...result, summary }
      },
    },
    {
      name: 'merge_workspace',
      kind: 'destructive',
      description: '把 from 工作区的全部会话并入 to 工作区，然后删除 from 记录。两步确认，先备份。',
      params: [
        { name: 'fromWorkspaceId', type: 'string', required: true, description: '来源工作区 id。' },
        { name: 'toWorkspaceId', type: 'string', required: true, description: '目标工作区 id。' },
        { name: 'confirmToken', type: 'string', description: '第二步必填。' },
        { name: 'dryRun', type: 'boolean', description: '只返回计划不执行。' },
      ],
      async execute(args) {
        const reg = env.mutate.registry()
        const from = env.mutate.requireWorkspace(reg, args.fromWorkspaceId)
        const to = env.mutate.requireWorkspace(reg, args.toWorkspaceId)
        const summary = { from: { id: from.id, path: from.path }, to: { id: to.id, path: to.path }, members: [...from.sessionIds] }
        if (dryRunOf(env, args)) return { ok: true, planOnly: true, op: 'merge_workspace', ...summary }
        if (args.confirmToken === undefined) {
          const { token, ttlMinutes } = env.confirm.issue('merge_workspace', { fromWorkspaceId: args.fromWorkspaceId, toWorkspaceId: args.toWorkspaceId }, null)
          return { status: 'pending_confirmation', op: 'merge_workspace', confirmToken: token, ttlMinutes, summary, instruction: '确认无误就用相同参数再次调用并携带 confirmToken' }
        }
        const consumed = env.confirm.consume(args.confirmToken, 'merge_workspace')
        const result = await env.mutate.mergeWorkspaces(consumed.args.fromWorkspaceId, consumed.args.toWorkspaceId)
        return { ...result, summary }
      },
    },
    {
      name: 'list_backups',
      kind: 'read',
      description: '列出备份（新→旧）。每个变更的 cacheRef 都能在这里找到。',
      params: [{ name: 'limit', type: 'number', description: '默认 30。' }],
      async execute(args) { return { items: await listBackups(Math.min(100, args.limit ?? 30)) } },
    },
    {
      name: 'restore_backup',
      kind: 'mutate',
      description: '从备份恢复（恢复前会对现状再做一次备份）。可撤销 delete/move/merge 的任何一步。',
      params: [{ name: 'backupId', type: 'string', required: true, description: 'list_backups 里的 id 或变更结果里的 cacheRef。' }],
      async execute(args) { return env.mutate.restoreBackup(args.backupId) },
    },
  ]
  return specs
}

/** 注册表投影：主聊天模型看到的样子（纯对象）。 */
export function toRegistryDefinition(spec) {
  const { registryForm } = projections(spec.params)
  return {
    name: spec.name,
    host: 'independent',
    description: spec.description,
    parameters: registryForm,
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: truncate(JSON.stringify(value), 20000) }],
    },
    async execute(args) { return attempt(() => spec.execute(args ?? {}, globalThis.__chatCleanerEnv)) },
  }
}

/** LLM 投影：清理代理的 ToolSchema。 */
export function toLlmSchema(spec) {
  const { jsonSchema } = projections(spec.params)
  return { name: spec.name, description: spec.description, parameters: jsonSchema }
}

/** 清理代理循环的统一执行入口。 */
export function executeSpec(spec, args) {
  return attempt(() => spec.execute(args ?? {}, globalThis.__chatCleanerEnv))
}
