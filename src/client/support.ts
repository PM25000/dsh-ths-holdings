export const repository = 'https://github.com/PM25000/dsh-ths-holdings'
const key = 'dsh-ths-holdings:star-invite'
const week = 7 * 86_400_000

type Store = Pick<Storage, 'getItem' | 'setItem'>

/** Count distinct Beijing days with fresh P&L. Never store the book, account or values. */
export function recordUse(store: Store, day: string, now: number, canShow: boolean): boolean {
  try {
    const raw = store.getItem(key)
    if (raw === 'done') return false
    const usage = raw ? JSON.parse(raw) : { first: now, last: '', days: 0 }
    if (!Number.isSafeInteger(usage.first) || usage.first <= 0 || typeof usage.last !== 'string'
      || !Number.isInteger(usage.days) || usage.days < 0 || usage.days > 3) return false
    if (day > usage.last && usage.days < 3) {
      usage.last = day
      usage.days++
      store.setItem(key, JSON.stringify(usage))
    }
    if (!canShow || usage.days < 3 || now - usage.first < week) return false
    // Claim before rendering so reloads, unmounts and later polls cannot prompt again.
    store.setItem(key, 'done')
    return true
  } catch { return false }
}

export function skipInvite(store: Store) {
  try { store.setItem(key, 'done') } catch { /* Optional local preference. */ }
}
