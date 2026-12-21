/**
 * 备份层：「任何操作都要先缓存」的落点。
 *
 * 为什么备在 ~/.dsh/chat-cleaner/ 而不是 profile 目录：备份的寿命
 * 应该跨插件重装/换 profile 而存在，home 是比 profile 更稳的锚点；
 * 且会话文件本身也在 home 下，恢复时路径语义一致。
 *
 * 备份粒度按「能否撤销」划分：
 *   - 文件级变更（move/delete/merge/restore）：整目录逐文件拷贝；
 *   - 注册表级变更（archive/unarchive/attach/detach/delete）：快照
 *     workspace.json + 记录槽位/归档集合的语义清单，恢复时通过
 *     registry 服务重放，而不是裸写文件（裸写会和服务的写队列竞争，
 *     这是读 domain 实现得出的结论，见 docs/hacks.md H1）。
 *
 * @module dsh-chat-cleaner/cache
 */
import { mkdir, readdir, readFile, writeFile, copyFile, rm, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { dshHome, resolveSession } from './store.js'

export function backupsRoot() { return join(dshHome(), 'chat-cleaner', 'backups') }
export function registryFile() { return join(dshHome(), 'storages', 'workspace.json') }

async function copyInto(fromFile, toFile) {
  await mkdir(join(toFile, '..'), { recursive: true })
  await copyFile(fromFile, toFile)
  const s = await stat(toFile)
  return s.size
}

/**
 * @param {string[]} sessionIds
 * @param {{op:string, reason?:string, slots?:Array, archived?:string[]}} meta
 */
export async function snapshotSessions(sessionIds, meta, resolve = resolveSession) {
  const id = `${new Date(meta.now ?? Date.now()).toISOString().replace(/[:.]/g, '-')}-${meta.op}-${randomBytes(3).toString('hex')}`
  const dir = join(backupsRoot(), id)
  await mkdir(dir, { recursive: true })
  const sessions = []
  for (const sessionId of sessionIds) {
    const row = await resolve(sessionId)
    if (row === null) throw Object.assign(new Error(`session ${sessionId} vanished before snapshot`), { code: 'SESSION_NOT_FOUND' })
    const files = []
    for (const name of await readdir(row.dir)) {
      const bytes = await copyInto(join(row.dir, name), join(dir, sessionId, name))
      files.push({ name, bytes })
    }
    sessions.push({ sessionId, dir: row.dir, project: row.project, files })
  }
  const manifest = {
    id, time: meta.now ?? Date.now(), op: meta.op, reason: meta.reason ?? null,
    sessions,
    slots: meta.slots ?? [],
    archived: meta.archived ?? [],
    registrySnapshot: Boolean(meta.registrySnapshot),
  }
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2))
  return manifest
}

/** 注册表快照：把 workspace.json 原样拷走（只作审计留痕，恢复走语义重放）。 */
export async function snapshotRegistry(meta) {
  const source = registryFile()
  if (!existsSync(source)) return false
  const id = `${new Date(meta.now ?? Date.now()).toISOString().replace(/[:.]/g, '-')}-${meta.op}-reg-${randomBytes(3).toString('hex')}`
  const dir = join(backupsRoot(), id)
  await mkdir(dir, { recursive: true })
  await copyFile(source, join(dir, 'workspace.json'))
  const manifest = { id, time: meta.now ?? Date.now(), op: meta.op, reason: meta.reason ?? null, sessions: [], slots: [], archived: [], registrySnapshot: true }
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2))
  return manifest
}

/** 列出备份（新→旧），UI 与 list_backups 工具共用。 */
export async function listBackups(limit = 30) {
  let entries
  try { entries = await readdir(backupsRoot(), { withFileTypes: true }) } catch { return [] }
  const out = []
  for (const e of entries.filter(e => e.isDirectory()).sort((a, b) => b.name.localeCompare(a.name))) {
    try {
      const m = JSON.parse(await readFile(join(backupsRoot(), e.name, 'manifest.json'), 'utf8'))
      out.push({ id: m.id, time: m.time, op: m.op, reason: m.reason, sessions: m.sessions.length, registrySnapshot: m.registrySnapshot })
    } catch { out.push({ id: e.name, broken: true }) }
    if (out.length >= limit) break
  }
  return out
}

export async function readManifest(backupId) {
  const text = await readFile(join(backupsRoot(), backupId, 'manifest.json'), 'utf8')
  return JSON.parse(text)
}

/** 备份目录里某个会话的文件绝对路径表。 */
export async function backupSessionFiles(backupId, sessionId) {
  const dir = join(backupsRoot(), backupId, sessionId)
  const names = await readdir(dir)
  return names.map(name => join(dir, name))
}

/** 按 retentionDays 清理旧备份；0 = 永久保留（默认，删历史等于二次破坏）。 */
export async function pruneBackups(retentionDays, now = Date.now()) {
  if (!retentionDays || retentionDays <= 0) return { pruned: 0 }
  const cutoff = now - retentionDays * 86400_000
  let entries
  try { entries = await readdir(backupsRoot(), { withFileTypes: true }) } catch { return { pruned: 0 } }
  let pruned = 0
  for (const e of entries.filter(e => e.isDirectory())) {
    try {
      const m = JSON.parse(await readFile(join(backupsRoot(), e.name, 'manifest.json'), 'utf8'))
      if (m.time < cutoff) { await rm(join(backupsRoot(), e.name), { recursive: true, force: true }); pruned++ }
    } catch { /* 缺 manifest 的目录留给人工处置 */ }
  }
  return { pruned }
}
