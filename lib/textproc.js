/**
 * 聚合检索层：为 LLM 提供「先计数、后抽查」的省 token 读取面。
 * 设计规范（用户要求）：读取内容时优先 grep / wc 式聚合，而不是整段
 * 拉取全文。search_chats 只回每会话命中数与极小样本；chat_stats 给
 * 出一次性会话的启发式候选，模型再决定对谁做元数据/抽查。
 *
 * @module dsh-chat-cleaner/textproc
 */
import { scanSessions, readSessionFile, chatSummary, grepEvents, eventText, truncate } from './store.js'

/**
 * 全库 grep。逐会话解压计数；样本行按会话最多 samplePerChat 条、
 * 每条 160 字符，保证结果大小与会话总文本量无关。
 */
export async function searchChats({ query, ignoreCase = true, maxChats = 50, samplePerChat = 2 }, log) {
  const regex = new RegExp(query, ignoreCase ? 'i' : '')
  const rows = await scanSessions()
  const hits = []
  for (const row of rows) {
    let parsed
    try { parsed = await readSessionFile(row.dir) } catch (error) { log?.warn?.(`chat-cleaner: skip unreadable session ${row.sessionId}: ${error.message}`); continue }
    const found = grepEvents(parsed.events, query, { ignoreCase, maxMatches: samplePerChat })
    if (found.totalMatched === 0) continue
    // 样本数不等于真实命中数；为免二次解压，用同一 regex 直接计数。
    let total = 0
    for (const e of parsed.events) if (regex.test(eventText(e))) total++
    hits.push({
      sessionId: row.sessionId,
      title: chatSummary(parsed).title,
      project: row.project,
      matches: total,
      sample: found.matches.map(m => ({ seq: m.seq, type: m.type, text: truncate(m.text, 160) })),
    })
    if (hits.length >= maxChats) break
  }
  hits.sort((a, b) => b.matches - a.matches)
  return { query, hits, scanned: rows.length, complete: hits.length < maxChats }
}

/**
 * 一次性会话判据（启发式，供模型参考而非代替模型决策）：
 * 消息少（user+assistant <= 4）、跨度短（首末事件 < 2 小时）、
 * 且已闲置（末事件距今 > 3 天）。阈值写死并在 README 说明，
 * 因为这是「整理经验」而非可配置业务规则。
 */
export const ONE_OFF_RULE = { maxMessages: 4, maxSpanMs: 2 * 3600 * 1000, idleMs: 3 * 24 * 3600 * 1000 }

/** 全库统计：按项目聚合 + 一次性会话候选 + 最大会话，供摸底与 UI 头部。 */
export async function chatStats(now = Date.now()) {
  const rows = await scanSessions()
  const byProject = new Map()
  const oneOffs = []
  const largest = []
  let totalBytes = 0
  for (const row of rows) {
    totalBytes += row.artifact.bytes
    let parsed
    try { parsed = await readSessionFile(row.dir) } catch { continue }
    const s = chatSummary(parsed)
    const bucket = byProject.get(row.project) ?? { project: row.project, sessions: 0, bytes: 0, lastActive: 0, titles: [] }
    bucket.sessions += 1
    bucket.bytes += row.artifact.bytes
    if (s.lastTime && s.lastTime > bucket.lastActive) bucket.lastActive = s.lastTime
    if (bucket.titles.length < 6 && s.title) bucket.titles.push(s.title)
    byProject.set(row.project, bucket)
    largest.push({ sessionId: row.sessionId, title: s.title, bytes: row.artifact.bytes, events: s.events })
    const messages = s.userMessages + s.assistantMessages
    const span = s.firstTime && s.lastTime ? s.lastTime - s.firstTime : 0
    const idle = s.lastTime ? now - s.lastTime : now
    if (messages <= ONE_OFF_RULE.maxMessages && span <= ONE_OFF_RULE.maxSpanMs && idle >= ONE_OFF_RULE.idleMs) {
      oneOffs.push({ sessionId: row.sessionId, title: s.title, project: row.project, messages, idleDays: Math.round(idle / 86400000) })
    }
  }
  largest.sort((a, b) => b.bytes - a.bytes)
  const projects = [...byProject.values()].map(b => ({ ...b, titles: b.titles.slice(0, 4) }))
  return { sessions: rows.length, totalBytes, projects, oneOffs, largest: largest.slice(0, 10) }
}
