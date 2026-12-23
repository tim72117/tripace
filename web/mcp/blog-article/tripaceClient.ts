// tripaceClient——MCP 服務呼叫 tripace 後端用的最小 HTTP client(Node 端,不能用 web/src/api.ts:那份依賴瀏覽器)。
//
// 身分:環境變數 TRIPACE_TOKEN;沒設時讀 tripace-cli 登入後快取的 token(server/cmd/cli/token.go:
// <使用者設定目錄>/tripace/token-<sha256(apiBase)>),所以先跑過 `tripace-cli -api <同一個網址> login --web` 就能用。
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ArticleState } from '../../src/blog/articleTools'
import type { UploadedPhoto } from '../../src/api'

export const DEFAULT_API_BASE = 'https://tripace.io'

export interface LiveDraft {
  articleKey: string
  content: ArticleState
  version: number
  updatedBy: string
  updatedAt: string
}

export interface MyArticle {
  slug: string
  title?: string
  status: 'draft' | 'published'
  content?: Record<string, unknown>
  updatedAt?: string
}

export type PutResult = { ok: true; draft: LiveDraft } | { ok: false; current: LiveDraft | null }

export class TripaceHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: unknown,
  ) {
    super(message)
    this.name = 'TripaceHttpError'
  }
}

// userConfigDir:對齊 Go 的 os.UserConfigDir(CLI 存 token 的位置)。
export function userConfigDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') {
    if (!env.APPDATA) throw new Error('找不到 %AppData%')
    return env.APPDATA
  }
  if (platform === 'darwin') return join(homedir(), 'Library', 'Application Support')
  return env.XDG_CONFIG_HOME || join(homedir(), '.config')
}

export function cliTokenPath(apiBase: string, configDir = userConfigDir()): string {
  const hash = createHash('sha256').update(apiBase).digest('hex')
  return join(configDir, 'tripace', `token-${hash}`)
}

export function resolveToken(apiBase: string, env: NodeJS.ProcessEnv = process.env): string {
  if (env.TRIPACE_TOKEN?.trim()) return env.TRIPACE_TOKEN.trim()
  const path = cliTokenPath(apiBase, userConfigDir(env))
  try {
    return readFileSync(path, 'utf8').trim()
  } catch {
    throw new Error(`找不到登入憑證:請設定 TRIPACE_TOKEN,或先執行 tripace-cli -api ${apiBase} login --web`)
  }
}

export class TripaceClient {
  constructor(
    private readonly apiBase: string,
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.fetchImpl(this.apiBase.replace(/\/+$/, '') + path, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    const text = await res.text()
    let parsed: unknown = null
    if (text) {
      try {
        parsed = JSON.parse(text)
      } catch {
        parsed = null
      }
    }
    if (!res.ok) {
      const msg = (parsed as { error?: { message?: string } } | null)?.error?.message ?? `HTTP ${res.status}`
      throw new TripaceHttpError(msg, res.status, parsed)
    }
    return parsed as T
  }

  async listArticles(): Promise<MyArticle[]> {
    return (await this.request<{ contentPages: MyArticle[] }>('GET', '/v1/blog/articles')).contentPages
  }

  // getArticle:沒有這篇時回 null。
  async getArticle(slug: string): Promise<MyArticle | null> {
    try {
      return await this.request<MyArticle>('GET', `/v1/blog/articles/${encodeURIComponent(slug)}`)
    } catch (e) {
      if (e instanceof TripaceHttpError && e.status === 404) return null
      throw e
    }
  }

  createArticle(slug: string, content: Record<string, unknown>): Promise<MyArticle> {
    return this.request<MyArticle>('POST', '/v1/blog/articles', { slug, content })
  }

  async updateArticle(slug: string, content: Record<string, unknown>): Promise<void> {
    await this.request('PUT', `/v1/blog/articles/${encodeURIComponent(slug)}`, { content })
  }

  async listPhotos(): Promise<UploadedPhoto[]> {
    return (await this.request<{ photos: UploadedPhoto[] }>('GET', '/v1/blog/photos')).photos
  }

  async setPhotoNote(photoId: string, note: string): Promise<void> {
    await this.request('PATCH', `/v1/blog/photos/${encodeURIComponent(photoId)}/note`, { note })
  }

  // fetchImage:下載圖片縮圖(GCS 公開網址,不是 tripace API,所以不帶登入 token)回傳 base64 與 MIME。
  async fetchImage(url: string): Promise<{ data: string; mimeType: string; bytes: number }> {
    const res = await this.fetchImpl(url)
    if (!res.ok) throw new Error(`讀取圖片失敗(HTTP ${res.status})`)
    const mimeType = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
    const buf = Buffer.from(await res.arrayBuffer())
    return { data: buf.toString('base64'), mimeType, bytes: buf.length }
  }

  // getLiveDraft:沒有即時草稿時回 null。
  async getLiveDraft(key: string): Promise<LiveDraft | null> {
    try {
      return await this.request<LiveDraft>('GET', `/v1/blog/live-drafts/${encodeURIComponent(key)}`)
    } catch (e) {
      if (e instanceof TripaceHttpError && e.status === 404) return null
      throw e
    }
  }

  async putLiveDraft(key: string, content: ArticleState, baseVersion: number): Promise<PutResult> {
    try {
      const draft = await this.request<LiveDraft>('PUT', `/v1/blog/live-drafts/${encodeURIComponent(key)}`, {
        content,
        baseVersion,
        source: 'mcp',
      })
      return { ok: true, draft }
    } catch (e) {
      if (e instanceof TripaceHttpError && e.status === 409) {
        return { ok: false, current: ((e.body as { current?: LiveDraft } | null)?.current ?? null) }
      }
      throw e
    }
  }

  // deleteLiveDraft:帶 version 時只在仍是那個版本才刪(另一邊剛改過就保留)。
  async deleteLiveDraft(key: string, version?: number): Promise<void> {
    const q = version !== undefined ? `?version=${version}` : ''
    await this.request('DELETE', `/v1/blog/live-drafts/${encodeURIComponent(key)}${q}`)
  }
}
