import { describe, expect, it } from 'vitest'
import { addBlock, getArticle, saveArticle, setMeta } from '../../src/blog/articleTools'
import type { ArticleState } from '../../src/blog/articleTools'
import type { UploadedPhoto } from '../../src/api'
import { ArticleSession } from './session'
import type { LiveDraft, MyArticle, PutResult, TripaceClient } from './tripaceClient'

// FakeClient:用記憶體模擬後端的文章與即時草稿(含版本樂觀鎖)。
class FakeClient {
  articles = new Map<string, MyArticle>()
  drafts = new Map<string, LiveDraft>()
  photos: UploadedPhoto[] = []
  // beforePut:模擬「讀完草稿、寫回之前,編輯器剛好也改了」。
  beforePut: (() => void) | null = null

  async listArticles() {
    return [...this.articles.values()]
  }
  async getArticle(slug: string) {
    return this.articles.get(slug) ?? null
  }
  async createArticle(slug: string, content: Record<string, unknown>) {
    const a: MyArticle = { slug, status: 'draft', content, title: String(content.title ?? '') }
    this.articles.set(slug, a)
    return a
  }
  async updateArticle(slug: string, content: Record<string, unknown>) {
    const a = this.articles.get(slug)!
    this.articles.set(slug, { ...a, content })
  }
  async listPhotos() {
    return this.photos
  }
  async getLiveDraft(key: string) {
    return this.drafts.get(key) ?? null
  }
  async putLiveDraft(key: string, content: ArticleState, baseVersion: number): Promise<PutResult> {
    const hook = this.beforePut
    this.beforePut = null
    hook?.()
    const cur = this.drafts.get(key)
    if ((cur?.version ?? 0) !== baseVersion) return { ok: false, current: cur ?? null }
    const draft: LiveDraft = { articleKey: key, content, version: baseVersion + 1, updatedBy: 'mcp', updatedAt: '' }
    this.drafts.set(key, draft)
    return { ok: true, draft }
  }
  async deleteLiveDraft(key: string, version?: number) {
    const cur = this.drafts.get(key)
    if (cur && (version === undefined || cur.version === version)) this.drafts.delete(key)
  }
}

function setup() {
  const fake = new FakeClient()
  const session = new ArticleSession(fake as unknown as TripaceClient)
  return { fake, session }
}

describe('ArticleSession', () => {
  it('沒有先 open_article 就呼叫工具會要求先選文章', async () => {
    const { session } = setup()
    await expect(session.runTool(getArticle, {})).rejects.toThrow('open_article')
  })

  it('open_article:不存在且沒帶 create 會報錯;帶 create 會建立空白草稿', async () => {
    const { fake, session } = setup()
    await expect(session.openArticle({ slug: 'kyoto' })).rejects.toThrow('create: true')
    const r = await session.openArticle({ slug: 'kyoto', create: true, title: '京都' })
    expect(r).toMatchObject({ slug: 'kyoto', created: true, title: '京都', blocks: 0, unsavedChanges: false })
    expect(fake.articles.get('kyoto')?.status).toBe('draft')
  })

  it('工具修改寫進即時草稿,不動已存的文章;沒有草稿時以已存內容為起點', async () => {
    const { fake, session } = setup()
    fake.articles.set('a', { slug: 'a', status: 'draft', content: { title: '原標題', blocks: [], palette: 'warm' } })
    await session.openArticle({ slug: 'a' })
    await session.runTool(addBlock, { kind: 'paragraph', text: '第一段' })

    const d = fake.drafts.get('a')!
    expect(d.version).toBe(1)
    expect(d.content.title).toBe('原標題')
    expect(d.content.blocks).toHaveLength(1)
    expect((fake.articles.get('a')!.content as { blocks: unknown[] }).blocks).toHaveLength(0)
  })

  it('讀取類工具不寫草稿', async () => {
    const { fake, session } = setup()
    fake.articles.set('a', { slug: 'a', status: 'draft', content: { title: 't', blocks: [] } })
    await session.openArticle({ slug: 'a' })
    await session.runTool(getArticle, {})
    expect(fake.drafts.size).toBe(0)
  })

  it('寫回時版本衝突:在編輯器的最新內容上重跑,兩邊的修改都保留', async () => {
    const { fake, session } = setup()
    fake.articles.set('a', { slug: 'a', status: 'draft', content: { title: 't', blocks: [] } })
    fake.drafts.set('a', { articleKey: 'a', content: { title: 't', lede: '', blocks: [] }, version: 1, updatedBy: 'editor', updatedAt: '' })
    await session.openArticle({ slug: 'a' })
    fake.beforePut = () => {
      fake.drafts.set('a', { articleKey: 'a', content: { title: 't', lede: '使用者剛打的引言', blocks: [] }, version: 2, updatedBy: 'editor', updatedAt: '' })
    }
    await session.runTool(setMeta, { title: 'MCP 標題' })

    const d = fake.drafts.get('a')!
    expect(d.version).toBe(3)
    expect(d.content.title).toBe('MCP 標題')
    expect(d.content.lede).toBe('使用者剛打的引言')
  })

  it('save_article:合併寫回文章(保留其他欄位)並刪除即時草稿', async () => {
    const { fake, session } = setup()
    fake.articles.set('a', { slug: 'a', status: 'draft', content: { title: 'old', blocks: [], palette: 'warm' } })
    await session.openArticle({ slug: 'a' })
    await session.runTool(setMeta, { title: '新標題' })
    await session.runTool(addBlock, { kind: 'paragraph', text: '內文' })
    await session.runTool(saveArticle, {})

    const content = fake.articles.get('a')!.content as Record<string, unknown>
    expect(content).toMatchObject({ title: '新標題', palette: 'warm' })
    expect(content.blocks).toHaveLength(1)
    expect(fake.drafts.has('a')).toBe(false)
  })

  it('save_article:有只存在瀏覽器的待上傳圖片時拒絕存檔', async () => {
    const { fake, session } = setup()
    fake.articles.set('a', { slug: 'a', status: 'draft', content: { title: 't', blocks: [] } })
    fake.drafts.set('a', {
      articleKey: 'a',
      content: { title: 't', lede: '', blocks: [{ id: 'b1', kind: 'image', photoId: 'staged:x', alt: 'x', width: 'column', float: 'none' } as never] },
      version: 1,
      updatedBy: 'editor',
      updatedAt: '',
    })
    await session.openArticle({ slug: 'a' })
    await expect(session.runTool(saveArticle, {})).rejects.toThrow('還沒上傳的圖片')
    expect(fake.drafts.has('a')).toBe(true)
  })

  it('save_article:已發佈的文章沿用共用工具的保護,不讓 MCP 直接覆蓋', async () => {
    const { fake, session } = setup()
    fake.articles.set('a', { slug: 'a', status: 'published', content: { title: 't', blocks: [] } })
    await session.openArticle({ slug: 'a' })
    await expect(session.runTool(saveArticle, {})).rejects.toThrow('已發佈')
  })
})
