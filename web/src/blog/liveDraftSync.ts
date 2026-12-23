// liveDraftSync——網頁編輯器與後端「即時草稿」(/v1/blog/live-drafts)的雙向同步,讓 MCP(web/mcp/blog-article)的修改
// 即時出現在編輯器裡,編輯器裡的修改也讓 MCP 看得到。兩邊用的是同一套編輯工具(articleTools.ts),差別只在改的是
// 編輯器畫面(這裡)還是後端即時草稿(MCP)。
//
// 做法是輪詢(每 2 秒、分頁可見時):Cloud Run 多實例下不需要跨實例推播,實作也單純。每一輪:
//   1. 讀遠端草稿。版本比上次看到的新 → 套用到編輯器(可復原);使用者這段期間也有沒推上去的修改時視為衝突,
//      一樣以遠端為準,但復原會回到使用者的版本。
//   2. 遠端草稿不見了(MCP 或另一個分頁已存檔)→ 交給編輯器確認文章是否已存(onDraftGone)。
//   3. 本機內容跟上次同步的不同 → 以上次看到的版本為 baseVersion 推上去;撞版本就照 1 套用遠端。
// 只同步 title/lede/blocks(articleTools.ArticleState);色票、封面等其他欄位不經過即時草稿。
//
// 功能由 feature flag VITE_FEATURE_BLOG_MCP_SYNC=true 開啟(預設關閉)。
import { useEffect, useRef, useState } from 'react'
import * as api from '../api'
import type { ArticleEditorHandle, ArticleState } from './articleTools'

export const BLOG_MCP_SYNC_ENABLED = import.meta.env.VITE_FEATURE_BLOG_MCP_SYNC === 'true'

const POLL_MS = 2000

export interface LiveDraftSyncDeps {
  fetch(): Promise<api.BlogLiveDraft | null>
  put(content: ArticleState, baseVersion: number): ReturnType<typeof api.putBlogLiveDraft>
  remove(version: number): Promise<unknown>
  getLocal(): ArticleState
  // applyRemote:把遠端內容套進編輯器。localBefore=套用前的本機內容(供復原),conflict=本機有尚未推上去的修改被蓋掉。
  applyRemote(remote: api.BlogLiveDraft, localBefore: ArticleState, conflict: boolean): void
  onDraftGone(): void
}

function snapshot(s: ArticleState): string {
  return JSON.stringify({ title: s.title, lede: s.lede, blocks: s.blocks })
}

// LiveDraftSync:同步邏輯本體(不依賴 React,方便測試)。一篇文章一個實例。
export class LiveDraftSync {
  private lastVersion = 0
  private lastSynced: string
  private busy = false

  constructor(private readonly deps: LiveDraftSyncDeps) {
    this.lastSynced = snapshot(deps.getLocal())
  }

  async tick(): Promise<void> {
    if (this.busy) return
    this.busy = true
    try {
      const remote = await this.deps.fetch()
      if (remote && remote.version > this.lastVersion) {
        this.adopt(remote)
        return
      }
      if (!remote && this.lastVersion > 0) {
        this.lastVersion = 0
        this.lastSynced = snapshot(this.deps.getLocal())
        this.deps.onDraftGone()
        return
      }
      const local = this.deps.getLocal()
      const localSnap = snapshot(local)
      if (localSnap === this.lastSynced) return
      const r = await this.deps.put({ title: local.title, lede: local.lede, blocks: local.blocks }, this.lastVersion)
      if (r.ok) {
        this.lastVersion = r.draft.version
        this.lastSynced = localSnap
      } else if (r.current) {
        this.adopt(r.current)
      }
    } catch {
      // 網路或伺服器暫時失敗:這輪略過,下一輪再試。同步是附加功能,不打斷編輯。
    } finally {
      this.busy = false
    }
  }

  // markSaved:文章已存檔,即時草稿作廢。
  async markSaved(): Promise<void> {
    const v = this.lastVersion
    this.lastVersion = 0
    this.lastSynced = snapshot(this.deps.getLocal())
    if (v > 0) {
      try {
        await this.deps.remove(v)
      } catch {
        // 刪不掉不影響存檔本身;草稿內容與已存的相同,下次打開不會造成差異。
      }
    }
  }

  private adopt(remote: api.BlogLiveDraft) {
    this.lastVersion = remote.version
    const remoteSnap = snapshot(remote.content as ArticleState)
    const before = this.deps.getLocal()
    const beforeSnap = snapshot(before)
    if (remoteSnap !== beforeSnap) {
      this.deps.applyRemote(remote, before, beforeSnap !== this.lastSynced)
    }
    this.lastSynced = remoteSnap
  }
}

export interface LiveDraftNotice {
  text: string
  undo?: ArticleState
}

// useLiveDraftSync:編輯器用的 hook。key 為 null(新文章還沒有 slug)或 enabled=false 時不同步。
// onDraftGone 回傳要顯示的提示文字(null=不提示)。
export function useLiveDraftSync({
  cfg,
  key,
  enabled,
  handle,
  onDraftGone,
}: {
  cfg: api.ClientConfig
  key: string | null
  enabled: boolean
  handle: ArticleEditorHandle
  onDraftGone: () => Promise<string | null>
}) {
  const [notice, setNotice] = useState<LiveDraftNotice | null>(null)
  const syncRef = useRef<LiveDraftSync | null>(null)
  const latest = useRef({ cfg, handle, onDraftGone })
  latest.current = { cfg, handle, onDraftGone }

  useEffect(() => {
    if (!enabled || key === null) return
    const sync = new LiveDraftSync({
      fetch: () => api.fetchBlogLiveDraft(latest.current.cfg, key),
      put: (content, base) => api.putBlogLiveDraft(latest.current.cfg, key, content, base),
      remove: (version) => api.deleteBlogLiveDraft(latest.current.cfg, key, version),
      getLocal: () => latest.current.handle.getState(),
      applyRemote: (remote, before, conflict) => {
        latest.current.handle.setState(remote.content as ArticleState)
        const who = remote.updatedBy === 'mcp' ? 'MCP' : '另一個分頁'
        setNotice({
          text: conflict ? `${who}同時修改了文章,已載入最新版本` : `${who}已更新文章`,
          undo: before,
        })
      },
      onDraftGone: () => {
        void latest.current.onDraftGone().then((text) => {
          if (text) setNotice({ text })
        })
      },
    })
    syncRef.current = sync
    const run = () => {
      if (document.visibilityState === 'visible') void sync.tick()
    }
    run()
    const timer = setInterval(run, POLL_MS)
    return () => {
      clearInterval(timer)
      if (syncRef.current === sync) syncRef.current = null
    }
  }, [enabled, key])

  return {
    notice,
    dismiss: () => setNotice(null),
    // undo:回到套用遠端之前的內容;下一輪同步會把它推上去,MCP 那邊也會看到。
    undo: () => {
      if (notice?.undo) latest.current.handle.setState(notice.undo)
      setNotice(null)
    },
    markSaved: () => syncRef.current?.markSaved() ?? Promise.resolve(),
  }
}
