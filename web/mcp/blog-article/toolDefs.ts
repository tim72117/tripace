// toolDefs——MCP 工具清單與說明,與網頁內建 AI(onagent blog-article-writer)共用同一份來源:
// 工具名稱、描述與參數 schema 讀 web/tools/blog-article/*.yaml,系統提示讀 web/tools/onagent-thought-blog-article.yaml,
// 實作是 web/src/blog/articleTools.ts 的 createArticleTools()。改工具只要改那三處,兩邊一起生效。
//
// MCP 另外多兩個工具:list_articles、open_article——網頁上的 AI 只服務「正開著的那一篇」,MCP 要先選文章。
// 看圖工具 view_photos、set_photo_note 也是 MCP 專屬,見 photoTools.ts。
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'
import { createArticleTools, type ArticleEditorHandle } from '../../src/blog/articleTools'
import type { ClientTool } from '../../src/sdk-proposals/arrayTools'

const TOOLS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'tools')

export interface McpToolDef {
  name: string
  description: string
  inputSchema: { type: 'object'; properties?: Record<string, unknown>; required?: string[] }
}

export const LIST_ARTICLES: McpToolDef = {
  name: 'list_articles',
  description: '列出目前登入者的部落格文章(slug、標題、draft/published)。要修改既有文章時先用它找 slug,再呼叫 open_article。',
  inputSchema: { type: 'object', properties: {} },
}

export const OPEN_ARTICLE: McpToolDef = {
  name: 'open_article',
  description:
    '選定之後所有編輯工具要改的文章,回傳 {slug, created, status, title, blocks, unsavedChanges}。' +
    '文章不存在時帶 create: true 會先建立一篇空白草稿(slug 只用英數字與連字號,例如 kyoto-higashiyama-2days)。' +
    'unsavedChanges=true 代表已有尚未存檔的修改(可能是使用者在網頁編輯器改的),先 get_article 看清楚再動。',
  inputSchema: {
    type: 'object',
    properties: {
      slug: { type: 'string', description: '文章 slug。' },
      create: { type: 'boolean', description: '文章不存在時是否新建。預設 false。' },
      title: { type: 'string', description: '新建時的初始標題(選填)。' },
    },
    required: ['slug'],
  },
}

// loadSharedToolDefs:讀 web/tools/blog-article/*.yaml,轉成 MCP 的工具定義。
export function loadSharedToolDefs(dir = join(TOOLS_DIR, 'blog-article')): McpToolDef[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith('.yaml'))
    .sort()
    .map((f) => {
      const doc = parse(readFileSync(join(dir, f), 'utf8')) as {
        name: string
        description: string
        parameters?: McpToolDef['inputSchema']
      }
      return {
        name: doc.name,
        description: doc.description.trim(),
        inputSchema: doc.parameters ?? { type: 'object', properties: {} },
      }
    })
}

// sharedTools:yaml 定義與 articleTools 實作依名稱配對;兩邊對不上(漏改其中一邊)直接丟錯,不讓服務帶著殘缺清單啟動。
export function sharedTools(defs: McpToolDef[]): Map<string, { def: McpToolDef; tool: ClientTool<ArticleEditorHandle> }> {
  const impls = new Map(createArticleTools().map((t) => [t.name, t]))
  const out = new Map<string, { def: McpToolDef; tool: ClientTool<ArticleEditorHandle> }>()
  for (const def of defs) {
    const tool = impls.get(def.name)
    if (!tool) throw new Error(`web/tools/blog-article/${def.name}.yaml 在 articleTools.ts 沒有對應實作`)
    out.set(def.name, { def, tool })
  }
  for (const name of impls.keys()) {
    if (!out.has(name)) throw new Error(`articleTools.ts 的 ${name} 缺少 web/tools/blog-article/ 的 yaml 定義`)
  }
  return out
}

// withSlugParam:遠端模式的工具定義——每個文章工具多一個必填的 slug 參數(見 ArticleSession.useSlug)。
export function withSlugParam(def: McpToolDef): McpToolDef {
  return {
    ...def,
    inputSchema: {
      ...def.inputSchema,
      properties: { slug: { type: 'string', description: '要操作的文章 slug(用 list_articles 查)。' }, ...(def.inputSchema.properties ?? {}) },
      required: ['slug', ...(def.inputSchema.required ?? []).filter((r) => r !== 'slug')],
    },
  }
}

// buildInstructions:MCP 的使用說明 = MCP 專屬的差異 + 內建 AI 的完整規則(同一份 thought)。
// remote=true(遠端 HTTP 模式)時,文章工具每次都要帶 slug,而不是靠 open_article 記住目前這篇。
export function buildInstructions(
  thoughtPath = join(TOOLS_DIR, 'onagent-thought-blog-article.yaml'),
  remote = false,
): string {
  const thought = (parse(readFileSync(thoughtPath, 'utf8')) as { thought: string }).thought.trim()
  return [
    '# 透過 MCP 使用時的差異',
    '',
    remote
      ? '- 先用 list_articles 找文章的 slug(新文章用 open_article 帶 create: true 建立)。之後每個文章工具(get_article、add_block、list_photos 等)都要帶 slug 參數指定要改哪一篇。'
      : '- 先用 list_articles 找文章,再用 open_article 打開(新文章帶 create: true)。之後的工具都作用在這篇。',
    '- 修改寫進這篇文章的「即時草稿」,使用者在網頁編輯器開著同一篇時會即時看到,並可在編輯器裡復原;按「儲存」(或使用者同意後呼叫 save_article)才寫進文章。',
    '- 以下「編輯器」「頁面」指的就是這份即時草稿。圖片只能用 list_photos 列出的;使用者瀏覽器裡還沒上傳的圖片 MCP 看不到。',
    '- MCP 可以直接看圖:用 list_photos 取得 photoId 後,以 view_photos 分批看圖(每次最多 4 張)判讀內容,判讀結果用 set_photo_note 存成備註(已有備註不要直接覆蓋)。看過圖、確認內容後再排版寫文章,不要只憑檔名或猜測描述圖片。',
    '',
    '以下是網頁內建 AI 寫作助理的規則,同樣適用:',
    '',
    thought,
  ].join('\n')
}
