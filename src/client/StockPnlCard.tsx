/**
 * The floating P&L card: collapsible, right-edge, click-through unless hovered,
 * and draggable vertically along the right edge. It polls the same-origin
 * `/api/stock-pnl` route and renders today's position P&L, the Shanghai
 * Composite Index, and a mini intraday chart with the A-share red-up/green-down
 * convention. A settings button opens a small form that saves the
 * STOCK_PNL_COOKIE and STOCK_PNL_FUND_KEY through the host credential seam.
 * Live data is component-local.
 */
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import clsx from 'clsx'
import css from './stock-pnl.module.css'
import type { AcquireStatusView as AcquireStatus, ConnectionView, VerifyView } from '../types.ts'
import { DEFAULT_POLL_MS } from '../preferences.ts'

/** The `/api/stock-pnl` payload subset the card renders. */
interface Snapshot {
  source?: 'mcp'
  quote_date?: string
  pnl_pct: number
  pnl_yk: number
  sh_pct: number
  chart_data: readonly { t: number; v: number }[]
  updated_at: string
  error: string
  token_expired: boolean
  /** P&L acquisition failed; the values are placeholders, not a real zero. */
  pnl_unavailable?: boolean
  /** Index acquisition failed; the value is a placeholder, not a real zero. */
  index_unavailable?: boolean
  /** Local presentation only: previous successful values retain their original timestamp. */
  stale?: boolean
  /** The intraday chart is being re-read after a source switch. */
  chartLoading?: boolean
  poll_ms: number
}

interface McpLoginView {
  state: 'idle' | 'authorizing' | 'connected' | 'failed'
  url?: string
  error?: string
}

/** Business face injected at registration: the two credential-writing verbs. */
export interface StockPnlInjected {
  /** Accepted Host preference, supplied by the shared settings form. */
  pollMs?: number
  /** Settings page reuses the card login panel without starting quote polling. */
  settingsOnly?: boolean
  /** Shared Host changes invalidate local selection and data. */
  settingsRevision?: number
  /** Persist the Cookie value through the host credential seam. */
  onSaveCookie: (value: string) => Promise<void>
  /** Persist the fund key through the host credential seam. */
  onSaveFundKey: (value: string) => Promise<void>
}

/** One portfolio item from `/api/stock-pnl/portfolios`. */
interface PortfolioInfo {
  readonly fund_key: string
  readonly manualname: string
  readonly brokername: string
}

/** Signed-percent display, A-share convention (red = profit, green = loss). */
function signed(n: number): string {
  if (n > 0) return `+${n.toFixed(2)}%`
  if (n < 0) return `${n.toFixed(2)}%`
  return '0.00%'
}

/** The row value class for the red-up/green-down convention. */
function colorClass(n: number): string {
  if (n > 0) return 'up'
  if (n < 0) return 'down'
  return ''
}

/** Keep each numeric value together, with a deliberate wrap between amount and percentage. */
function PnlValue({ pct, yk, showAmount, blank }: { pct: number; yk: number; showAmount: boolean; blank: boolean }): ReactNode {
  const percent = pct > 0 ? `+${pct.toFixed(2)}%` : pct < 0 ? `${pct.toFixed(2)}%` : '0.00%'
  // Only a card with nothing at all to show blanks out; a refresh in flight
  // keeps displaying the previous values.
  if (blank) return <span className={css.pnlPart}>--</span>
  if (!showAmount) return <span className={css.pnlPart}>{percent}</span>
  const amount = yk > 0 ? `¥+${yk.toFixed(2)}` : yk < 0 ? `¥${yk.toFixed(2)}` : '¥0.00'
  return <>
    <span className={css.pnlPart}>{amount}</span>{' '}
    <span className={clsx(css.pnlPart, css.pnlPercent)}>({percent})</span>
  </>
}

/** Render the ISO `updated_at` as local HH:MM:SS (the raw ISO reads as a changing technical value). */
function formatTime(iso: string): string {
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleTimeString([], { hour12: false })
}

/** One mini chart polyline from the normalized percent series. */
function MiniChart({ data, last }: { data: readonly { t: number; v: number }[]; last: number }): ReactNode {
  if (data.length < 2) return null
  const values = data.map(point => point.v)
  const min = Math.min(...values)
  const max = Math.max(...values)
  const range = max - min || 1
  const W = 220
  const H = 48
  const stroke = last >= 0 ? '#ef4444' : '#22c55e'
  const points = data.map((point, index) => {
    const x = (W * index) / (data.length - 1)
    const y = H - ((point.v - min) / range) * H
    return `${x.toFixed(1)},${y.toFixed(1)}`
  }).join(' ')
  const zeroY = H - ((0 - min) / range) * H
  return (
    <svg className={css.chart} width={W} height={H} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none">
      {zeroY >= 0 && zeroY <= H && (
        <line x1={0} y1={zeroY} x2={W} y2={zeroY} stroke="rgba(255,255,255,0.25)" strokeWidth={1} strokeDasharray="3 3" />
      )}
      <polyline points={points} fill="none" stroke={stroke} strokeWidth={1.5} strokeLinejoin="round" />
    </svg>
  )
}

/**
 * Where the last accepted snapshot is cached between page loads.
 *
 * Without this the card has nothing to show for the first poll after a reload:
 * it renders "--" and "等待数据…" even though the previous values were known,
 * and a refresh that takes a few seconds looks like lost data.
 */
const SNAPSHOT_CACHE_KEY = 'stock-pnl-last-snapshot'

/**
 * The cached snapshot, or `null` when absent or unreadable.
 *
 * Only the display fields are kept; the cache is a rendering hint, never a
 * substitute for a live read, so a malformed entry is dropped rather than
 * trusted.
 */
function readCachedSnapshot(): Snapshot | null {
  try {
    const raw = localStorage.getItem(SNAPSHOT_CACHE_KEY)
    if (!raw) return null
    const parsed: unknown = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const candidate = parsed as Snapshot
    if (typeof candidate.pnl_pct !== 'number' || typeof candidate.pnl_yk !== 'number') return null
    if (typeof candidate.sh_pct !== 'number' || typeof candidate.updated_at !== 'string') return null
    if (!Array.isArray(candidate.chart_data)) return null
    return candidate
  } catch {
    return null
  }
}

/** Persist the display fields of an accepted snapshot; failures are ignored. */
function writeCachedSnapshot(snapshot: Snapshot): void {
  try {
    localStorage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify({
      pnl_pct: snapshot.pnl_pct,
      pnl_yk: snapshot.pnl_yk,
      sh_pct: snapshot.sh_pct,
      chart_data: snapshot.chart_data,
      updated_at: snapshot.updated_at,
      error: '',
      token_expired: false,
      source: snapshot.source,
      ...(snapshot.pnl_unavailable ? { pnl_unavailable: true } : {}),
      ...(snapshot.index_unavailable ? { index_unavailable: true } : {}),
    }))
  } catch {
    // A full or unavailable store only costs the warm start.
  }
}

/** Forget the cache when the account or portfolio changes. */
function clearCachedSnapshot(): void {
  try { localStorage.removeItem(SNAPSHOT_CACHE_KEY) } catch { /* nothing to do */ }
}

/** Where the user last dragged the card, in viewport pixels. */
const TOP_STORAGE_KEY = 'stock-pnl-top'

/**
 * The saved top, or `null` when the card has never been dragged.
 *
 * Restoring this is what keeps the card where the user put it: without it every
 * load fell back to the CSS bottom anchor, which sits slightly higher than a
 * card dragged fully down, so a restart nudged it up each time.
 */
function readSavedTop(): number | null {
  try {
    const raw = localStorage.getItem(TOP_STORAGE_KEY)
    if (raw === null) return null
    const value = Number(raw)
    return Number.isFinite(value) && value >= 0 ? value : null
  } catch {
    return null
  }
}

/** Remember the chosen top; failures only cost the restored position. */
function writeSavedTop(value: number | null): void {
  try {
    if (value === null) localStorage.removeItem(TOP_STORAGE_KEY)
    else localStorage.setItem(TOP_STORAGE_KEY, String(Math.round(value)))
  } catch {
    // Nothing to do: the card simply returns to the default anchor next time.
  }
}

/** The floating card, exported for the `shell.overlay` registration. */
export function StockPnlCard({ onSaveCookie, onSaveFundKey, pollMs, settingsOnly = false, settingsRevision }: StockPnlInjected): ReactNode {
  // Seed from the last accepted snapshot so a reload shows the previous values
// while the first poll runs, instead of "--" and "等待数据…". The entry is
// marked stale so the footer still reports when it was actually captured.
  const [snapshot, setSnapshot] = useState<Snapshot | null>(() => {
    const cached = readCachedSnapshot()
    return cached === null ? null : { ...cached, stale: true }
  })
  const [collapsed, setCollapsed] = useState(false)
  const [editing, setEditing] = useState(settingsOnly)
  const cookieId = useId()
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const [refreshKey, setRefreshKey] = useState(0)
  const refreshGeneration = useRef(refreshKey)
  /**
   * The last snapshot with a real P&L reading, used as the fallback whenever a
   * later poll cannot produce one.
   *
   * A ref rather than an effect-local variable: the poll effect restarts when
   * its dependencies change, and a local copy was reset to the cache each time
   * while the component kept rendering the values it already had. Keeping one
   * source of truth here is what lets the fallback and the rendered values
   * agree.
   */
  const lastGood = useRef<Snapshot | null>(readCachedSnapshot())
  /**
   * Set when the host is switching data source, cleared by the poll effect.
   *
   * A one-shot flag rather than an increment count: both this effect and the
   * selection effect bump `refreshKey`, so a count cannot say which caller
   * caused a given change. A flag is unambiguous — either a source switch asked
   * for the reset, or an account change did.
   */
  const pendingSourceSwitch = useRef(false)
  const [updating, setUpdating] = useState(false)
  const updateData = useRef<(() => Promise<void>) | null>(null)
  // Portfolio list and the currently selected fund_key.
  const [portfolios, setPortfolios] = useState<readonly PortfolioInfo[]>([])
  const [portfoliosLoading, setPortfoliosLoading] = useState(false)
  const [portfoliosError, setPortfoliosError] = useState<string | null>(null)
  const [portfolioFundKey, setPortfolioFundKey] = useState(() => localStorage.getItem('stock-pnl-fund-key') ?? '')
  const [portfolioRefreshKey, setPortfolioRefreshKey] = useState(0)
  // Auto-acquire lifecycle: idle/acquiring/saved/failed plus a request guard.
  const [acq, setAcq] = useState<AcquireStatus | null>(null)
  const completedAcquire = useRef(false)
  const acquireGeneration = useRef(0)
  const [acqBusy, setAcqBusy] = useState(false)
  const [connection, setConnection] = useState<ConnectionView | null>(null)
  const [verify, setVerify] = useState<VerifyView | null>(null)
  const [mcpLogin, setMcpLogin] = useState<McpLoginView>({ state: 'idle' })
  const [mcpBusy, setMcpBusy] = useState(false)
  const activeSource = connection?.source ?? verify?.source ?? (snapshot || verify ? snapshot?.source ?? 'cookie' : undefined)
  const mcpActive = activeSource === 'mcp'
  const mcpSaved = connection?.mcp_saved ?? verify?.mcp_saved ?? mcpActive
  const activeVerification = verify && (verify.source ?? 'cookie') === activeSource ? verify : null
  const verificationDeferred = activeVerification?.reason === 'blocked' || activeVerification?.reason === 'http'
    || activeVerification?.reason === 'VERIFY_UNAVAILABLE'
    || (mcpActive && activeVerification !== null && !activeVerification.valid && activeVerification.reason !== 'AUTH_REQUIRED')
  const verifyRequest = useRef(0)
  const mounted = useRef(false)
  /**
   * The host re-mints the ledger token whenever the gateway refuses the stored
   * one. While that is in progress the snapshot reports a pending state rather
   * than an error, so the card shows a neutral status instead of a failure.
   */
  const refreshing = activeVerification?.reason === 'blocked'
  // Show the yuan amount (yk) instead of percentage when toggled.
  const [showAmount, setShowAmount] = useState(() => localStorage.getItem('stock-pnl-show-amount') === 'true')
  // Vertical position of the card's top edge, in viewport pixels; `null` keeps
  // the CSS default (bottom-anchored). Dragging sticks the card to the right edge.
  // The chosen position is remembered so a restart does not silently move the
  // card back to the default anchor.
  const [top, setTop] = useState<number | null>(readSavedTop)
  const cardRef = useRef<HTMLElement | null>(null)
  const dragRef = useRef<{ startY: number; startTop: number; moved: boolean } | null>(null)
  const suppressClick = useRef(false)
  /**
   * The top the user actually chose, before any viewport clamping.
   *
   * A taller card (settings open) has to be pushed up to stay on screen, but
   * that push must not become the new resting place: when the card shrinks
   * again it returns here, so opening and closing the panel leaves it where it
   * was. `null` means the card is bottom-anchored and has no preference yet.
   */
  const preferredTop = useRef<number | null>(readSavedTop())

  /** Begin a vertical drag from a handle; records the card's current top. */
  const startDrag = (event: React.PointerEvent<HTMLElement>): void => {
    if (event.button !== 0 || cardRef.current === null) return
    dragRef.current = { startY: event.clientY, startTop: cardRef.current.getBoundingClientRect().top, moved: false }
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  /** Move the card along the right edge, clamped to the viewport. */
  const moveDrag = (event: React.PointerEvent<HTMLElement>): void => {
    const drag = dragRef.current
    if (drag === null) return
    const dy = event.clientY - drag.startY
    if (Math.abs(dy) > 4) drag.moved = true
    if (!drag.moved) return
    const height = cardRef.current?.offsetHeight ?? 40
    const next = Math.min(Math.max(drag.startTop + dy, 0), Math.max(0, window.innerHeight - height))
    preferredTop.current = next
    setTop(next)
    // Persist the chosen position, not the clamped one: the clamp is a
    // viewport adjustment and would otherwise become the new resting place.
    writeSavedTop(drag.startTop + dy)
  }

  /** End the drag; a real drag suppresses the click the same gesture would fire. */
  const endDrag = (): void => {
    const drag = dragRef.current
    if (drag === null) return
    suppressClick.current = drag.moved
    dragRef.current = null
  }

  /** The inline style that pins the card to a dragged `top`; `undefined` uses the CSS default. */
  const cardStyle = top === null ? undefined : { top: `${top}px`, bottom: 'auto' }
  /**
   * Whether each quote has a real reading, decided only by the data on screen.
   *
   * Deliberately independent of the request that produced it: a poll that is
   * mid-refresh, refused, or still in flight says nothing about whether the
   * numbers already rendered are real. Deriving availability from `error` or
   * `stale` coupled the display to fetch status, so the moment a refresh
   * started the card blanked even though it was holding good values.
   *
   * A missing flag means available, which is what a healthy response carries.
   */
  const pnlUnavailable = snapshot === null || snapshot.pnl_unavailable === true
  const indexUnavailable = snapshot === null || snapshot.index_unavailable === true
  /** No values at all to render: the chart and the pills fall back to placeholders. */
  const unavailable = snapshot === null

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false; ++verifyRequest.current }
  }, [])

  // A pinned card can grow after expanding or after opening its settings.
  //
  // The clamp is a *viewport* adjustment, not a move: when the card grows it is
  // pushed up to stay on screen, and when it shrinks back it returns to the top
  // the user chose. Holding the chosen top separately is what makes opening and
  // closing the settings panel leave the card where it was.
  useEffect(() => {
    if (top === null || settingsOnly || cardRef.current === null) return
    const card = cardRef.current
    const clamp = (): void => {
      const preferred = preferredTop.current
      if (preferred === null) return
      const limit = Math.max(0, window.innerHeight - card.offsetHeight)
      setTop(Math.max(0, Math.min(preferred, limit)))
    }
    clamp()
    const observer = new ResizeObserver(clamp)
    observer.observe(card)
    window.addEventListener('resize', clamp)
    return () => { observer.disconnect(); window.removeEventListener('resize', clamp) }
  }, [top, collapsed, settingsOnly])

  // The panel changes height in the same commit as `editing`. A layout effect
  // re-measures after the DOM has the new tree, so the restore sees the smaller
  // height; a plain effect would still measure the taller panel and latch the
  // clamp one step too high.
  useLayoutEffect(() => {
    if (top === null || settingsOnly || cardRef.current === null) return
    const preferred = preferredTop.current
    if (preferred === null) return
    const limit = Math.max(0, window.innerHeight - cardRef.current.offsetHeight)
    setTop(Math.max(0, Math.min(preferred, limit)))
  }, [editing, settingsOnly, top === null])

  useEffect(() => {
    if (settingsOnly) return
    let disposed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let running = false
    // A new refresh generation follows an account or portfolio change: never
    // reuse the old account's values. Switching *source* is different — the
    // portfolio is unchanged, so the P&L and the quote still describe the same
    // money and are worth keeping on screen while the new source answers. Only
    // the intraday chart is source-specific (the official MCP has none), so a
    // pending flag covers it instead of blanking everything.
    //
    // The distinction is a one-shot flag rather than a count of increments:
    // two independent callers bump `refreshKey` (this effect and the selection
    // effect), so matching a delta was ambiguous and a coincidental match made
    // a real portfolio change reuse the previous account's numbers.
    if (refreshGeneration.current !== refreshKey) {
      refreshGeneration.current = refreshKey
      const sourceSwitch = pendingSourceSwitch.current
      pendingSourceSwitch.current = false
      if (!sourceSwitch) {
        lastGood.current = null
        setSnapshot(null)
        // The cached values belong to the previous account or portfolio, so they
        // must not be shown as if they were the new selection's.
        clearCachedSnapshot()
      } else if (lastGood.current !== null) {
        setSnapshot({ ...lastGood.current, stale: true, chartLoading: true })
      }
    }
    /**
     * The poll currently in flight, or `undefined` when idle.
     *
     * Assigned by `startTick` and cleared in its `finally`, so a manual update
     * can wait for the poll that is actually running rather than a stale one.
     */
    let inFlight: Promise<void> | undefined
    /** Whether a manual click is already waiting to run its trailing request. */
    let manualQueued = false
    /** Begin a poll unless one is already running; returns the active promise. */
    const startTick = (): Promise<void> => {
      // A poll that ends without scheduling the next one stops the card for
      // good: the timer chain is the only thing that restarts it. Re-arming
      // here as well means the schedule survives any path that forgets, and the
      // guard keeps it from running twice.
      if (disposed || running) return inFlight ?? Promise.resolve()
      running = true
      const done = performTick().finally(() => {
        running = false
        inFlight = undefined
        // `performTick` normally arms the next tick; this covers the paths that
        // cannot (a disposal mid-flight leaves the work to the new effect).
        if (!disposed && timer === undefined) timer = setTimeout(() => { void startTick() }, pollMs ?? DEFAULT_POLL_MS)
      })
      inFlight = done
      return done
    }
    const performTick = async (): Promise<void> => {
      if (timer !== undefined) clearTimeout(timer)
      setUpdating(true)
      let interval = pollMs ?? DEFAULT_POLL_MS
      try {
        const response = await fetch('/api/stock-pnl', { cache: 'no-store' })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const next = (await response.json()) as Snapshot
        if (disposed) return
        interval = pollMs ?? (Number.isFinite(next.poll_ms) && next.poll_ms > 0 ? next.poll_ms : DEFAULT_POLL_MS)
        if (next.source === 'mcp') {
          lastGood.current = null
          setSnapshot(next)
        } else if (next.error === '') {
          // The quote can fail on its own (its request is separate from the
          // P&L one). Keep the fresh P&L but carry the *previous index value*
          // forward, so a partial snapshot is neither discarded nor presented
          // as fully fresh.
          //
          // The carried snapshot must drop `index_unavailable` unless there was
          // genuinely no earlier index to reuse. Copying the flag wholesale made
          // it sticky: once a failure landed while `lastGood` was still null,
          // every later snapshot inherited `true` and the quote stayed "--"
          // forever even after it started working again.
          const previous = lastGood.current
          // Carry the previous quote and timestamp forward only when there is a
          // usable quote to carry and the fresh response genuinely lacks one.
          // The carried fields are listed explicitly rather than spreading
          // `previous` wholesale: that spread also kept its `updated_at`, which
          // made a recovering poll look older than it was.
          const carryIndex = next.index_unavailable && previous !== null
          const withIndex: Snapshot = carryIndex
            ? {
                ...next,
                sh_pct: previous!.sh_pct,
                updated_at: previous!.updated_at,
                stale: true,
                // The quote shown is the carried one, so it is available: the
                // flag describes `next`, which had none. Keeping it set here
                // made the card display "--" beside a perfectly good carried
                // value, and storing that snapshot then poisoned the fallback
                // for every later poll.
                index_unavailable: previous!.index_unavailable,
              }
            : next
          // Only a real P&L reading becomes the fallback. The branch above is
          // taken when the response carries no error, which also covers a body
          // whose P&L was missing or malformed; storing that would make every
          // later fallback show the placeholder zero as if it were today's
          // result.
          if (!withIndex.pnl_unavailable) lastGood.current = withIndex
          setSnapshot(withIndex)
          // Remember the accepted values so the next page load can show them
          // immediately instead of an empty card.
          writeCachedSnapshot(withIndex)
        } else {
          // The gateway answered, but with an error or a refusal. Offer the
          // status and keep whatever values are already on screen: the failure
          // says nothing about data that was fetched successfully earlier, so
          // it must not mark those values unavailable. Clearing them to zero is
          // the coupling that blanked the card whenever a refresh began.
          const shown = lastGood.current
          setSnapshot(previous => {
            const base = shown ?? (previous !== null && previous.error === '' ? previous : null)
            return base
              // A response arrives here even when it reports a problem, so the
              // chart placeholder is no longer waiting on the new source.
              ? { ...base, stale: true, chartLoading: false, error: next.error || '指数暂未更新，显示上次数据', token_expired: next.token_expired, poll_ms: next.poll_ms }
              // Nothing was ever fetched: report the status with no values, and
              // let the availability flags come from the response alone.
              : { ...next, pnl_pct: 0, pnl_yk: 0, sh_pct: 0, chart_data: [] }
          })
        }
      } catch {
        if (disposed) return
        // A dropped connection is a status, not a reason to distrust the values
        // already on screen; only a card with nothing shown stays empty.
        const shown = lastGood.current
        if (shown) setSnapshot({ ...shown, stale: true, error: '暂时无法更新，显示上次数据' })
      } finally {
        if (!disposed) {
          setUpdating(false)
          timer = setTimeout(() => { void startTick() }, interval)
        }
      }
    }
    // Manual updates run the same poll as the background timer, so they share
    // its snapshot bookkeeping and request guard.
    //
    // Two things must hold. A click during an in-flight poll has to produce a
    // *new* request rather than being dropped, and the wait has to observe the
    // poll that is actually running. Awaiting `startTick`'s own return value
    // satisfies both: by the time it resolves, the guard is released and the
    // call below issues a fresh request.
    const manualUpdate = async (): Promise<void> => {
      if (disposed) return
      // A click while a poll is running must still end in a fresh request, but
      // repeated clicks must not each queue one: a burst of queued polls is
      // exactly what the guard exists to prevent. Coalescing into a single
      // trailing request gives both — the click is honoured, and it is honoured
      // once.
      if (manualQueued) return
      manualQueued = true
      try {
        // Wait out whatever is running; a failed poll must not block the retry.
        while (inFlight) await inFlight.catch(() => {})
        if (disposed) return
        await startTick()
      } finally {
        manualQueued = false
      }
    }
    updateData.current = manualUpdate
    void startTick()
    return () => {
      disposed = true
      if (updateData.current === manualUpdate) updateData.current = null
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [refreshKey, pollMs, settingsOnly])

  /**
   * The portfolio the currently displayed values belong to.
   *
   * `settingsRevision` is the *whole component state's* version, and a token
   * refresh bumps it because the host stores the new credential through the
   * same path that announces any other change. Treating every bump as "the
   * account changed" therefore wiped the card — values, fallback and cache —
   * about every two snapshots, which is exactly the blank the user saw while a
   * refresh ran. Only a genuinely different portfolio should do that.
   */
  const shownFundKey = useRef<string | null>(null)

  useEffect(() => {
    if (settingsRevision === undefined) return
    let disposed = false
    const controller = new AbortController()
    void fetch('/api/stock-pnl/selection', { cache: 'no-store', signal: controller.signal }).then(async response => {
      if (!response.ok) return
      const selected = await response.json() as { fund_key: string } & Partial<ConnectionView>
      if (disposed) return
      if (selected.source) setConnection({ source: selected.source, mcp_saved: selected.mcp_saved === true })
      setPortfolioFundKey(selected.fund_key)
      if (selected.fund_key) localStorage.setItem('stock-pnl-fund-key', selected.fund_key)
      else localStorage.removeItem('stock-pnl-fund-key')
      setPortfolioRefreshKey(key => key + 1)
      // Re-poll only when the selection really moved to another portfolio.
      // Tracking the shown key here (rather than reacting to the revision)
      // keeps a credential refresh from being mistaken for a portfolio switch.
      if (shownFundKey.current !== null && shownFundKey.current !== selected.fund_key) {
        setRefreshKey(key => key + 1)
      }
      shownFundKey.current = selected.fund_key
    }).catch(() => {})
    return () => { disposed = true; controller.abort() }
  }, [settingsRevision])

  // Fetch the portfolio list when the settings panel opens or refresh is clicked.
  useEffect(() => {
    if (!editing) return
    void runVerify()
    let disposed = false
    const generation = acquireGeneration.current
    void fetch('/api/stock-pnl/acquire/status').then(async resp => {
      if (!resp.ok) return
      const status = (await resp.json()) as AcquireStatus
      // An opening-panel request must not overwrite a login started in the meantime.
      if (!disposed) setAcq(current => generation === acquireGeneration.current && current === acq ? status : current)
    }).catch(() => {})
    setPortfoliosLoading(true)
    setPortfoliosError(null)
    void (async () => {
      try {
        const resp = await fetch('/api/stock-pnl/portfolios')
        if (disposed) return
        if (!resp.ok) throw new Error('暂时无法读取账本列表，请重试')
        const list = (await resp.json()) as readonly PortfolioInfo[]
        if (disposed) return
        setPortfolios(list)
        if (settingsRevision !== undefined && list.length === 1) setPortfolioFundKey(current => current || list[0]!.fund_key)
        // Multiple portfolios require an explicit choice, including on the first panel open.
        if (settingsRevision === undefined && list.length === 1 && !localStorage.getItem('stock-pnl-fund-key')) {
          const first = list[0]!
          await onSaveFundKey(first.fund_key)
          setPortfolioFundKey(first.fund_key)
          localStorage.setItem('stock-pnl-fund-key', first.fund_key)
          setRefreshKey(k => k + 1)
        }
      } catch (error) {
        if (!disposed) setPortfoliosError(error instanceof Error ? error.message : '暂时无法读取账本列表，请重试')
      } finally {
        if (!disposed) setPortfoliosLoading(false)
      }
    })()
    return () => { disposed = true }
  }, [editing, portfolioRefreshKey])

  /** Check connectivity for the source selected by the host. */
  const runVerify = async (): Promise<void> => {
    if (!mounted.current) return
    const request = ++verifyRequest.current
    const generation = acquireGeneration.current
    try {
      const resp = await fetch('/api/stock-pnl/verify')
      if (!resp.ok) return
      const view = (await resp.json()) as VerifyView
      // Both the request order and Cookie lifecycle must still match after reading the body.
      if (!mounted.current || request !== verifyRequest.current || generation !== acquireGeneration.current) return
      setVerify(view)
      if (view.source) setConnection({ source: view.source, mcp_saved: view.mcp_saved ?? view.source === 'mcp' })
    } catch { /* keep the last accepted result until a current request succeeds */ }
  }

  function refreshConnection(source: ConnectionView['source']): void {
    ++verifyRequest.current
    setVerify(null)
    setConnection({ source, mcp_saved: true })
    setPortfolios([])
    setPortfoliosError(null)
    setPortfolioRefreshKey(key => key + 1)
    // The portfolio is unchanged, so the card keeps its values and only the
    // chart is re-read. The flag tells the poll effect this is a source switch
    // rather than an account change.
    pendingSourceSwitch.current = true
    setRefreshKey(key => key + 1)
  }

  async function changeMcpLogin(action: 'start' | 'cancel' | 'disconnect'): Promise<void> {
    if (mcpBusy) return
    setMcpBusy(true)
    try {
      const response = await fetch(`/api/stock-pnl/mcp/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
      if (!response.ok) throw new Error()
      const next = await response.json() as McpLoginView
      setMcpLogin(next)
      if (action === 'disconnect') refreshConnection('cookie')
      else if (next.state === 'connected') refreshConnection('mcp')
    } catch { setMcpLogin({ state: 'failed', error: '同花顺授权操作失败，请重试。' }) }
    finally { setMcpBusy(false) }
  }

  useEffect(() => {
    if (mcpLogin.state !== 'authorizing') return
    let disposed = false
    const poll = window.setInterval(() => {
      void fetch('/api/stock-pnl/mcp/status', { cache: 'no-store' }).then(async response => {
        if (!response.ok) return
        const next = await response.json() as McpLoginView
        if (disposed || next.state === 'authorizing') return
        setMcpLogin(next)
        if (next.state === 'connected') refreshConnection('mcp')
      }).catch(() => {})
    }, 1500)
    return () => { disposed = true; window.clearInterval(poll) }
  }, [mcpLogin.state])

  /** Ignore responses from requests preceding a new login, cancellation, or manual save. */
  const applyAcquireStatus = (st: AcquireStatus, generation: number): void => {
    if (generation === acquireGeneration.current) setAcq(st)
  }

  // Every accepted saved state completes the flow, including panel refresh and error recovery.
  // Keep side effects outside state updaters, which React may evaluate more than once.
  useEffect(() => {
    if (acq?.state !== 'saved' || completedAcquire.current) return
    completedAcquire.current = true
    // The Cookie changed — clear the stored fund_key so the next portfolio
    // load auto-selects the first account of the fresh session.
    setSaved(true)
    setDraft('')
    localStorage.removeItem('stock-pnl-fund-key')
    setPortfolioFundKey('')
    setPortfolioRefreshKey(k => k + 1)
    setRefreshKey(k => k + 1)
    void runVerify()
  }, [acq])

  /** Start the auto-acquire flow: the host opens a visible Edge window. */
  const startAcquire = async (): Promise<void> => {
    if (acqBusy || saving || pendingSave) return
    const generation = ++acquireGeneration.current
    completedAcquire.current = false
    setAcqBusy(true)
    setSaved(false)
    setSaveError(null)
    try {
      const resp = await fetch('/api/stock-pnl/acquire')
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
      applyAcquireStatus((await resp.json()) as AcquireStatus, generation)
    } catch (error) {
      applyAcquireStatus({ state: 'failed', error: error instanceof Error ? error.message : String(error) }, generation)
    } finally {
      if (generation === acquireGeneration.current) setAcqBusy(false)
    }
  }

  /** The "我已登录" button: run one immediate sign-in probe. */
  const continueAcquire = async (): Promise<void> => {
    const generation = acquireGeneration.current
    try {
      const resp = await fetch('/api/stock-pnl/acquire/check')
      if (!resp.ok) return
      applyAcquireStatus((await resp.json()) as AcquireStatus, generation)
    } catch { /* the poll loop surfaces the failure */ }
  }

  /** Abandon the auto-acquire flow and close the window. */
  const cancelAcquire = async (): Promise<void> => {
    const generation = ++acquireGeneration.current
    setAcqBusy(false)
    try {
      const resp = await fetch('/api/stock-pnl/acquire/cancel')
      if (!resp.ok) return
      applyAcquireStatus((await resp.json()) as AcquireStatus, generation)
    } catch {
      if (generation === acquireGeneration.current) setSaveError('未能确认登录窗口清理结果，请稍后重试')
    }
  }

// Keep pending saves and late profile cleanup visible after the login flow ends.
  const acquiring = acq?.state === 'acquiring'
  const pendingSave = acq?.pending_save === true
  const needsAcquirePoll = acquiring || pendingSave || acq?.cleanup_pending === true
  useEffect(() => {
    if (!needsAcquirePoll) return
    let disposed = false
    const timer = window.setInterval(() => {
      void (async () => {
        const generation = acquireGeneration.current
        try {
          const resp = await fetch('/api/stock-pnl/acquire/status')
          if (!resp.ok) return
          const status = (await resp.json()) as AcquireStatus
          if (!disposed) applyAcquireStatus(status, generation)
        } catch { /* transient; next tick */ }
      })()
    }, 1000)
    return () => {
      disposed = true
      window.clearInterval(timer)
    }
  }, [needsAcquirePoll])

  const pnl = snapshot?.pnl_pct ?? 0
  const yk = snapshot?.pnl_yk ?? 0
  const sh = snapshot?.sh_pct ?? 0
  const pnlSign = showAmount ? yk : pnl

  const save = async (): Promise<void> => {
    if (saving || acqBusy || acquiring || pendingSave) return
    const generation = ++acquireGeneration.current
    setSaving(true)
    setSaveError(null)
    setSaved(false)
    try {
      const cookieValue = draft.replace(/\s+/g, '')
      if (cookieValue.length > 0) await onSaveCookie(cookieValue)
      if (mcpActive) {
        setSaved(true)
        setDraft('')
        return
      }
      // Cookie changed — clear stored fund_key so the next portfolio load
      // auto-selects the first account of the fresh session.
      localStorage.removeItem('stock-pnl-fund-key')
      setPortfolioFundKey('')
      setPortfolioRefreshKey(k => k + 1)
      setSaved(true)
      setDraft('')
      setRefreshKey(key => key + 1)
      // Validate immediately so the panel shows "✓ 有效" / "✗ 无效" right away.
      await runVerify()
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error))
      try {
        const resp = await fetch('/api/stock-pnl/acquire/status')
        if (resp.ok) applyAcquireStatus((await resp.json()) as AcquireStatus, generation)
      } catch { /* preserve the save error until status can be refreshed */ }
    } finally {
      setSaving(false)
    }
  }

  const settingsPanel = (
    <div className={css.settings}>
      <div className={css.sourcePanel}>
        <div className={css.settingsHeader}>
          <span className={css.sourceTitle}>{mcpActive ? '当前数据源：官方 MCP' : activeSource === 'cookie' ? '当前数据源：Cookie' : '账本数据源'}</span>
          {activeVerification !== null && (
            <span
              className={clsx(css.badge, verificationDeferred || !activeVerification.configured ? css.badgeMuted : activeVerification.valid ? css.badgeOk : css.badgeBad)}
              role="status"
              title={activeVerification.error}
            >
              {verificationDeferred ? '刷新中' : !activeVerification.configured ? '未配置' : activeVerification.valid ? '已连接' : mcpActive ? '需重新授权' : 'Cookie 无效'}
            </span>
          )}
        </div>

        <div className={css.acqRow}>
          {mcpLogin.state === 'authorizing' && mcpLogin.url ? (
            <a className={css.link} href={mcpLogin.url} target="_blank" rel="noreferrer">打开同花顺授权页</a>
          ) : (
            <button type="button" className={mcpActive ? css.ghostBtn : css.autoBtn} disabled={mcpBusy || acquiring || pendingSave || saving || acqBusy} onClick={() => { void changeMcpLogin('start') }}>
              {mcpBusy ? '正在检查授权…' : mcpActive ? '检查官方 MCP 授权' : mcpSaved ? '切回官方 MCP（没有分时图）' : '连接同花顺官方 MCP（没有分时图）'}
            </button>
          )}
          {mcpLogin.state === 'authorizing' ? (
            <button type="button" className={css.ghostBtn} disabled={mcpBusy} onClick={() => { void changeMcpLogin('cancel') }}>取消授权</button>
          ) : mcpActive && (
            <button type="button" className={css.ghostBtn} disabled={mcpBusy} onClick={() => { void changeMcpLogin('disconnect') }} title="切回 Cookie 后仍保留官方 MCP 授权">切回 Cookie</button>
          )}
        </div>
        {mcpLogin.error && <div className={css.error} role="status">{mcpLogin.error}</div>}
        {/* A blocked verdict is already being handled by the host's silent
            refresh, so it shows as a neutral status instead of an error. */}
        {activeVerification && !activeVerification.valid && activeVerification.error
          && (verificationDeferred
            ? <div className={css.acqTip} role="status">{activeVerification.error}</div>
            : <div className={css.error}>{activeVerification.error}</div>)}
      </div>

      {activeSource === 'cookie' && <>
        {(acq === null || acq.state === 'idle' || acq.state === 'saved') ? (
          <>
            {acq?.state === 'saved' && <div className={css.acqStatus}>✓ 上次已自动获取并保存 Cookie</div>}
            <div className={css.acqRow}>
              <button type="button" className={css.autoBtn} onClick={() => { void startAcquire() }} disabled={acqBusy || saving || pendingSave}>
                {acqBusy ? '启动浏览器…' : acq?.state === 'saved' ? '重新自动获取 Cookie' : '自动获取 Cookie'}
              </button>
              <span className={css.acqTip}>弹出浏览器窗口，扫码登录后自动保存</span>
            </div>
          </>
        ) : acq.state === 'acquiring' ? (
          <div className={css.acqPanel}>
            <div className={css.acqStatus}>正在登录… 请在弹出的浏览器窗口完成登录（扫码 / 账号）</div>
            {acq.error !== undefined && acq.error.length > 0 && <div className={css.error}>{acq.error}</div>}
            {acq.hint !== undefined && acq.hint.length > 0 && <div className={css.acqTip}>{acq.hint}</div>}
            <div className={css.acqActions}>
              <button type="button" className={css.ghostBtn} onClick={() => { void continueAcquire() }}>我已登录，继续 →</button>
              <button type="button" className={css.cancelBtn} onClick={() => { void cancelAcquire() }}>取消</button>
            </div>
          </div>
        ) : (
          <div className={css.acqPanel}>
            <div className={css.error}>{acq.error ?? '自动获取失败'}</div>
            {acq.hint !== undefined && acq.hint.length > 0 && <div className={css.acqTip}>{acq.hint}</div>}
            <button type="button" className={css.autoBtn} onClick={() => { void startAcquire() }} disabled={acqBusy || saving || pendingSave}>重试</button>
          </div>
        )}

        {acq?.warning && <div className={css.error} role="status">{acq.warning}</div>}
        {acq?.cleanup_pending && (
          <button type="button" className={css.ghostBtn} onClick={() => { void cancelAcquire() }}>重试清理</button>
        )}

      </>}
      {/* The manual Cookie field belongs to the Cookie source: it is how that
          source is configured. Under the official MCP source it was dead weight
          — the ledger is reached through the authorization, not a pasted
          Cookie — so it is only offered where it applies. */}
      {activeSource === 'cookie' && <details className={css.manualDetails} open={draft ? true : undefined}>
        <summary>手动粘贴 Cookie</summary>
        <div className={css.manualHint}>
          或手动：登录 <a className={css.link} href="https://tzzb.10jqka.com.cn" target="_blank" rel="noreferrer">投资账本</a> 后，点击浏览器右上角菜单 → 更多工具 → 开发者工具（F12 无反应时从菜单打开）。
          保持工具打开，在「网络 / Network」中刷新页面，选择本站请求，在「请求标头 / Request Headers」中复制 Cookie 的值并粘贴到下方。
        </div>
        <label className={css.settingsLabel} htmlFor={cookieId}>STOCK_PNL_COOKIE</label>
        <textarea
          id={cookieId}
          className={css.settingsInput}
          value={draft}
          onChange={event => { setDraft(event.target.value) }}
          placeholder="粘贴投资账本登录 Cookie"
          rows={3}
        />
        <button type="button" className={css.saveBtn} onClick={() => { void save() }} disabled={saving || acqBusy || pendingSave || acquiring || draft.trim().length === 0}>
          保存 Cookie
        </button>
      </details>}
      <div className={css.portfolioHeader}>
        <span className={css.settingsLabel}>选择账本</span>
        {/* A refresh in progress is reported beside the label rather than by
            disabling the picker. Greying out a list that is still perfectly
            usable reads as "broken", and it also takes away the user's ability
            to switch while the re-read runs — the values on screen are still
            the last good ones. */}
        {portfoliosLoading && <span className={css.settingsStatus} role="status">刷新中</span>}
        <button
          type="button"
          className={css.refreshBtn}
          onClick={() => {
            // Never clear the list to refresh it. Dropping the known values
            // before the new request returns made the picker read "账本加载失败"
            // whenever that request failed, even though a usable list was
            // already on screen. The pending state is what marks the refresh.
            setPortfolioRefreshKey(k => k + 1)
          }}
          disabled={portfoliosLoading || mcpBusy}
          aria-label="刷新账本列表"
        >
          ↻
        </button>
      </div>
      <select
        className={css.portfolioSelect}
        aria-label="选择账本"
        // Only a genuinely unusable picker is disabled: a failed refresh with a
        // list already loaded leaves the previous entries selectable.
        disabled={(portfoliosError !== null && portfolios.length === 0) || mcpBusy}
        value={portfolioFundKey}
        onChange={async event => {
          const key = event.target.value
          if (!key) return
          try {
            await onSaveFundKey(key)
            setPortfolioFundKey(key)
            localStorage.setItem('stock-pnl-fund-key', key)
            setSaveError(null)
            setRefreshKey(k => k + 1)
          } catch (error) {
            setSaveError(error instanceof Error ? error.message : '保存组合失败')
          }
        }}
      >
        <option value="">{portfoliosLoading && portfolios.length === 0 ? '加载中…' : portfolios.length === 0 ? (portfoliosError ? '账本加载失败' : '暂无账本') : '选择账本'}</option>
        {portfolios.map(p => (
          <option key={p.fund_key} value={p.fund_key}>
            {p.brokername ? `${p.manualname}（${p.brokername}）` : p.manualname}
          </option>
        ))}
      </select>
      {/* A failed refresh must not present an already-loaded list as broken.
          The message is only actionable when there is nothing to choose from;
          otherwise the previous list stays usable and the failure is silent,
          exactly as the snapshot does with its last good values. */}
      {portfoliosError && portfolios.length === 0 && <div className={css.error} role="status">{portfoliosError}</div>}
      {portfoliosError && portfolios.length > 0 && <div className={css.settingsStatus} role="status">账本列表更新失败，显示上次结果</div>}
      {!settingsOnly && <label className={css.toggleLabel}>
        <input type="checkbox" checked={showAmount} onChange={event => { const v = event.target.checked; setShowAmount(v); localStorage.setItem('stock-pnl-show-amount', String(v)) }} />
        显示金额（¥）
      </label>}
      <div className={css.settingsActions}>
        {!settingsOnly && <button type="button" className={css.cancelBtn} onClick={() => { setDraft(''); setEditing(false) }} disabled={saving}>关闭设置</button>}
        {!settingsOnly && <button
          type="button"
          className={css.ghostBtn}
          onClick={() => { void updateData.current?.() }}
          disabled={updating || saving || acqBusy || acquiring || pendingSave}
          aria-label="立即更新数据"
          aria-busy={updating}
          title="使用已保存的登录状态和组合，立即更新盈亏与指数"
        >
          {updating ? '更新中…' : '立即更新数据'}
        </button>}
      </div>
      {saving && <div className={css.settingsStatus}>保存中...</div>}
      {saveError !== null && <div className={css.error}>{saveError}</div>}
      {saved && <div className={css.settingsStatus}>已保存</div>}
    </div>
  )
  if (settingsOnly) return <section className={css.connection} aria-label="同花顺登录与账本">{settingsPanel}</section>

  if (collapsed) {
    return (
      <button
        type="button"
        className={clsx(css.card, css.collapsed, colorClass(pnlSign) === 'up' && css.up, colorClass(pnlSign) === 'down' && css.down)}
        ref={node => { cardRef.current = node }}
        style={cardStyle}
        onClick={() => {
          if (suppressClick.current) { suppressClick.current = false; return }
          setCollapsed(false)
        }}
        onPointerDown={startDrag}
        onPointerMove={moveDrag}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        aria-label="展开今日盈亏"
        title={snapshot?.stale ? '显示上次数据，请展开查看更新时间' : '点击展开'}
      >
        <span className={css.pillLabel}>今日盈亏</span>
        <span className={clsx(css.pillValue, css.pnlValue)}><PnlValue pct={pnl} yk={yk} showAmount={showAmount} blank={pnlUnavailable} /></span>
      </button>
    )
  }

  return (
    <div className={css.card} ref={node => { cardRef.current = node }} style={cardStyle}>
      {/* The card is anchored to the bottom of the viewport, so the settings
          panel opens above the readout: it renders before the header and the
          `order` rule keeps that position while the DOM stays readable. */}
      {editing && settingsPanel}
      <div className={css.header}>
        <button
          type="button"
          className={css.headerMain}
          onClick={() => {
            if (suppressClick.current) { suppressClick.current = false; return }
            setCollapsed(true)
          }}
          onPointerDown={startDrag}
          onPointerMove={moveDrag}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          aria-label="收起今日盈亏"
          title="点击收起"
        >
          <span className={css.headerLabel}><span className={css.collapseHint}>▾</span>今日盈亏</span>
          <span className={clsx(css.value, css.pnlValue, colorClass(pnlSign) === 'up' && css.up, colorClass(pnlSign) === 'down' && css.down)}><PnlValue pct={pnl} yk={yk} showAmount={showAmount} blank={pnlUnavailable} /></span>
        </button>
        <button
          type="button"
          className={css.settingsBtn}
          onClick={() => { setEditing(value => !value); setSaved(false); setSaveError(null) }}
          aria-label="盈亏卡片设置"
          aria-expanded={editing}
        >
          ⚙
        </button>
      </div>

      {/* A dropped connection still shows the last chart rather than replacing
          it with a message: the values remain the best available reading, and
          the footer already reports the update time. A source switch is the one
          case that says so instead, because the chart is the field that source
          changes. */}
      {unavailable
        ? null
        : snapshot?.chartLoading === true
          ? <div className={css.chartPending}>分时获取中…</div>
          : <MiniChart data={snapshot?.chart_data ?? []} last={pnl} />}
      <div className={css.row}>
        <span className={css.label}>上证指数</span>
        <span className={clsx(css.value, css.small, colorClass(sh) === 'up' && css.up, colorClass(sh) === 'down' && css.down)}>{indexUnavailable ? '--' : signed(sh)}</span>
      </div>
      {snapshot !== null && snapshot.token_expired && <div className={css.alert}>{snapshot.source === 'mcp' ? '请在设置中检查同花顺 MCP 授权' : 'Token 已过期，请更新 Cookie'}</div>}
      {/* A refresh in progress is a neutral status, not a failure the user
          must act on: the host re-mints the token and the next poll recovers.
          The element is always rendered so its height is reserved — appearing
          and disappearing with every poll changed the card's height and made
          the on-screen clamp step a dragged card up and back down. */}
      {snapshot !== null && (
        <div
          className={snapshot.error === '' ? css.statusLine : refreshing ? css.statusLine : css.error}
          role={snapshot.error === '' ? undefined : 'status'}
        >
          {snapshot.error}
        </div>
      )}
      {snapshot?.source === 'mcp' && (
        <div className={css.footer} title={snapshot.updated_at ? `查询于 ${formatTime(snapshot.updated_at)}` : undefined}>
          {snapshot.quote_date && `${snapshot.quote_date} 日度数据 · `}官方 MCP 暂无分时图
        </div>
      )}
      {snapshot?.source !== 'mcp' && <div className={css.footer}>{snapshot === null ? '等待数据...' : `更新于 ${formatTime(snapshot.updated_at)}`}</div>}
    </div>
  )
}
