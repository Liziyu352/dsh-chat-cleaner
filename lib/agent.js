/**
 * 清理代理：基于 ctx.llm.stream 自建的 tool-calling 循环。
 *
 * 为什么不用宿主 agent-loop：宿主循环绑定「会话日志 + inbox」的生命周期，
 * 是为聊天会话设计的；清理代理是一次性后台任务，独立状态更干净。
 * 协议按 @deepseek-ai/dsh-llm 的官方词汇实现（types.ts:496-515 的
 * StreamChunk 与 message.ts 的 ToolResultMessage），不引入任何
 * @deepseek-ai 运行时 import（profile node_modules 里没有）。
 *
 * 块组装策略：以 block-end 携带的最终块为准；tool-call 若适配器没发
 * block-end，就用 tool-call-delta 现场拼（id/name/arguments 增量）。
 *
 * @module dsh-chat-cleaner/agent
 */
import { randomUUID } from 'node:crypto'
import { SYSTEM_PROMPT, DEFAULT_INSTRUCTION } from './prompt.js'
import { toLlmSchema, executeSpec } from './tools.js'
import { truncate } from './store.js'
import { CODES } from './errors.js'

function serviceOf(ctx, name) {
  try { const v = typeof ctx?.get === 'function' ? ctx.get(name) : undefined; if (v !== undefined) return v } catch { /* 忽略 */ }
  try { return ctx?.[name] } catch { return undefined }
}

/** 把一段流组装成最终块数组 + 文本预览 + finish/usage。（导出供测试用 mock 流验证组装逻辑） */
export async function collectStream(stream) {
  const blocks = []
  const pendingCalls = new Map()
  let finish = null, usage = null, textPreview = ''
  for await (const chunk of stream) {
    if (chunk.type === 'block-end') {
      blocks[chunk.index] = chunk.block
      pendingCalls.delete(chunk.index)
    } else if (chunk.type === 'text-delta') {
      textPreview += chunk.text
    } else if (chunk.type === 'tool-call-delta') {
      const p = pendingCalls.get(chunk.index) ?? { id: chunk.id, name: chunk.name ?? '', arguments: '' }
      if (chunk.name) p.name = chunk.name
      if (chunk.id) p.id = chunk.id
      p.arguments += chunk.argumentsDelta
      pendingCalls.set(chunk.index, p)
    } else if (chunk.type === 'usage') {
      usage = chunk.usage
    } else if (chunk.type === 'finish') {
      finish = chunk
    }
  }
  // block-end 缺席的 tool-call 用增量拼出来（契约允许适配器差异）。
  for (const [index, call] of pendingCalls) {
    blocks[index] = { type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments }
  }
  const finalBlocks = blocks.filter(Boolean)
  return { blocks: finalBlocks, finish, usage, textPreview }
}

/** 手工消息带 id/source，形状对齐 createAssistantMessage/createToolResultMessage 的产物。 */
function assistantMessage(blocks, provider, model) {
  return { id: randomUUID(), role: 'assistant', content: blocks, source: { provider, model } }
}
function toolResultMessage(callId, text) {
  return { id: randomUUID(), role: 'tool', toolCallId: callId, content: [{ type: 'text', text }] }
}

/**
 * @param {object} deps
 * @param {object} deps.config - {provider, model, maxTurns}
 */
export function createRunRegistry({ ctx, specs, config, log }) {
  /** @type {Run|null} */
  let active = null
  const listeners = new Set()

  function snapshot(run) {
    return {
      id: run.id, status: run.status, provider: run.provider, model: run.model, mode: run.mode,
      instruction: truncate(run.instruction, 200), startedAt: run.startedAt, endedAt: run.endedAt,
      error: run.error, finalText: run.finalText, note: run.note,
      steps: run.steps.map(s => ({
        kind: s.kind, step: s.step,
        ...(s.kind === 'assistant' ? { text: truncate(s.text, 2000), toolCalls: s.toolCalls, finish: s.finish, usage: s.usage } : {}),
        ...(s.kind === 'tool' ? { results: s.results } : {}),
      })),
    }
  }

  function emit() {
    if (!active) return
    const state = snapshot(active)
    for (const fn of listeners) { try { fn(state) } catch { /* 监听器坏了不能拖垮循环 */ } }
  }

  async function loop(run) {
    const llm = serviceOf(ctx, 'llm')
    if (!llm || typeof llm.stream !== 'function') {
      run.status = 'failed'
      run.error = { code: 'NO_LLM_SERVICE', message: 'ctx.llm is not available in this host' }
      run.endedAt = Date.now()
      emit()
      return
    }
    const schemas = specs.map(toLlmSchema)
    const messages = [{ id: randomUUID(), role: 'user', content: [{ type: 'text', text: run.instruction }] }]
    try {
      for (let step = 1; step <= run.maxTurns; step++) {
        run.step = step
        const stream = llm.stream({
          provider: run.provider, model: run.model,
          system: SYSTEM_PROMPT,
          messages, tools: schemas, temperature: 0.2,
          signal: run.signal,
        })
        const { blocks, finish, usage, textPreview } = await collectStream(stream)
        const kind = finish?.reason?.kind ?? 'stop'
        if (kind === 'error' || kind === 'aborted') {
          run.status = kind === 'aborted' ? 'aborted' : 'failed'
          run.error = { code: finish?.reason?.failure?.code ?? kind, message: finish?.reason?.failure?.message ?? 'stream terminated abnormally' }
          run.endedAt = Date.now()
          emit()
          return
        }
        const text = blocks.filter(b => b?.type === 'text').map(b => b.text).join('\n')
        const toolCalls = blocks.filter(b => b?.type === 'tool-call')
        run.steps.push({
          kind: 'assistant', step, text, usage, finish: kind,
          toolCalls: toolCalls.map(c => ({ id: c.id, name: c.name, args: truncate(c.arguments, 300) })),
        })
        emit()
        messages.push(assistantMessage(blocks, run.provider, run.model))
        if (toolCalls.length === 0) {
          run.finalText = text
          break
        }
        const results = []
        for (const call of toolCalls) {
          const spec = specs.find(s => s.name === call.name)
          if (spec === undefined) {
            results.push({ id: call.id, name: call.name, ok: false, summary: 'unknown tool' })
            messages.push(toolResultMessage(call.id, JSON.stringify({ ok: false, code: 'UNKNOWN_TOOL', error: `no tool named ${call.name}` }))
            )
            continue
          }
          let args = {}
          try { args = call.arguments && call.arguments.length > 0 ? JSON.parse(call.arguments) : {} }
          catch (e) {
            results.push({ id: call.id, name: call.name, ok: false, summary: `bad arguments JSON: ${e.message}` })
            messages.push(toolResultMessage(call.id, JSON.stringify({ ok: false, code: 'BAD_ARGUMENTS', error: e.message })))
            continue
          }
          const result = await executeSpec(spec, args)
          results.push({ id: call.id, name: call.name, ok: result.ok !== false, summary: truncate(JSON.stringify(result), 600) })
          messages.push(toolResultMessage(call.id, JSON.stringify(result).slice(0, 20000)))
        }
        run.steps.push({ kind: 'tool', step, results })
        emit()
      }
      if (run.status === 'running') {
        run.status = 'completed'
        if (run.finalText === undefined) {
          run.finalText = run.steps.filter(s => s.kind === 'assistant').map(s => s.text).filter(Boolean).slice(-1)[0] ?? ''
          run.note = `stopped at maxTurns=${run.maxTurns}`
        }
        run.endedAt = Date.now()
      }
    } catch (error) {
      run.status = run.signal?.aborted ? 'aborted' : 'failed'
      run.error = { code: error?.code ?? 'LOOP_ERROR', message: error?.message ?? String(error) }
      run.endedAt = Date.now()
    }
    emit()
  }

  return {
    start({ provider, model, instruction, mode }) {
      if (active && (active.status === 'running')) {
        throw Object.assign(new Error('a cleanup run is already active'), { code: CODES.runAlreadyActive })
      }
      const controller = new AbortController()
      const run = {
        id: randomUUID(), status: 'running',
        provider: provider || config.provider,
        model: model || config.model,
        mode: mode === 'preview' ? 'preview' : 'execute',
        instruction: instruction || DEFAULT_INSTRUCTION,
        maxTurns: Math.max(1, Math.min(64, config.maxTurns ?? 24)),
        steps: [], signal: controller.signal, controller,
        startedAt: Date.now(), endedAt: null, error: null, finalText: undefined, note: null,
      }
      active = run
      emit()
      loop(run).catch(error => {
        log?.error?.(`chat-cleaner: run loop crashed: ${error?.message ?? error}`)
        run.status = 'failed'
        run.error = { code: 'LOOP_CRASH', message: error?.message ?? String(error) }
        run.endedAt = Date.now()
        emit()
      })
      return snapshot(run)
    },
    stop() {
      if (active?.status === 'running') active.controller.abort(new Error('stopped by user'))
      return active ? snapshot(active) : null
    },
    state() { return active ? snapshot(active) : null },
    active() { return active && active.status === 'running' ? active : null },
    subscribe(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
  }
}
