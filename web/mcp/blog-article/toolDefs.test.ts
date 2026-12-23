import { describe, expect, it } from 'vitest'
import { createArticleTools } from '../../src/blog/articleTools'
import { buildInstructions, loadSharedToolDefs, sharedTools } from './toolDefs'
import { cliTokenPath } from './tripaceClient'

describe('toolDefs', () => {
  it('yaml 定義與 articleTools 實作一一對應(MCP 與網頁 AI 用同一套工具)', () => {
    const defs = loadSharedToolDefs()
    const map = sharedTools(defs)
    expect([...map.keys()].sort()).toEqual(createArticleTools().map((t) => t.name).sort())
    for (const { def } of map.values()) {
      expect(def.inputSchema.type).toBe('object')
      expect(def.description.length).toBeGreaterThan(0)
    }
  })

  it('yaml 少一個工具時拒絕啟動', () => {
    const defs = loadSharedToolDefs().filter((d) => d.name !== 'add_block')
    expect(() => sharedTools(defs)).toThrow('add_block')
  })

  it('說明包含 MCP 差異與網頁 AI 的完整規則', () => {
    const text = buildInstructions()
    expect(text).toContain('open_article')
    expect(text).toContain('# 排版準則')
  })
})

describe('cliTokenPath', () => {
  it('對齊 tripace-cli 的 token 檔名(sha256(apiBase))', () => {
    // 期望值是 sha256("https://tripace.io"),與 server/cmd/cli/token.go 的 tokenFileName 相同算法。
    expect(cliTokenPath('https://tripace.io', '/cfg').replace(/\\/g, '/')).toBe(
      '/cfg/tripace/token-04d34b8fe5022dc947f3d46f41ba0c04cd275d40b729b51a0b516c6f6569b7da',
    )
  })
})
