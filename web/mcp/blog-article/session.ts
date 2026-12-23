// session——MCP 端執行文章編輯工具的核心:跟網頁編輯器的 AI 側欄用同一份 articleTools(web/src/blog/articleTools.ts),
// 差別只在 ArticleEditorHandle 的實作——編輯器是改畫面上的 state,這裡是改後端的「即時草稿」(/v1/blog/live-drafts)。
// 編輯器開著同一篇時會輪詢即時草稿,MCP 的修改因此會同步出現在網頁上(見 web/src/blog/liveDraftSync.ts)。
//
// 每次工具呼叫:讀最新即時草稿(沒有就用已存的文章內容當起點)→ 跑工具 → 有改動就以讀到的版本為 baseVersion 寫回。
// 寫回撞版本(編輯器那邊剛好也改了)就重新讀取、在最新內容上重跑同一個工具;工具都是「讀狀態→算新狀態」,重跑是安全的。
import { isStagedId } from '../../src/blog/stagedPhotos'
import type { ArticleEditorHandle, ArticleState } from '../../src/blog/articleTools'
import type { ClientTool } from '../../src/sdk-proposals/arrayTools'
import type { UploadedPhoto } from '../../src/api'
import type { MyArticle, TripaceClient } from './tripaceClient'

const MAX_ATTEMPTS = 3

function stateFromArticle(article: MyArticle): ArticleState {
  const c = (article.content ?? {}) as Partial<ArticleState>
  return {
    title: typeof c.title === 'string' ? c.title : (article.title ?? ''),
    lede: typeof c.lede === 'string' ? c.lede : '',
    blocks: Array.isArray(c.blocks) ? c.blocks : [],
  }
}

export class ArticleSession {
  private slug: string | null = null

  constructor(private readonly client: TripaceClient) {}

  get currentSlug(): string | null {
    return this.slug
  }

  // useSlug:遠端(HTTP)模式每個工具呼叫都自帶 slug,不經過 open_article 記住「目前這篇」
  // (遠端服務可能有多台機器,連續兩次呼叫不一定打到同一台)。
  useSlug(slug: unknown) {
    const s = typeof slug === 'string' ? slug.trim() : ''
    if (s === '') throw new Error('slug 必填:先用 list_articles 找文章的 slug(新文章先用 open_article 帶 create: true 建立)')
    this.slug = s
  }

  async listArticles() {
    const list = await this.client.listArticles()
    return { articles: list.map((a) => ({ slug: a.slug, title: a.title ?? '', status: a.status, updatedAt: a.updatedAt })) }
  }

  // openArticle:選定之後工具要改的文章。不存在且 create=true 時先建立一篇空白草稿(MCP 一律針對已有 slug 的文章工作,
  // 編輯器開著同一個 slug 才能同步)。
  async openArticle(args: Record<string, unknown>) {
    const slug = typeof args.slug === 'string' ? args.slug.trim() : ''
    if (slug === '') throw new Error('slug 必填')
    let article = await this.client.getArticle(slug)
    let created = false
    if (!article) {
      if (args.create !== true) {
        throw new Error(`找不到 slug 為 ${slug} 的文章;要新建請帶 create: true`)
      }
      const title = typeof args.title === 'string' ? args.title : ''
      article = await this.client.createArticle(slug, { version: 1, slug, title, blocks: [], status: 'draft' })
      created = true
    }
    this.slug = slug
    const draft = await this.client.getLiveDraft(slug)
    const state = draft ? draft.content : stateFromArticle(article)
    return {
      slug,
      created,
      status: article.status,
      title: state.title,
      blocks: state.blocks.length,
      // unsavedChanges:有尚未存檔的即時草稿(可能是使用者在網頁編輯器改的,也可能是先前的 MCP 修改)。
      unsavedChanges: draft !== null,
    }
  }

  // runTool:在目前文章的即時草稿上執行一個共用工具。
  async runTool(tool: ClientTool<ArticleEditorHandle>, args: Record<string, unknown>): Promise<unknown> {
    const slug = this.slug
    if (!slug) throw new Error('還沒有選擇文章:請先呼叫 list_articles 找文章,再用 open_article 打開(或帶 create: true 新建)')

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const [draft, article, firstPhotos] = await Promise.all([
        this.client.getLiveDraft(slug),
        this.client.getArticle(slug),
        this.client.listPhotos(),
      ])
      if (!article) throw new Error(`文章 ${slug} 已不存在`)
      let state: ArticleState = draft ? draft.content : stateFromArticle(article)
      const baseVersion = draft ? draft.version : 0
      let photos: UploadedPhoto[] = firstPhotos
      let changed = false
      let saved = false

      const handle: ArticleEditorHandle = {
        getState: () => state,
        setState: (next) => {
          state = next
          changed = true
        },
        getPhotos: () => photos,
        refreshPhotos: async () => {
          photos = await this.client.listPhotos()
          return photos
        },
        isPublished: () => article.status === 'published',
        save: async () => {
          const staged = state.blocks.some(
            (b) =>
              (b.kind === 'image' && isStagedId(b.photoId)) ||
              (b.kind === 'gallery' && b.items.some((i) => isStagedId(i.photoId))),
          )
          if (staged) {
            throw new Error('文章裡有還沒上傳的圖片(只存在使用者的瀏覽器裡),MCP 無法存檔;請使用者在網頁編輯器按「儲存」')
          }
          // 只覆寫編輯工具管理的 title/lede/blocks,其餘欄位(色票、封面等)原樣保留,同編輯器 buildContent 的 extra。
          const content = { ...(article.content ?? {}), title: state.title, lede: state.lede || undefined, blocks: state.blocks }
          await this.client.updateArticle(slug, content)
          saved = true
          return { slug, created: false }
        },
      }

      const result = await tool.handle(args, handle)

      if (saved) {
        // 已存檔:即時草稿作廢(只在仍是剛才讀到的版本時刪,編輯器若剛好又改了就保留)。
        if (baseVersion > 0) await this.client.deleteLiveDraft(slug, baseVersion)
        return result
      }
      if (!changed) return result
      const put = await this.client.putLiveDraft(slug, state, baseVersion)
      if (put.ok) return result
      // 版本衝突:重新讀取後在最新內容上重跑。
    }
    throw new Error('文章正被網頁編輯器同時修改,重試幾次仍衝突;請稍候再試')
  }
}
