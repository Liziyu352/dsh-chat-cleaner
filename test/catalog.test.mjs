/**
 * ops-ptc 目录接入测试：条目合规性、幂等写、settings 写入语义（不碰别的文件、不抢已配置的行）。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'dsh-cleaner-cat-'))
process.env.DSH_HOME = home

const { catalogEntries, catalogDocument, ensureOpsCatalog, CATALOG_RELATIVE } = await import('../lib/ops-catalog.js')

/** 15 个最小 spec（只要 name 字段——目录文案独立于工具描述）。 */
const SPECS = ['read_chat_list', 'read_workspace_list', 'read_chat_metadata', 'read_chat_history', 'search_chats',
  'chat_stats', 'move_chat', 'archive_chat', 'unarchive_chat', 'archive_workspace',
  'delete_chat', 'delete_workspace', 'merge_workspace', 'list_backups', 'restore_backup'].map(name => ({ name }))

// —— 条目合规（dsh-ops 解析闸的同款硬限制）——
const entries = catalogEntries(SPECS)
assert.equal(entries.length, 15)
for (const e of entries) {
  assert.match(e.id, /^[a-z][a-z0-9._-]{0,63}$/)
  assert.match(e.target, /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/)
  assert.equal(e.kind, 'host')
  assert.ok(e.name.length <= 80)
  assert.ok(e.description.length <= 96)
  assert.ok(!('executor' in e), 'host 条目禁止携带 executor')
}
const doc = JSON.parse(catalogDocument(SPECS))
assert.equal(doc.version, 2)
assert.equal(doc.tools.length, 15)

// —— ensureOpsCatalog：写文件 + 首次配置 toolIndexFile ——
const updates = []
const settings = { async update(ns, patch) { updates.push({ ns, patch }) }, describe: () => [{ ns: 'dsh-ops', value: updates.length > 0 ? { 'ops-ptc': { toolIndexFile: 'catalogs/dsh-chat-cleaner.json' } } : {} }] }
const ctx = { get: (name) => (name === 'settings' ? settings : undefined) }
const config = { opsCatalog: true }
const first = await ensureOpsCatalog({ ctx, specs: SPECS, config, log: null })
assert.equal(first.written, true, 'file written on first run')
assert.equal(first.configured, true, 'row configured on first run')
assert.equal(updates.length, 1)
assert.deepEqual(updates[0], { ns: 'dsh-ops', patch: { 'ops-ptc': { toolIndexFile: 'catalogs/dsh-chat-cleaner.json' } } })
const written = readFileSync(join(home, CATALOG_RELATIVE), 'utf8')
assert.ok(written.includes('"version": 2'))

// —— 幂等：内容一致不再写、行已指向本文件不再动 settings ——
const second = await ensureOpsCatalog({ ctx, specs: SPECS, config, log: null })
assert.equal(second.written, false, 'no rewrite when content matches')
assert.equal(updates.length, 1, 'no settings write when already configured')

// —— 不抢行：toolIndexFile 已指向别的文件时只提示不改 ——
settings.describe = () => [{ ns: 'dsh-ops', value: { 'ops-ptc': { toolIndexFile: 'ops-tools.user.json' } } }]
const third = await ensureOpsCatalog({ ctx, specs: SPECS, config, log: null })
assert.equal(third.configured, false)
assert.match(third.note ?? '', /already points at/)
assert.equal(updates.length, 1, 'never clobber a user-configured row')

// —— 配置关闭时彻底跳过 ——
settings.describe = () => [{ ns: 'dsh-ops', value: {} }]
const off = await ensureOpsCatalog({ ctx, specs: SPECS, config: { opsCatalog: false }, log: null })
assert.match(off.note ?? '', /disabled/)

rmSync(home, { recursive: true, force: true })
console.log('✔ catalog.test')
