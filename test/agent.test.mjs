/**
 * 清理循环端到端（mock LLM）：
 * 第 1 轮模型调 read_chat_list + delete_chat（无 token → pending_confirmation）；
 * 第 2 轮带上 token 复调 delete_chat（真删，备份生成）；
 * 第 3 轮输出最终报告。验证 StreamChunk 组装、工具执行、两步确认、
 * 备份、注册表槽位——整条链路不依赖真实 provider。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'

const home = mkdtempSync(join(tmpdir(), 'dsh-cleaner-agent-'))
process.env.DSH_HOME = home

const { sessionsRoot, projectKey } = await import('../lib/store.js')
const { createRunRegistry, collectStream } = await import('../lib/agent.js')
const { createToolSpecs } = await import('../lib/tools.js')
const { createConfirmStore } = await import('../lib/confirm.js')
const { createMutations } = await import('../lib/mutate.js')

// collectStream 单测：block-end 缺席时用 tool-call-delta 兜底。
async function* fakeChunks() {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text: '我先看看' }
  yield { type: 'tool-call-delta', index: 1, id: 'c1', name: 'list', argumentsDelta: '{"' }
  yield { type: 'tool-call-delta', index: 1, argumentsDelta: 'x":1}' }
  yield { type: 'block-end', index: 0, block: { type: 'text', text: '我先看看' } }
  yield { type: 'usage', usage: { totalTokens: 10 } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}
const assembled = await collectStream(fakeChunks())
assert.equal(assembled.blocks.length, 2)
assert.deepEqual(assembled.blocks[1], { type: 'tool-call', id: 'c1', name: 'list', arguments: '{"x":1}' })
assert.equal(assembled.finish?.reason?.kind, 'stop')

// 造一个会话 + 假 registry（同 pipeline.test 的做法）。
const cwd = '/tmp/fake-agent-project'
const sid = 'session-agent-1'
const dir = join(sessionsRoot(), projectKey(cwd), sid)
mkdirSync(dir, { recursive: true })
const lines = [
  JSON.stringify({ version: 4, id: sid, createdAt: 1, cwd, isSeeded: false }),
  JSON.stringify({ type: 'session/title', seq: 1, time: 2, data: { title: '用完即弃' } }),
  JSON.stringify({ type: 'user/message', seq: 2, time: 3, data: { message: { content: [{ type: 'text', text: 'q' }] } } }),
].join('\n') + '\n'
writeFileSync(join(dir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(lines)))
writeFileSync(join(dir, 'session.lock'), '')

const entity = {
  id: 'ws-x', path: cwd, title: 'X',
  sessionIds: [sid],
  async attachSession(id) { if (!this.sessionIds.includes(id)) this.sessionIds.unshift(id) },
  async detachSession(id) { this.sessionIds = this.sessionIds.filter(x => x !== id) },
}
const reg = { entities: [entity], archivedSessionIds: [], list: () => [entity], get: (id) => entity, async delete() { return true }, async archiveSession(id) { this.archivedSessionIds.push(id) }, async unarchiveSession(id) { this.archivedSessionIds = this.archivedSessionIds.filter(x => x !== id) } }
const ctx = { get: (name) => (name === 'workspaceRegistry' ? reg : undefined) }
const confirm = createConfirmStore(15)
const mutate = createMutations({ ctx, log: null, now: () => Date.now() + 600_000 })
const env = { ctx, config: { maxTurns: 8 }, log: null, confirm, mutate, runs: null }
const specs = createToolSpecs(env)

/** 脚本化模型：按轮次吐出预写的块流，同时记录收到的 messages/tools 以便断言。 */
function fakeLlm(turns) {
  const calls = []
  return {
    calls,
    async *stream(options) {
      calls.push(options)
      const script = turns[Math.min(calls.length - 1, turns.length - 1)]
      for await (const chunk of script(options)) yield chunk
    },
    async listModels() { return [] },
  }
}

let pendingToken = null
const llm = fakeLlm([
  // 第 1 轮：read_chat_list + delete_chat（无 token）
  (options) => (async function* () {
    assert.equal(options.tools.length, 15)
    assert.equal(options.system.includes('会话清理代理'), true)
    yield { type: 'block-start', index: 0, blockType: 'tool-call' }
    yield { type: 'tool-call-delta', index: 0, id: 't1', name: 'read_chat_list', argumentsDelta: '{}' }
    yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 't1', name: 'read_chat_list', arguments: '{}' } }
    yield { type: 'block-start', index: 1, blockType: 'tool-call' }
    yield { type: 'block-end', index: 1, block: { type: 'tool-call', id: 't2', name: 'delete_chat', arguments: JSON.stringify({ sessionId: sid }) } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })(),
  // 第 2 轮：读取工具结果（应有 pending_confirmation + token），带 token 复调
  (options) => (async function* () {
    const toolResults = options.messages.filter(m => m.role === 'tool')
    const pending = JSON.parse(toolResults.map(m => m.content[0].text).find(t => t.includes('pending_confirmation')))
    pendingToken = pending.confirmToken
    assert.ok(pendingToken, 'first call returns a token')
    yield { type: 'block-start', index: 0, blockType: 'tool-call' }
    yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 't3', name: 'delete_chat', arguments: JSON.stringify({ sessionId: sid, confirmToken: pendingToken }) } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })(),
  // 第 3 轮：看到删除成功，输出最终报告
  (options) => (async function* () {
    const toolResults = options.messages.filter(m => m.role === 'tool')
    const last = JSON.parse(toolResults[toolResults.length - 1].content[0].text)
    assert.equal(last.ok, true)
    assert.ok(last.cacheRef)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: `已删除 1 个会话，备份 ${last.cacheRef}，可用 restore_backup 撤销。` } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })(),
])
ctx.get = (name) => (name === 'workspaceRegistry' ? reg : name === 'llm' ? llm : undefined)

const runs = createRunRegistry({ ctx, specs, config: { maxTurns: 8 }, log: null })
env.runs = runs
const state = runs.start({ provider: 'mock', model: 'scripted', instruction: '清理', mode: 'execute' })
assert.equal(state.status, 'running')
// 循环是异步推进的：轮询到终态。
let final = null
for (let i = 0; i < 100; i++) {
  await new Promise(r => setTimeout(r, 20))
  final = runs.state()
  if (final.status !== 'running') break
}
assert.equal(final.status, 'completed', `final=${JSON.stringify(final).slice(0, 400)}`)
assert.equal(final.steps.filter(s => s.kind === 'tool').length, 2)
assert.ok(final.finalText.includes('备份'))
assert.equal(existsSync(dir), false, 'session deleted by the loop')
assert.ok(reg.archivedSessionIds !== undefined)
assert.equal(entity.sessionIds.length, 0)

rmSync(home, { recursive: true, force: true })
console.log('✔ agent.test')
