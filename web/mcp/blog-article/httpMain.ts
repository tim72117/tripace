// 遠端 MCP 服務的啟動入口(見 httpServer.ts)。
// 啟動:cd web && npm run mcp:blog-article:http
// 環境變數:
//   PORT             監聽埠,預設 8091(Cloud Run 會自動設定)
//   TRIPACE_API_URL  主後端網址,預設 https://tripace.io(本機開發用 http://localhost:8080)
import { createServer } from 'node:http'
import { createHttpHandler } from './httpServer'
import { DEFAULT_API_BASE } from './tripaceClient'
import { buildInstructions, loadSharedToolDefs, sharedTools } from './toolDefs'

const port = Number(process.env.PORT) || 8091
const apiBase = process.env.TRIPACE_API_URL?.trim() || DEFAULT_API_BASE
const handler = createHttpHandler({
  apiBase,
  shared: sharedTools(loadSharedToolDefs()),
  instructions: buildInstructions(undefined, true),
})
createServer((req, res) => void handler(req, res)).listen(port, () => {
  console.log(`blog-article MCP (http) listening on :${port}, api=${apiBase}`)
})
