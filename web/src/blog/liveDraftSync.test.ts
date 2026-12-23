import { describe, expect, it, vi } from 'vitest'
import type { BlogLiveDraft } from '../api'
import type { ArticleState } from './articleTools'
import { LiveDraftSync } from './liveDraftSync'

// 用記憶體模擬「編輯器畫面」與「後端即時草稿(含版本樂觀鎖)」。
function setup(initial: ArticleState = { title: 't', lede: '', blocks: [] }) {
  let local: ArticleState = initial
  let remote: BlogLiveDraft | null = null
  let beforePut: (() => void) | null = null
  const applied: { remote: BlogLiveDraft; before: ArticleState; conflict: boolean }[] = []
  const onDraftGone = vi.fn()

  function mcpWrites(s: Partial<ArticleState>) {
    const base = remote?.content ?? { title: initial.title, lede: initial.lede, blocks: initial.blocks }
    remote = {
      articleKey: 'a',
      content: { ...base, ...s } as BlogLiveDraft['content'],
      version: (remote?.version ?? 0) + 1,
      updatedBy: 'mcp',
      updatedAt: '',
    }
  }

  const sync = new LiveDraftSync({
    fetch: async () => remote,
    put: async (content, base) => {
      const hook = beforePut
      beforePut = null
      hook?.()
      if ((remote?.version ?? 0) !== base) return { ok: false as const, current: remote }
      remote = { articleKey: 'a', content, version: base + 1, updatedBy: 'editor', updatedAt: '' }
      return { ok: true as const, draft: remote }
    },
    remove: async (version) => {
      if (remote?.version === version) remote = null
    },
    getLocal: () => local,
    applyRemote: (r, before, conflict) => {
      applied.push({ remote: r, before, conflict })
      local = r.content as ArticleState
    },
    onDraftGone,
  })

  return {
    sync,
    applied,
    onDraftGone,
    edit: (s: Partial<ArticleState>) => (local = { ...local, ...s }),
    local: () => local,
    remote: () => remote,
    mcpWrites,
    // mcpSaves:MCP 存檔後刪掉草稿。
    mcpSaves: () => (remote = null),
    mcpWritesBeforeNextPut: (s: Partial<ArticleState>) => (beforePut = () => mcpWrites(s)),
  }
}

describe('LiveDraftSync', () => {
  it('沒有修改時不寫入', async () => {
    const t = setup()
    await t.sync.tick()
    expect(t.remote()).toBeNull()
  })

  it('本機修改推上去,之後同樣內容不重複寫', async () => {
    const t = setup()
    t.edit({ title: '新標題' })
    await t.sync.tick()
    expect(t.remote()?.version).toBe(1)
    expect(t.remote()?.content.title).toBe('新標題')
    await t.sync.tick()
    expect(t.remote()?.version).toBe(1)
  })

  it('MCP 的修改套用到編輯器,可復原到套用前的內容;套用後不會再推回去', async () => {
    const t = setup()
    t.mcpWrites({ lede: 'MCP 寫的引言' })
    await t.sync.tick()
    expect(t.local().lede).toBe('MCP 寫的引言')
    expect(t.applied).toHaveLength(1)
    expect(t.applied[0].conflict).toBe(false)
    expect(t.applied[0].before.lede).toBe('')
    await t.sync.tick()
    expect(t.remote()?.version).toBe(1)
  })

  it('本機有沒推上去的修改時 MCP 也改了:以遠端為準並標示衝突,復原可回到使用者的版本', async () => {
    const t = setup()
    t.edit({ title: '使用者改的' })
    t.mcpWrites({ lede: 'MCP 改的' })
    await t.sync.tick()
    expect(t.applied[0].conflict).toBe(true)
    expect(t.applied[0].before.title).toBe('使用者改的')
    expect(t.local().lede).toBe('MCP 改的')
  })

  it('推上去時撞版本:改為套用遠端', async () => {
    const t = setup()
    t.edit({ title: '使用者改的' })
    t.mcpWritesBeforeNextPut({ lede: 'MCP 搶先' })
    await t.sync.tick()
    expect(t.applied).toHaveLength(1)
    expect(t.applied[0].conflict).toBe(true)
    expect(t.local().lede).toBe('MCP 搶先')
  })

  it('MCP 存檔刪掉草稿後,下一輪通知編輯器;之後本機修改從新草稿開始', async () => {
    const t = setup()
    t.mcpWrites({ title: 'MCP' })
    await t.sync.tick()
    t.mcpSaves()
    await t.sync.tick()
    expect(t.onDraftGone).toHaveBeenCalledTimes(1)

    t.edit({ lede: '再改' })
    await t.sync.tick()
    expect(t.remote()?.version).toBe(1)
    expect(t.remote()?.updatedBy).toBe('editor')
  })

  it('編輯器存檔(markSaved)刪掉自己看到的那個版本', async () => {
    const t = setup()
    t.edit({ title: 'x' })
    await t.sync.tick()
    await t.sync.markSaved()
    expect(t.remote()).toBeNull()
    await t.sync.tick()
    expect(t.onDraftGone).not.toHaveBeenCalled()
  })
})
