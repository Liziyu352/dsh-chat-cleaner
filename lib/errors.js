/**
 * 统一错误分类。工具层把任何异常折叠成 {ok:false, code, error}
 * 返回给模型，模型按 code 路由（比如 SESSION_ACTIVE 要跳过、
 * CONFIRM_REQUIRED 要走二次确认），绝不解析错误文案。
 *
 * @module dsh-chat-cleaner/errors
 */
/** @param {string} code @param {string} message @param {Record<string, unknown>=} extra */
export class CleanerError extends Error {
  constructor(code, message, extra) {
    super(message)
    this.name = 'CleanerError'
    this.code = code
    if (extra && typeof extra === 'object') Object.assign(this, extra)
  }
}
/** 错误码常量集中一处，工具 schema 的说明与实现共享同一份词汇。 */
export const CODES = {
  sessionNotFound: 'SESSION_NOT_FOUND',
  sessionActive: 'SESSION_ACTIVE',
  workspaceNotFound: 'WORKSPACE_NOT_FOUND',
  workspaceNotEmpty: 'WORKSPACE_NOT_EMPTY',
  samePath: 'SAME_PATH',
  confirmRequired: 'CONFIRM_REQUIRED',
  confirmInvalid: 'CONFIRM_INVALID',
  confirmExpired: 'CONFIRM_EXPIRED',
  backupNotFound: 'BACKUP_NOT_FOUND',
  registryUnavailable: 'REGISTRY_UNAVAILABLE',
  runAlreadyActive: 'RUN_ALREADY_ACTIVE',
}
