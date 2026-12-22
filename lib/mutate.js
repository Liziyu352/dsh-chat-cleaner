/**
 * 变更层：归档/恢复归档/移动/删除/合并工作区/恢复备份。
 *
 * 设计约束（按优先级）：
 *   1. 一切变更前先落备份（cache.js），备份 id 随结果返回——出事可还原；
 *   2. 活会话拒绝变更（无法可靠探测 live 状态时用 mtime 兜底，见 activeGate）;
 *   3. 注册表状态只通过 ctx.workspaceRegistry 的方法改，绝不裸写
 *      workspace.json——它是 storage domain 服务的持久化文件，服务有写队列，
 *      裸写会竞争（依据 packages/workspace/workspace/src/index.ts 的服务实现）；
 *   4. 文件级移动遵循 dsh-session-manager 验证过的顺序：
 *      改头 cwd → 搬目录 → 重写工件 → 注册表槽位 attach/detach → 清投影缓存。
 *
 * @module dsh-chat-cleaner/mutate
 */
import { readdir, readFile, writeFile, rename, rm } from 'node:fs/promises'
import { mkdirSync, renameSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { zstdCompressSync } from 'node:zlib'
import { sessionsRoot, projCacheDir, projectKey, resolveSession, readSessionFile } from './store.js'
import { snapshotSessions, snapshotRegistry, readManifest, backupSessionFiles } from './cache.js'
import { CleanerError, CODES } from './errors.js'

/** 与 dsh-modpack servicesOf 同款：ctx.get(name) 优先，属性兜底。 */
export function serviceOf(ctx, name) {
  try { const v = typeof ctx?.get === 'function' ? ctx.get(name) : undefined; if (v !== undefined) return v } catch { /* 忽略 */ }
  try { return ctx?.[name] } catch { return undefined }
}

/**
 * 活会话闸门。
 * 为什么是启发式：DSH 没有公开「冷会话 vs 活会话」的查询面（sessions
 * 服务面向 live 会话，第三方插件拿不到稳定契约），而清理器操作的对象
 * 几乎都是冷会话。两级探测都过了才放行，宁可漏杀不可误伤；
 * 且所有操作都有备份可还原，这是最后一道保险。
 */
function activeGate(sessionId, artifactMtimeMs, ctx, now) {
  const sessions = serviceOf(ctx, 'sessions')
  try {
    if (sessions && typeof sessions.get === 'function') {
      const live = sessions.get(sessionId)
      if (live) return { active: true, why: 'present in live session store' }
    }
  } catch { /* 探测失败不等于活跃，继续下一级 */ }
  if (typeof artifactMtimeMs === 'number' && now - artifactMtimeMs < 120_000) {
    return { active: true, why: 'artifact modified within the last 2 minutes' }
  }
  return { active: false }
}

/** 变更前捕获注册表语义状态（槽位 + 归档集合），恢复时按语义重放。 */
function captureRegistryState(reg) {
  const slots = []
  for (const ws of reg.list()) {
    for (const id of ws.sessionIds) slots.push({ sessionId: id, workspaceId: ws.id })
  }
  return { slots, archived: [...(reg.archivedSessionIds ?? [])] }
}

function findSlotOwner(reg, sessionId) {
  for (const ws of reg.list()) {
    if (ws.sessionIds.includes(sessionId)) return ws
  }
  return null
}

/**
 * @param {object} deps
 * @param {import('cordis').Context} deps.ctx  Cordis 宿主上下文。
 * @param {object} deps.cache  cache.js 命名空间（便于测试注入）。
 * @param {() => number} [deps.now]
 */
export function createMutations({ ctx, cache, log, now = () => Date.now() }) {
  function registry() {
    const reg = serviceOf(ctx, 'workspaceRegistry')
    if (!reg || typeof reg.list !== 'function') {
      throw new CleanerError(CODES.registryUnavailable, 'workspaceRegistry service is not available in this host')
    }
    return reg
  }

  async function requireSession(sessionId) {
    const row = await resolveSession(sessionId)
    if (row === null) throw new CleanerError(CODES.sessionNotFound, `session ${sessionId} not found on disk`)
    return row
  }

  function requireWorkspace(reg, workspaceId) {
    const ws = reg.get(workspaceId)
    if (!ws) throw new CleanerError(CODES.workspaceNotFound, `workspace ${workspaceId} not found`)
    return ws
  }

  /** 清掉标题投影缓存，防止 GUI 读旧标题/旧归属。 */
  function dropProjection(sessionId) {
    try { rmSync(join(projCacheDir(), `${sessionId}.json`), { force: true }) } catch { /* 缓存缺失无所谓 */ }
  }

  /**
   * 原位重写会话头（只动第一行，事件行逐字节保留）。
   * 为什么不重新序列化整个日志：事件行含模型原始输出，重新 JSON 化
 *   有键序/浮点漂移风险；只重写 header 行是最小改动。
   */
  async function rewriteHeaderCwd(sessionDir, artifact, newCwd) {
    const parsed = await readSessionFile(sessionDir)
    const header = { ...parsed.header, cwd: newCwd }
    const lines = parsed.rawLines.slice()
    lines[0] = JSON.stringify(header)
    const text = lines.join('\n') + '\n'
    const data = artifact.kind === 'zstd' ? zstdCompressSync(Buffer.from(text, 'utf8')) : Buffer.from(text, 'utf8')
    const tmp = join(sessionDir, `.${artifact.name}.tmp-${randomBytes(4).toString('hex')}`)
    writeFileSync(tmp, data)
    renameSync(tmp, artifact.file)
  }

  /**
   * 移动会话核心（无缓存步骤，供 delete/merge 复用）。
   * 顺序依据：attachSession 会用 readSessionHeader 校验 cwd 与目标
   * workspace.path 一致（entity.ts:123-158），所以必须先改头再 attach。
   */
  async function moveCore(sessionId, target, reg) {
    const row = await requireSession(sessionId)
    const gate = activeGate(sessionId, row.artifact.mtimeMs, ctx, now())
    if (gate.active) throw new CleanerError(CODES.sessionActive, `session ${sessionId} looks active (${gate.why}); skip it`)
    const parsed = await readSessionFile(row.dir)
    const oldCwd = parsed.header.cwd ?? ''
    if (oldCwd === target.path) throw new CleanerError(CODES.samePath, `session ${sessionId} already belongs to ${target.path}`)
    const root = sessionsRoot()
    const oldKey = oldCwd.length > 0 ? projectKey(oldCwd) : row.project
    const newKey = projectKey(target.path)
    const newProjectDir = join(root, newKey)
    mkdirSync(newProjectDir, { recursive: true })
    const newDir = join(newProjectDir, sessionId)
    if (existsSync(newDir)) throw new CleanerError('TARGET_EXISTS', `session dir already exists at ${newDir}`)
    const source = findSlotOwner(reg, sessionId)
    renameSync(row.dir, newDir)
    await rewriteHeaderCwd(newDir, { ...row.artifact, file: join(newDir, row.artifact.name) }, target.path)
    // 注册表：先挂目标再拆来源；attach 校验头 cwd，失败即抛（此时文件已挪，靠备份恢复）。
    await target.attachSession(sessionId)
    if (source && source.id !== target.id) {
      try { await source.detachSession(sessionId) } catch (error) {
        log?.warn?.(`chat-cleaner: detach from old workspace failed (self-heal will fix): ${error?.message ?? error}`)
      }
    }
    dropProjection(sessionId)
    return { from: oldCwd, to: target.path, fromProject: oldKey, toProject: newKey }
  }

  /** 删除会话核心（无缓存步骤）。 */
  async function deleteCore(sessionId, reg) {
    const row = await requireSession(sessionId)
    const gate = activeGate(sessionId, row.artifact.mtimeMs, ctx, now())
    if (gate.active) throw new CleanerError(CODES.sessionActive, `session ${sessionId} looks active (${gate.why}); skip it`)
    if (reg.archivedSessionIds?.includes(sessionId)) {
      try { await reg.unarchiveSession(sessionId) } catch (error) {
        log?.warn?.(`chat-cleaner: unarchive before delete failed: ${error?.message ?? error}`)
      }
    }
    const owner = findSlotOwner(reg, sessionId)
    if (owner) {
      try { await owner.detachSession(sessionId) } catch (error) {
        log?.warn?.(`chat-cleaner: detach before delete failed: ${error?.message ?? error}`)
      }
    }
    await rm(row.dir, { recursive: true, force: true })
    dropProjection(sessionId)
    return { dir: row.dir }
  }

  return {
    moveCore,
    deleteCore,
    registry,
    requireSession,
    requireWorkspace,
    captureRegistryState,
    findSlotOwner,

    /** 归档（注册表级，可逆：unarchiveSession）。 */
    async archiveChat(sessionId) {
      const reg = registry()
      const row = await requireSession(sessionId)
      const state = captureRegistryState(reg)
      const manifest = await snapshotSessions([sessionId], { op: 'archive_chat', now: now(), slots: state.slots, archived: state.archived })
      try {
        await reg.archiveSession(sessionId)
      } catch (error) {
        if (error?.name === 'WorkspaceActiveSessionError') {
          throw new CleanerError(CODES.sessionActive, error.message)
        }
        throw error
      }
      return { ok: true, op: 'archive_chat', cacheRef: manifest.id, reversibleBy: 'unarchive_chat' }
    },

    /** 解除归档（DSH 0.3.0 官方服务的逆操作，存在即用官方）。 */
    async unarchiveChat(sessionId) {
      const reg = registry()
      const manifest = await snapshotRegistry({ op: 'unarchive_chat', now: now() })
      await reg.unarchiveSession(sessionId)
      return { ok: true, op: 'unarchive_chat', cacheRef: manifest ? manifest.id : null }
    },

    /** 跨工作区移动（文件级重定位 + 注册表槽位）。 */
    async moveChat(sessionId, toWorkspaceId) {
      const reg = registry()
      const target = requireWorkspace(reg, toWorkspaceId)
      const state = captureRegistryState(reg)
      const manifest = await snapshotSessions([sessionId], { op: 'move_chat', now: now(), slots: state.slots, archived: state.archived })
      const detail = await moveCore(sessionId, target, reg)
      return { ok: true, op: 'move_chat', cacheRef: manifest.id, ...detail }
    },

    /** 删除会话（两步确认由工具层执行；这里保证先缓存后删）。 */
    async deleteChat(sessionId) {
      const reg = registry()
      const state = captureRegistryState(reg)
      const manifest = await snapshotSessions([sessionId], { op: 'delete_chat', now: now(), slots: state.slots, archived: state.archived })
      const detail = await deleteCore(sessionId, reg)
      return { ok: true, op: 'delete_chat', cacheRef: manifest.id, removed: detail.dir }
    },

    /** 工作区归档 = 全体成员归档（官方 archiveAllSessions，活动会话会整体拒绝）。 */
    async archiveWorkspace(workspaceId) {
      const reg = registry()
      const ws = requireWorkspace(reg, workspaceId)
      const members = [...ws.sessionIds]
      const state = captureRegistryState(reg)
      const manifest = await snapshotRegistry({ op: 'archive_workspace', now: now(), })
      let archived = []
      try {
        const result = await reg.archiveAllSessions(workspaceId)
        archived = Array.isArray(result) ? result : members
      } catch (error) {
        if (error?.name === 'WorkspaceActiveSessionsError') {
          throw new CleanerError(CODES.sessionActive, error.message, { sessions: error.sessions?.map(s => s.sessionId) ?? [] })
        }
        throw error
      }
      return { ok: true, op: 'archive_workspace', workspaceId, workspacePath: ws.path, members, archived, cacheRef: manifest ? manifest.id : null, reversibleBy: 'unarchive_chat per session' }
    },

    /** 删除工作区：空了才能删；force 时逐个删成员（每个都先缓存）。 */
    async deleteWorkspace(workspaceId, force = false) {
      const reg = registry()
      const ws = requireWorkspace(reg, workspaceId)
      const members = [...ws.sessionIds]
      const state = captureRegistryState(reg)
      const manifest = await snapshotSessions(members, { op: 'delete_workspace', now: now(), slots: state.slots, archived: state.archived })
      if (members.length > 0 && !force) {
        throw new CleanerError(CODES.workspaceNotEmpty, `workspace ${workspaceId} still has ${members.length} session(s); pass force:true to delete them too`, { members })
      }
      for (const sessionId of members) {
        try { await deleteCore(sessionId, reg) }
        catch (error) {
          if (error?.code === CODES.sessionActive) continue // 活会话跳过，报告里体现
          throw error
        }
      }
      const removed = await reg.delete(workspaceId)
      return { ok: true, op: 'delete_workspace', cacheRef: manifest.id, workspaceId, deletedSessions: members, workspaceRecordRemoved: removed }
    },

    /** 合并工作区：from 的成员逐个搬到 to，然后删掉 from 记录。 */
    async mergeWorkspaces(fromId, toId) {
      const reg = registry()
      const from = requireWorkspace(reg, fromId)
      const to = requireWorkspace(reg, toId)
      if (fromId === toId) throw new CleanerError(CODES.samePath, 'cannot merge a workspace into itself')
      const members = [...from.sessionIds]
      const state = captureRegistryState(reg)
      const manifest = await snapshotSessions(members, { op: 'merge_workspace', now: now(), slots: state.slots, archived: state.archived })
      const moved = [], skipped = []
      for (const sessionId of members) {
        try {
          await moveCore(sessionId, to, reg)
          moved.push(sessionId)
        } catch (error) {
          if (error?.code === CODES.sessionActive || error?.code === CODES.samePath) {
            skipped.push({ sessionId, code: error.code })
            continue
          }
          throw error
        }
      }
      const removed = await reg.delete(fromId)
      return { ok: true, op: 'merge_workspace', cacheRef: manifest.id, from: from.path, to: to.path, moved, skipped, sourceRecordRemoved: removed }
    },

    /**
     * 从备份恢复。恢复前先对当前状态做一次新备份（pre-restore），
     * 保证「恢复」本身也是可撤销的。
     */
    async restoreBackup(backupId) {
      const reg = registry()
      let manifest
      try { manifest = await readManifest(backupId) }
      catch { throw new CleanerError(CODES.backupNotFound, `backup ${backupId} not found or unreadable`) }
      const pre = await snapshotRegistry({ op: 'pre_restore', now: now() })
      const steps = []
      for (const session of manifest.sessions) {
        const current = await resolveSession(session.sessionId).catch(() => null)
        if (current !== null && current.dir !== session.dir) {
          // 会话还在但换了位置（移动后被恢复）：先给现状留档，再搬回原位。
          const keep = await snapshotSessions([session.sessionId], { op: 'pre_restore_move', now: now() })
          const parsed = await readSessionFile(current.dir)
          mkdirSync(join(session.dir, '..'), { recursive: true })
          renameSync(current.dir, session.dir)
          await rewriteHeaderCwd(session.dir, { ...current.artifact, file: join(session.dir, current.artifact.name) }, parsed.header.cwd)
          steps.push({ sessionId: session.sessionId, action: `moved back from ${current.dir} (kept as ${keep.id})` })
        } else if (current === null) {
          const files = await backupSessionFiles(backupId, session.sessionId)
          mkdirSync(session.dir, { recursive: true })
          for (const file of files) {
            await writeFile(join(session.dir, file.split('/').pop()), await readFile(file))
          }
          steps.push({ sessionId: session.sessionId, action: `restored ${files.length} file(s) into ${session.dir}` })
        } else {
          steps.push({ sessionId: session.sessionId, action: 'already at original location; files untouched' })
        }
        // 槽位与归档语义重放（服务写队列内完成，绝不裸写 workspace.json）。
        try {
          const slot = manifest.slots.find(s => s.sessionId === session.sessionId)
          if (slot) {
            const ws = reg.get(slot.workspaceId)
            if (ws && !ws.sessionIds.includes(session.sessionId)) await ws.attachSession(session.sessionId)
          }
          const wasArchived = manifest.archived.includes(session.sessionId)
          const isArchived = reg.archivedSessionIds?.includes(session.sessionId)
          if (wasArchived && !isArchived) await reg.archiveSession(session.sessionId, { stopActivity: true })
          if (!wasArchived && isArchived) await reg.unarchiveSession(session.sessionId)
        } catch (error) {
          steps.push({ sessionId: session.sessionId, action: `registry replay failed: ${error?.message ?? error}` })
        }
        dropProjection(session.sessionId)
      }
      return { ok: true, op: 'restore_backup', backupId, preRestoreCacheRef: pre ? pre.id : null, steps }
    },
  }
}
