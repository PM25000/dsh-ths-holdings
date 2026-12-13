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
const hosts = [
  { version: baseline, react: '18.3.1' },
  { version: '0.2.2-rc.5', react: '18.3.1', cordis: '~4.1.0', loader: '~1.1.0', services: ['tool-executor-native'] },
  { version: '0.3.0-rc.1', react: '19.3.1', cordis: '~4.2.0', loader: '~1.2.0', services: ['session-data', 'session-projection', 'tool-registry-native'] },
]
// Keep the Node 22 job on the original host. Newer DSH versions require Node 24.
for (const host of process.argv.includes('--all-hosts') ? hosts : hosts.slice(0, 1)) {
  const cwd = join(root, host.version)
  await mkdir(cwd)
  const dependencies = {
    'dsh-ths-holdings': 'file:../dsh-ths-holdings-' + pkg.version + '.tgz',
    yaml: pkg.dependencies.yaml,
    react: host.react,
    'react-dom': host.react,
    jsdom: '29.1.1',
    '@deepseek-ai/cordis': host.cordis ?? pkg.devDependencies['@deepseek-ai/cordis'],
    '@deepseek-ai/cordis-plugin-include': host.loader ?? pkg.devDependencies['@deepseek-ai/cordis-plugin-include'],
    '@deepseek-ai/cordis-plugin-loader': host.loader ?? pkg.devDependencies['@deepseek-ai/cordis-plugin-loader'],
  }
  for (const name of ['app-boot', 'tools', 'skill', 'system-prompt', 'credentials', 'host-webserver', ...(host.services ?? [])]) {
    dependencies['@deepseek-ai/dsh-' + name] = host.version
  }
  await writeFile(join(cwd, 'package.json'), JSON.stringify({
    name: 'ths-package-consumer', private: true, type: 'module', packageManager: pkg.packageManager, dependencies,
  }, null, 2))
  console.log('Testing packed plugin on DSH ' + host.version)
  run(['install'], cwd)
  for (const test of ['package-client.smoke.mjs', 'package-consumer.smoke.mjs']) {
    await copyFile(join(repo, 'tests', test), join(cwd, test))
    const child = spawnSync(process.execPath, [test], { cwd, env: process.env, stdio: 'inherit', windowsHide: true })
    if (child.error) throw child.error
    assert.equal(child.status, 0, test + ' failed on DSH ' + host.version)
  }
  console.log('Package verification evidence: ' + join(cwd, 'package-verification.json'))
}
