package model

import (
	"encoding/json"
	"time"
)

// BlogLiveDraft 是部落格文章的「即時草稿」:網頁編輯器與 MCP(web/mcp/blog-article)共用的一份未存檔文章狀態。
//
// 兩邊都用同一套編輯工具(web/src/blog/articleTools.ts)改文章,改完寫回這裡;另一邊輪詢 Version 看到變了就套用。
// 這不是文章本身:按「儲存」才會寫進 content_pages,存完編輯器會刪掉這筆。
//
// ArticleKey 是文章 slug,新文章(還沒有 slug)用 "__new__"(對齊前端 draftStore.NEW_ARTICLE_KEY)。
// Content 只放 {title, lede, blocks}(articleTools.ArticleState 的形狀),不含 palette/封面等編輯器其他欄位。
// Version 每次寫入加 1,寫入時要帶 baseVersion 做樂觀鎖,避免兩邊同時改時後寫的蓋掉先寫的。
// UpdatedBy 是 "editor" 或 "mcp",讓編輯器分辨「這是 MCP 改的」並提示使用者。
type BlogLiveDraft struct {
	ArticleKey string          `json:"articleKey"`
	Content    json.RawMessage `json:"content"`
	Version    int             `json:"version"`
	UpdatedBy  string          `json:"updatedBy"`
	UpdatedAt  time.Time       `json:"updatedAt"`
}
