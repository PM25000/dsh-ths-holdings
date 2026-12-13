import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
// Keep the original single-checkout invocation, or pass multiple built roots in order.
const roots = process.argv.slice(2)
if (!roots.length && process.env.DSH_SOURCE_ROOT) roots.push(process.env.DSH_SOURCE_ROOT)
assert(roots.length, 'Set DSH_SOURCE_ROOT or pass one or more built DSH source directories')
const config=fileURLToPath(new URL('./schedule.vitest.config.mts',import.meta.url))
for (const root of roots) {
  const source = resolve(root)
  const { version } = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'))
  // An unpacked source archive may itself live in an unrelated Git checkout.
  const commit = existsSync(join(source, '.git'))
    ? spawnSync('git', ['rev-parse', 'HEAD'], { cwd: source, encoding: 'utf8', windowsHide: true }).stdout?.trim()
    : undefined
  console.log('Testing scheduled reports on DSH ' + version)
  const result = spawnSync(process.execPath, [join(source, 'node_modules/vitest/vitest.mjs'), 'run', '--config', config], {
    cwd: source, env: { ...process.env, DSH_SOURCE_ROOT: source, DSH_TEST_COMMIT: commit ?? '' },
    stdio: 'inherit', windowsHide: true,
  })
  if (result.error) throw result.error
  if (result.status !== 0) process.exitCode = result.status ?? 1
}
