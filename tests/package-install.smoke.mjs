/** Rebuild, pack, install into a fresh directory, then exercise installed capabilities. */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, writeFile, copyFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
const repo=fileURLToPath(new URL('..',import.meta.url))
const manager=process.env.npm_execpath
assert(manager,'Run this test through pnpm run test:package')
function run(args,cwd=repo){
 const native=/\.exe$/i.test(manager)
 const child=spawnSync(native?manager:process.execPath,native?args:[manager,...args],{cwd,env:process.env,stdio:'inherit',windowsHide:true})
 if(child.error)throw child.error
 assert.equal(child.status,0,'Package command failed: '+args.join(' '))
}
await mkdir(join(repo,'dist'),{recursive:true})
const root=await mkdtemp(join(repo,'dist/packed-install-'))
// A changed content hash must not leave old chunks in the published lib/*.js glob.
const staleChunk = join(repo, 'lib', `component-stale-${basename(root)}.js`)
await mkdir(join(repo, 'lib'), { recursive: true })
await writeFile(staleChunk, '// obsolete build output\n', { flag: 'wx' })
run(['run','build'])
await assert.rejects(access(staleChunk), { code: 'ENOENT' })
run(['pack','--pack-destination',root])
const pkg=JSON.parse(await readFile(join(repo,'package.json'),'utf8'))
const baseline = pkg.devDependencies['@deepseek-ai/dsh-tools']
const hosts = [baseline, '0.3.0-rc.2', '0.3.0-rc.3']
for (const version of process.argv.includes('--all-hosts') ? hosts : hosts.slice(0, 1)) {
  const cwd = join(root, version)
  await mkdir(cwd)
  const dependencies = {
    'dsh-ths-holdings': 'file:../dsh-ths-holdings-' + pkg.version + '.tgz',
    yaml: pkg.dependencies.yaml,
    react: pkg.devDependencies.react,
    'react-dom': pkg.devDependencies.react,
    jsdom: '29.1.1',
    '@deepseek-ai/cordis': pkg.devDependencies['@deepseek-ai/cordis'],
    '@deepseek-ai/cordis-plugin-include': pkg.devDependencies['@deepseek-ai/cordis-plugin-include'],
    '@deepseek-ai/cordis-plugin-loader': pkg.devDependencies['@deepseek-ai/cordis-plugin-loader'],
  }
  for (const name of ['app-boot', 'tools', 'skill', 'system-prompt', 'credentials', 'host-webserver', 'session-data', 'session-projection', 'tool-registry-native']) {
    dependencies['@deepseek-ai/dsh-' + name] = version
  }
  await writeFile(join(cwd, 'package.json'), JSON.stringify({
    name: 'ths-package-consumer', private: true, type: 'module', packageManager: pkg.packageManager, dependencies,
  }, null, 2))
  console.log('Testing packed plugin on DSH ' + version)
  // Keep the consumer independent even when the repo has a pnpm-workspace.yaml.
  const install = ['install', '--ignore-workspace']
  // Node 26.13.1 on Windows can fail to resolve dependencies through pnpm junctions.
  if (process.platform === 'win32' && process.versions.node.startsWith('26.')) {
    install.push('--config.node-linker=hoisted')
  }
  run(install, cwd)
  for (const test of ['package-client.smoke.mjs', 'package-consumer.smoke.mjs']) {
    await copyFile(join(repo, 'tests', test), join(cwd, test))
    const child = spawnSync(process.execPath, [test], { cwd, env: process.env, stdio: 'inherit', windowsHide: true })
    if (child.error) throw child.error
    assert.equal(child.status, 0, test + ' failed on DSH ' + version)
  }
  console.log('Package verification evidence: ' + join(cwd, 'package-verification.json'))
}
