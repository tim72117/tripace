package api

// blog_live_draft.go——部落格文章即時草稿端點(見 model.BlogLiveDraft 的完整說明)。
//
// 網頁編輯器與 MCP(web/mcp/blog-article)都用這組端點讀寫同一份未存檔的文章狀態:
//   GET    /v1/blog/live-drafts/{key}  讀取;沒有時 204(無內容)
//   PUT    /v1/blog/live-drafts/{key}  寫入,body {content, baseVersion, source};版本不符回 409 並附上目前版本
//   DELETE /v1/blog/live-drafts/{key}  刪除(存檔或放棄變更後);帶 ?version=N 時只在仍是那個版本才刪
//
// key 是文章 slug,新文章用 "__new__"。身分完全來自 JWT,只能存取自己的草稿。

import (
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strconv"

	"github.com/tim72117/tripace/internal/store"
)

// liveDraftKeyPattern:slug 或 "__new__"。不限制成正式 slug 規則(編輯器允許中文 slug),只擋路徑分隔與過長。
var liveDraftKeyPattern = regexp.MustCompile(`^[^/\s]{1,200}$`)

// maxLiveDraftBytes:即時草稿 body 上限。文章只有文字與 photoId,正常遠低於此。
const maxLiveDraftBytes = 1 << 20

func (s *Server) handleBlogLiveDraftGet(w http.ResponseWriter, r *http.Request) {
	user, ok := s.requireRealUser(r)
	if !ok {
		writeErr(w, http.StatusUnauthorized, "unauthorized", "請先登入")
		return
	}
	key := r.PathValue("key")
	if !liveDraftKeyPattern.MatchString(key) {
		writeErr(w, http.StatusBadRequest, "invalid_input", "文章識別字格式錯誤")
		return
	}
	d, err := s.store.GetBlogLiveDraft(user.ID, key)
	if errors.Is(err, store.ErrNotFound) {
		// 204 而非 404:編輯器每 2 秒輪詢,「沒有草稿」是常態,回 404 會讓瀏覽器 console 每次都記一筆錯誤。
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "query_failed", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, d)
}

func (s *Server) handleBlogLiveDraftPut(w http.ResponseWriter, r *http.Request) {
	user, ok := s.requireRealUser(r)
	if !ok {
		writeErr(w, http.StatusUnauthorized, "unauthorized", "請先登入")
		return
	}
	key := r.PathValue("key")
	if !liveDraftKeyPattern.MatchString(key) {
		writeErr(w, http.StatusBadRequest, "invalid_input", "文章識別字格式錯誤")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxLiveDraftBytes)
	var body struct {
		Content     json.RawMessage `json:"content"`
		BaseVersion int             `json:"baseVersion"`
		Source      string          `json:"source"`
	}
	if !decode(w, r, &body) {
		return
	}
	if !isJSONObject(body.Content) {
		writeErr(w, http.StatusBadRequest, "invalid_input", "content 必須是 JSON 物件")
		return
	}
	if body.Source != "editor" && body.Source != "mcp" {
		writeErr(w, http.StatusBadRequest, "invalid_input", "source 必須是 editor 或 mcp")
		return
	}
	if body.BaseVersion < 0 {
		writeErr(w, http.StatusBadRequest, "invalid_input", "baseVersion 不可為負數")
		return
	}
	d, err := s.store.PutBlogLiveDraft(user.ID, key, string(body.Content), body.Source, body.BaseVersion)
	if errors.Is(err, store.ErrVersionConflict) {
		// 附上目前版本,呼叫端不必再多打一次 GET 就能在最新內容上重做。
		resp := map[string]any{
			"error": map[string]string{"code": "version_conflict", "message": "草稿已被另一邊修改,請以最新版本重做"},
		}
		if cur, getErr := s.store.GetBlogLiveDraft(user.ID, key); getErr == nil {
			resp["current"] = cur
		}
		writeJSON(w, http.StatusConflict, resp)
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "save_failed", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, d)
}

func (s *Server) handleBlogLiveDraftDelete(w http.ResponseWriter, r *http.Request) {
	user, ok := s.requireRealUser(r)
	if !ok {
		writeErr(w, http.StatusUnauthorized, "unauthorized", "請先登入")
		return
	}
	key := r.PathValue("key")
	if !liveDraftKeyPattern.MatchString(key) {
		writeErr(w, http.StatusBadRequest, "invalid_input", "文章識別字格式錯誤")
		return
	}
	version := 0
	if v := r.URL.Query().Get("version"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n <= 0 {
			writeErr(w, http.StatusBadRequest, "invalid_input", "version 必須是正整數")
			return
		}
		version = n
	}
	if err := s.store.DeleteBlogLiveDraft(user.ID, key, version); err != nil {
		writeErr(w, http.StatusInternalServerError, "delete_failed", err.Error())
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
