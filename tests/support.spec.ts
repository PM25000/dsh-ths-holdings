import assert from 'node:assert/strict'
import { it } from 'node:test'
import { recordUse, skipInvite } from '../src/client/support.ts'

it('suppresses invitations after a voluntary visit or if local storage fails', () => {
  let value: string | null = null
  const store = { getItem: () => value, setItem: (_: string, next: string) => { value = next } }
  const now = Date.parse('2026-12-01')
  skipInvite(store)
  for (const day of ['01', '04', '09']) {
    const date = '2026-12-' + day
    assert.equal(recordUse(store, date, Date.parse(date), true), false)
  }
  value = 'corrupted'
  assert.equal(recordUse(store, '2026-12-10', now, true), false)
  value = JSON.stringify({ first: now, last: '2026-12-03', days: 3 })
  store.setItem = () => { throw new Error('quota') }
  assert.equal(recordUse(store, '2026-12-10', Date.parse('2026-12-10'), true), false)
  assert.doesNotThrow(() => skipInvite(store))
})
