import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import { describe, it, type TestContext } from 'node:test'
import React from 'react'
import TestRenderer from 'react-test-renderer'
import ts from 'typescript'
import type { AcquireStatusView } from '../src/types.ts'

const { act } = TestRenderer
const sourceUrl = new URL('../src/client/StockPnlCard.tsx', import.meta.url)
// Exercise the real component and React effects; only browser IO and CSS are stubbed.
const compiled = ts.transpileModule(await readFile(sourceUrl, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
}).outputText
const require = createRequire(sourceUrl)

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

async function card(t: TestContext, options: {
  showAmount?: boolean; pct?: number; yk?: number; offline?: boolean; error?: string
  savedFundKey?: string | null; portfolios?: readonly string[]
  settingsOnly?: boolean; settingsRevision?: number
} = {}) {
  const stored = new Map<string, string>()
  if (options.savedFundKey !== null) stored.set('stock-pnl-fund-key', options.savedFundKey ?? 'old-fund')
  if (options.showAmount) stored.set('stock-pnl-show-amount', 'true')
  const intervals = new Map<number, () => void>()
  const timeouts = new Map<number, () => void>()
  const statuses: Promise<AcquireStatusView>[] = []
  const snapshots: Promise<unknown>[] = []
  const selections: Promise<{ fund_key: string }>[] = []
  const verifications: Promise<{ configured: boolean; valid: boolean; error?: string; reason?: string }>[] = []
  const calls: string[] = []
  const fundWrites: string[] = []
  let timer = 0
  const host = {
    status: { state: 'idle' } as AcquireStatusView,
    fund: 'old-fund',
    snapshotError: options.error ?? '', snapshotOffline: options.offline ?? false,
    snapshotTime: '2026-09-23T00:00:00Z', indexUnavailable: false,
    snapshotPct: options.pct ?? 0, snapshotYk: options.yk ?? 0,
    valid: undefined as boolean | undefined,
    startReply: undefined as Promise<AcquireStatusView> | undefined,
    save: async () => {},
  }
  const fetch = async (url: string) => {
    calls.push(url)
    let value: unknown
    switch (url) {
      case '/api/stock-pnl/acquire':
        host.status = { state: 'acquiring' }
        value = host.startReply ?? host.status
        break
      case '/api/stock-pnl/acquire/status': value = statuses.shift() ?? host.status; break
      case '/api/stock-pnl/acquire/cancel': host.status = { state: 'idle' }; value = host.status; break
      case '/api/stock-pnl/verify': value = verifications.shift() ?? { configured: true, valid: host.valid ?? host.status.state === 'saved' }; break
      case '/api/stock-pnl/selection': value = selections.shift() ?? {fund_key:host.fund}; break
      case '/api/stock-pnl/portfolios': value = (options.portfolios ?? [host.fund]).map(fund_key => ({ fund_key, manualname: fund_key, brokername: 'test' })); break
      case '/api/stock-pnl':
        if (host.snapshotOffline) throw new Error('offline')
        value = snapshots.shift() ?? { pnl_pct: host.snapshotPct, pnl_yk: host.snapshotYk, sh_pct: 0, chart_data: [], updated_at: host.snapshotTime, error: host.snapshotError, index_unavailable: host.indexUnavailable, token_expired: false, poll_ms: 20_000 }
        break
      default: assert.fail(`unexpected request: ${url}`)
    }
    // Delaying json() also catches responses whose headers arrived before cancellation.
    return { ok: true, json: async () => value }
  }
  const module = { exports: {} as { StockPnlCard: React.ComponentType } }
  const evaluate = runInNewContext(`(function(require, module, exports) { ${compiled}\n})`, {
    fetch, AbortController,
    localStorage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key),
    },
    window: { setInterval: (callback: () => void) => { intervals.set(++timer, callback); return timer }, clearInterval: (id: number) => intervals.delete(id) },
    setTimeout: (callback: () => void) => { timeouts.set(++timer, callback); return timer }, clearTimeout: (id: number) => timeouts.delete(id),
  })
  evaluate((id: string) => id.endsWith('.css')
    ? { __esModule: true, default: new Proxy({}, { get: (_target, key) => key }) }
    : require(id), module, module.exports)
  const props = {
    settingsOnly: options.settingsOnly, settingsRevision: options.settingsRevision,
    onSaveCookie: () => host.save(),
    onSaveFundKey: async (value: string) => { fundWrites.push(value) },
  }
  let renderer: ReturnType<typeof TestRenderer.create>
  await act(async () => {
    renderer = TestRenderer.create(React.createElement(module.exports.StockPnlCard, props))
  })
  t.after(async () => { await act(async () => renderer.unmount()) })
  return {
    host, stored, calls, fundWrites, statuses, verifications, snapshots, selections,
    revision: (value: number) => act(async () => { renderer.update(React.createElement(module.exports.StockPnlCard, {...props,settingsRevision:value})) }),
    selection: () => renderer.root.findByType('select').props.value,
    updateButton: () => renderer.root.findByProps({ 'aria-label': '立即更新数据' }),
    footer: () => renderer.root.findByProps({ className: 'footer' }).children.join(''),
    poll: () => act(async () => { const pending = [...timeouts.values()]; timeouts.clear(); for (const callback of pending) callback() }),
    text: () => JSON.stringify(renderer.toJSON()),
    pnlParts: () => renderer.root.findAllByType('span')
      .filter(node => node.props.className?.split(' ').includes('pnlPart'))
      .map(node => node.children.join('')),
    collapse: () => act(async () => { renderer.root.findByProps({ 'aria-label': '收起今日盈亏' }).props.onClick() }),
    expand: () => act(async () => { renderer.root.findByProps({ 'aria-label': '展开今日盈亏' }).props.onClick() }),
    amount: (checked: boolean) => act(async () => { renderer.root.findByProps({ type: 'checkbox' }).props.onChange({ target: { checked } }) }),
    toggle: () => act(async () => { renderer.root.findByProps({ 'aria-label': '设置 Cookie' }).props.onClick() }),
    click: (label: string) => act(async () => {
      const button = renderer.root.findAllByType('button').find(node => node.children.join('').includes(label))
      assert.ok(button, `missing button: ${label}`)
      assert.ok(!button.props.disabled, `disabled button: ${label}`)
      button.props.onClick()
    }),
    tick: () => act(async () => { for (const callback of [...intervals.values()]) callback() }),
    draft: (value: string) => act(async () => { renderer.root.findByType('textarea').props.onChange({ target: { value } }) }),
    select: (value: string) => act(async () => { await renderer.root.findByType('select').props.onChange({ target: { value } }) }),
  }
}

describe('P&L presentation in expanded and collapsed cards', () => {
  for (const sample of [
    { name: 'negative', pct: -0.83, yk: -267.3, amount: '¥-267.30', percent: '-0.83%' },
    { name: 'zero', pct: 0, yk: 0, amount: '¥0.00', percent: '0.00%' },
    { name: 'different signs', pct: 0.83, yk: -267.3, amount: '¥-267.30', percent: '+0.83%' },
  ]) {
    it(`preserves ${sample.name} values and the amount preference across collapse`, async t => {
      const h = await card(t, { ...sample, showAmount: true })
      const expected = [sample.amount, `(${sample.percent})`]
      assert.deepEqual(h.pnlParts(), expected)
      await h.collapse()
      assert.deepEqual(h.pnlParts(), expected)
      await h.expand()
      await h.toggle()
      await h.amount(false)
      assert.deepEqual(h.pnlParts(), [sample.percent])
      assert.equal(h.stored.get('stock-pnl-show-amount'), 'false')
      await h.collapse()
      assert.deepEqual(h.pnlParts(), [sample.percent])
    })
  }

  it('shows an offline placeholder instead of a zero amount in both views', async t => {
    const h = await card(t, { showAmount: true, offline: true })
    assert.deepEqual(h.pnlParts(), ['--'])
    await h.collapse()
    assert.deepEqual(h.pnlParts(), ['--'])
  })
})

describe('login completion in the settings card', () => {
  it('refreshes the selected portfolio when reopening observes saved before the poll', async t => {
    const h = await card(t)
    await h.toggle()
    await h.click('自动获取 Cookie')
    await h.toggle()
    h.host.status = { state: 'saved' }
    h.host.fund = 'new-fund'
    const before = h.calls.filter(url => url.endsWith('/verify')).length
    await h.toggle()
    assert.equal(h.stored.get('stock-pnl-fund-key'), 'new-fund')
    assert.deepEqual(h.fundWrites, ['new-fund'])
    assert.ok(h.calls.filter(url => url.endsWith('/verify')).length > before + 1, 'completion re-verifies beyond the opening-panel check')
    assert.match(h.text(), /已自动获取并保存 Cookie/)
  })

  it('does not repeat completion when polling and panel refresh return saved again', async t => {
    const h = await card(t)
    await h.toggle()
    await h.click('自动获取 Cookie')
    h.host.status = { state: 'saved', cleanup_pending: true }
    h.host.fund = 'new-fund'
    await h.tick()
    assert.deepEqual(h.fundWrites, ['new-fund'])
    await h.select('chosen-fund')
    await h.tick()
    await h.toggle()
    await h.toggle()
    assert.equal(h.stored.get('stock-pnl-fund-key'), 'chosen-fund')
    assert.deepEqual(h.fundWrites, ['new-fund', 'chosen-fund'])
  })

  it('completes a saved status recovered after a failed manual request', async t => {
    const h = await card(t)
    await h.toggle()
    await h.draft('userid=test')
    h.host.save = async () => {
      h.host.status = { state: 'saved' }
      h.host.fund = 'recovered-fund'
      throw new Error('request failed')
    }
    await h.click('保存')
    assert.equal(h.stored.get('stock-pnl-fund-key'), 'recovered-fund')
    assert.deepEqual(h.fundWrites, ['recovered-fund'])
  })

  it('can restart and complete automatic login when a saved Cookie still gets 403', async t => {
    const h = await card(t)
    await h.toggle()
    await h.click('自动获取 Cookie')
    const blocked = { configured: true, valid: false, reason: 'blocked', error: '暂时无法验证登录状态，请稍后重试' }
    h.verifications.push(Promise.resolve(blocked), Promise.resolve(blocked))
    h.host.status = { state: 'saved' }
    h.host.fund = 'first-fund'
    await h.tick()
    assert.match(h.text(), /已自动获取并保存 Cookie/)
    assert.match(h.text(), /稍后重试/)
    await h.click('重新自动获取 Cookie')
    assert.match(h.text(), /正在登录/)
    h.host.status = { state: 'saved' }
    h.host.fund = 'second-fund'
    await h.tick()
    assert.equal(h.stored.get('stock-pnl-fund-key'), 'second-fund')
    assert.deepEqual(h.fundWrites, ['first-fund', 'second-fund'])
  })

  it('ignores an old panel response arriving during a new browser launch', async t => {
    const h = await card(t)
    const oldStatus = deferred<AcquireStatusView>()
    const launch = deferred<AcquireStatusView>()
    h.statuses.push(oldStatus.promise)
    h.host.startReply = launch.promise
    await h.toggle()
    await h.click('自动获取 Cookie')
    await act(async () => { oldStatus.resolve({ state: 'saved' }) })
    assert.doesNotMatch(h.text(), /已自动获取并保存 Cookie/)
    assert.equal(h.stored.get('stock-pnl-fund-key'), 'old-fund')
    assert.deepEqual(h.fundWrites, [])
    await act(async () => { launch.resolve({ state: 'acquiring' }) })
    assert.match(h.text(), /正在登录/)
  })

  it('ignores a saved poll response whose body arrives after cancellation', async t => {
    const h = await card(t)
    await h.toggle()
    await h.click('自动获取 Cookie')
    const oldStatus = deferred<AcquireStatusView>()
    h.statuses.push(oldStatus.promise)
    await h.tick()
    await h.click('取消')
    await act(async () => { oldStatus.resolve({ state: 'saved' }) })
    assert.doesNotMatch(h.text(), /已自动获取并保存 Cookie/)
    assert.equal(h.stored.get('stock-pnl-fund-key'), 'old-fund')
    assert.deepEqual(h.fundWrites, [])
  })

  it('keeps the new login verification when the old panel verification arrives late', async t => {
    const h = await card(t)
    const oldVerification = deferred<{ configured: boolean; valid: boolean }>()
    h.verifications.push(oldVerification.promise)
    await h.toggle()
    await h.click('自动获取 Cookie')
    h.host.status = { state: 'saved' }
    await h.tick()
    assert.match(h.text(), /✓ 有效/)
    await act(async () => { oldVerification.resolve({ configured: true, valid: false }) })
    assert.match(h.text(), /✓ 有效/)
    assert.doesNotMatch(h.text(), /✗ 无效/)
  })

  it('keeps the newest verification within the same login generation', async t => {
    const h = await card(t)
    const oldVerification = deferred<{ configured: boolean; valid: boolean }>()
    h.verifications.push(oldVerification.promise)
    await h.toggle()
    await h.toggle()
    await h.toggle()
    assert.match(h.text(), /✗ 无效/)
    await act(async () => { oldVerification.resolve({ configured: true, valid: true }) })
    assert.match(h.text(), /✗ 无效/)
    assert.doesNotMatch(h.text(), /✓ 有效/)
  })

  it('ignores an earlier generation before the new login has requested verification', async t => {
    const h = await card(t)
    const oldVerification = deferred<{ configured: boolean; valid: boolean }>()
    h.verifications.push(oldVerification.promise)
    await h.toggle()
    await h.click('自动获取 Cookie')
    assert.equal(h.calls.filter(url => url.endsWith('/verify')).length, 1)
    await act(async () => { oldVerification.resolve({ configured: true, valid: false }) })
    assert.doesNotMatch(h.text(), /✗ 无效/)
    assert.match(h.text(), /正在登录/)
  })

  it('keeps the new manual Cookie verification when an older result arrives late', async t => {
    const h = await card(t)
    const oldVerification = deferred<{ configured: boolean; valid: boolean }>()
    h.verifications.push(oldVerification.promise)
    await h.toggle()
    await h.draft('userid=manual')
    h.host.save = async () => { h.host.valid = true }
    await h.click('保存')
    assert.match(h.text(), /✓ 有效/)
    await act(async () => { oldVerification.resolve({ configured: true, valid: false }) })
    assert.match(h.text(), /✓ 有效/)
    assert.doesNotMatch(h.text(), /✗ 无效/)
  })
})


describe('portfolio selection in settings', () => {
  for (const portfolios of [['sole'], ['first', 'second']]) {
    it(`only auto-selects a sole portfolio (${portfolios.length} available)`, async t => {
      const h = await card(t, { savedFundKey: null, portfolios })
      await h.toggle()
      assert.deepEqual(h.fundWrites, portfolios.length === 1 ? ['sole'] : [])
      assert.equal(h.stored.get('stock-pnl-fund-key'), portfolios.length === 1 ? 'sole' : undefined)
      if (portfolios.length > 1) {
        await h.select('second')
        assert.deepEqual(h.fundWrites, ['second'])
        assert.equal(h.stored.get('stock-pnl-fund-key'), 'second')
        await h.toggle(); await h.toggle()
        assert.deepEqual(h.fundWrites, ['second'])
      }
    })
  }
  it('preserves an existing choice when multiple portfolios are listed', async t => {
    const h = await card(t, { savedFundKey: 'second', portfolios: ['first', 'second'] })
    await h.toggle()
    assert.deepEqual(h.fundWrites, [])
    assert.equal(h.stored.get('stock-pnl-fund-key'), 'second')
  })
})

describe('previous successful card values during temporary failure', () => {
  it('preserves values and the original timestamp across repeated failures, then resumes fresh data', async t => {
    const h = await card(t, { showAmount: true, pct: 2.5, yk: 100 })
    const before = h.pnlParts(), updated = h.footer()
    h.host.snapshotError = '数据暂时无法获取，稍后自动重试'; h.host.snapshotTime = '2026-09-23T01:00:00Z'
    await h.poll(); await h.poll()
    assert.deepEqual(h.pnlParts(), before); assert.equal(h.footer(), updated); assert(!h.text().includes('403'))
    await h.collapse(); assert.deepEqual(h.pnlParts(), before); await h.expand()
    h.host.snapshotError = ''; h.host.indexUnavailable = true; await h.poll()
    assert.deepEqual(h.pnlParts(), before); assert.equal(h.footer(), updated)
    h.host.indexUnavailable = false; await h.poll()
    assert.notEqual(h.footer(), updated); assert(!h.text().includes('数据暂时无法获取'))
  })
  it('clears previous values when switching portfolios and uses a placeholder when no success exists', async t => {
    const h = await card(t, { pct: 2.5 })
    h.host.snapshotError = '数据暂时无法获取，稍后自动重试'
    await h.toggle(); await h.select('new-portfolio')
    assert.deepEqual(h.pnlParts(), ['--']); assert(!h.text().includes('+2.50%'))
    const empty = await card(t, { error: '数据暂时无法获取，稍后自动重试' })
    assert.deepEqual(empty.pnlParts(), ['--'])
  })
  it('shows temporary verification failure without labelling the Cookie invalid', async t => {
    const h = await card(t)
    h.verifications.push(Promise.resolve({ configured: true, valid: false, reason: 'blocked', error: '暂时无法验证登录状态，请稍后重试' }))
    await h.toggle()
    assert(h.text().includes('稍后重试')); assert(!h.text().includes('✗ 无效'))
  })
})


describe('immediate data update in settings', () => {
  it('queries immediately with saved settings and applies new values and time', async t => {
    const h = await card(t, { pct: 2.5, yk: 100, showAmount: true })
    await h.toggle()
    const before = h.calls.filter(url => url === '/api/stock-pnl').length
    const previousTime = h.footer()
    h.host.snapshotPct = 3.5; h.host.snapshotYk = 140
    h.host.snapshotTime = '2026-09-23T01:00:00Z'
    await h.click('立即更新数据')
    assert.equal(h.calls.filter(url => url === '/api/stock-pnl').length, before + 1)
    assert.deepEqual(h.pnlParts(), ['¥+140.00', '(+3.50%)'])
    assert.notEqual(h.footer(), previousTime)
    assert.equal(h.updateButton().props.disabled, false)
    assert.deepEqual(h.fundWrites, [])
  })
  it('disables while loading, coalesces repeated clicks, and resumes one poll timer', async t => {
    const h = await card(t, { pct: 2.5 })
    await h.toggle()
    const before = h.calls.filter(url => url === '/api/stock-pnl').length
    const previousTime = h.footer()
    const pending = deferred<unknown>(); h.snapshots.push(pending.promise)
    await h.click('立即更新数据')
    assert.equal(h.updateButton().props.disabled, true)
    assert.equal(h.updateButton().props['aria-busy'], true)
    assert.equal(h.updateButton().children.join(''), '更新中…')
    assert.equal(h.footer(), previousTime)
    await act(async () => { h.updateButton().props.onClick(); h.updateButton().props.onClick() })
    await h.poll()
    assert.equal(h.calls.filter(url => url === '/api/stock-pnl').length, before + 1)
    await act(async () => { pending.resolve({ pnl_pct: 3.5, pnl_yk: 140, sh_pct: 0, chart_data: [], updated_at: '2026-09-23T01:00:00Z', error: '', token_expired: false, poll_ms: 20000 }) })
    assert.equal(h.updateButton().props.disabled, false)
    assert.notEqual(h.footer(), previousTime)
    await h.poll()
    assert.equal(h.calls.filter(url => url === '/api/stock-pnl').length, before + 2)
  })
  it('keeps previous successful values and timestamp when a manual update fails', async t => {
    const h = await card(t, { pct: 2.5, yk: 100, showAmount: true })
    await h.toggle()
    const before = h.pnlParts(), previousTime = h.footer()
    h.host.snapshotTime = '2026-09-23T01:00:00Z'
    h.host.snapshotError = '数据暂时无法获取，稍后自动重试'
    await h.click('立即更新数据')
    assert.deepEqual(h.pnlParts(), before)
    assert.equal(h.footer(), previousTime)
    assert.equal(h.updateButton().props.disabled, false)
    h.host.snapshotOffline = true
    await h.click('立即更新数据')
    assert.deepEqual(h.pnlParts(), before)
    assert.equal(h.footer(), previousTime)
    assert.equal(h.updateButton().props.disabled, false)
  })
})


describe('shared login settings', () => {
  it('keeps the settings page usable without quote polling and ignores obsolete shared selections', async t => {
    const ui = await card(t, { settingsOnly: true, settingsRevision: 0 })
    assert(ui.text().includes('自动获取 Cookie'))
    assert(!ui.text().includes('收起今日盈亏'))
    assert.equal(ui.calls.filter(path=>path==='/api/stock-pnl').length,0)
    await ui.draft('unsaved-input')
    const late = deferred<{fund_key:string}>()
    ui.selections.push(late.promise)
    await ui.revision(1)
    ui.host.fund = 'new-fund'
    await ui.revision(2)
    assert.equal(ui.selection(),'new-fund')
    assert(ui.text().includes('unsaved-input'),'Remote selection does not overwrite the manual Cookie draft')
    late.resolve({fund_key:'obsolete-fund'})
    await act(async()=>{})
    assert.equal(ui.selection(),'new-fund','A late response cannot overwrite the new selection')
    await ui.click('保存')
    await ui.poll()
    assert.equal(ui.calls.filter(path=>path==='/api/stock-pnl').length,0,'Login saves never start card polling in settings-only mode')
    assert(ui.text().includes('选择组合'))
  })
})
