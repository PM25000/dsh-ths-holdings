import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { it } from 'node:test'
import { McpAuth } from '../src/mcp-auth.ts'
import { SourceLedger, validateMcpAccess } from '../src/mcp-ledger.ts'
import { McpError, MCP_ORIGIN, MCP_URL } from '../src/mcp-transport.ts'

it('activates the MCP source after OAuth, reads positions and refreshes an expired token once', async t => {
  const { name, version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  const realFetch = globalThis.fetch
  let credential: string | undefined
  let changed = 0
  let registration: Record<string, unknown> = {}
  let verifier = ''
  let refreshes = 0
  let rejectFirstToken = false
  let hasToday = true
  const requests: string[] = []
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input)
    if (url.hostname === '127.0.0.1') return realFetch(input, init)
    assert.equal(url.origin, MCP_ORIGIN)
    if (url.pathname === '/oauth2/register') {
      registration = JSON.parse(String(init?.body))
      assert.equal(registration.token_endpoint_auth_method, 'none')
      assert.equal(registration.scope, undefined)
      return Response.json({ client_id: 'test-client' })
    }
    if (url.pathname === '/oauth2/token') {
      const params = new URLSearchParams(String(init?.body))
      assert.equal(params.get('resource'), MCP_URL)
      if (params.get('grant_type') === 'refresh_token') {
        assert.equal(params.get('refresh_token'), 'refresh-test')
        refreshes++
        return Response.json({ access_token: 'second-test', expires_in: 3600 })
      }
      verifier = params.get('code_verifier') ?? ''
      assert.equal(params.get('code'), 'test-code')
      return Response.json({ access_token: 'first-test', refresh_token: 'refresh-test', expires_in: 3600, scope: 'tools.read' })
    }
    const headers = new Headers(init?.headers)
    assert.equal(url.href, MCP_URL)
    assert.equal(headers.has('Cookie'), false)
    if (init?.method === 'DELETE') return new Response(null, { status: 204 })
    if (rejectFirstToken && headers.get('authorization') === 'Bearer first-test') return new Response(null, { status: 401 })
    const rpc = JSON.parse(String(init?.body))
    const reply = (result: unknown) => ({ jsonrpc: '2.0', id: rpc.id, result })
    if (rpc.method === 'initialize') {
      assert.deepEqual(rpc.params.clientInfo, { name, version })
      return Response.json(reply({ protocolVersion: '2025-11-25' }), { headers: { 'mcp-session-id': 'test-session' } })
    }
    assert.equal(headers.get('mcp-session-id'), 'test-session')
    if (rpc.method === 'notifications/initialized') return new Response(null, { status: 202 })
    assert.equal(rpc.method, 'tools/call')
    requests.push(rpc.params.name)
    if (rpc.params.name === 'promptAccountSelection') {
      return new Response(`event: message\r\ndata: ${JSON.stringify(reply({ structuredContent: { fund_key: [{ id: 'stock-1', name: 'Test ledger', lastSyncTime: '2026-12-10 09:31:00' }] } }))}\r\n\r\n`, { headers: { 'content-type': 'text/event-stream' } })
    }
    if (rpc.params.name === 'queryPnlSummary') {
      assert.deepEqual(rpc.params.arguments, { fundKey: 'stock-1', manualId: '', rzrqFundKey: '', fundId: '', custId: '', startDate: '20261210', endDate: '20261210' })
      const prior = { time: '20261209', dailyProfitLoss: 80, dailyReturnRate: 0.008 }
      const today = { time: '20261210', dailyProfitLoss: -25, dailyReturnRate: -0.0025 }
      return Response.json(reply({ structuredContent: { totalProfitLoss: 55, totalReturnRate: 0.0055,
        netValueTrend: hasToday ? [prior, today] : [prior],
        shIndexTrend: [{ time: '20261210', shIndex: 2727 }, { time: '20261209', shIndex: 2700 }],
      } }))
    }
    assert.equal(rpc.params.name, 'queryStockPosition')
    assert.deepEqual(rpc.params.arguments, { fundKey: 'stock-1', rzrqFundKey: '', manualId: '' })
    return Response.json(reply({ content: [{ type: 'text', text: JSON.stringify({
      holdings: [{ stockCode: '600519', stockName: 'Test stock', holdQuantity: '10', costPrice: '1', currentPrice: '2', holdProfit: '10' }],
      totalAsset: '30', totalMarketValue: '20', availableFunds: '10', totalLiability: '0',
    }) }] }))
  })
  const auth = new McpAuth(async () => credential, async value => { credential = value }, () => { changed++ })
  t.after(() => auth.cancel())
  const legacy = {
    list: async () => ({ status: 'ok' as const, code: 'OK', message: '', warnings: [], data: { portfolios: [] } }),
    positions: async () => { throw new Error('unexpected Cookie positions request') },
    pnl: async () => { throw new Error('unexpected Cookie P&L request') },
  }
  const ledger = new SourceLedger(legacy, auth, async () => undefined, () => 3000, () => new Date('2026-12-09T17:00:00Z'))
  const signal = AbortSignal.timeout(5000)
  assert.deepEqual((await ledger.list(signal)).data?.portfolios, [])
  const login = await auth.start(validateMcpAccess)
  assert.equal(login.state, 'authorizing')
  assert.equal(auth.status().url, undefined)
  const authorize = new URL(login.url!)
  const registered = (registration.redirect_uris as string[])[0]!
  const callback = new URL(registered)
  assert.equal(callback.hostname, '127.0.0.1')
  assert.equal(authorize.searchParams.get('scope'), 'tools.read')
  assert.equal(authorize.searchParams.get('redirect_uri'), registered)
  callback.search = new URLSearchParams({ state: 'wrong-state', code: 'test-code' }).toString()
  assert.equal((await realFetch(callback)).status, 400)
  assert.equal(credential, undefined)
  callback.searchParams.set('state', authorize.searchParams.get('state')!)
  assert.equal((await realFetch(callback)).status, 200)
  assert.equal(auth.status().state, 'connected')
  assert.equal(changed, 1)
  assert.equal(authorize.searchParams.get('code_challenge'), createHash('sha256').update(verifier).digest('base64url'))
  rejectFirstToken = true
  const [listed, result] = await Promise.all([ledger.list(signal), ledger.positions(signal)])
  assert.equal(refreshes, 1)
  assert.equal(listed.data?.portfolios[0]?.id, 'fund_key:stock-1')
  assert.equal(result.data?.positions[0]?.value, '20')
  assert.equal(result.data?.uploaded_at, '2026-12-10T01:31:00.000Z')
  assert.equal(result.data?.totals.holding_profit, '10')
  assert.equal(result.data?.totals.day_profit, null)
  const daily = await ledger.mcpDaily(signal)
  assert.equal(daily?.pnl.data?.day_profit, '-25')
  assert.equal(daily?.pnl.data?.day_pct, '-0.25')
  assert.equal(daily?.pnl.data?.quote_date, '2026-12-10')
  assert.equal(daily?.pnl.data?.sample_at, null)
  assert.deepEqual(daily?.pnl.data?.points, [])
  assert.equal(daily?.shPct, 1)
  hasToday = false
  assert.equal((await ledger.pnl(signal)).code, 'MCP_TODAY_PNL_UNAVAILABLE')
  assert.ok(requests.includes('queryStockPosition'))
  assert.deepEqual(await auth.connection(signal), { source: 'mcp', mcp_saved: true })
  assert.deepEqual((await ledger.list(signal, 'cookie')).data?.portfolios, [])
  await auth.switchToCookie()
  assert.equal(JSON.parse(credential!).accessToken, 'second-test')
  assert.deepEqual(await auth.connection(signal), { source: 'cookie', mcp_saved: true })
  assert.equal((await ledger.list(signal, 'mcp')).code, 'SOURCE_CHANGED')
  assert.deepEqual((await ledger.list(signal)).data?.portfolios, [])
})

it('reuses the saved authorization after switching to Cookie and only asks for OAuth on rejection', async t => {
  let credential = JSON.stringify({ clientId: 'original-client', accessToken: 'saved-token', refreshToken: 'saved-refresh' })
  let registered = 0
  let refreshes = 0
  let refreshBlocked = false
  let upstreamStatus = 200
  const createAuth = () => new McpAuth(async () => credential, async value => { credential = value }, () => {})
  const validate = async (token: string) => {
    assert.equal(token, JSON.parse(credential).accessToken)
    if (upstreamStatus !== 200) throw new McpError(upstreamStatus)
  }
  t.mock.method(globalThis, 'fetch', async (input: string | URL) => {
    const { pathname } = new URL(input)
    if (pathname === '/oauth2/token') {
      refreshes++
      return refreshBlocked ? Response.json({ error: 'invalid_grant' }, { status: 400 })
        : Response.json({ access_token: 'renewed-token', expires_in: 3600 })
    }
    assert.equal(pathname, '/oauth2/register')
    registered++
    return Response.json({ client_id: 'new-client' })
  })
  const first = createAuth()
  await first.switchToCookie()
  assert.equal(await first.tokens(), undefined)
  assert.equal(JSON.parse(credential).accessToken, 'saved-token')

  const restarted = createAuth()
  t.after(() => restarted.cancel())
  upstreamStatus = 503
  const unavailable = await restarted.start(validate)
  assert.equal(unavailable.state, 'failed')
  assert.equal(unavailable.url, undefined)
  assert.equal(await restarted.tokens(), undefined)
  upstreamStatus = 200
  assert.deepEqual(await restarted.start(validate), { state: 'connected' })
  assert.equal((await restarted.tokens())?.accessToken, 'saved-token')
  assert.equal(refreshes, 0)

  await restarted.switchToCookie()
  credential = JSON.stringify({ ...JSON.parse(credential), expiresAt: Date.now() - 1000 })
  assert.deepEqual(await restarted.start(validate), { state: 'connected' })
  assert.equal((await restarted.tokens())?.accessToken, 'renewed-token')
  assert.equal(refreshes, 1)
  assert.equal(registered, 0)

  await restarted.switchToCookie()
  upstreamStatus = 401
  refreshBlocked = true
  const login = await restarted.start(validate)
  assert.equal(login.state, 'authorizing')
  assert.equal(new URL(login.url!).origin, MCP_ORIGIN)
  assert.equal(refreshes, 2)
  assert.equal(registered, 1)
  assert.equal(await restarted.tokens(), undefined)
})

it('rejects negative MCP quotes and suppresses analysis when reported values disagree', async t => {
  let currentPrice = 2
  const auth = new McpAuth(async () => JSON.stringify({ clientId: 'fixture', accessToken: 'fixture' }), async () => {}, () => {})
  const ledger = new SourceLedger({} as never, auth, async () => undefined, () => 3000)
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const { id, method, params } = JSON.parse(String(init.body))
    if (method === 'notifications/initialized') return new Response(null, { status: 202 })
    const result = method === 'initialize' ? { protocolVersion: '2025-11-25' }
      : { structuredContent: params.name === 'promptAccountSelection' ? { fund_key: [{ id: 'book' }] }
        : { holdings: [{ stockCode: '600000', holdQuantity: 10, costPrice: 1, currentPrice, marketValue: 100, holdProfit: 10 }],
          totalMarketValue: 100, totalAsset: 120, totalLiability: 0, availableFunds: 20 } }
    return Response.json({ id, result })
  })
  const positions = () => ledger.positions(AbortSignal.timeout(3000))
  const mismatched = await positions()
  assert.equal(mismatched.data?.analysis_available, false)
  assert(mismatched.warnings.some(text => text.startsWith('POSITION_VALUE_MISMATCH')))
  currentPrice = -1
  assert.equal((await positions()).code, 'INVALID_RESPONSE')
  currentPrice = 10
  assert.equal((await positions()).data?.analysis_available, true)
})

it('forget removes a saved grant and prevents a late renewal from restoring it', async t => {
  let value: string | undefined = JSON.stringify({ clientId: 'client', accessToken: 'old', refreshToken: 'refresh', expiresAt: 0 })
  const auth = new McpAuth(async () => value, async next => { value = next }, () => {}, async () => { value = undefined })
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  t.mock.method(globalThis, 'fetch', async () => {
    started.resolve()
    await release.promise
    return Response.json({ access_token: 'new' })
  })
  const signal = AbortSignal.timeout(2000)
  const task = auth.use((await auth.tokens())!, signal, async () => {})
  await started.promise
  await auth.forget()
  release.resolve()
  await assert.rejects(task, McpError)
  assert.deepEqual(await auth.connection(signal), { source: 'cookie', mcp_saved: false })
})
