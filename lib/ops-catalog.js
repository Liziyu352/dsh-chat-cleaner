/**
 * ops-ptc 目录接入：让 15 个工具在 surface lock 下重新可见。
 *
 * 背景（单一权威依据：dsh-ops docs/动态工具目录.md「作用域锁」一节）：
 * ops-ptc 预设会把「既不是 ops_ 名字、也不是官方文件工具、又没有 v2 目录条目」
 * 的第三方 host 工具整体隐藏——本插件的 15 个工具正好全中。文档明确：
 * 「第三方插件必须有目录条目……写条目是插件重新可达的唯一途径」。
 *
 * 实现完全走官方向导（dsh-ops lib/settings/wizard-actions.js）的机制：
 *   1. 把 v2 目录文档（kind:"host"，target=工具名）原子写到 DSH home 下的
 *      catalogs/dsh-chat-cleaner.json（自己的命名空间，绝不碰向导默认的
 *      ops-tools.user.json——向导重跑会整份覆盖它）；
 *   2. 仅当 dsh-ops 的 ops-ptc.toolIndexFile 未配置时，才用 settings.update
 *      指向它（与向导 configureRow 完全同款）；已配置成别的文件则不动，
 *      由面板提示人工合并。
 *
 * @module dsh-chat-cleaner/ops-catalog
 */
import { mkdirSync, writeFileSync, readFileSync, renameSync, realpathSync, existsSync } from 'node:fs'
import { join, dirname, resolve as resolvePath } from 'node:path'
import { randomBytes } from 'node:crypto'
import { dshHome } from './store.js'

/** dsh-ops 解析闸的同款规则（parseToolIndex）：不合规整份拒载，所以写入前先自检。 */
const ID_RE = /^[a-z][a-z0-9._-]{0,63}$/
const TARGET_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/
/** 每个工具的目录文案（name ≤80、description ≤96，单行可打印——解析闸硬限制）。 */
const CATALOG_COPY = {
  read_chat_list: ['会话清理·列出会话', '按项目/标题过滤列出会话的标题、消息数、大小与最后活跃时间，支持分页。'],
  read_workspace_list: ['会话清理·列出工作区', '列出工作区 id、路径、标题与会话数；move/merge 前必看。'],
  read_chat_metadata: ['会话清理·会话元信息', '读单个会话的标题、消息数、时间跨度、归属与归档状态，不解压全文。'],
  read_chat_history: ['会话清理·读会话历史', '按 grep 正则或 offset/limit 窗口读会话事件，禁止整段拉取。'],
  search_chats: ['会话清理·全库检索', '跨全部会话 grep，只返回每会话命中数与极小样本，省 token 主力。'],
  chat_stats: ['会话清理·全库统计', '按项目聚合统计、一次性会话候选（oneOffs）与最大会话清单。'],
  move_chat: ['会话清理·移动会话', '把会话移动到另一工作区；先自动备份，活动会话拒绝。'],
  archive_chat: ['会话清理·归档会话', '归档单个会话（可逆，unarchive_chat 撤销）。'],
  unarchive_chat: ['会话清理·解除归档', '解除单个会话的归档。'],
  archive_workspace: ['会话清理·归档工作区', '归档整个工作区的全部会话（可逆）。'],
  delete_chat: ['会话清理·删除会话', '两步确认删除会话；执行前自动备份，可 restore_backup 撤销。'],
  delete_workspace: ['会话清理·删除工作区', '删除工作区（默认仅空；force 连成员）；两步确认，先备份。'],
  merge_workspace: ['会话清理·合并工作区', '把来源工作区全部会话并入目标后删除来源记录；两步确认，先备份。'],
  list_backups: ['会话清理·备份清单', '列出全部备份（新→旧），每个变更的 cacheRef 都能找到。'],
  restore_backup: ['会话清理·恢复备份', '从备份恢复（恢复前再备份现状），可撤销 delete/move/merge。'],
}

/** 目录文档在 DSH home 下的相对路径（无 .. 段、留在 home 内——toolIndexFile 解析闸同款约束）。 */
export const CATALOG_RELATIVE = 'catalogs/dsh-chat-cleaner.json'

function printableLine(text) {
  // 控制字符/格式字符/行段分隔符一律不允许（Cc/Cf/Zl/Zp），且不得有首尾空白。
  return /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}\n\r]*$/u.test(text) && text.trim() === text
}

/** 生成并自检 15 条 host 条目；任何一条不合规直接抛（写入前拦截，不留半份烂目录）。 */
export function catalogEntries(specs) {
  const entries = []
  for (const spec of specs) {
    const copy = CATALOG_COPY[spec.name]
    if (copy === undefined) throw new Error(`catalog copy missing for tool ${spec.name}`)
    const [name, description] = copy
    const id = `chat-cleaner-${spec.name}`
    if (!ID_RE.test(id)) throw new Error(`catalog id invalid: ${id}`)
    if (!TARGET_RE.test(spec.name) || spec.name === 'run_code' || spec.name.startsWith('ops_')) {
      throw new Error(`catalog target invalid: ${spec.name}`)
    }
    if (name.length > 80 || !printableLine(name)) throw new Error(`catalog name invalid: ${name}`)
    if (description.length > 96 || !printableLine(description)) throw new Error(`catalog description invalid: ${description}`)
    entries.push({ id, name, description, kind: 'host', target: spec.name })
  }
  return entries
}

export function catalogDocument(specs) {
  return JSON.stringify({ version: 2, tools: catalogEntries(specs) }, null, 2) + '\n'
}

/**
 * 与 dsh-ops 向导 writeCatalogAtomic 同款：0700 目录 + 临时文件 + rename + realpath 边界复核。
 * 半份目录会被解析闸整份拒载并让整行降级，所以写入必须 all-or-nothing。
 */
function writeAtomic(absolute, text, root) {
  const directory = dirname(absolute)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const realRoot = realpathSync(root)
  const realDirectory = realpathSync(directory)
  if (realDirectory !== realRoot && !realDirectory.startsWith(realRoot + '/')) {
    throw new Error('catalog target escapes the DSH home')
  }
  const tmp = join(directory, `.tmp-${randomBytes(4).toString('hex')}`)
  writeFileSync(tmp, text)
  renameSync(tmp, absolute)
}

/** 读 dsh-ops 当前配置里的 ops-ptc.toolIndexFile（经 settings 服务；服务缺席视为未配置）。 */
function configuredToolIndexFile(ctx) {
  try {
    const settings = typeof ctx?.get === 'function' ? ctx.get('settings') : ctx?.settings
    const all = settings?.describe?.({ redactSecrets: true })
    const row = (all ?? []).find(item => item?.ns === 'dsh-ops')
    const value = row?.value
    const file = value?.['ops-ptc']?.toolIndexFile
    return typeof file === 'string' && file.trim() !== '' ? file : undefined
  } catch { return undefined }
}

/**
 * 确保目录文件落盘、且 ops-ptc 行指向它。
 * 幂等：文件内容一致就跳过写；行已配置就绝不改（含配置成别的文件的情况——
 * 那是用户自己的目录，本插件只能提示合并，不能抢）。
 * @returns 供 /config 与日志使用的状态对象。
 */
export async function ensureOpsCatalog({ ctx, specs, config, log }) {
  const home = dshHome()
  const absolute = join(home, CATALOG_RELATIVE)
  const state = { file: CATALOG_RELATIVE, written: false, configured: false, note: null }
  if (config?.opsCatalog !== true) {
    state.note = 'opsCatalog disabled by config'
    return state
  }
  try {
    const document = catalogDocument(specs)
    const same = existsSync(absolute) && readFileSync(absolute, 'utf8') === document
    if (!same) {
      writeAtomic(absolute, document, home)
      state.written = true
    }
  } catch (error) {
    state.note = `catalog write failed: ${error?.message ?? error}`
    log?.warn?.(`chat-cleaner: ${state.note}`)
    return state
  }
  const configured = configuredToolIndexFile(ctx)
  if (configured === CATALOG_RELATIVE) {
    state.configured = true
    return state
  }
  if (configured !== undefined) {
    state.note = `ops-ptc.toolIndexFile already points at ${configured}; merge catalogs manually if needed`
    log?.info?.(`chat-cleaner: ${state.note}`)
    return state
  }
  try {
    const settings = typeof ctx?.get === 'function' ? ctx.get('settings') : ctx?.settings
    if (settings?.update === undefined) throw new Error('settings service unavailable')
    await settings.update('dsh-ops', { 'ops-ptc': { toolIndexFile: CATALOG_RELATIVE } })
    state.configured = true
  } catch (error) {
    state.note = `catalog written but the ops-ptc row still reads the bundled catalog: ${error?.message ?? error}`
    log?.warn?.(`chat-cleaner: ${state.note}`)
  }
  return state
}
