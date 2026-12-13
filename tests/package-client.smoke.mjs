/** Load the shipped browser bundle with the same React and JSX runtime as its host. */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { JSDOM } from 'jsdom'
import * as React from 'react'
import * as jsx from 'react/jsx-runtime'

const { window } = new JSDOM('<div id="root"></div>', { url: 'https://fixture.test/' })
Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')
const modules = new Map([['react', React], ['react/jsx-runtime', jsx]])
let client, events
window.__ModuleLoader__ = {
  load({ id, factory }) {
    assert.equal(id, 'dsh-ths-holdings')
    client = factory(name => {
      assert(modules.has(name), 'Unexpected host import: ' + name)
      return modules.get(name)
    })
  },
}
const bundle = await readFile(new URL(import.meta.resolve('dsh-ths-holdings/client')), 'utf8')
runInNewContext(bundle, {
  window, document, localStorage: window.localStorage, AbortController, setTimeout, clearTimeout,
  ResizeObserver: class { observe() {} disconnect() {} },
  EventSource: class { constructor() { events = this } close() {} },
  fetch: async url => Response.json(url === '/api/stock-pnl/selection'
    ? { source: 'cookie', fund_key: 'fixture' }
    : { pnl_pct: 2.5, pnl_yk: 100, sh_pct: 1, chart_data: [], updated_at: new Date().toISOString() }),
})
const state = { status: 'ready', value: { pollMs: 60000, showCard: true } }
const slots = new Map()
const cleanups = []
client.apply({
  effect(run) { cleanups.push(run()) },
  configForms: { get: () => ({ subscribe: () => () => {}, getSnapshot: () => state }) },
  locale: { register: () => () => {}, bind: () => key => key },
  slots: {
    inject: (_, run) => run(),
    register: (slot, component) => slots.set(slot.name, { slot, component }),
  },
})
assert(slots.has('settings.section'))
const { slot, component } = slots.get('shell.overlay')
const container = document.getElementById('root')
const root = createRoot(container)
try {
  await React.act(async () => root.render(React.createElement(component, slot.inject())))
  const toggle = card => events.onmessage({ data: JSON.stringify({ card, skill: true, revision: 1 }) })
  await React.act(async () => toggle(true))
  assert.match(container.textContent, /今日盈亏/)
  assert.match(container.textContent, /2\.50%/)
  assert.match(container.textContent, /上证指数/)
  await React.act(async () => toggle(false))
  assert.equal(container.textContent, '')
  console.log('Packed card rendered and unmounted on React ' + React.version)
} finally {
  await React.act(async () => root.unmount())
  for (const dispose of cleanups.reverse()) dispose()
  window.close()
}
