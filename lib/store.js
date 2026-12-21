/**
 * 会话文件只读访问层。
 *
 * 为什么自研而不用 dsh-session-manager 的内部模块：那是第三方插件，
 * 用户随时可能卸载；这里按 DSH 官方契约重写最小子集，运行时依赖只有
 * node:zlib / node:fs。权威依据（harness 源码，逐条对照过）：
 *   - slug 编码：packages/session/session-persistence-jsonl/src/format.ts:228-248
 *   - 头/事件结构：packages/session/session-format/src/types.ts:16-34
 *   - 会话日志是「一个 durable batch 一帧」的拼接 zstd 帧，帧边界必须按
 *     帧头计算（dsh-session-manager/lib/compat/zstd-frames.js 的契约）。
 *
 * @module dsh-chat-cleaner/store
 */
import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { zstdDecompressSync } from 'node:zlib'

export const ARTIFACT_ZSTD = 'session.v4.jsonl.zstd'
export const ARTIFACT_PLAIN = 'session.v4.jsonl'
/** 与 dsh-session-manager/lib/session-files.js 的 ARTIFACT_NAMES 对齐的读取顺序。 */
export const ARTIFACT_NAMES = [ARTIFACT_ZSTD, ARTIFACT_PLAIN]

/** DSH home 解析顺序与官方一致：$DSH_HOME 非空优先，否则 ~/.dsh。 */
export function dshHome() {
  const raw = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : ''
  return raw.length > 0 ? raw : join(homedir(), '.dsh')
}
/** 全部会话物理上都在 home 之下的 sessions/，与 profile 无关（实测目录布局）。 */
export function sessionsRoot() { return join(dshHome(), 'sessions') }
/** 标题投影缓存目录：删除/移动会话后要清掉对应文件，避免 GUI 读到旧标题。 */
export function projCacheDir() { return join(dshHome(), 'storages', 'session_projcache', 'sessions') }

/**
 * projectKey 官方算法的逐字符移植（format.ts:228-248）。
 * 为什么不自己发明编码：workspace 归属靠「头 cwd == 工作区 path」自愈，
 * slug 编码错一个字符就会把会话挪进宿主找不到的目录。
 */
export function projectKey(cwd) {
  if (typeof cwd !== 'string' || cwd.length === 0) throw new Error('cannot encode an empty project path')
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < cwd.length; i++) {
    const code = cwd.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += '~' + code.toString(16).toUpperCase().padStart(4, '0')
      separatorRun = false
    }
  }
  const slug = readable.replace(/^-+/, '') || 'root'
  return `--${slug.slice(0, 251)}--`
}

/** 列出 sessions/ 下的项目目录（slug 目录与 _no-cwd）。 */
export async function listProjects(root = sessionsRoot()) {
  let entries
  try { entries = await readdir(root, { withFileTypes: true }) } catch { return [] }
  return entries.filter(e => e.isDirectory()).map(e => e.name)
}

/** 一个项目目录下的全部会话目录名。 */
export async function listSessionDirs(projectPath) {
  let entries
  try { entries = await readdir(projectPath, { withFileTypes: true }) } catch { return [] }
  return entries.filter(e => e.isDirectory()).map(e => e.name)
}

/** 探测会话目录里的日志文件形态（zstd 优先）。 */
export async function artifactOf(sessionDir) {
  for (const name of ARTIFACT_NAMES) {
    try {
      const s = await stat(join(sessionDir, name))
      return { file: join(sessionDir, name), name, kind: name.endsWith('.zstd') ? 'zstd' : 'plain', bytes: s.size, mtimeMs: s.mtimeMs }
    } catch { /* 下一个候选 */ }
  }
  return null
}

/**
 * 多帧 zstd 帧边界扫描（只读路径；撕裂尾帧单独返回并由调用方忽略）。
 * 每帧独立可解压，所以逐帧 zstdDecompressSync 即可，无需整文件单帧假设。
 */
export function scanZstdFrames(buffer, maxFrames = Number.POSITIVE_INFINITY) {
  const frames = []
  let offset = 0
  const ZSTD_MAGIC = 0xfd2fb528
  while (offset < buffer.length && frames.length < maxFrames) {
    const start = offset
    if (buffer.length - offset < 4) return { frames, tornStart: start }
    if (buffer.readUint32LE(offset) !== ZSTD_MAGIC) {
      throw new Error(`corrupt Zstandard session log: invalid frame magic at byte ${offset}`)
    }
    offset += 4
    if (offset === buffer.length) return { frames, tornStart: start }
    const descriptor = buffer.readUint8(offset++)
    if ((descriptor & 0x18) !== 0) throw new Error(`corrupt Zstandard session log: reserved frame-header bit at byte ${offset - 1}`)
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 0x20) !== 0
    const checksum = (descriptor & 0x04) !== 0
    const dictionaryFlag = descriptor & 0x03
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start }
    offset += remainingHeaderBytes
    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start }
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 0x03
      const blockSize = blockHeader >>> 3
      if (blockType === 0x03) throw new Error(`corrupt Zstandard session log: reserved block type at byte ${offset - 3}`)
      const payloadBytes = blockType === 0x01 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start }
      offset += payloadBytes
      if (lastBlock) break
    }
    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start }
      offset += 4
    }
    frames.push({ start, end: offset })
  }
  return { frames, tornStart: offset < buffer.length ? offset : null }
}

/** 解压出完整 JSONL 文本（plain 直读；zstd 逐帧拼接）。 */
export function decompressArtifact(buffer, kind) {
  if (kind !== 'zstd') return buffer.toString('utf8')
  const { frames } = scanZstdFrames(buffer)
  const parts = frames.map(f => zstdDecompressSync(buffer.subarray(f.start, f.end)))
  return Buffer.concat(parts).toString('utf8')
}

/** 解析 JSONL：首行 header，其余 events；坏行直接抛（审计要求单一权威、不许静默吞）。 */
export function parseLog(text) {
  const lines = text.split('\n').filter(line => line.trim().length > 0)
  if (lines.length === 0) throw new Error('empty session log')
  let header
  try { header = JSON.parse(lines[0]) } catch (e) { throw new Error(`bad session header line: ${e.message}`) }
  if (typeof header?.id !== 'string' || typeof header?.version !== 'number') {
    throw new Error('session log header missing id/version')
  }
  const events = []
  for (let i = 1; i < lines.length; i++) {
    let row
    try { row = JSON.parse(lines[i]) } catch (e) { throw new Error(`bad event at jsonl line ${i + 1}: ${e.message}`) }
    events.push(row)
  }
  return { header, events, rawLines: lines }
}

/** 读取一个会话目录的完整日志（含 rawLines 供「只改头、不动事件」的原位重写）。 */
export async function readSessionFile(sessionDir) {
  const artifact = await artifactOf(sessionDir)
  if (artifact === null) throw new Error(`no session artifact in ${sessionDir}`)
  const buffer = await readFile(artifact.file)
  const text = decompressArtifact(buffer, artifact.kind)
  const parsed = parseLog(text)
  return { ...artifact, sessionDir, ...parsed }
}

/**
 * 从事件里提取可 grep 的文本。消息类事件的数据形态按已知事件类型展开
 * （user/message 与 assistant/message 的 data.message.content[].text；
 * tool/call 的 name+arguments），未知事件退化为紧凑 JSON——grep 的
 * 目标是「找得到」，不是「完整还原」。
 */
export function eventText(event) {
  const data = event?.data ?? {}
  const type = String(event?.type ?? '')
  if (type === 'user/message' || type === 'assistant/message') {
    const content = data?.message?.content ?? data?.content
    if (Array.isArray(content)) {
      return content.map(b => {
        if (b?.type === 'text') return String(b.text ?? '')
        if (b?.type === 'tool-call') return `[tool-call ${b.name}]`
        if (b?.type === 'reasoning') return ''
        return `[${b?.type ?? 'block'}]`
      }).filter(part => part.length > 0).join('\n')
    }
  }
  if (type === 'tool/call') {
    return `[tool ${data?.name ?? ''}] ${typeof data?.arguments === 'string' ? data.arguments : JSON.stringify(data?.arguments ?? '')}`
  }
  if (type === 'tool/result') {
    const content = data?.content
    if (Array.isArray(content)) return content.map(b => (b?.type === 'text' ? String(b.text ?? '') : `[${b?.type}]`)).join('\n')
  }
  if (type === 'session/title') {
    return String(data?.title ?? data?.text ?? '')
  }
  try { return JSON.stringify(data) } catch { return '[unserializable event]' }
}

/** 标题：取最后一条 session/title 事件（投影 key titleSnapshot 的 durable 来源）。 */
export function extractTitle(events) {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]?.type === 'session/title') {
      const data = events[i].data ?? {}
      const title = data.title ?? data.text ?? data.name
      if (typeof title === 'string' && title.length > 0) return title
    }
  }
  return null
}

/** 元信息汇总（一次解压，多处使用）。 */
export function chatSummary(parsed) {
  const { header, events } = parsed
  let userMessages = 0, assistantMessages = 0, toolCalls = 0
  let firstTime = null, lastTime = null
  for (const e of events) {
    if (typeof e?.time === 'number') {
      if (firstTime === null || e.time < firstTime) firstTime = e.time
      if (lastTime === null || e.time > lastTime) lastTime = e.time
    }
    if (e?.type === 'user/message') userMessages++
    else if (e?.type === 'assistant/message') assistantMessages++
    else if (e?.type === 'tool/call') toolCalls++
  }
  return {
    id: header.id, cwd: header.cwd ?? null, origin: header.origin ?? null,
    agentPreset: header.agentPreset ?? null, createdAt: header.createdAt ?? null,
    title: extractTitle(events), events: events.length,
    userMessages, assistantMessages, toolCalls, firstTime, lastTime,
  }
}

/** 全盘扫描（只 stat 不解压，成本 = 目录树遍历）。 */
export async function scanSessions() {
  const root = sessionsRoot()
  const out = []
  for (const project of await listProjects(root)) {
    const projectPath = join(root, project)
    for (const sessionId of await listSessionDirs(projectPath)) {
      const dir = join(projectPath, sessionId)
      const artifact = await artifactOf(dir)
      if (artifact === null) continue
      out.push({ sessionId, project, dir, artifact })
    }
  }
  return out
}

/** 按会话 id 定位目录（目录名即会话 id；重复出现即抛，不猜）。 */
export async function resolveSession(sessionId) {
  const hits = (await scanSessions()).filter(row => row.sessionId === sessionId)
  if (hits.length === 0) return null
  if (hits.length > 1) throw new Error(`session id ${sessionId} maps to ${hits.length} directories; refusing to guess`)
  return hits[0]
}

export function truncate(text, n) {
  const s = String(text ?? '')
  return s.length <= n ? s : s.slice(0, n) + `…(+${s.length - n})`
}

/**
 * 事件级 grep。倡导模型用本函数而不是整段读历史：只返回命中行与少量
 * 上下文，token 花销与命中数成正比而不是与会话长度成正比。
 */
export function grepEvents(events, pattern, options = {}) {
  const context = Math.max(0, Math.min(8, options.context ?? 0))
  const maxMatches = Math.max(1, Math.min(500, options.maxMatches ?? 100))
  const regex = new RegExp(pattern, options.ignoreCase ? 'i' : '')
  const texts = events.map(eventText)
  const matches = []
  for (let i = 0; i < events.length && matches.length < maxMatches; i++) {
    if (!regex.test(texts[i])) continue
    const before = []
    for (let j = Math.max(0, i - context); j < i; j++) before.push({ seq: events[j].seq, text: truncate(texts[j], 200) })
    const after = []
    for (let j = i + 1; j <= Math.min(events.length - 1, i + context); j++) after.push({ seq: events[j].seq, text: truncate(texts[j], 200) })
    matches.push({
      seq: events[i].seq, type: events[i].type, time: events[i].time,
      text: truncate(texts[i], 500),
      ...(before.length > 0 ? { before } : {}),
      ...(after.length > 0 ? { after } : {}),
    })
  }
  return { matches, totalMatched: matches.length, truncated: matches.length >= maxMatches }
}

/** 事件窗口（分页读取）。offset/limit 以「事件」为单位，不含 header。 */
export function rangeEvents(events, offset = 0, limit = 40, textLimit = 400) {
  const total = events.length
  const start = Math.max(0, Math.min(offset, total))
  const end = Math.min(total, start + Math.max(1, limit))
  const items = []
  for (let i = start; i < end; i++) {
    items.push({ seq: events[i].seq, type: events[i].type, time: events[i].time, text: truncate(eventText(events[i]), textLimit) })
  }
  return { total, offset: start, items, complete: end >= total }
}

/** 首尾预览：判断「一次性会话」通常只需要看开头和结尾。 */
export function previewEvents(events, head = 4, tail = 4, textLimit = 300) {
  const total = events.length
  const pick = (from, to) => events.slice(Math.max(0, from), Math.max(0, to)).map(e => ({ seq: e.seq, type: e.type, time: e.time, text: truncate(eventText(e), textLimit) }))
  return { total, head: pick(0, head), tail: total > head ? pick(Math.max(head, total - tail), total) : [] }
}
