/** Streamable HTTP transport for the official investment-ledger MCP endpoint. */
export const MCP_ORIGIN = 'https://tzzb.10jqka.com.cn'
export const MCP_URL = `${MCP_ORIGIN}/mcp`

export class McpError extends Error {
  constructor(readonly status: number) { super(`同花顺 MCP 请求失败（HTTP ${status}）`) }
}

export function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('同花顺 MCP 响应格式异常')
  return value as Record<string, unknown>
}

async function responseMessage(response: Response, id: number): Promise<Record<string, unknown>> {
  if (!response.headers.get('content-type')?.includes('text/event-stream')) return record(await response.json())
  const reader = response.body?.pipeThrough(new TextDecoderStream()).getReader()
  if (!reader) throw new Error('同花顺 MCP 未返回事件流')
  let buffer = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) throw new Error('同花顺 MCP 未返回请求结果')
      buffer += value
      if (buffer.length > 8 * 1024 * 1024) throw new Error('同花顺 MCP 响应过长')
      let boundary: RegExpExecArray | null
      while ((boundary = /\r?\n\r?\n/.exec(buffer)) !== null) {
        const event = buffer.slice(0, boundary.index)
        buffer = buffer.slice(boundary.index + boundary[0].length)
        const data = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')
        if (!data) continue
        const message = record(JSON.parse(data))
        if (message.id === id) return message
      }
    }
  } finally { void reader.cancel().catch(() => {}) }
}

export async function withMcp<T>(token: string, signal: AbortSignal, operation: (call: (name: string, args: object) => Promise<unknown>) => Promise<T>, fetchImpl = fetch): Promise<T> {
  const protocolVersion = '2025-11-25'
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
    'MCP-Protocol-Version': protocolVersion,
  }
  let sequence = 0
  const send = async (method: string, params: object, notification = false) => {
    const id = ++sequence
    const body = JSON.stringify({ jsonrpc: '2.0', ...(!notification && { id }), method, params })
    const response = await fetchImpl(MCP_URL, { method: 'POST', headers: { ...headers }, body, signal, redirect: 'error' })
    if (!response.ok) { void response.body?.cancel().catch(() => {}); throw new McpError(response.status) }
    const session = response.headers.get('mcp-session-id')
    if (session) headers['Mcp-Session-Id'] = session
    if (notification) { void response.body?.cancel().catch(() => {}); return {} }
    const message = await responseMessage(response, id)
    if (message.id !== id || message.error || !message.result) throw new Error('同花顺 MCP 未能完成查询')
    return record(message.result)
  }
  try {
    const init = await send('initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 'dsh-ths-holdings', version: '0.4.0' } })
    if (!['2025-03-26', '2025-06-18', protocolVersion].includes(String(init.protocolVersion))) throw new Error('同花顺 MCP 协议版本不受支持')
    headers['MCP-Protocol-Version'] = String(init.protocolVersion)
    await send('notifications/initialized', {}, true)
    return await operation(async (name, args) => {
      const result = await send('tools/call', { name, arguments: args })
      if (result.isError) throw new Error('同花顺 MCP 工具拒绝查询')
      if (result.structuredContent != null) return result.structuredContent
      const part = Array.isArray(result.content) ? result.content.find(item => item?.type === 'text') : undefined
      if (typeof part?.text === 'string') return JSON.parse(part.text) as unknown
      throw new Error('同花顺 MCP 工具未返回数据')
    })
  } finally {
    if (headers['Mcp-Session-Id']) {
      void fetchImpl(MCP_URL, { method: 'DELETE', headers, signal: AbortSignal.timeout(2000), redirect: 'error' })
        .then(response => response.body?.cancel()).catch(() => {})
    }
  }
}
