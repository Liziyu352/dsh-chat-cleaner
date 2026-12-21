/** 极简测试 runner：顺序跑所有 *.test.mjs，一个失败整体退出非零。 */
import { readdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const files = readdirSync(here).filter(f => f.endsWith('.test.mjs')).sort()
let failed = 0
for (const file of files) {
  process.stdout.write(`▶ ${file}\n`)
  try {
    await import(join(here, file))
  } catch (error) {
    failed++
    console.error(`✘ ${file}: ${error?.message ?? error}`)
    if (error?.stack) console.error(error.stack)
  }
}
if (failed > 0) {
  console.error(`\n${failed} test file(s) failed`)
  process.exit(1)
}
console.log('\nall test files passed')
