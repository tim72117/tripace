// blog-article MCP 服務(stdio)——讓 MCP 客戶端(Claude Code、Claude Desktop 等)用跟網頁內建 AI 相同的編輯工具編寫部落格文章,
// 修改經後端即時草稿同步到使用者開著的網頁編輯器。架構說明見 session.ts、toolDefs.ts、mcpServer.ts。
// 遠端版本(HTTP + OAuth,給一般使用者直接在 Claude 加連接器)見 httpServer.ts。
//
// 啟動:cd web && npm run mcp:blog-article
// 環境變數:
//   TRIPACE_API_URL  後端網址,預設 https://tripace.io(本機開發用 http://localhost:8080)
//   TRIPACE_TOKEN    登入 JWT;不設時讀 tripace-cli 登入快取(先跑 tripace-cli -api <同一網址> login --web)
//
// Claude Code 設定範例(.mcp.json,本機設定不進版控):
//   { "mcpServers": { "tripace-blog": { "command": "npm", "args": ["--prefix", "web", "run", "-s", "mcp:blog-article"],
//     "env": { "TRIPACE_API_URL": "http://localhost:8080" } } } }
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { createBlogMcpServer } from './mcpServer'
import { DEFAULT_API_BASE, TripaceClient, resolveToken } from './tripaceClient'
import { buildInstructions, loadSharedToolDefs, sharedTools } from './toolDefs'

const apiBase = process.env.TRIPACE_API_URL?.trim() || DEFAULT_API_BASE
const server = createBlogMcpServer(new TripaceClient(apiBase, resolveToken(apiBase)), {
  shared: sharedTools(loadSharedToolDefs()),
  instructions: buildInstructions(),
  remote: false,
})

await server.connect(new StdioServerTransport())
