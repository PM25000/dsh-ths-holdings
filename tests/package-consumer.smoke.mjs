/** Run a copy of this file from a clean installation containing the packed plugin. */
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context, Service } from '@deepseek-ai/cordis'
import { evaluatePluginCompatibility, readPluginMeta } from '@deepseek-ai/dsh-app-boot'
import Tools from '@deepseek-ai/dsh-tools'
import Skills from '@deepseek-ai/dsh-skill'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { CredentialProvider } from '@deepseek-ai/dsh-credentials'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import { parse, stringify } from 'yaml'
class Credentials extends CredentialProvider {
  async resolve(ref) { return ref === 'CUSTOM_COOKIE' ? { value: 'userid=synthetic; sid=fix ture', source: 'fixture' } : ref === 'CUSTOM_FUND' ? { value: 'fixture', source: 'fixture' } : undefined }
  async describe() { return { configured: true, writable: false } }
  async set() {} async unset() {}
}
class Http extends Service {
  constructor(ctx) { super(ctx, 'webServer') }
  routes=new Map()
  register(route) { assert(!this.routes.has(route.path),'No duplicate route: '+route.path); this.routes.set(route.path,route); return () => this.routes.delete(route.path) }
}
const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal }
async function verifyAdmission(routes) {
  const reads = ['', '/portfolios', '/selection', '/verify', '/acquire/status', '/mcp/status', '/components']
  const writes = ['/cookie', '/cookie/forget', '/fund-key', '/acquire', '/acquire/check', '/acquire/cancel',
    '/mcp/start', '/mcp/cancel', '/mcp/disconnect', '/mcp/forget']
  assert.equal(routes.size, reads.length + writes.length)
  for (const suffix of [...reads, ...writes]) {
    const path = '/api/stock-pnl' + suffix
    const route = routes.get(path)
    assert.equal(route?.auth, 'required', path)
    const method = reads.includes(suffix) ? 'GET' : 'POST'
    for (const [peer, expected] of [
      [undefined, 401],
      [{ principal: { kind: 'guest' }, signal: owner.signal }, 403],
      [{ ...owner, signal: AbortSignal.abort() }, 401],
    ]) {
      let status, ended = false
      await route.handler({ method, headers: { 'content-type': 'application/json' } }, {
        writeHead(code, headers) {
          status = code
          assert.equal(headers['Cache-Control'], 'no-store')
        },
        end() { ended = true },
      }, peer)
      assert.equal(status, expected, path)
      assert(ended, path)
    }
  }
}
const root=fileURLToPath(new URL('.',import.meta.url)), originalCwd=process.cwd(), originalFetch=globalThis.fetch
const { dependencies } = JSON.parse(await readFile(root + 'package.json', 'utf8'))
const version = dependencies['@deepseek-ai/dsh-tools']
const manifest = JSON.parse(await readFile(new URL(import.meta.resolve('dsh-ths-holdings/package.json')), 'utf8'))
assert.equal(evaluatePluginCompatibility(manifest), undefined, 'Host must accept the packed plugin without exemptions')

// Exercise the same compatibility check used by the plugin manager before activation.
for (const unsupported of ['0.2.1-rc.2', '0.2.2-rc.5', '0.2.3-alpha.4', '0.3.0-alpha.1', '0.4.0-alpha.1']) {
  const refusal = evaluatePluginCompatibility(manifest, {}, unsupported)
  assert.equal(refusal?.exempted, false, 'Unexpected compatibility with ' + unsupported)
  assert.equal(refusal.requirements['engines.dsh'], manifest.engines.dsh)
}

const services = [
  (await import('@deepseek-ai/dsh-session-data')).SessionDataService,
  (await import('@deepseek-ai/dsh-session-projection')).default,
  SystemPrompt, Tools, await import('@deepseek-ai/dsh-tool-registry-native'), Skills, Credentials, Http,
]
function listTools(ctx) {
  return ctx.tools.getAll()
}
async function queryPositions(ctx, callId) {
  const name = 'ths_get_positions'
  const signal = new AbortController().signal
  const reply = await ctx.tools.execute({ calls: [{ type: 'tool_call', id: callId, name, arguments: '{}' }], signal })
  assert.equal(reply.results[0].callId, callId)
  return reply.results[0].result
}
await mkdir(root+'unrelated-cwd',{recursive:true})
process.chdir(root+'unrelated-cwd')
globalThis.fetch=async (url,init)=>{
  const headers=new Headers(init.headers)
  assert.equal(headers.get('cookie'),'userid=synthetic; sid=fixture','Folded credentials are normalized on the active query path')
  assert.equal(init.redirect,'manual')
  let ex_data
  if(String(url).endsWith('account_list')) {
    assert.equal(headers.get('referer'),null);assert.equal(headers.get('accept'),null)
    ex_data={common:[{fund_key:'fixture',manualname:'合成账本',brokername:'合成'}]}
  }
  else if(String(url).endsWith('stock_position')) ex_data={money_remain:'20',total_value:'30.3',total_asset:'50.3',total_liability:'0',position_rate:'0.6024',upload_time:'1792048335000',
    position:[{market:'1',code:'000001',name:'合成证券',count:'3',cost:'10.01',price:'10.1',value:'30.3',hold_profit:'0.27',hold_rate:'0.00899',pre_profit:'0.3',pre_rate:'0.01',position_rate:'1',stock_account:'PRIVATE-ACCOUNT'}]}
  else if(String(url).endsWith('sort_list')) ex_data={list:[{market:'1',code:'000001',name:'合成证券全名'}]}
  else if(String(url).endsWith('time_share')) ex_data={data:[{time:1,zf:2.5,yk:100}]}
  else if(String(url).endsWith('getQuotes')) ex_data=[{zqdm:'1A0001',xianjia:3030,zuoshou:3000}]
  else throw new Error('unexpected endpoint')
  return Response.json({error_code:'0',ex_data})
}
const packageRoot=new URL('../',import.meta.resolve('dsh-ths-holdings'))
const icon = await readFile(new URL('assets/icon.png', packageRoot))
const expectedIcon = 'data:image/png;base64,' + icon.toString('base64')
for (const name of ['dsh-ths-holdings', 'dsh-ths-holdings/skill']) {
  const meta = readPluginMeta(name, import.meta.url)
  assert.equal(meta?.error, undefined)
  assert(meta?.icon === expectedIcon, `Expected the installed icon for ${name} on DSH ${version}`)
}
// Keep both languages, the legacy Chinese link and the demo usable after installation.
const demoPath = 'assets/holdings-demo.gif'
const demo = await readFile(new URL(demoPath, packageRoot))
assert.equal(demo.subarray(0, 6).toString(), 'GIF89a')
assert.equal(demo.at(-1), 0x3b)
const chartPath = 'assets/npm-download-history.svg'
const chartUrl = 'https://raw.githubusercontent.com/PM25000/dsh-ths-holdings/master/' + chartPath
const [chart, ...readmes] = await Promise.all([chartPath, 'README.md', 'README.zh.md', 'README.en.md'].map(
  path => readFile(new URL(path, packageRoot), 'utf8'),
))
assert(chart.startsWith('<svg ') && chart.trimEnd().endsWith('</svg>'), 'Expected a complete SVG')
assert(/<path class="line" d="M[^"]+L[^"]+"/.test(chart), 'Expected a plotted download history')
assert.equal(readmes[0], readmes[1], 'Keep the legacy Chinese README in sync')
assert(readmes[0].includes('[English](README.en.md)'))
assert(readmes[2].includes('[中文](README.md)'))
for (const readme of readmes) {
  const images = [...readme.matchAll(/!\[[^\]]*\]\(([^)]+)\)/g)]
  assert(images.some(([, url]) => url === demoPath), 'Expected a relative demo image link')
  assert(images.some(([, url]) => url === chartUrl), 'The README must embed the public download chart')
}
const rows=parse(await readFile(new URL('cordis.patch.yml',packageRoot),'utf8')).flatMap(patch=>patch.insert??[])
assert.equal(rows.length,2,'The installation declares exactly two feature components')
const cardConfig={cookieEnv:'CUSTOM_COOKIE',fundKeyEnv:'CUSTOM_FUND',pollMs:3456,showCard:false,spacingMs:0}
const configPath=root+'cordis.yml'
await writeFile(configPath,stringify(rows.map(row=>({...row,...row.id==='ths-holdings'?{config:cardConfig}:{} }))))
const evidence=[]
try {
 for(let boot=0;boot<2;boot++){
  const ctx=new Context()
  try {
   for (const service of services) await ctx.plugin(service)
   ctx.baseUrl=pathToFileURL(root).href
   await ctx.plugin(Loader)
   ctx.loader.builtins.include=Include
   ctx.loader.internal={version:'v2',import:specifier=>import(specifier)}
   const includeId=await ctx.loader.create({name:'cordis:include',config:{path:pathToFileURL(configPath).href}})
   const fork=ctx.loader.resolve(includeId).fiber
   await fork.await();await ctx.loader.await()
   const entry=id=>[...ctx.loader.entries()].find(row=>row.options.id===id)
   const toggle=async(id,enabled)=>{
    const target=entry(id),previous=target.fiber
    await target.update({disabled:!enabled})
    if(!enabled)await previous?.await()
    else await target.fiber?.await()
   }
   assert.equal(entry('ths-holdings').options.config.pollMs,3456)
   assert.equal(entry('ths-holdings').options.config.showCard,false)
   if(boot===1)assert.equal(entry('ths-holdings').disabled,true,'Card disabled state survives a cold boot')
   assert.deepEqual(entry('ths-holdings-shared')?.options.config, [], 'Shared group has an explicit empty child list')
   const until=Date.now()+3000
   while(!(await ctx.skills.get('ths-portfolio-report'))&&Date.now()<until)await new Promise(r=>setTimeout(r,10))
   const skill=await ctx.skills.get('ths-portfolio-report')
   assert(skill?.content.includes('ths_get_positions'),'Skill mounts automatically from installed package')
   assert.equal(skill.source,'bundled')
   assert.equal(skill.invocation.modelInvocable,true);assert.equal(skill.invocation.userInvocable,true)
   assert.deepEqual(listTools(ctx).map(s=>s.name).filter(n=>n.startsWith('ths_')).sort(),['ths_get_pnl','ths_get_positions','ths_list_portfolios'])
   const path=skill.resourceBase.path
   assert(path.includes('node_modules'),'Skill resolves from the installed package')
   const result=await queryPositions(ctx, 'packed-'+boot)
   assert.equal(result.isError,false)
   const value=JSON.parse(result.content.filter(x=>x.type==='text').map(x=>x.text).join(''))
   assert.equal(value.status,'ok');assert.equal(value.data.position_count,1)
   assert.equal(value.data.positions[0].name,'合成证券全名')
   assert(!JSON.stringify(result).includes('PRIVATE-ACCOUNT'))
   const routes=ctx.get('webServer').routes
   await verifyAdmission(routes)
   await toggle('ths-holdings-skill',false)
   assert.equal(await ctx.skills.get('ths-portfolio-report'),undefined)
   if (boot === 0) {
    const card = routes.get('/api/stock-pnl')
    assert(card, 'Card-only mode retains its API')
    let snapshot
    await card.handler({ method: 'GET' }, {
      writeHead(status) { assert.equal(status, 200) },
      end(body) { snapshot = JSON.parse(body) },
    }, owner)
    assert.equal(snapshot.poll_ms, cardConfig.pollMs)
    assert.equal(snapshot.pnl_yk, 100)
    assert.equal(snapshot.sh_pct, 1)
   }
   await toggle('ths-holdings',false)
   assert.equal(routes.size,0,'Last feature releases routes and client carrier')
   assert.equal(ctx.get('thsHoldings'),undefined)
   await toggle('ths-holdings-skill',true)
   assert.equal(ctx.get('thsHoldings').state().card,false)
   const again=await queryPositions(ctx, 'skill-only')
   assert.equal(JSON.parse(again.content[0].text).status,'ok','Skill-only mode retains custom credential references from disabled card config')
   await toggle('ths-holdings',true)
   assert.equal(ctx.get('thsHoldings').state().card,true)
   assert.equal(listTools(ctx).filter(tool=>tool.name.startsWith('ths_')).length,3)
   await toggle('ths-holdings',false)
   await writeFile(configPath,stringify(rows.map(row=>({...row,...row.id==='ths-holdings'?{config:cardConfig,disabled:true}:{} }))))
   fork.dispose();await fork.await()
   assert.equal(await ctx.skills.get('ths-portfolio-report'),undefined)
   assert(!listTools(ctx).some(x=>x.name.startsWith('ths_')))
   evidence.push({boot,automaticSkill:true,toolQuery:true,unrelatedCwd:true,unregisteredOnUnload:true,independentComponents:true,customCredentials:true,coldSettings:true,skillPath:path})
  } finally {await ctx.fiber.dispose()}
 }
} finally {globalThis.fetch=originalFetch;process.chdir(originalCwd)}
await writeFile(root+'package-verification.json',JSON.stringify({version,mode:'packed-artifact-synthetic-ledger',evidence},null,2)+'\n')
console.log(JSON.stringify({boots:evidence.length,packedInstallation:true,ownerRoutes:17,automaticSkill:true,toolQuery:true,unload:true}))
