// blog-article MCP 服務(遠端 HTTP,Streamable HTTP 傳輸)——部署在 Cloud Run,由主後端的 /mcp 轉接過來
// (server/internal/api/oauth.go handleMCP)。主後端已經驗證過 OAuth access token(audience = <站台>/mcp、
// scope = mcp:blog),這裡把同一個 token 帶去呼叫主後端的部落格 API;主後端只允許這種 token 打
// 部落格那幾支 API(mcpTokenGate),所以這個服務本身拿不到更多權限。
//
// 無狀態:每個請求建立一個新的 MCP Server(Cloud Run 可能有多台機器,不能依賴記憶體裡的連線狀態),
// 文章工具因此都要自帶 slug(見 mcpServer.ts)。
//
// 啟動入口見 httpMain.ts。
import type { IncomingMessage, ServerResponse } from 'node:http'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { createBlogMcpServer, type SharedTools } from './mcpServer'
import { TripaceClient } from './tripaceClient'

export interface HttpHandlerOptions {
  apiBase: string
  shared: SharedTools
  instructions: string
  fetchImpl?: typeof fetch
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers })
  res.end(JSON.stringify(body))
}

// createHttpHandler:回傳 node:http 的 request handler(拆出來方便測試)。
export function createHttpHandler(opts: HttpHandlerOptions) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    const path = (req.url ?? '').split('?')[0]
    if (path === '/healthz') return sendJson(res, 200, { ok: true })
    if (path !== '/mcp') return sendJson(res, 404, { error: 'not_found' })
    // 無狀態模式不提供 GET(伺服器主動推播的 SSE 串流)與 DELETE(結束 session)。
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method_not_allowed' }, { Allow: 'POST' })

    const auth = req.headers.authorization ?? ''
    if (!auth.startsWith('Bearer ') || auth.length <= 7) {
      // 正常情況主後端已擋下;直接打到這個服務時也不放行。
      return sendJson(res, 401, { error: 'unauthorized' })
    }
    const client = new TripaceClient(opts.apiBase, auth.slice(7), opts.fetchImpl)
    const server = createBlogMcpServer(client, { shared: opts.shared, instructions: opts.instructions, remote: true })
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    res.on('close', () => {
      void transport.close()
      void server.close()
    })
    try {
      await server.connect(transport)
      await transport.handleRequest(req, res)
    } catch (e) {
      console.error('mcp request failed:', e)
      if (!res.headersSent) sendJson(res, 500, { error: 'internal_error' })
    }
  }
}
