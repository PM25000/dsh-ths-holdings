import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  isWellFormedToken, mergeRefreshedToken, readCookieField, readToken,
} from '../src/silent-refresh.ts'
import { TokenRefreshScheduler } from '../src/token-refresh-scheduler.ts'
import {
  beginTokenRefresh, fetchLedger, isTokenSuspectedStale, isTokenRefreshPending, resetLedgerThrottle,
} from '../src/transport.ts'

// Synthetic values only: no account identifiers or real session material.
const TOKEN_OLD = 'A'.repeat(72)
const TOKEN_NEW = 'B'.repeat(72)
const SAVED = [
  'v_c=synthetic-vc',
  'u_ukey=' + 'C'.repeat(32),
  'userid=825299250',
  'ticket=' + 'D'.repeat(32),
  'utk=' + 'E'.repeat(32),
  'sess_tk=' + 'F'.repeat(482),
  `v=${TOKEN_OLD}`,
].join('; ')

describe('token recognition', () => {
  it('accepts only a 72-character base64url value', () => {
    assert.equal(isWellFormedToken(TOKEN_OLD), true)
    assert.equal(isWellFormedToken('A'.repeat(71)), false)
    assert.equal(isWellFormedToken('A'.repeat(73)), false)
    assert.equal(isWellFormedToken('A'.repeat(60)), false)
    assert.equal(isWellFormedToken(`${'A'.repeat(71)}=`), false)
    assert.equal(isWellFormedToken(undefined), false)
  })
  it('reads exactly one v value and ignores lookalikes', () => {
    assert.equal(readToken(SAVED), TOKEN_OLD)
    assert.equal(readToken(`v=${TOKEN_OLD}`), TOKEN_OLD)
    assert.equal(readToken(`v=${TOKEN_OLD}; v=${TOKEN_OLD}`), undefined)
    assert.equal(readToken(`other_v=${TOKEN_OLD}`), undefined)
    assert.equal(readToken('userid=x'), undefined)
  })
  it('reads fields without matching a longer name', () => {
    assert.equal(readCookieField(SAVED, 'userid'), '825299250')
    assert.equal(readCookieField(SAVED, 'user'), undefined)
  })
})

describe('mergeRefreshedToken', () => {
  it('replaces only v and preserves every other field', () => {
    const merged = mergeRefreshedToken(SAVED, TOKEN_NEW)
    assert.equal(merged.ok, true)
    assert(merged.ok)
    assert.equal(readToken(merged.cookie), TOKEN_NEW)
    for (const field of ['v_c', 'u_ukey', 'userid', 'ticket', 'utk', 'sess_tk']) {
      assert.equal(readCookieField(merged.cookie, field), readCookieField(SAVED, field), field)
    }
    assert.equal(merged.cookie.split('; ').length, SAVED.split('; ').length)
  })
  it('keeps the long sess_tk byte for byte', () => {
    const merged = mergeRefreshedToken(SAVED, TOKEN_NEW)
    assert(merged.ok)
    assert.equal(readCookieField(merged.cookie, 'sess_tk')!.length, 482)
  })
  it('does not mutate the saved value', () => {
    const before = SAVED
    mergeRefreshedToken(SAVED, TOKEN_NEW)
    assert.equal(SAVED, before)
  })
  it('refuses a malformed or absent fresh token', () => {
    for (const fresh of [undefined, '', 'short', 'A'.repeat(60), 'A'.repeat(73), `${'A'.repeat(71)}=`]) {
      assert.deepEqual(mergeRefreshedToken(SAVED, fresh), { ok: false, reason: 'no-fresh' }, String(fresh))
    }
  })
  it('refuses to merge into an incomplete credential', () => {
    for (const saved of ['v=' + TOKEN_OLD, `ticket=x; v=${TOKEN_OLD}`, `userid=; v=${TOKEN_OLD}`]) {
      assert.deepEqual(mergeRefreshedToken(saved, TOKEN_NEW), { ok: false, reason: 'incomplete' }, saved)
    }
  })
  it('refuses a credential with no v field or a duplicated one', () => {
    assert.deepEqual(mergeRefreshedToken('userid=1; ticket=x', TOKEN_NEW), { ok: false, reason: 'no-token' })
    assert.deepEqual(mergeRefreshedToken(`userid=1; v=${TOKEN_OLD}; v=${TOKEN_OLD}`, TOKEN_NEW), { ok: false, reason: 'no-token' })
  })
  it('does not rewrite a lookalike field', () => {
    const saved = `userid=1; other_v=keepme; v=${TOKEN_OLD}`
    const merged = mergeRefreshedToken(saved, TOKEN_NEW)
    assert(merged.ok)
    assert.equal(readCookieField(merged.cookie, 'other_v'), 'keepme')
    assert.equal(readToken(merged.cookie), TOKEN_NEW)
  })
})

describe('TokenRefreshScheduler', () => {
  function harness(overrides: {
    refresh?: () => Promise<{ ok: boolean; token?: string; detail?: string }>
    saved?: string | undefined
    applyFails?: boolean
    now?: () => number
  } = {}) {
    const applied: string[] = []
    let clock = 0
    const scheduler = new TokenRefreshScheduler({
      read: async () => ('saved' in overrides ? overrides.saved : SAVED),
      apply: async cookie => {
        if (overrides.applyFails) throw new Error('store unavailable')
        applied.push(cookie)
      },
      refresh: async () => overrides.refresh?.() ?? { ok: true, token: TOKEN_NEW },
      now: overrides.now ?? (() => clock),
    })
    return { scheduler, applied, tick: (ms: number) => { clock += ms }, clock: () => clock }
  }

  it('merges a fresh token into the stored credential', async () => {
    const h = harness()
    const outcome = await h.scheduler.trigger()
    assert.equal(outcome.kind, 'refreshed')
    assert.equal(h.applied.length, 1)
    assert.equal(readToken(h.applied[0]!), TOKEN_NEW)
    assert.equal(readCookieField(h.applied[0]!, 'userid'), '825299250')
  })
  it('reports a refresh that produced no token', async () => {
    const h = harness({ refresh: async () => ({ ok: false, detail: '页面未生成 v' }) })
    assert.deepEqual(await h.scheduler.trigger(), { kind: 'failed', detail: '页面未生成 v' })
    assert.equal(h.applied.length, 0)
  })
  it('reports an unmergeable credential without applying anything', async () => {
    const h = harness({ saved: `v=${TOKEN_OLD}` })
    assert.deepEqual(await h.scheduler.trigger(), { kind: 'unmergeable', reason: 'incomplete' })
    assert.equal(h.applied.length, 0)
  })
  it('reports a missing credential', async () => {
    const h = harness({ saved: undefined })
    assert.deepEqual(await h.scheduler.trigger(), { kind: 'unmergeable', reason: '未配置 Cookie' })
  })
  it('treats a failed write as a failure and backs off', async () => {
    const h = harness({ applyFails: true })
    assert.equal((await h.scheduler.trigger()).kind, 'failed')
    assert.equal((await h.scheduler.trigger()).kind, 'throttled')
  })
  it('throttles a second trigger inside the interval', async () => {
    const h = harness()
    assert.equal((await h.scheduler.trigger()).kind, 'refreshed')
    assert.equal((await h.scheduler.trigger()).kind, 'throttled')
    h.tick(5 * 60_000)
    assert.equal((await h.scheduler.trigger()).kind, 'refreshed')
  })
  it('a throttled refresh still releases anyone parked on it', async () => {
    // The transport marks its token spent on a refusal and waits for a refresh
    // to clear that mark. A refresh the interval declines to run therefore has
    // to release the wait anyway, or the mark stays set forever: every request
    // is refused, re-arms it, and asks for a refresh the interval keeps
    // declining — which is the card sitting on "正在自动更新登录令牌…" for good.
    resetLedgerThrottle()
    const h = harness()
    // Get the scheduler into its throttled state first: an attempt just ran, so
    // the interval blocks the next one. The earlier attempt resolved whatever
    // was pending, so the parking below is what the throttled call must undo.
    await h.scheduler.trigger()
    assert.equal((await h.scheduler.trigger()).kind, 'throttled')

    let calls = 0
    await fetchLedger(async () => { calls++; return new Response('', { status: 403 }) }, 'https://ledger.test/read', {}, { skipThrottle: true })
    assert.equal(isTokenSuspectedStale(), true, 'a refusal spends the token')

    // Park a request behind a refresh that the scheduler will decline to run.
    beginTokenRefresh()
    const parked = fetchLedger(async () => { calls++; return new Response('', { status: 200 }) }, 'https://ledger.test/read', {}, { skipThrottle: true })
    let settled = false
    void parked.then(() => { settled = true })
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(settled, false, 'the parked request waits for the refresh')
    assert.equal(isTokenRefreshPending(), true)

    // The declined refresh must release it rather than leave it stranded.
    assert.equal((await h.scheduler.trigger()).kind, 'throttled')
    assert.equal(isTokenRefreshPending(), false, 'a declined refresh releases the wait')
    await parked
    assert.equal(settled, true)
  })

  it('backs off further after consecutive failures', async () => {
    const h = harness({ refresh: async () => ({ ok: false, detail: 'no token' }) })
    await h.scheduler.trigger()
    h.tick(5 * 60_000)
    assert.equal((await h.scheduler.trigger()).kind, 'failed')
    // Second failure escalates the wait beyond the base interval.
    h.tick(5 * 60_000)
    assert.equal((await h.scheduler.trigger()).kind, 'throttled')
    h.tick(10 * 60_000)
    assert.equal((await h.scheduler.trigger()).kind, 'failed')
  })
  it('clears the failure streak after a success', async () => {
    let succeed = false
    const h = harness({ refresh: async () => succeed ? { ok: true, token: TOKEN_NEW } : { ok: false, detail: 'x' } })
    await h.scheduler.trigger()
    h.tick(5 * 60_000)
    succeed = true
    assert.equal((await h.scheduler.trigger()).kind, 'refreshed')
    // A success resets the interval to the base value.
    h.tick(5 * 60_000)
    assert.equal((await h.scheduler.trigger()).kind, 'refreshed')
  })
  it('joins an in-flight refresh instead of starting a second one', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let runs = 0
    const scheduler = new TokenRefreshScheduler({
      read: async () => SAVED,
      apply: async () => {},
      refresh: async () => { runs++; await gate; return { ok: true, token: TOKEN_NEW } },
      now: () => 0,
    })
    const first = scheduler.trigger()
    const second = scheduler.trigger()
    release()
    assert.equal((await first).kind, 'refreshed')
    assert.equal((await second).kind, 'joined')
    assert.equal(runs, 1)
  })
  it('reset clears both the interval and the backoff', async () => {
    const h = harness({ refresh: async () => ({ ok: false, detail: 'x' }) })
    await h.scheduler.trigger()
    assert.equal((await h.scheduler.trigger()).kind, 'throttled')
    h.scheduler.reset()
    assert.equal((await h.scheduler.trigger()).kind, 'failed')
  })
})
