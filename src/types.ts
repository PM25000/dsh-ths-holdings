/**
 * Wire types for the stock P&L overlay feature.
 * @module @deepseek-ai/dsh-client-ui-stock-pnl/types
 */

/** One intraday P&L sample: Unix epoch milliseconds and its signed percent change. */
export interface ChartPoint {
  readonly t: number
  readonly v: number
}

/**
 * The `/api/stock-pnl` payload, consumed by the floating card unchanged.
 */
export interface Stats {
  /** Today's position P&L as a signed percent (red = profit in CN convention). */
  readonly pnl_pct: number
  /** Today's position P&L as a signed yuan amount. */
  readonly pnl_yk: number
  /** Shanghai Composite Index change as a signed percent. */
  readonly sh_pct: number
  /** Intraday P&L percent series for the mini chart. */
  readonly chart_data: readonly ChartPoint[]
  /**
   * P&L acquisition failed; display an unavailable value rather than zero.
   *
   * Mirrors {@link index_unavailable} so both quotes report availability the
   * same way. Without it a failure is only distinguishable from a genuine flat
   * day by inspecting `error`, which made the zero ambiguous and let a failed
   * reading be stored as if it were real.
   */
  readonly pnl_unavailable?: boolean
  /** Index acquisition failed; display an unavailable value rather than zero. */
  readonly index_unavailable?: boolean
  /** ISO-8601 time of the last fetch. */
  readonly updated_at: string
  /** Empty on success; a human- or machine-readable message otherwise. */
  readonly error: string
  /** True when the ledger explicitly requires reauthentication (HTTP 401). */
  readonly token_expired: boolean
  /**
   * The gateway refused a request that had already waited out the rate-limit
   * cooldown. A fresh `v` restores service (measured 8/10 versus 0/10 for the
   * stale one), so this is the signal that schedules a silent token refresh.
   */
  readonly token_stale?: boolean
}

/** One ledger portfolio account, as reported by the verify endpoint. */
export interface VerifyPortfolio {
  readonly fund_key: string
  readonly manualname: string
  readonly brokername: string
}

/** Which source is selected and whether MCP credentials can be tried again. */
export interface ConnectionView {
  readonly source: 'cookie' | 'mcp'
  readonly mcp_saved: boolean
}

/** The `/api/stock-pnl/verify` payload: connectivity for the selected source. */
export interface VerifyView {
  readonly source?: ConnectionView['source']
  readonly mcp_saved?: boolean
  /** Distinguishes a temporary rejection from an invalid login. */
  readonly reason?: string
  /** True when the credential reference holds a non-empty Cookie. */
  readonly configured: boolean
  /** True when the stored Cookie was accepted by the ledger API. */
  readonly valid: boolean
  /** Human-readable diagnostics for the invalid case. */
  readonly error?: string
  /** Actionable hint (e.g. re-sign in / re-acquire). */
  readonly hint?: string
  /** Portfolio accounts visible to the validated Cookie (empty when unauthenticated). */
  readonly portfolios?: readonly VerifyPortfolio[]
}

/** One step of the auto-acquire state machine, as reported by the status endpoint. */
export interface AcquireStatusView {
  /** idle=no run; acquiring=a visible Edge window is waiting for sign-in; saved=Cookie committed; failed=see error/hint. */
  readonly state: 'idle' | 'acquiring' | 'saved' | 'failed'
  /** Human-readable failure message (failed only). */
  readonly error?: string
  /** Actionable hint for the current login flow. */
  readonly hint?: string
  /** Outstanding work can remain after success, cancellation, or failure. */
  readonly warning?: string
  readonly cleanup_pending?: boolean
  readonly pending_save?: boolean
}
