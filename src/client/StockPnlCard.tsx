/**
 * The floating P&L card: collapsible, right-edge, click-through unless hovered,
 * and draggable vertically along the right edge. It polls the same-origin
 * `/api/stock-pnl` route and renders today's position P&L, the Shanghai
 * Composite Index, and a mini intraday chart with the A-share red-up/green-down
 * convention. A settings button opens a small form that saves the
 * STOCK_PNL_COOKIE and STOCK_PNL_FUND_KEY through the host credential seam.
 * Live data is component-local.
 */
import { useEffect, useId, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import clsx from 'clsx'
import css from './stock-pnl.module.css'
import type { AcquireStatusView as AcquireStatus } from '../types.ts'

/** The `/api/stock-pnl` payload subset the card renders. */
interface Snapshot {
  pnl_pct: number
  pnl_yk: number
  sh_pct: number
  chart_data: readonly { t: number; v: number }[]
  updated_at: string
  error: string
  token_expired: boolean
  index_unavailable?: boolean
  /** Local presentation only: previous successful values retain their original timestamp. */
  stale?: boolean
  poll_ms: number
}

/** The `/api/stock-pnl/verify` payload subset the card renders. */
interface VerifyView {
  reason?: string
  configured: boolean
  valid: boolean
  error?: string
  hint?: string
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

/** Bootstrap poll interval, used until the first response reports the host's `poll_ms`. */
const DEFAULT_POLL_MS = 20_000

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
function PnlValue({ pct, yk, showAmount, offline }: { pct: number; yk: number; showAmount: boolean; offline: boolean }): ReactNode {
  const percent = pct > 0 ? `+${pct.toFixed(2)}%` : pct < 0 ? `${pct.toFixed(2)}%` : '0.00%'
  if (offline) return <span className={css.pnlPart}>--</span>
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

/** The floating card, exported for the `shell.overlay` registration. */
export function StockPnlCard({ onSaveCookie, onSaveFundKey, pollMs, settingsOnly = false, settingsRevision }: StockPnlInjected): ReactNode {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const [offline, setOffline] = useState(false)
  const [collapsed, setCollapsed] = useState(false)
  const [editing, setEditing] = useState(settingsOnly)
  const cookieId = useId()
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const [refreshKey, setRefreshKey] = useState(0)
  const refreshGeneration = useRef(refreshKey)
  const previousSnapshot = useRef<Snapshot | null>(null)
  const acceptedSettingsRevision = useRef(settingsRevision)
  const [updating, setUpdating] = useState(false)
  const updateData = useRef<(() => Promise<void>) | null>(null)
  // Portfolio list and the currently selected fund_key.
  const [portfolios, setPortfolios] = useState<readonly PortfolioInfo[]>([])
  const [portfoliosLoading, setPortfoliosLoading] = useState(false)
  const [portfolioFundKey, setPortfolioFundKey] = useState(() => localStorage.getItem('stock-pnl-fund-key') ?? '')
  const [portfolioRefreshKey, setPortfolioRefreshKey] = useState(0)
  // Auto-acquire lifecycle: idle/acquiring/saved/failed plus a request guard.
  const [acq, setAcq] = useState<AcquireStatus | null>(null)
  const completedAcquire = useRef(false)
  const acquireGeneration = useRef(0)
  const [acqBusy, setAcqBusy] = useState(false)
  // Verify badge: whether the stored Cookie is accepted by the ledger.
  const [verify, setVerify] = useState<VerifyView | null>(null)
  const verifyRequest = useRef(0)
  const mounted = useRef(false)
  // Show the yuan amount (yk) instead of percentage when toggled.
  const [showAmount, setShowAmount] = useState(() => localStorage.getItem('stock-pnl-show-amount') === 'true')
  // Vertical position of the card's top edge, in viewport pixels; `null` keeps
  // the CSS default (bottom-anchored). Dragging sticks the card to the right edge.
  const [top, setTop] = useState<number | null>(null)
  const cardRef = useRef<HTMLElement | null>(null)
  const dragRef = useRef<{ startY: number; startTop: number; moved: boolean } | null>(null)
  const suppressClick = useRef(false)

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
    setTop(Math.min(Math.max(drag.startTop + dy, 0), Math.max(0, window.innerHeight - height)))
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
  const unavailable = offline || snapshot === null || snapshot.error !== '' && !snapshot.stale
  const indexUnavailable = unavailable || snapshot?.index_unavailable === true

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false; ++verifyRequest.current }
  }, [])

  useEffect(() => {
    if (settingsOnly) return
    let disposed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let lastGood = previousSnapshot.current
    let running = false
    // A new refresh generation follows a credential/portfolio change: never reuse the old account.
    if (refreshGeneration.current !== refreshKey) {
      refreshGeneration.current = refreshKey
      lastGood = null
      previousSnapshot.current = null
      setSnapshot(null)
      setOffline(false)
    }
    const tick = async (): Promise<void> => {
      if (disposed || running) return
      running = true
      if (timer !== undefined) clearTimeout(timer)
      setUpdating(true)
      let interval = pollMs ?? DEFAULT_POLL_MS
      try {
        const response = await fetch('/api/stock-pnl', { cache: 'no-store' })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const next = (await response.json()) as Snapshot
        if (disposed) return
        interval = pollMs ?? (Number.isFinite(next.poll_ms) && next.poll_ms > 0 ? next.poll_ms : DEFAULT_POLL_MS)
        if (next.error === '' && !next.index_unavailable) {
          lastGood = next
          previousSnapshot.current = next
          setSnapshot(next)
        } else {
          setSnapshot(lastGood ? { ...lastGood, stale: true, error: next.error || '指数暂未更新，显示上次数据', token_expired: next.token_expired, poll_ms: next.poll_ms } : next)
        }
        setOffline(false)
      } catch {
        if (disposed) return
        if (lastGood) {
          setSnapshot({ ...lastGood, stale: true, error: '暂时无法更新，显示上次数据' })
          setOffline(false)
        } else setOffline(true)
      } finally {
        running = false
        if (!disposed) {
          setUpdating(false)
          timer = setTimeout(() => { void tick() }, interval)
        }
      }
    }
    // Manual updates share this generation's last successful snapshot and request guard.
    updateData.current = tick
    void tick()
    return () => {
      disposed = true
      if (updateData.current === tick) updateData.current = null
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [refreshKey, pollMs, settingsOnly])

  useEffect(() => {
    if (settingsRevision === undefined) return
    let disposed = false
    const controller = new AbortController()
    void fetch('/api/stock-pnl/selection', { cache: 'no-store', signal: controller.signal }).then(async response => {
      if (!response.ok) return
      const selected = await response.json() as { fund_key: string }
      if (disposed) return
      setPortfolioFundKey(selected.fund_key)
      if (selected.fund_key) localStorage.setItem('stock-pnl-fund-key', selected.fund_key)
      else localStorage.removeItem('stock-pnl-fund-key')
      setPortfolioRefreshKey(key => key + 1)
    }).catch(() => {})
    if (acceptedSettingsRevision.current !== settingsRevision) {
      acceptedSettingsRevision.current = settingsRevision
      setRefreshKey(key => key + 1)
    }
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
    void (async () => {
      try {
        const resp = await fetch('/api/stock-pnl/portfolios')
        if (disposed || !resp.ok) return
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
        if (!disposed) setSaveError(error instanceof Error ? error.message : '保存组合失败')
      } finally {
        if (!disposed) setPortfoliosLoading(false)
      }
    })()
    return () => { disposed = true }
  }, [editing, portfolioRefreshKey])

  /** Ask the host whether the stored Cookie is accepted by the ledger. */
  const runVerify = async (): Promise<void> => {
    if (!mounted.current) return
    const request = ++verifyRequest.current
    const generation = acquireGeneration.current
    try {
      const resp = await fetch('/api/stock-pnl/verify')
      if (!resp.ok) return
      const view = (await resp.json()) as VerifyView
      // Both the request order and Cookie lifecycle must still match after reading the body.
      if (mounted.current && request === verifyRequest.current && generation === acquireGeneration.current) setVerify(view)
    } catch { /* keep the last accepted result until a current request succeeds */ }
  }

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
      <div className={css.settingsHeader}>
        <label className={css.settingsLabel} htmlFor={cookieId}>STOCK_PNL_COOKIE</label>
        {verify !== null && (
          <span
            className={clsx(css.badge, !verify.configured || verify.reason === 'blocked' ? css.badgeMuted : verify.valid ? css.badgeOk : css.badgeBad)}
            role="status"
            title={verify.error ?? (verify.configured ? 'Cookie 已通过账本校验' : '尚未配置 Cookie')}
          >
            {!verify.configured ? '未配置' : verify.reason === 'blocked' ? '稍后重试' : verify.valid ? '✓ 有效' : '✗ 无效'}
          </span>
        )}
      </div>

      {(acq === null || acq.state === 'idle' || acq.state === 'saved') ? (
        <>
          {acq?.state === 'saved' && <div className={css.acqStatus}>✓ 上次已自动获取并保存 Cookie</div>}
          <div className={css.acqRow}>
            <button type="button" className={css.autoBtn} onClick={() => { void startAcquire() }} disabled={acqBusy || saving || pendingSave}>
              {acqBusy ? '启动浏览器…' : acq?.state === 'saved' ? '重新自动获取 Cookie' : '🖥 自动获取 Cookie（推荐）'}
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
      <div className={css.portfolioHeader}>
        <span className={css.settingsLabel}>选择组合</span>
        <button
          type="button"
          className={css.refreshBtn}
          onClick={() => {
            setPortfolios([])
            setPortfolioRefreshKey(k => k + 1)
          }}
          disabled={portfolios.length === 0}
          aria-label="刷新组合列表"
        >
          ↻
        </button>
      </div>
      <select
        className={css.portfolioSelect}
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
        <option value="">{portfoliosLoading ? '加载中...' : portfolios.length === 0 ? '暂无组合' : '-- 选择组合 --'}</option>
        {portfolios.map(p => (
          <option key={p.fund_key} value={p.fund_key}>
            {p.manualname}（{p.brokername}）
          </option>
        ))}
      </select>
      {!settingsOnly && <label className={css.toggleLabel}>
        <input type="checkbox" checked={showAmount} onChange={event => { const v = event.target.checked; setShowAmount(v); localStorage.setItem('stock-pnl-show-amount', String(v)) }} />
        显示金额（¥）
      </label>}
      <div className={css.settingsActions}>
        <button type="button" className={css.saveBtn} onClick={() => { void save() }} disabled={saving || acqBusy || pendingSave || acquiring || draft.trim().length === 0}>
          保存
        </button>
        <button type="button" className={css.cancelBtn} onClick={() => { setDraft(''); setEditing(settingsOnly) }} disabled={saving}>
          取消
        </button>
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
      {verify !== null && !verify.valid && verify.error !== undefined && (
        <div className={css.error}>{verify.error}</div>
      )}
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
        <span className={clsx(css.pillValue, css.pnlValue)}><PnlValue pct={pnl} yk={yk} showAmount={showAmount} offline={unavailable} /></span>
      </button>
    )
  }

  return (
    <div className={css.card} ref={node => { cardRef.current = node }} style={cardStyle}>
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
          <span className={clsx(css.value, css.pnlValue, colorClass(pnlSign) === 'up' && css.up, colorClass(pnlSign) === 'down' && css.down)}><PnlValue pct={pnl} yk={yk} showAmount={showAmount} offline={unavailable} /></span>
        </button>
        <button
          type="button"
          className={css.settingsBtn}
          onClick={() => { setEditing(value => !value); setSaved(false); setSaveError(null) }}
          aria-label="设置 Cookie"
        >
          ⚙
        </button>
      </div>

      {editing && settingsPanel}

      {offline ? <div className={css.error}>连接中...</div> : unavailable ? null : <MiniChart data={snapshot?.chart_data ?? []} last={pnl} />}
      <div className={css.row}>
        <span className={css.label}>上证指数</span>
        <span className={clsx(css.value, css.small, colorClass(sh) === 'up' && css.up, colorClass(sh) === 'down' && css.down)}>{indexUnavailable ? '--' : signed(sh)}</span>
      </div>
      {snapshot !== null && snapshot.token_expired && <div className={css.alert}>Token 已过期，请更新 Cookie</div>}
      {snapshot !== null && snapshot.error !== '' && (
        <div className={css.error}>{snapshot.error}</div>
      )}
      <div className={css.footer}>{snapshot === null ? '等待数据...' : `更新于 ${formatTime(snapshot.updated_at)}`}</div>
    </div>
  )
}
