// mcpServer——建立 blog-article MCP Server(工具清單與呼叫分派),stdio(server.ts)與遠端 HTTP
// (httpServer.ts)共用。
//
// 兩種模式的差別只在「怎麼決定要改哪篇文章」:
//   - stdio(本機,一條連線一個行程):open_article 記住目前這篇,之後的工具都作用在它上面。
//   - remote(遠端 HTTP,無狀態):每個請求都是新的 Server,沒有「目前這篇」可記,所以每個文章
//     工具都要自帶 slug(見 toolDefs.withSlugParam、ArticleSession.useSlug)。
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { ArticleSession } from './session'
import type { TripaceClient } from './tripaceClient'
import { LIST_ARTICLES, OPEN_ARTICLE, sharedTools, withSlugParam } from './toolDefs'
import { SET_PHOTO_NOTE, VIEW_PHOTOS, setPhotoNote, viewPhotos } from './photoTools'

export type SharedTools = ReturnType<typeof sharedTools>

export interface BlogMcpOptions {
  shared: SharedTools
  instructions: string
  remote: boolean
}

export function createBlogMcpServer(client: TripaceClient, opts: BlogMcpOptions): Server {
  const session = new ArticleSession(client)
  const server = new Server(
    { name: 'tripace-blog-article', version: '0.2.0' },
    { capabilities: { tools: {} }, instructions: opts.instructions },
  )
  const sharedDefs = [...opts.shared.values()].map((s) => (opts.remote ? withSlugParam(s.def) : s.def))

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [LIST_ARTICLES, OPEN_ARTICLE, VIEW_PHOTOS, SET_PHOTO_NOTE, ...sharedDefs],
  }))

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const name = req.params.name
    const args = (req.params.arguments ?? {}) as Record<string, unknown>
    try {
      // view_photos 直接回 MCP 內容陣列(文字+圖片),不包成 JSON 文字。
      if (name === VIEW_PHOTOS.name) return { content: await viewPhotos(client, args) }
      let result: unknown
      if (name === SET_PHOTO_NOTE.name) {
        result = await setPhotoNote(client, args)
      } else if (name === LIST_ARTICLES.name) {
        result = await session.listArticles()
      } else if (name === OPEN_ARTICLE.name) {
        result = await session.openArticle(args)
      } else {
        const entry = opts.shared.get(name)
        if (!entry) throw new Error(`沒有 ${name} 這個工具`)
        let toolArgs = args
        if (opts.remote) {
          session.useSlug(args.slug)
          const { slug: _slug, ...rest } = args
          toolArgs = rest
        }
        result = await session.runTool(entry.tool, toolArgs)
      }
      return { content: [{ type: 'text', text: JSON.stringify(result) }] }
    } catch (e) {
      // 工具錯誤回給模型(isError),訊息寫明怎麼修正,同網頁 AI 的慣例。
      return { content: [{ type: 'text', text: e instanceof Error ? e.message : String(e) }], isError: true }
    }
  })

  return server
}
