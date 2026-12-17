/** Synthetic host-route checks: no real credentials or upstream requests. */
import assert from 'node:assert/strict'
import { beforeEach, describe, it, type TestContext } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { apply, createSourceLedger, resolveConfig } from '../src/host.ts'
import type { FetchLike } from '../src/fetch.ts'
import { CookieSession } from '../src/token-refresh-scheduler.ts'
import { resetLedgerThrottle } from '../src/transport.ts'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function host(t: TestContext, credentials: (ref: string) => Promise<string | undefined>, fetchImpl: FetchLike, requestTimeoutMs = 100) {
  t.mock.method(globalThis, 'fetch', fetchImpl)
  resetLedgerThrottle()
  const routes = new Map<string, WebRoute>()
  const disposers: Array<() => void | Promise<void>> = []
  const log: string[] = []
  const ctx = {
    inject: () => {}, get: () => undefined,
    logger: { warn: (...args: unknown[]) => { log.push(args.map(String).join(' ')) }, info: (...args: unknown[]) => { log.push(args.map(String).join(' ')) } },
    credentials: { resolve: async (ref: string) => {
      const value = await credentials(ref)
      return value === undefined ? undefined : { value }
    } },
    webServer: { register: (route: WebRoute) => { routes.set(route.path, route); return () => routes.delete(route.path) } },
    effect: (callback: () => () => void | Promise<void>) => { disposers.push(callback()) },
  } as unknown as Context
  const config = { requestTimeoutMs, pnlUrl: 'https://ledger.test/pnl', indexUrl: 'https://ledger.test/index', spacingMs: 0 }
  const ledger = createSourceLedger(ctx, resolveConfig(config), () => {})
  apply(ctx, config, undefined, ledger)
  t.after(async () => { for (const dispose of disposers) await dispose() })
  const run = async (path = '') => {
    let status = 0, body = ''
    const res = { headersSent: false,
      writeHead: (code: number) => { status = code },
      end: (value?: string) => { body = value ?? '' }, destroy: () => {},
    }
    await routes.get('/api/stock-pnl' + path)!.handler({ method: 'GET' } as never, res as never,
      { principal: { kind: 'owner' }, signal: new AbortController().signal } as never)
    return { status, body }
  }
  /** Diagnostics emitted by the host, used to observe whether a refresh ran. */
  run.log = log
  run.ledger = ledger
  return run
}

/** Keep the event loop alive for AbortSignal.timeout and fail boundedly on regressions. */
async function bounded<T>(operation: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>
  try {
    return await Promise.race([operation, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Card request did not finish after its deadline')), 500)
    })])
  } finally { clearTimeout(timer!) }
}

describe('card operation deadline', () => {
  // The transport's spacing gate is module-wide; a pending reservation from an
  // earlier case would otherwise delay this case past its 100 ms deadline.
  beforeEach(() => { resetLedgerThrottle() })

  for (const stalledRef of ['STOCK_PNL_COOKIE', 'STOCK_PNL_FUND_KEY']) {
    it(`bounds a stalled ${stalledRef} read and ignores its late result`, async t => {
      const late = deferred<string | undefined>()
      let requests = 0
      const run = host(t, async ref => ref === stalledRef ? late.promise : ref === 'STOCK_PNL_COOKIE' ? 'userid=synthetic; sid=fixture' : undefined, async () => {
        requests++
        throw new Error('No request may follow an expired credential read')
      })
      const operation = run()
      try {
        assert.equal((await bounded(operation)).status, 500)
      } finally {
        late.resolve(stalledRef === 'STOCK_PNL_COOKIE' ? 'userid=synthetic; sid=fixture' : 'sole')
        await operation
      }
      assert.equal(requests, 0)
    })
  }

  for (const stage of ['account_list', '/pnl', '/index']) {
    it(`carries the original deadline into ${stage} acquisition`, async t => {
      // Control expiry directly so this verifies propagation without timing-sensitive sleeps.
      const deadlines: AbortController[] = []
      t.mock.method(AbortSignal, 'timeout', () => {
        const controller = new AbortController()
        deadlines.push(controller)
        return controller.signal
      })
      const requestStarted = deferred<AbortSignal>()
      const endpoints: string[] = []
      const run = host(t, async ref => ref === 'STOCK_PNL_COOKIE' ? 'userid=synthetic; sid=fixture' : undefined, async (url, init) => {
        endpoints.push(url)
        if (url.endsWith(stage)) return new Promise((_resolve, reject) => {
          init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true })
          requestStarted.resolve(init.signal!)
        })
        if (url.endsWith('account_list')) return Response.json({ error_code: '0', ex_data: { common: [{ fund_key: 'sole', manualname: 'Synthetic', brokername: 'Fixture' }] } })
        if (url.endsWith('/pnl')) return Response.json({ error_code: '0', ex_data: { data: [{ time: 1, zf: '1', yk: '10' }] } })
        throw new Error('Unexpected endpoint: ' + url)
      })
      const operation = run()
      try {
        const signal = await bounded(requestStarted.promise)
        deadlines[0]!.abort(new DOMException('Synthetic deadline', 'TimeoutError'))
        assert.equal(signal.aborted, true, 'Each request must still be governed by the original operation deadline')
        const result = await bounded(operation)
        if (stage === 'account_list') assert.equal(result.status, 500)
        else {
          assert.equal(result.status, 200)
          if (stage === '/pnl') assert.notEqual(JSON.parse(result.body).error, '')
          else {
            assert.equal(JSON.parse(result.body).index_unavailable, true)
            assert.equal(JSON.parse(result.body).pnl_yk, 10)
          }
        }
        // The two quotes are issued concurrently, so both can be in flight by the
        // time the deadline fires; discovery still precedes them.
        const stages = ['account_list', '/pnl', '/index']
        const requested = stages.slice(0, stages.indexOf(stage) + 1)
        assert.ok(endpoints.some(url => url.endsWith(stage)), `${stage} must be requested`)
        for (const earlier of requested.slice(0, -1)) {
          assert.ok(endpoints.some(url => url.endsWith(earlier)), `${earlier} must be requested first`)
        }
      } finally {
        for (const controller of deadlines) controller.abort()
        await operation
      }
    })
  }

  it('discovers the fund key once and reuses it on later polls', async t => {
    const endpoints: string[] = []
    const run = host(t, async ref => ref === 'STOCK_PNL_COOKIE' ? 'userid=synthetic; sid=fixture' : undefined,
      async url => {
        endpoints.push(url)
        if (url.endsWith('account_list')) return Response.json({ error_code: '0', ex_data: { common: [{ fund_key: 'solo', manualname: 'Synthetic', brokername: 'Fixture' }] } })
        if (url.endsWith('/pnl')) return Response.json({ error_code: '0', ex_data: { data: [{ time: 1, zf: '1', yk: '10' }] } })
        if (url.endsWith('/index')) return Response.json({ error_code: '0', ex_data: [{ zqdm: '1A0001', xianjia: 3030, zuoshou: 3000 }] })
        throw new Error('Unexpected endpoint: ' + url)
      }, 5_000)

    // First poll pays for discovery: account_list, then the two quotes.
    const first = await run()
    assert.equal(first.status, 200)
    assert.equal(endpoints.filter(url => url.endsWith('account_list')).length, 1)

    // Later polls reuse the discovered key, so no second account_list.
    endpoints.length = 0
    const second = await run()
    assert.equal(second.status, 200)
    assert.equal(JSON.parse(second.body).pnl_yk, 10)
    assert.equal(endpoints.filter(url => url.endsWith('account_list')).length, 0)
  })

  it('re-discovers the fund key after a poll rejects the cached one', async t => {
    const endpoints: string[] = []
    let rejectPnl = false
    const run = host(t, async ref => ref === 'STOCK_PNL_COOKIE' ? 'userid=synthetic; sid=fixture' : undefined,
      async url => {
        endpoints.push(url)
        if (url.endsWith('account_list')) return Response.json({ error_code: '0', ex_data: { common: [{ fund_key: 'solo', manualname: 'Synthetic', brokername: 'Fixture' }] } })
        if (url.endsWith('/pnl')) return rejectPnl
          ? Response.json({ error_code: '1', error_msg: 'unknown fund' })
          : Response.json({ error_code: '0', ex_data: { data: [{ time: 1, zf: '1', yk: '10' }] } })
        if (url.endsWith('/index')) return Response.json({ error_code: '0', ex_data: [{ zqdm: '1A0001', xianjia: 3030, zuoshou: 3000 }] })
        throw new Error('Unexpected endpoint: ' + url)
      }, 5_000)

    await run()
    // The ledger now rejects the cached key; the failure must evict it.
    rejectPnl = true
    endpoints.length = 0
    const refused = await run()
    assert.notEqual(JSON.parse(refused.body).error, '')
    assert.equal(endpoints.filter(url => url.endsWith('account_list')).length, 0, 'a rejected key is not re-discovered in the same poll')

    // The next poll re-discovers instead of staying stuck on the stale key.
    rejectPnl = false
    endpoints.length = 0
    const recovered = await run()
    assert.equal(recovered.status, 200)
    assert.equal(JSON.parse(recovered.body).error, '')
    assert.equal(endpoints.filter(url => url.endsWith('account_list')).length, 1)
  })

  it('discovers a fresh book for a new user and never shares cache scope', async t => {
    let user = 'one'
    const requests: string[] = []
    const run = host(t, async ref => ref === 'STOCK_PNL_COOKIE' ? 'userid=' + user : undefined, async (url, init) => {
      if (url.endsWith('account_list')) return Response.json({ error_code: 0, ex_data: { common: [{ fund_key: user + '-fund' }] } })
      if (url.endsWith('/index')) return Response.json({ error_code: 0, ex_data: [] })
      requests.push(new URLSearchParams(String(init.body)).get('fund_key')!)
      return Response.json({ error_code: 0, ex_data: { data: [{ time: 1, zf: 1, yk: 10 }] } })
    })
    const a = JSON.parse((await run()).body)
    assert.equal(JSON.parse((await run('/selection')).body).scope, a.scope)
    user = 'two'
    assert.equal(JSON.parse((await run('/selection')).body).scope, '')
    const b = JSON.parse((await run()).body)
    assert.notEqual(a.scope, b.scope)
    assert.deepEqual(requests, ['one-fund', 'two-fund'])
  })

  it('never sends a saved fund key from a different account to the quote endpoint', async t => {
    let quotes = 0
    const run = host(t, async ref => ref === 'STOCK_PNL_COOKIE' ? 'userid=B' : ref === 'STOCK_PNL_FUND_KEY' ? 'a-fund' : undefined,
      async url => {
        if (!url.endsWith('account_list')) quotes++
        return Response.json({ error_code: 0, ex_data: { common: [{ fund_key: 'b-fund' }] } })
      })
    const body = JSON.parse((await run()).body)
    assert.match(body.error, /重新选择/)
    assert.equal(body.pnl_unavailable, true)
    assert.equal(quotes, 0)
  })

  it('reports both values unavailable for multiple accounts without a selection', async t => {
    const run = host(t, async ref => ref === 'STOCK_PNL_COOKIE' ? 'userid=test' : undefined,
      async () => Response.json({ error_code: 0, ex_data: { common: [{ fund_key: 'one' }, { fund_key: 'two' }] } }))
    const data = JSON.parse((await run()).body)
    assert.equal(data.pnl_unavailable, true)
    assert.equal(data.index_unavailable, true)
  })

  for (const path of ['', '/verify', '/portfolios', 'skill', 'quotes']) {
    it('handles sustained refusals on ' + (path || 'initial discovery') + ' through the shared session', async t => {
      let recoveries = 0
      t.mock.method(CookieSession.prototype, 'recover', async () => { recoveries++; return false })
      const run = host(t, async ref => ref === 'STOCK_PNL_COOKIE' ? 'userid=test' :
        ref === 'STOCK_PNL_FUND_KEY' && path === 'quotes' ? 'test-book' : undefined,
      async url => path === 'quotes' && url.endsWith('account_list')
        ? Response.json({ error_code: 0, ex_data: { common: [{ fund_key: 'test-book' }] } })
        : new Response(null, { status: 403 }), 5000)
      if (path === 'skill') {
        assert.equal((await run.ledger.positions(AbortSignal.timeout(5000))).code, 'REQUEST_BLOCKED')
      } else {
        const response = await run(path === 'quotes' ? '' : path)
        assert.equal(response.status, path === '/portfolios' ? 502 : 200)
        const body = JSON.parse(response.body)
        if (path === '/verify') assert.equal(body.reason, 'blocked')
        else if (path !== '/portfolios') assert.equal(body.pnl_unavailable, true)
        if (path === 'quotes') assert.equal(body.token_stale, true)
        assert.doesNotMatch(response.body, /正在自动更新|正在恢复/)
      }
      assert.ok(recoveries > 0)
    })
  }

  it('asks the user to sign in on 401 without launching a background browser', async t => {
    let runs = 0
    t.mock.method(CookieSession.prototype, 'recover', async () => { runs++; return false })
    const run = host(t, async ref => ref === 'STOCK_PNL_COOKIE' ? 'userid=test' : undefined,
      async () => new Response(null, { status: 401 }))
    assert.equal(JSON.parse((await run()).body).token_expired, true)
    assert.equal(JSON.parse((await run('/verify')).body).reason, 'expired')
    assert.equal(runs, 0)
  })
})

it('marks an MCP day without data unavailable on the actual card route', async t => {
  const run = host(t, async ref => ref === 'STOCK_PNL_MCP_TOKEN'
    ? JSON.stringify({ clientId: 'client-test', accessToken: 'fixture' }) : undefined, async () => {
    throw new Error('No Cookie query expected')
  })
  t.mock.method(run.ledger, 'mcpDaily', async () => ({
    pnl: { status: 'error', data: null, code: 'MCP_TODAY_PNL_UNAVAILABLE', message: '暂无今日盈亏', warnings: [] },
    shPct: null,
  }))
  const response = await run()
  assert.equal(response.status, 200)
  const data = JSON.parse(response.body)
  assert.equal(data.source, 'mcp')
  assert.equal(data.pnl_unavailable, true)
  assert.equal(data.index_unavailable, true)
  assert.equal(data.token_expired, false)
  assert.equal(data.updated_at, '')
  assert.doesNotMatch(response.body, /fixture|client-test/)
})
