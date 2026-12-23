import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createServer, type Server as HttpServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createHttpHandler } from './httpServer'
import { buildInstructions, loadSharedToolDefs, sharedTools } from './toolDefs'

// 假的主後端:記錄收到的 Authorization,回一篇文章與空的即時草稿。
const seen: { auth: string | null; path: string }[] = []
const fakeFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input))
  const headers = new Headers(init?.headers)
  seen.push({ auth: headers.get('authorization'), path: url.pathname })
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  if (url.pathname === '/v1/blog/articles') return json({ contentPages: [{ slug: 'trip', title: '小旅行', status: 'draft' }] })
  if (url.pathname === '/v1/blog/articles/trip')
    return json({ slug: 'trip', title: '小旅行', status: 'draft', content: { title: '小旅行', blocks: [] } })
  if (url.pathname.startsWith('/v1/blog/live-drafts/')) return json({ error: { code: 'not_found' } }, 404)
  if (url.pathname === '/v1/blog/photos') return json({ photos: [] })
  return json({ error: { code: 'not_found' } }, 404)
}

let http: HttpServer
let base: string

beforeAll(async () => {
  const handler = createHttpHandler({
    apiBase: 'http://backend.test',
    shared: sharedTools(loadSharedToolDefs()),
    instructions: buildInstructions(undefined, true),
    fetchImpl: fakeFetch,
  })
  http = createServer((req, res) => void handler(req, res))
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`
})
afterAll(() => new Promise<void>((r) => http.close(() => r())))

async function connect(token: string) {
  const client = new Client({ name: 'test', version: '0' })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(base + '/mcp'), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }),
  )
  return client
}

describe('遠端 MCP HTTP 服務', () => {
  it('沒帶 token 回 401;GET 回 405', async () => {
    expect((await fetch(base + '/mcp', { method: 'POST', body: '{}' })).status).toBe(401)
    expect((await fetch(base + '/mcp', { headers: { Authorization: 'Bearer t' } })).status).toBe(405)
    expect((await fetch(base + '/healthz')).status).toBe(200)
  })

  it('文章工具多一個必填的 slug;說明是遠端版本', async () => {
    const client = await connect('tok_abc')
    const { tools } = await client.listTools()
    const add = tools.find((t) => t.name === 'add_block')!
    expect(add.inputSchema.required).toContain('slug')
    expect(tools.find((t) => t.name === 'list_articles')!.inputSchema.required ?? []).not.toContain('slug')
    expect(client.getInstructions()).toContain('都要帶 slug')
    await client.close()
  })

  it('用請求帶來的 token 呼叫主後端,並依 slug 操作文章', async () => {
    seen.length = 0
    const client = await connect('tok_abc')
    const list = await client.callTool({ name: 'list_articles', arguments: {} })
    expect(JSON.stringify(list.content)).toContain('trip')

    const art = await client.callTool({ name: 'get_article', arguments: { slug: 'trip' } })
    expect(art.isError).toBeFalsy()
    expect(JSON.stringify(art.content)).toContain('小旅行')
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.every((s) => s.auth === 'Bearer tok_abc')).toBe(true)

    const noSlug = await client.callTool({ name: 'get_article', arguments: {} })
    expect(noSlug.isError).toBe(true)
    expect(JSON.stringify(noSlug.content)).toContain('slug 必填')
    await client.close()
  })
})
