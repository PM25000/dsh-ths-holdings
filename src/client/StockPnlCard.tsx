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
import { recordUse, repository } from './support.ts'
import { useCardPolling } from './useCardPolling.ts'

function postLoginAction(path: string): Promise<Response> {
  return fetch('/api/stock-pnl/' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  })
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
  recovering?: boolean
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
export function StockPnlCard({ onSaveCookie, onSaveFundKey, pollMs, settingsOnly = false, settingsRevision, recovering }: StockPnlInjected): ReactNode {
  const [collapsed, setCollapsed] = useState(false)
  const [editing, setEditing] = useState(settingsOnly)
  const cookieId = useId()
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const [refreshKey, setRefreshKey] = useState(0)
  const [cacheScope, setCacheScope] = useState('')
  const { snapshot, updating, updateData, offline } = useCardPolling(refreshKey, pollMs, settingsOnly, cacheScope)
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
  const restoring = !mcpActive && recovering
  const activeVerification = verify && (verify.source ?? 'cookie') === activeSource ? verify : null
  const verificationDeferred = activeVerification?.reason === 'blocked' || activeVerification?.reason === 'http'
    || activeVerification?.reason === 'VERIFY_UNAVAILABLE'
    || (mcpActive && activeVerification !== null && !activeVerification.valid && activeVerification.reason !== 'AUTH_REQUIRED')
  const verifyRequest = useRef(0)
  const mounted = useRef(false)
  const [confirmForget, setConfirmForget] = useState<ConnectionView['source'] | null>(null)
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
  const [invite, setInvite] = useState(false)
  const fresh = snapshot && !pnlUnavailable && !snapshot.pnlStale && !snapshot.error
    && !snapshot.token_expired && !restoring && !offline
  const canInvite = !!fresh && !editing && !collapsed && !settingsOnly
  useEffect(() => {
    if (!canInvite) setInvite(false)
    // A background refresh must not consume the one invitation.
    if (!fresh || (typeof document !== 'undefined' && document.hidden)) return
    if (recordUse(localStorage, snapshot.day, Date.now(), canInvite)) setInvite(true)
  }, [snapshot, fresh, canInvite])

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

  const selectionIdentity = useRef<string | null>(null)
  useEffect(() => {
    if (settingsRevision === undefined) return
    let disposed = false
    const controller = new AbortController()
    void fetch('/api/stock-pnl/selection', { cache: 'no-store', signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error()
      const selected = await response.json() as { fund_key: string; identity?: string; scope?: string } & Partial<ConnectionView>
      if (disposed) return
      if (selected.source) setConnection({ source: selected.source, mcp_saved: selected.mcp_saved === true })
      setPortfolioFundKey(selected.fund_key)
      if (selected.fund_key) localStorage.setItem('stock-pnl-fund-key', selected.fund_key)
      else localStorage.removeItem('stock-pnl-fund-key')
      const identity = JSON.stringify([selected.source, selected.identity, selected.fund_key])
      if (selectionIdentity.current !== null && selectionIdentity.current !== identity) {
        ++verifyRequest.current
        setConfirmForget(null)
        setPortfolioRefreshKey(key => key + 1)
        setPortfolios([])
        setVerify(null)
        setRefreshKey(key => key + 1)
      }
      selectionIdentity.current = identity
      setCacheScope(selected.scope ?? '')
    }).catch(() => {
      if (disposed) return
      setCacheScope('')
      setPortfolios([])
      setPortfolioFundKey('')
      setRefreshKey(key => key + 1)
    })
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
      if (!resp.ok) throw new Error()
      const view = (await resp.json()) as VerifyView
      // Both the request order and Cookie lifecycle must still match after reading the body.
      if (!mounted.current || request !== verifyRequest.current || generation !== acquireGeneration.current) return
      setVerify(view)
      if (view.source) setConnection({ source: view.source, mcp_saved: view.mcp_saved ?? view.source === 'mcp' })
    } catch {
      if (mounted.current && request === verifyRequest.current && generation === acquireGeneration.current) {
        setVerify({ configured: false, valid: false, source: activeSource, reason: 'VERIFY_UNAVAILABLE', error: '暂时无法验证账本连接，请重试' })
      }
    }
  }

  function refreshConnection(source: ConnectionView['source']): void {
    ++verifyRequest.current
    setVerify(null)
    setConnection({ source, mcp_saved: true })
    setSaved(false)
    setPortfolios([])
    setPortfoliosError(null)
    setPortfolioRefreshKey(key => key + 1)
    setPortfolioFundKey('')
    setCacheScope('')
    setConfirmForget(null)
    setRefreshKey(key => key + 1)
  }

  async function forget(source: ConnectionView['source']): Promise<void> {
    if (mcpBusy || saving || acquiring || pendingSave) return
    setMcpBusy(true)
    setSaveError(null)
    try {
      const response = await postLoginAction(source + '/forget')
      if (!response.ok) throw new Error()
      ++acquireGeneration.current
      setSaved(false)
      setDraft('')
      setAcq(null)
      setMcpLogin({ state: 'idle' })
      localStorage.removeItem('stock-pnl-fund-key')
      refreshConnection('cookie')
      setConnection({ source: 'cookie', mcp_saved: source === 'cookie' && mcpSaved })
    } catch {
      setSaveError('清除失败，请检查凭据存储权限和环境变量')
    } finally { setMcpBusy(false); setConfirmForget(null) }
  }

  async function changeMcpLogin(action: 'start' | 'cancel' | 'disconnect'): Promise<void> {
    if (mcpBusy) return
    setMcpBusy(true)
    try {
      const response = await postLoginAction(`mcp/${action}`)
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
    if (mcpActive || acq?.state !== 'saved' || completedAcquire.current) return
    completedAcquire.current = true
    // The Cookie changed — clear the stored fund_key so the next portfolio
    // load auto-selects the first account of the fresh session.
    setSaved(true)
    setDraft('')
    localStorage.removeItem('stock-pnl-fund-key')
    setPortfolios([])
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
      const resp = await postLoginAction('acquire')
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
      const resp = await postLoginAction('acquire/check')
      if (!resp.ok) return
      applyAcquireStatus((await resp.json()) as AcquireStatus, generation)
    } catch { /* the poll loop surfaces the failure */ }
  }

  /** Abandon the auto-acquire flow and close the window. */
  const cancelAcquire = async (): Promise<void> => {
    const generation = ++acquireGeneration.current
    setAcqBusy(false)
    try {
      const resp = await postLoginAction('acquire/cancel')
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
      if (mcpActive || !cookieValue.length) return
      await onSaveCookie(cookieValue)
      // Cookie changed — clear stored fund_key so the next portfolio load
      // auto-selects the first account of the fresh session.
      localStorage.removeItem('stock-pnl-fund-key')
      setPortfolios([])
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
          {restoring && <span className={css.badge} role="status">正在恢复登录…</span>}
          {!restoring && activeVerification !== null && (
            <span
              className={clsx(css.badge, verificationDeferred || !activeVerification.configured ? css.badgeMuted : activeVerification.valid ? css.badgeOk : css.badgeBad)}
              role="status"
              title={activeVerification.error}
            >
              {verificationDeferred ? '暂时无法验证' : !activeVerification.configured ? '未配置' : activeVerification.valid ? '已连接' : mcpActive ? '需重新授权' : 'Cookie 无效'}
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
        {activeSource && (mcpActive || activeVerification?.configured) && (
          <div className={css.acqRow}>
            {confirmForget === activeSource ? <>
              <span className={css.acqTip}>清除本机保存的{mcpActive ? ' MCP 授权' : ' Cookie'}和对应账本选择？</span>
              <button type="button" className={css.ghostBtn} disabled={mcpBusy} onClick={() => { void forget(activeSource) }}>确认清除</button>
              <button type="button" className={css.ghostBtn} onClick={() => setConfirmForget(null)}>取消清除</button>
            </> : <button type="button" className={css.ghostBtn} disabled={mcpBusy || acquiring || saving || pendingSave || acqBusy}
              onClick={() => setConfirmForget(activeSource)}>{mcpActive ? '清除本机 MCP 授权' : '退出并清除 Cookie'}</button>}
          </div>
        )}
        {mcpLogin.error && <div className={css.error} role="status">{mcpLogin.error}</div>}
        {!restoring && activeVerification && !activeVerification.valid && activeVerification.error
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

        <div className={css.acqTip}>连续请求受限时可能在后台启动浏览器尝试恢复。登录过期请重新登录。</div>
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
        {portfoliosLoading && <span className={css.settingsStatus} role="status">正在更新账本列表…</span>}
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
        {!settingsOnly && <button type="button" className={css.cancelBtn} onClick={() => { setDraft(''); setEditing(false); setConfirmForget(null) }} disabled={saving}>关闭设置</button>}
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
        className={clsx(css.card, css.collapsed, snapshot?.pnlStale && css.stale, colorClass(pnlSign) === 'up' && css.up, colorClass(pnlSign) === 'down' && css.down)}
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
        title={snapshot?.pnlStale ? '显示上次数据，请展开查看更新时间' : '点击展开'}
      >
        <span className={css.pillLabel}>今日盈亏{snapshot?.pnlStale ? ' · 上次' : ''}</span>
        <span className={clsx(css.pillValue, css.pnlValue)}><PnlValue pct={pnl} yk={yk} showAmount={showAmount} blank={pnlUnavailable} /></span>
      </button>
    )
  }

  const expired = !restoring && snapshot?.token_expired
  const daily = snapshot?.source === 'mcp'
  const status = restoring ? '正在恢复登录…'
    : expired ? (daily ? '请授权 MCP' : '请更新 Cookie')
    : snapshot === null ? (offline ? '暂时无法连接，请稍后重试' : '等待数据...')
    : snapshot.error || (pnlUnavailable ? '盈亏暂无数据' : '')
  const statusHint = expired
    ? (daily ? '请在设置中检查同花顺 MCP 授权' : '登录已过期，请在设置中更新 Cookie')
    : status
  const time = snapshot?.updated_at && !pnlUnavailable ? formatTime(snapshot.updated_at) : ''
  const stamp = daily
    ? [snapshot.pnlStale && '上次', snapshot.quote_date, !status && 'MCP 暂无分时图'].filter(Boolean).join(' · ')
    : time && `${snapshot?.pnlStale ? '上次' : '更新于'} ${time}`
  const stampHint = daily
    ? [snapshot.quote_date && `${snapshot.quote_date} 日度数据`, '官方 MCP 暂无分时图', time && `查询于 ${time}`].filter(Boolean).join(' · ')
    : undefined
  const indexStamp = snapshot?.indexStale ? `上次 ${formatTime(snapshot.indexTime)}` : ''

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
          <span className={clsx(css.value, css.pnlValue, snapshot?.pnlStale && css.stale, colorClass(pnlSign) === 'up' && css.up, colorClass(pnlSign) === 'down' && css.down)}><PnlValue pct={pnl} yk={yk} showAmount={showAmount} blank={pnlUnavailable} /></span>
        </button>
        <button
          type="button"
          className={css.settingsBtn}
          onClick={() => { setEditing(value => !value); setConfirmForget(null); setSaved(false); setSaveError(null) }}
          aria-label="盈亏卡片设置"
          aria-expanded={editing}
        >
          ⚙
        </button>
      </div>

      {!unavailable && <MiniChart data={snapshot?.chart_data ?? []} last={pnl} />}
      <div className={css.row}>
        <span className={css.label} title={indexStamp || undefined}>上证指数{indexStamp && <small className={css.stale}> {indexStamp}</small>}</span>
        <span className={clsx(css.value, css.small, snapshot?.indexStale && css.stale, colorClass(sh) === 'up' && css.up, colorClass(sh) === 'down' && css.down)}>{indexUnavailable ? '--' : signed(sh)}</span>
      </div>
      {invite && canInvite && <div className={css.invite}>
        <a href={repository} target="_blank" rel="noopener noreferrer" onClick={() => setInvite(false)}>
          好用的话，点个 GitHub Star 吧
        </a>
        <button type="button" aria-label="关闭提醒，不再显示" onClick={() => setInvite(false)}>×</button>
      </div>}
      <div className={css.footer}>
        {stamp && <span className={css.stamp} title={stampHint}>{stamp}</span>}
        <span role="status" className={expired ? css.alert : undefined} title={statusHint || undefined}>{status}</span>
      </div>
    </div>
  )
}
