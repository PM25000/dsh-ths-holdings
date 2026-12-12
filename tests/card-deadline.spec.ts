/** Synthetic host-route checks: no real credentials or upstream requests. */
import assert from 'node:assert/strict'
import { beforeEach, describe, it, type TestContext } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { apply } from '../src/host.ts'
import type { FetchLike } from '../src/fetch.ts'
import { resetLedgerThrottle } from '../src/transport.ts'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function host(t: TestContext, credentials: (ref: string) => Promise<string | undefined>, fetchImpl: FetchLike, requestTimeoutMs = 100) {
  t.mock.method(globalThis, 'fetch', fetchImpl)
  // The spent-token flag and any pending refresh wait are module-wide, so each
  // case must start from a clean transport rather than inheriting the last one.
  resetLedgerThrottle()
  const routes = new Map<string, WebRoute>()
  const disposers: Array<() => void | Promise<void>> = []
  const log: string[] = []
  apply({
    inject: () => {}, get: () => undefined,
    logger: { warn: (...args: unknown[]) => { log.push(args.map(String).join(' ')) }, info: (...args: unknown[]) => { log.push(args.map(String).join(' ')) } },
    credentials: { resolve: async (ref: string) => {
      const value = await credentials(ref)
      return value === undefined ? undefined : { value }
    } },
    webServer: { register: (route: WebRoute) => { routes.set(route.path, route); return () => routes.delete(route.path) } },
    effect: (callback: () => () => void | Promise<void>) => { disposers.push(callback()) },
  } as unknown as Context, { requestTimeoutMs, pnlUrl: 'https://ledger.test/pnl', indexUrl: 'https://ledger.test/index', spacingMs: 0 })
  t.after(async () => { for (const dispose of disposers) await dispose() })
  const run = async () => {
    let status = 0, body = ''
    const res = { headersSent: false,
      writeHead: (code: number) => { status = code },
      end: (value?: string) => { body = value ?? '' }, destroy: () => {},
    }
    // Each call is one snapshot. The per-token request count is module-wide and
    // would otherwise accumulate across the several calls a case makes, making
    // the host retire a token that this case never meant to spend.
    resetLedgerThrottle()
    await routes.get('/api/stock-pnl')!.handler({} as never, res as never)
    return { status, body }
  }
  /** Diagnostics emitted by the host, used to observe whether a refresh ran. */
  run.log = log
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
      const run = host(t, async ref => ref === stalledRef ? late.promise : 'userid=synthetic; sid=fixture', async () => {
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

  it('mints a new token when the gateway refuses the stored one', async t => {
    // A complete stored Cookie so the refresh is not rejected before it runs.
    const cookie = `userid=synthetic; sess_tk=fixture; v=${'A'.repeat(72)}`
    const run = host(t, async ref => ref === 'STOCK_PNL_COOKIE' ? cookie : undefined,
      async url => {
        if (url.endsWith('account_list')) return Response.json({ error_code: '0', ex_data: { common: [{ fund_key: 'solo', manualname: 'Synthetic', brokername: 'Fixture' }] } })
        // Both quote requests are refused: the token has spent its quota.
        if (url.endsWith('/pnl')) return new Response('Nginx forbidden', { status: 403 })
        if (url.endsWith('/index')) return new Response('Nginx forbidden', { status: 403 })
        throw new Error('Unexpected endpoint: ' + url)
      }, 5_000)

    const result = await run()
    assert.equal(result.status, 200)
    const body = JSON.parse(result.body)
    // A refusal is not an expired session, and it is reported as pending work:
    // a new `v` restores service immediately (measured 3/3).
    assert.equal(body.token_expired, false)
    assert.equal(body.token_stale, true)
    assert.notEqual(body.error, '')
    // A 403 must schedule the windowless browser refresh.
    for (let i = 0; i < 50 && !run.log.some(line => line.includes('静默刷新')); i++) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert(run.log.some(line => line.includes('静默刷新')), 'a refusal must schedule a silent token refresh')
  })

  it('mints a new token when the session is genuinely expired', async t => {
    // A complete stored Cookie, so the refresh is not rejected before it runs.
    const cookie = `userid=synthetic; sess_tk=fixture; v=${'A'.repeat(72)}`
    const run = host(t, async ref => ref === 'STOCK_PNL_COOKIE' ? cookie : undefined,
      async url => {
        if (url.endsWith('account_list')) return Response.json({ error_code: '0', ex_data: { common: [{ fund_key: 'solo', manualname: 'Synthetic', brokername: 'Fixture' }] } })
        // The ledger explicitly requires re-authentication.
        if (url.endsWith('/pnl')) return new Response('unauthorized', { status: 401 })
        if (url.endsWith('/index')) return new Response('unauthorized', { status: 401 })
        throw new Error('Unexpected endpoint: ' + url)
      }, 5_000)

    const result = await run()
    assert.equal(result.status, 200)
    assert.equal(JSON.parse(result.body).token_expired, true)
    // The refresh is dispatched without delaying the response and then tries to
    // launch a browser, which fails in this environment. Poll briefly for the
    // diagnostic rather than assuming a single tick is enough.
    for (let i = 0; i < 50 && !run.log.some(line => line.includes('静默刷新')); i++) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    // A 401 is the one verdict that schedules a refresh.
    assert(run.log.some(line => line.includes('静默刷新')), '401 must schedule a silent token refresh')
  })
})
