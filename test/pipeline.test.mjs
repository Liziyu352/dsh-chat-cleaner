/**
 * 变更管线测试：临时 DSH_HOME + 假 workspaceRegistry。
 * 覆盖：备份落盘、delete_chat、move_chat（目录重定位+头改写+槽位）、
 * restore_backup、confirm 过期语义。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'

// 先切 home 再 import store 系列（dshHome() 每次读 env，但尽早更稳）。
const home = mkdtempSync(join(tmpdir(), 'dsh-cleaner-test-'))
process.env.DSH_HOME = home

const { sessionsRoot, projectKey } = await import('../lib/store.js')
const { createMutations } = await import('../lib/mutate.js')
const { createConfirmStore } = await import('../lib/confirm.js')
const { listBackups, readManifest } = await import('../lib/cache.js')
const { CODES } = await import('../lib/errors.js')

function seedSession(cwd, sessionId, title, text) {
  const dir = join(sessionsRoot(), projectKey(cwd), sessionId)
  mkdirSync(dir, { recursive: true })
  const lines = [
    JSON.stringify({ version: 4, id: sessionId, createdAt: 1, cwd, isSeeded: false }),
    JSON.stringify({ type: 'session/title', seq: 1, time: 2, data: { title } }),
    JSON.stringify({ type: 'user/message', seq: 2, time: 3, data: { message: { content: [{ type: 'text', text }] } } }),
  ]
  const text2 = lines.join('\n') + '\n'
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(text2)))
  writeFileSync(join(dir, 'session.lock'), '')
  return dir
}

/** 假 registry：方法面与 WorkspaceRegistry 对齐（list/get/delete/archivedSessionIds + 实体）。 */
function fakeRegistry(workspaces) {
  const entities = workspaces.map(w => ({
    id: w.id, path: w.path, title: w.title,
    record: { ...w },
    sessionIds: [...w.sessionIds],
    async attachSession(id) { if (!this.sessionIds.includes(id)) this.sessionIds.unshift(id) },
    async detachSession(id) { this.sessionIds = this.sessionIds.filter(x => x !== id) },
  }))
  return {
    entities,
    archivedSessionIds: [],
    list: () => entities,
    get: (id) => entities.find(e => e.id === id) ?? null,
    async delete(id) {
      const at = entities.findIndex(e => e.id === id)
      if (at < 0) return false
      entities.splice(at, 1)
      return true
    },
    async archiveSession(id) { if (!this.archivedSessionIds.includes(id)) this.archivedSessionIds.push(id) },
    async unarchiveSession(id) { this.archivedSessionIds = this.archivedSessionIds.filter(x => x !== id) },
  }
}

const cwdA = '/tmp/fake-project-a'
const cwdB = '/tmp/fake-project-b'
const s1 = 'session-1111', s2 = 'session-2222'
seedSession(cwdA, s1, '一次性问答', '这个按钮怎么点')
seedSession(cwdB, s2, '深度探讨 KV cache', '长会话正文')
const reg = fakeRegistry([
  { id: 'ws-a', path: cwdA, title: 'A', sessionIds: [s1] },
  { id: 'ws-b', path: cwdB, title: 'B', sessionIds: [s2] },
])
const ctx = { get: (name) => (name === 'workspaceRegistry' ? reg : undefined) }
// now 注入到未来：绕过 activeGate 的 2 分钟 mtime 启发式（测试会话刚写完）。
const mutate = createMutations({ ctx, log: null, now: () => Date.now() + 600_000 })
const confirm = createConfirmStore(15)

// —— delete_chat：先备份再删，槽位摘除 ——
const del = await mutate.deleteChat(s1)
assert.equal(del.ok, true)
assert.ok(del.cacheRef)
assert.equal(existsSync(join(sessionsRoot(), projectKey(cwdA), s1)), false, 'session dir removed')
assert.deepEqual(reg.get('ws-a').sessionIds, [], 'slot detached')

// —— move_chat：目录重定位 + 头 cwd 改写 + 槽位搬移 ——
const mv = await mutate.moveChat(s2, 'ws-a')
assert.equal(mv.ok, true)
const movedDir = join(sessionsRoot(), projectKey(cwdA), s2)
assert.ok(existsSync(movedDir), 'artifact re-homed')
// zstd 工件必须先解压再读（EISDIR 教训：movedDir 是目录不是文件）。
const store = await import('../lib/store.js')
const movedRaw = store.decompressArtifact(readFileSync(join(movedDir, 'session.v4.jsonl.zstd')), 'zstd')
const headerLine = JSON.parse(movedRaw.split('\n')[0])
assert.equal(headerLine.cwd, cwdA, 'header cwd rewritten')
assert.deepEqual(reg.get('ws-a').sessionIds, [s2])
assert.deepEqual(reg.get('ws-b').sessionIds, [])

// —— restore_backup：把删掉的会话搬回来 ——
const backups = await listBackups(10)
const delBackup = backups.find(b => b.op === 'delete_chat')
assert.ok(delBackup, 'delete backup listed')
const restored = await mutate.restoreBackup(delBackup.id)
assert.equal(restored.ok, true)
assert.ok(existsSync(join(sessionsRoot(), projectKey(cwdA), s1)), 'session restored to original dir')
const restoredRaw = store.decompressArtifact(readFileSync(join(sessionsRoot(), projectKey(cwdA), s1, 'session.v4.jsonl.zstd')), 'zstd')
const restoredHeader = JSON.parse(restoredRaw.split('\n')[0])
assert.equal(restoredHeader.id, s1)

// —— confirm：一次性 + 操作匹配 + 过期 ——
const { token } = confirm.issue('delete_chat', { sessionId: 'x' }, null)
assert.deepEqual(confirm.consume(token, 'delete_chat').args, { sessionId: 'x' })
assert.throws(() => confirm.consume(token, 'delete_chat'), /unknown confirm token/) // 消费即失效
const { token: t2 } = confirm.issue('delete_chat', {}, null, Date.now() - 1000 * 60 * 20)
try { confirm.consume(t2, 'delete_chat', Date.now()); assert.fail('should expire') }
catch (e) { assert.equal(e.code, CODES.confirmExpired) }

// 清理临时 home
rmSync(home, { recursive: true, force: true })
console.log('✔ pipeline.test')
