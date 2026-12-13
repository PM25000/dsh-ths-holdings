import { useEffect, useRef, useState } from 'react'
import { DEFAULT_POLL_MS } from '../preferences.ts'
import type { Stats } from '../types.ts'

type Reading = Stats & { source?: 'mcp'; quote_date?: string; scope?: string; poll_ms: number }
type Snapshot = Reading & {
  day: string
  pnlStale: boolean
  indexStale: boolean
  indexTime: string
}

const key = 'stock-pnl-last-snapshot'
const dayFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' })
const today = () => dayFormat.format(new Date())

function clearCache() {
  try { localStorage.removeItem(key) } catch { /* Storage is optional. */ }
}

function restore(scope: string): Snapshot | null {
  if (!scope) return null
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? 'null') as Snapshot | null
    if (!value || value.scope !== scope || value.day !== today()
      || !Number.isFinite(value.pnl_pct) || !Number.isFinite(value.pnl_yk) || !Number.isFinite(value.sh_pct)
      || !Number.isFinite(Date.parse(value.updated_at)) || value.pnl_unavailable
      || (!value.index_unavailable && !Number.isFinite(Date.parse(value.indexTime)))
      || !Array.isArray(value.chart_data) || !value.chart_data.every(p => Number.isFinite(p?.t) && Number.isFinite(p?.v))) return null
    return { ...value, pnlStale: true, indexStale: !value.index_unavailable }
  } catch { return null }
}

function persist(value: Snapshot) {
  if (!value.scope || value.pnl_unavailable) return clearCache()
  try {
    localStorage.setItem(key, JSON.stringify({ ...value, error: '', token_expired: false }))
  } catch { clearCache() }
}

/** Merge independently. An explicit success can accompany an error on the other quote. */
export function mergeReading(last: Snapshot | null, next: Reading): Snapshot {
  const day = today()
  const previous = last?.day === day && last.scope === next.scope && last.source === next.source ? last : null
  const missingPnl = (next.pnl_unavailable ?? !!next.error) || !Number.isFinite(next.pnl_pct) || !Number.isFinite(next.pnl_yk)
  const missingIndex = (next.index_unavailable ?? !!next.error) || !Number.isFinite(next.sh_pct)
  const pnl = missingPnl && previous && !previous.pnl_unavailable ? previous : null
  const index = missingIndex && previous && !previous.index_unavailable ? previous : null
  return {
    ...next, day,
    pnlStale: !!pnl, indexStale: !!index,
    pnl_unavailable: missingPnl && !pnl, index_unavailable: missingIndex && !index,
    pnl_pct: pnl?.pnl_pct ?? (missingPnl ? 0 : next.pnl_pct),
    pnl_yk: pnl?.pnl_yk ?? (missingPnl ? 0 : next.pnl_yk),
    chart_data: pnl?.chart_data ?? (missingPnl ? [] : next.chart_data),
    updated_at: pnl?.updated_at ?? (missingPnl ? '' : next.updated_at),
    quote_date: pnl?.quote_date ?? next.quote_date,
    sh_pct: index?.sh_pct ?? (missingIndex ? 0 : next.sh_pct),
    indexTime: index?.indexTime ?? (missingIndex ? '' : next.updated_at),
  }
}

export function useCardPolling(revision: number, pollMs: number | undefined, settingsOnly: boolean, scope: string) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const [offline, setOffline] = useState(false)
  const [updating, setUpdating] = useState(false)
  const updateData = useRef<(() => Promise<void>) | null>(null)
  const generation = useRef(revision)
  const shown = useRef<Snapshot | null>(null)

  // The host must confirm the account and book before a warm start.
  useEffect(() => {
    if (settingsOnly || revision || shown.current || !scope) return
    const cached = restore(scope)
    if (cached) setSnapshot(shown.current = cached)
    else clearCache()
  }, [scope, revision, settingsOnly])

  useEffect(() => {
    if (generation.current !== revision) {
      generation.current = revision
      setSnapshot(shown.current = null)
      setOffline(false)
      clearCache()
    }
    if (settingsOnly) return
    const controller = new AbortController()
    const { signal } = controller
    let timer: ReturnType<typeof setTimeout> | undefined
    let busy = false
    const tick = async () => {
      if (signal.aborted || busy) return
      busy = true
      clearTimeout(timer)
      setUpdating(true)
      let interval = pollMs ?? DEFAULT_POLL_MS
      try {
        const response = await fetch('/api/stock-pnl', { cache: 'no-store', signal })
        if (!response.ok) throw new Error('Request failed')
        const next = await response.json() as Reading
        if (signal.aborted) return
        if (!pollMs && Number.isFinite(next.poll_ms) && next.poll_ms > 0) interval = next.poll_ms
        setOffline(false)
        const accepted = mergeReading(shown.current, next)
        setSnapshot(shown.current = accepted)
        persist(accepted)
      } catch {
        if (signal.aborted) return
        setOffline(true)
        const previous = shown.current
        if (previous && previous.day === today() && (!previous.pnl_unavailable || !previous.index_unavailable)) {
          setSnapshot(shown.current = { ...previous, pnlStale: !previous.pnl_unavailable,
            indexStale: !previous.index_unavailable, error: '暂时无法更新' })
        } else {
          setSnapshot(shown.current = null)
        }
      } finally {
        busy = false
        if (!signal.aborted) {
          setUpdating(false)
          timer = setTimeout(() => { void tick() }, interval)
        }
      }
    }
    updateData.current = tick
    void tick()
    return () => {
      controller.abort()
      updateData.current = null
      clearTimeout(timer)
    }
  }, [revision, pollMs, settingsOnly])

  useEffect(() => {
    if (!snapshot || settingsOnly) return
    const dayMs = 86_400_000
    const expiry = setTimeout(() => {
      if (snapshot.day !== today()) {
        setSnapshot(shown.current = null)
        clearCache()
        void updateData.current?.()
      }
    }, dayMs - (Date.now() + 8 * 3_600_000) % dayMs)
    return () => clearTimeout(expiry)
  }, [snapshot?.day, settingsOnly])
  return { snapshot: generation.current === revision ? snapshot : null, updating, updateData, offline }
}
