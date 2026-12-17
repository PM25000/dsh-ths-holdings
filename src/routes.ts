import type { Context } from '@deepseek-ai/cordis'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'

type RouteArgs = Parameters<WebRoute['handler']>
type OwnerHandler = (req: RouteArgs[0], res: RouteArgs[1], peer: NonNullable<RouteArgs[2]>) => void | Promise<void>

/** DSH authenticates the request. Only its owner may access this host's shared ledger. */
export function registerOwnerRoute(ctx: Context, method: 'GET' | 'POST', path: string, handle: OwnerHandler): void {
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path, auth: 'required',
    handler(req, res, peer) {
      const reject = (status: number, error: string) => {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ error }))
      }
      if (peer?.signal?.aborted !== false) return reject(401, '请重新连接 DSH')
      if (peer.principal?.kind !== 'owner') return reject(403, '仅 DSH 所有者可访问投资账本')
      if (req.method !== method) {
        res.setHeader('Allow', method)
        return reject(405, `请使用 ${method}`)
      }
      if (method === 'POST') {
        const origin = req.headers.origin
        if (req.headers['sec-fetch-site'] === 'cross-site'
          || (origin !== undefined && (!URL.canParse(origin) || new URL(origin).host !== req.headers.host))) {
          return reject(403, '不允许跨站修改设置或授权')
        }
        if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
          return reject(415, '请使用 JSON')
        }
      }
      return handle(req, res, peer)
    },
  }), `ui-stock-pnl: ${path}`)
}
