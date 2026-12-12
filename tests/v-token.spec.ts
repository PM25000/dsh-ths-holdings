import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { inspectVToken, readVToken, refreshLedgerRequest } from '../src/v-token.ts'
import { fetchLedger, isTokenSuspectedStale, resetLedgerThrottle } from '../src/transport.ts'

// Synthetic token built independently of the implementation under test: a
// 54-byte frame of [0x04][52-byte payload][seed] with one byte of every two
// masked, exactly as the vendor VM produces. It contains no account, session,
// or real browser data.
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
const FIELD_WIDTHS = [4, 4, 4, 4, 1, 1, 1, 3, 2, 2, 2, 2, 2, 2, 2, 4, 2, 1, 4, 4, 1]

function encodeV(fields: Record<number, number>, seed: number, filler: (index: number) => number): string {
  const payload: number[] = new Array(52).fill(0)
  let offset = 0
  for (let field = 0; field < FIELD_WIDTHS.length; field++) {
    const width = FIELD_WIDTHS[field]!
    let value = fields[field] ?? 0
    for (let i = width - 1; i >= 0; i--) { payload[offset + i] = value & 255; value = Math.floor(value / 256) }
    offset += width
  }
  const masked = (index: number): boolean => (seed & 1) === 1 ? index % 2 === 0 : index % 2 === 1
  for (let i = 0; i < payload.length; i++) if (masked(i)) payload[i] = filler(i)
  const bytes = [0x04, ...payload, seed & 255]
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const v = (bytes[i]! << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0)
    out += ALPHABET[(v >> 18) & 63]! + ALPHABET[(v >> 12) & 63]! + ALPHABET[(v >> 6) & 63]! + ALPHABET[v & 63]!
  }
  return out
}

// A stable filler keeps the fixtures deterministic without depending on the impl.
const fill = (index: number): number => (index * 37 + 11) & 255
const SERVER_TIME = 1796910600
const TOKEN = encodeV({ 1: SERVER_TIME, 2: 1704089, 17: 5 }, 201, fill)
const ODD_SEED_TOKEN = encodeV({ 1: SERVER_TIME, 17: 5 }, 124, fill)
const URL = 'https://tzzb.10jqka.com.cn/caishen_httpserver/tzzb/caishen_fund/pc/account/v1/account_list'

describe('Chameleon v token inspection', () => {
  it('recognises a current-format token and reads its masking seed', () => {
    assert.equal(TOKEN.length, 72)
    const seen = inspectVToken(TOKEN)
    assert.equal(seen.recognised, true)
    assert.equal(seen.recognised && seen.seed, 201)
  })
  it('honours both masking phases', () => {
    const seen = inspectVToken(ODD_SEED_TOKEN)
    assert.equal(seen.recognised, true)
    assert.equal(seen.recognised && seen.seed, 124)
  })
  it('rejects unknown shapes rather than guessing', () => {
    const wrongMarker = Buffer.from(TOKEN, 'base64url'); wrongMarker[0] = 3
    const shortFrame = Buffer.from(TOKEN, 'base64url').subarray(0, 45)
    for (const token of [
      '', 'short', TOKEN.slice(0, 60), TOKEN.slice(0, 71), `${TOKEN}A`,
      wrongMarker.toString('base64url'), shortFrame.toString('base64url'),
    ]) assert.equal(inspectVToken(token).recognised, false, token)
  })
  it('reads exactly one v value from a Cookie', () => {
    assert.equal(readVToken(`userid=x; v=${TOKEN}; other=y`), TOKEN)
    assert.equal(readVToken(`v=${TOKEN}`), TOKEN)
    for (const cookie of ['userid=x', `v=${TOKEN}; v=${TOKEN}`, `other_v=${TOKEN}`]) assert.equal(readVToken(cookie), undefined, cookie)
  })
  it('never rewrites the Cookie on an official ledger POST', () => {
    const headers = new Headers({ Cookie: `userid=synthetic; v=${TOKEN}`, 'X-Test': 'preserved' })
    const signal = new AbortController().signal
    const init = { method: 'POST', headers, body: 'same=payload', signal }
    // The request object is returned unchanged: the token is not writable.
    assert.equal(refreshLedgerRequest(URL, init), init)
    assert.equal(new Headers(init.headers).get('cookie'), `userid=synthetic; v=${TOKEN}`)
    assert.equal(new Headers(init.headers).get('x-test'), 'preserved')
    for (const url of [URL.replace('https:', 'http:'), URL.replace('tzzb.10jqka.com.cn', 'other.test'), 'https://tzzb.10jqka.com.cn/other', 'invalid']) {
      assert.equal(refreshLedgerRequest(url, init), init)
    }
    const get = { method: 'GET', headers }
    assert.equal(refreshLedgerRequest(URL, get), get)
  })
})

describe('ledger transport recovery', () => {
  it('reports a refusal without retrying and marks the token spent', async () => {
    resetLedgerThrottle()
    let calls = 0
    const response = await fetchLedger(async () => { calls++; return new Response('forbidden', { status: 403 }) },
      URL, { method: 'POST', headers: { Cookie: `v=${TOKEN}` }, body: 'same=payload' },
      { retryTransient: true, skipThrottle: true })
    // The host mints a replacement; the transport just reports the verdict.
    assert.equal(calls, 1)
    assert.equal(response.status, 403)
    assert.equal(isTokenSuspectedStale(), true)
  })
  it('retries a transient 5xx once and keeps the caller Cookie untouched', async () => {
    resetLedgerThrottle()
    const seen: string[] = []
    const headers = { Cookie: `userid=synthetic; v=${TOKEN}` }
    const response = await fetchLedger(async (_url, init) => {
      seen.push(new Headers(init.headers).get('cookie')!)
      assert.equal(init.redirect, 'manual')
      return new Response('', { status: seen.length < 2 ? 503 : 200 })
    }, URL, { method: 'POST', headers, body: 'same=payload' },
      { retryTransient: true, wait: async () => {}, now: () => 0 })
    assert.equal(seen.length, 2)
    assert.equal(response.status, 200)
    assert.ok(seen.every(cookie => cookie === `userid=synthetic; v=${TOKEN}`))
    assert.equal(headers.Cookie, `userid=synthetic; v=${TOKEN}`)
  })
  it('spaces sequential requests by the shared throttle gate', async () => {
    resetLedgerThrottle()
    const waits: number[] = []
    let clock = 0
    const fetchImpl = async () => new Response('{}', { status: 200 })
    await fetchLedger(fetchImpl, URL, { method: 'POST', body: 'a' }, {
      wait: async milliseconds => { waits.push(milliseconds); clock += milliseconds },
      now: () => clock,
    })
    await fetchLedger(fetchImpl, URL, { method: 'POST', body: 'b' }, {
      wait: async milliseconds => { waits.push(milliseconds); clock += milliseconds },
      now: () => clock,
    })
    // First request leaves immediately; the second waits out the spacing gate.
    assert.deepEqual(waits, [3000])
  })
  it('serialises concurrent callers instead of releasing them together', async () => {
    resetLedgerThrottle()
    // A clock that advances only when someone actually waits, so each caller
    // observes the time left behind by the ones already queued ahead of it.
    let clock = 0
    const started: number[] = []
    const waitImpl = async (milliseconds: number): Promise<void> => {
      await new Promise(resolve => setTimeout(resolve, 0))
      clock += milliseconds
    }
    await Promise.all(Array.from({ length: 4 }, async () => fetchLedger(
      async () => { started.push(clock); return new Response('{}', { status: 200 }) },
      URL, { method: 'POST', body: 'x' }, { wait: waitImpl, now: () => clock },
    )))
    // Each caller departs one spacing interval after the previous one.
    assert.deepEqual([...started].sort((a, b) => a - b), [0, 3000, 6000, 9000])
  })
})
