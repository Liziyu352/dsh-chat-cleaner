/** store.js 纯函数测试：slug 编码 / zstd 多帧 / JSONL 解析 / grep / range / preview。 */
import assert from 'node:assert/strict'
import { zstdCompressSync } from 'node:zlib'
import {
  projectKey, scanZstdFrames, decompressArtifact, parseLog,
  eventText, extractTitle, chatSummary, grepEvents, rangeEvents, previewEvents,
} from '../lib/store.js'

// —— projectKey：与 format.ts:228-248 同规则，用真实目录名验证 ——
assert.equal(projectKey('/home/liziyu352/deepseek-chat-cleaner'), '--home-liziyu352-deepseek-chat-cleaner--')
assert.equal(projectKey('/a/b/~x'), '--a-b-~007Ex--') // ~ 转 4 位大写 hex，转义后紧跟安全字符不加分隔（format.ts 原算法）
assert.equal(projectKey('/'), '--root--') // 全分隔符 → 空 slug → root
assert.throws(() => projectKey(''))

// —— 多帧 zstd ——
const line1 = JSON.stringify({ version: 4, id: 's1', createdAt: 1, isSeeded: false })
const line2 = JSON.stringify({ type: 'session/title', seq: 1, time: 2, data: { title: '你好' } })
const line3 = JSON.stringify({ type: 'user/message', seq: 2, time: 3, data: { message: { content: [{ type: 'text', text: '你好世界' }] } } })
// 现实里每个 durable batch 的压缩内容都以换行收尾（JSONL 批次），这里同构构造。
const buf = Buffer.concat([zstdCompressSync(Buffer.from(line1 + '\n')), zstdCompressSync(Buffer.from(line2 + '\n')), zstdCompressSync(Buffer.from(line3 + '\n'))])
const { frames } = scanZstdFrames(buf)
assert.equal(frames.length, 3, 'three independent frames')
assert.equal(decompressArtifact(buf, 'zstd'), [line1, line2, line3].map(l => l + '\n').join(''))

// —— 解析与摘要 ——
const parsed = parseLog([line1, line2, line3].join('\n'))
assert.equal(parsed.header.id, 's1')
assert.equal(parsed.events.length, 2)
assert.equal(extractTitle(parsed.events), '你好')
const s = chatSummary(parsed)
assert.equal(s.userMessages, 1)
assert.equal(s.lastTime, 3)

// —— eventText / grep / range / preview ——
assert.equal(eventText(parsed.events[1]), '你好世界')
const g = grepEvents(parsed.events, '世界')
assert.equal(g.totalMatched, 1)
assert.equal(g.matches[0].seq, 2)
const r = rangeEvents(parsed.events, 0, 1)
assert.equal(r.total, 2)
assert.equal(r.items[0].type, 'session/title')
const p = previewEvents(parsed.events, 1, 1)
assert.equal(p.head.length, 1)
assert.equal(p.tail.length, 1)
console.log('✔ store.test')
