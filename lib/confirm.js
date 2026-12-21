/**
 * 两步确认的状态层。
 *
 * 为什么做成「首调发 token、复调带 token」而不是让模型输出一句
 * 「我确认」：模型的自述不可验证，token 是插件签发的一次性凭据，
 * 消费即失效且带 TTL——确认语义由实现保证，不由模型自觉保证。
 * token 只在内存里，重启即失效：宁可让模型重新走一遍计划，
 * 也不留一个跨进程漂着的删除授权。
 *
 * @module dsh-chat-cleaner/confirm
 */
import { randomUUID } from 'node:crypto'

/** @param {number} ttlMinutes */
export function createConfirmStore(ttlMinutes = 15) {
  const ttlMs = Math.max(1, ttlMinutes) * 60_000
  /** @type {Map<string, {op:string, args:object, cacheRef:string|null, expiresAt:number}>} */
  const pending = new Map()

  function sweep(now) {
    for (const [token, entry] of pending) {
      if (entry.expiresAt <= now) pending.delete(token)
    }
  }

  return {
    /** 第一步：校验通过、缓存已落盘后签发 token。 */
    issue(op, args, cacheRef, now = Date.now()) {
      sweep(now)
      const token = randomUUID()
      pending.set(token, { op, args, cacheRef: cacheRef ?? null, expiresAt: now + ttlMs })
      return { token, expiresAt: now + ttlMs, ttlMinutes }
    },
    /** 第二步：校验 token 与操作一致；消费即失效。 */
    consume(token, op, now = Date.now()) {
      const entry = typeof token === 'string' ? pending.get(token) : undefined
      if (entry === undefined) {
        const e = new Error('missing or unknown confirm token; call the tool once without it to obtain one')
        e.code = 'CONFIRM_REQUIRED'
        throw e
      }
      if (entry.op !== op) {
        pending.delete(token)
        const e = new Error(`confirm token was issued for ${entry.op}, not ${op}`)
        e.code = 'CONFIRM_INVALID'
        throw e
      }
      if (entry.expiresAt <= now) {
        pending.delete(token)
        const e = new Error('confirm token expired; re-issue by calling the tool again without a token')
        e.code = 'CONFIRM_EXPIRED'
        throw e
      }
      pending.delete(token)
      return { args: entry.args, cacheRef: entry.cacheRef }
    },
    summary(now = Date.now()) {
      sweep(now)
      return [...pending.values()].map(e => ({ op: e.op, args: e.args, cacheRef: e.cacheRef, expiresAt: e.expiresAt }))
    },
  }
}
