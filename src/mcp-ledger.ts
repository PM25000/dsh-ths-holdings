import Decimal from 'decimal.js'
import type { CookieSession } from './token-refresh-scheduler.ts'
import type { McpAuth, McpTokens } from './mcp-auth.ts'
import { McpError, record, withMcp } from './mcp-transport.ts'
import type { PnlResult, PortfoliosResult, PositionsResult } from './report-schema.ts'
import { LedgerError, validateHolding, type LedgerClient } from './ledger.ts'
import type { ConnectionView } from './types.ts'

type Call = Parameters<Parameters<typeof withMcp>[2]>[0]
type Reader = Pick<LedgerClient, 'list' | 'positions' | 'pnl'>
type DailySnapshot = { pnl: PnlResult; shPct: number | null }
const tradingDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' })
const decimal = (value: unknown): string | null => {
  if (typeof value !== 'number' && typeof value !== 'string') return null
  const input = String(value).trim()
  return /^-?\d+(\.\d+)?$/.test(input) && input.length < 80 ? new Decimal(input).toFixed() : null
}
const weight = (value: string | null, total: string | null) => value === null || total === null || new Decimal(total).isZero()
  ? null : new Decimal(value).div(total).times(100).toDecimalPlaces(6).toFixed()

function failure(error: unknown, signal: AbortSignal) {
  let problem = error instanceof LedgerError ? error : new LedgerError('MCP_UNAVAILABLE', '同花顺 MCP 暂时无法读取账本')
  if (signal.aborted || (error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name))) {
    problem = new LedgerError('TIMEOUT', '同花顺 MCP 查询超时或已取消')
  }
  else if (error instanceof McpError && error.status === 401) problem = new LedgerError('AUTH_REQUIRED', '请重新授权同花顺 MCP')
  return { status: 'error' as const, code: problem.code, message: problem.message, warnings: [], data: null }
}

async function portfolios(call: Call) {
  const data = record(await call('promptAccountSelection', { scope: 'all' }))
  const supported = ['fund_key', 'manual_id'] as const
  if (![...supported, 'rzrq_fund_key', 'fund_id', 'cust_id'].some(group => Array.isArray(data[group]))) {
    throw new LedgerError('INVALID_RESPONSE', '同花顺 MCP 未返回可识别的账本列表')
  }
  const seen = new Set<string>()
  return supported.flatMap(kind => {
    const group = data[kind]
    return Array.isArray(group) ? group.map(record).flatMap(row => {
      const id = typeof row.id === 'string' || typeof row.id === 'number' ? String(row.id).trim() : ''
      if (!id || seen.has(kind + ':' + id)) throw new LedgerError('INVALID_RESPONSE', '账本标识缺失或重复')
      seen.add(kind + ':' + id)
      const sync = typeof row.lastSyncTime === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(row.lastSyncTime)
        ? new Date(row.lastSyncTime.replace(' ', 'T') + '+08:00') : null
      return [{ kind, key: id, uploadedAt: sync && Number.isFinite(sync.getTime()) ? sync.toISOString() : null,
        portfolio: { id: `${kind}:${id}`, name: typeof row.name === 'string' && row.name ? row.name : '未命名账本', broker: '' } }]
    }) : []
  })
}

async function selectBook(call: Call, selected?: string) {
  const rows = await portfolios(call)
  if (!rows.length) throw new LedgerError('NO_PORTFOLIOS', '当前授权没有可用的普通股票账本')
  const book = selected ? rows.find(row => row.portfolio.id === selected || (row.kind === 'fund_key' && row.key === selected)) : rows.length === 1 ? rows[0] : undefined
  if (!book) throw new LedgerError(selected ? 'PORTFOLIO_NOT_FOUND' : 'PORTFOLIO_REQUIRED', '请在插件设置中选择 MCP 股票账本')
  return { ...book, args: { fundKey: book.kind === 'fund_key' ? book.key : '', manualId: book.kind === 'manual_id' ? book.key : '', rzrqFundKey: '' } }
}

function indexChange(value: unknown, date: string): number | null {
  if (!Array.isArray(value)) return null
  const rows = value.map(record)
  const current = rows.find(row => row.time === date)
  const previous = rows.filter(row => typeof row.time === 'string' && /^\d{8}$/.test(row.time) && row.time < date)
    .sort((a, b) => String(b.time).localeCompare(String(a.time)))[0]
  const last = decimal(current?.shIndex), close = decimal(previous?.shIndex)
  if (last === null || close === null || Number(last) <= 0 || Number(close) <= 0) return null
  return new Decimal(last).div(close).minus(1).times(100).toDecimalPlaces(2).toNumber()
}

export async function validateMcpAccess(token: string, signal: AbortSignal): Promise<void> {
  await withMcp(token, signal, portfolios)
}

/** Switch both reporting and card account discovery after a validated OAuth login. */
export class SourceLedger implements Reader {
  constructor(
    private readonly legacy: Reader,
    readonly auth: McpAuth,
    private readonly selected: (signal: AbortSignal) => Promise<string | undefined>,
    private readonly timeout: () => number,
    private readonly now: () => Date = () => new Date(),
    readonly cookieSession?: CookieSession,
  ) {}

  private async run<T>(signal: AbortSignal, legacy: () => Promise<T>, official: (call: Call, signal: AbortSignal) => Promise<T>, source?: ConnectionView['source']) {
    const timed = AbortSignal.any([signal, AbortSignal.timeout(this.timeout())])
    try {
      if (source === 'cookie') return await legacy()
      const tokens = await this.auth.tokens(timed)
      if (!tokens) {
        if (source === 'mcp') throw new LedgerError('SOURCE_CHANGED', '数据源已切换，请刷新账本列表')
        return await legacy()
      }
      return await this.auth.use(tokens, timed, token => withMcp(token, timed, call => official(call, timed)))
    } catch (error) { return failure(error, timed) }
  }

  async list(signal: AbortSignal, source?: ConnectionView['source']): Promise<PortfoliosResult> {
    return this.run<PortfoliosResult>(signal, () => this.legacy.list(signal), async (call, timed) => {
      const selected = await this.selected(timed)
      const rows = await portfolios(call)
      return { status: 'ok', code: 'OK', message: '', warnings: [], data: { portfolios: rows.map(({ portfolio }) => ({ ...portfolio, selected: portfolio.id === selected })) } }
    }, source)
  }

  async positions(signal: AbortSignal, requested?: string): Promise<PositionsResult> {
    return this.run<PositionsResult>(signal, () => this.legacy.positions(signal, requested), async (call, timed) => {
      const book = await selectBook(call, requested ?? await this.selected(timed))
      const data = record(await call('queryStockPosition', book.args))
      if (!Array.isArray(data.holdings)) throw new LedgerError('INVALID_RESPONSE', '同花顺 MCP 未返回持仓列表')
      if (data.currency !== undefined && !['CNY', 'RMB', '156'].includes(String(data.currency))) {
        throw new LedgerError('UNSUPPORTED_ACCOUNT', '目前仅支持人民币普通账本')
      }
      const liability = decimal(data.totalLiability)
      if (liability !== null && !new Decimal(liability).isZero()) throw new LedgerError('UNSUPPORTED_ACCOUNT', '目前仅支持无融资负债的普通账本')
      const totalValue = decimal(data.totalMarketValue)
      const totalAsset = decimal(data.totalAsset)
      const warnings = new Set(['MCP_POSITION_DAY_PNL_UNAVAILABLE'])
      if (!book.uploadedAt) warnings.add('UPLOAD_TIME_UNAVAILABLE')
      const seen = new Set<string>()
      const positions = data.holdings.map(record).map(row => {
        const code = typeof row.stockCode === 'string' ? row.stockCode : ''
        const market = /^[013]\d{5}$/.test(code) ? '1' : /^[56]\d{5}$/.test(code) ? '2' : ''
        if (!market) throw new LedgerError('UNSUPPORTED_MARKET', '目前仅支持人民币沪深股票及 ETF 普通账本')
        if (seen.has(code)) throw new LedgerError('INVALID_RESPONSE', '同花顺 MCP 持仓证券标识重复')
        seen.add(code)
        const count = decimal(row.holdQuantity)
        const price = decimal(row.currentPrice)
        const cost = decimal(row.costPrice)
        const value = decimal(row.marketValue) ?? (count !== null && price !== null ? new Decimal(count).times(price).toFixed() : null)
        validateHolding({ count, price, value }, market + ':' + code, warning => warnings.add(warning))
        const holdingProfit = decimal(row.holdProfit)
        if ([count, price, cost, value, holdingProfit].includes(null)) warnings.add('MISSING_POSITION_FIELDS')
        return { market, code, name: typeof row.stockName === 'string' && row.stockName ? row.stockName : code,
          count, cost, price, value, holding_profit: holdingProfit, holding_pct: null, day_profit: null, day_pct: null,
          weight_in_positions_pct: weight(value, totalValue), weight_in_assets_pct: weight(value, totalAsset) }
      })
      const cash = decimal(data.availableFunds)
      if ([totalValue, totalAsset, cash, liability].includes(null)) warnings.add('MISSING_ASSET_FIELDS')
      if (totalValue !== null && positions.every(row => row.value !== null)
        && positions.reduce((sum, row) => sum.plus(row.value!), new Decimal(0)).minus(totalValue).abs().gt('0.01')) warnings.add('TOTAL_VALUE_MISMATCH')
      if (totalAsset !== null && !new Decimal(totalAsset).isPositive() && positions.length) warnings.add('TOTAL_ASSET_MISMATCH')
      if (totalValue !== null && new Decimal(totalValue).isNegative()) throw new LedgerError('INVALID_RESPONSE', '持仓总市值为负数')
      const holdingProfit = positions.every(row => row.holding_profit !== null)
        ? positions.reduce((sum, row) => sum.plus(row.holding_profit!), new Decimal(0)).toFixed() : null
      return { status: 'partial', code: 'PARTIAL_DATA', message: '', warnings: [...warnings], data: {
        portfolio: book.portfolio, currency: 'CNY', queried_at: this.now().toISOString(), uploaded_at: book.uploadedAt, quote_date: null,
        positions, position_count: positions.length, analysis_available: ![...warnings].some(warning => /MISSING_|MISMATCH/.test(warning)),
        assets: { cash, total_value: totalValue, total_asset: totalAsset, total_liability: liability, invested_pct: weight(totalValue, totalAsset) },
        totals: { holding_profit: holdingProfit, day_profit: null },
      } }
    })
  }

  async pnl(signal: AbortSignal, requested?: string): Promise<PnlResult> {
    try {
      const daily = await this.mcpDaily(signal, requested)
      return daily?.pnl ?? await this.legacy.pnl(signal, requested)
    } catch (error) { return failure(error, signal) }
  }

  /** Use only a point explicitly dated today in Beijing. This API returns daily samples. */
  async mcpDaily(signal: AbortSignal, requested?: string, existing?: McpTokens): Promise<DailySnapshot | null> {
    const timed = AbortSignal.any([signal, AbortSignal.timeout(this.timeout())])
    const tokens = existing ?? await this.auth.tokens(timed)
    if (!tokens) return null
    try {
      const quoteDate = tradingDate.format(this.now())
      const date = quoteDate.replaceAll('-', '')
      return await this.auth.use(tokens, timed, token => withMcp(token, timed, async call => {
        const book = await selectBook(call, requested ?? await this.selected(timed))
        const summary = record(await call('queryPnlSummary', { ...book.args, fundId: '', custId: '', startDate: date, endDate: date }))
        if (!Array.isArray(summary.netValueTrend)) throw new LedgerError('INVALID_RESPONSE', '同花顺 MCP 未返回净值变化序列')
        const rows = summary.netValueTrend.map(record).filter(row => row.time === date)
        if (rows.length !== 1) throw new LedgerError('MCP_TODAY_PNL_UNAVAILABLE', '同花顺 MCP 暂无今日盈亏数据')
        const profit = decimal(rows[0]!.dailyProfitLoss)
        const rate = decimal(rows[0]!.dailyReturnRate)
        if (profit === null || rate === null) throw new LedgerError('MCP_TODAY_PNL_UNAVAILABLE', '同花顺 MCP 今日盈亏数据不完整')
        const shPct = indexChange(summary.shIndexTrend, date)
        return { shPct, pnl: { status: 'partial', code: 'PARTIAL_DATA', message: '', warnings: ['MCP_INTRADAY_UNAVAILABLE'],
          data: { portfolio: book.portfolio, queried_at: this.now().toISOString(), quote_date: quoteDate, sample_at: null,
            day_profit: profit, day_pct: new Decimal(rate).times(100).toFixed(), points: [] } } }
      }))
    } catch (error) { return { pnl: failure(error, timed), shPct: null } }
  }
}
