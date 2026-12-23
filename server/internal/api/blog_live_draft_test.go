package api

// blog_live_draft_test.go 測文章即時草稿端點(見 blog_live_draft.go)。重用 blog_profile_test.go 的 fixture。
import (
	"net/http"
	"testing"
)

func liveDraftContent(title string) map[string]any {
	return map[string]any{"title": title, "lede": "", "blocks": []any{}}
}

func TestBlogLiveDraft_未登入被拒絕(t *testing.T) {
	f := newBlogProfileFixture(t)
	f.doNoAuth(t, "GET", "/v1/blog/live-drafts/__new__", nil, http.StatusUnauthorized)
	f.doNoAuth(t, "PUT", "/v1/blog/live-drafts/__new__", map[string]any{"content": liveDraftContent("x"), "source": "mcp"}, http.StatusUnauthorized)
}

func TestBlogLiveDraft_建立讀取與版本遞增(t *testing.T) {
	f := newBlogProfileFixture(t)
	f.do(t, "GET", "/v1/blog/live-drafts/kyoto", nil, http.StatusNoContent)

	got := f.do(t, "PUT", "/v1/blog/live-drafts/kyoto", map[string]any{"content": liveDraftContent("京都"), "baseVersion": 0, "source": "mcp"}, http.StatusOK)
	if got["version"] != float64(1) || got["updatedBy"] != "mcp" {
		t.Fatalf("第一次寫入應為 version 1、updatedBy mcp,得到 %v", got)
	}
	got = f.do(t, "PUT", "/v1/blog/live-drafts/kyoto", map[string]any{"content": liveDraftContent("京都二"), "baseVersion": 1, "source": "editor"}, http.StatusOK)
	if got["version"] != float64(2) {
		t.Fatalf("第二次寫入應為 version 2,得到 %v", got["version"])
	}
	got = f.do(t, "GET", "/v1/blog/live-drafts/kyoto", nil, http.StatusOK)
	content, _ := got["content"].(map[string]any)
	if content["title"] != "京都二" || got["updatedBy"] != "editor" {
		t.Fatalf("讀回內容不對: %v", got)
	}
}

func TestBlogLiveDraft_版本不符回409並附目前版本(t *testing.T) {
	f := newBlogProfileFixture(t)
	f.do(t, "PUT", "/v1/blog/live-drafts/__new__", map[string]any{"content": liveDraftContent("A"), "baseVersion": 0, "source": "editor"}, http.StatusOK)

	// 另一邊以為還沒有草稿(baseVersion 0)
	got := f.do(t, "PUT", "/v1/blog/live-drafts/__new__", map[string]any{"content": liveDraftContent("B"), "baseVersion": 0, "source": "mcp"}, http.StatusConflict)
	cur, _ := got["current"].(map[string]any)
	if cur["version"] != float64(1) {
		t.Fatalf("409 應附上目前版本 1,得到 %v", got)
	}
	// 帶過時版本
	f.do(t, "PUT", "/v1/blog/live-drafts/__new__", map[string]any{"content": liveDraftContent("B"), "baseVersion": 5, "source": "mcp"}, http.StatusConflict)
}

func TestBlogLiveDraft_輸入驗證與刪除(t *testing.T) {
	f := newBlogProfileFixture(t)
	f.do(t, "PUT", "/v1/blog/live-drafts/x", map[string]any{"content": "not-object", "source": "mcp"}, http.StatusBadRequest)
	f.do(t, "PUT", "/v1/blog/live-drafts/x", map[string]any{"content": liveDraftContent("x"), "source": "robot"}, http.StatusBadRequest)

	f.do(t, "PUT", "/v1/blog/live-drafts/x", map[string]any{"content": liveDraftContent("x"), "source": "mcp"}, http.StatusOK)
	// 帶過時版本:不刪
	f.do(t, "DELETE", "/v1/blog/live-drafts/x?version=9", nil, http.StatusNoContent)
	f.do(t, "GET", "/v1/blog/live-drafts/x", nil, http.StatusOK)
	f.do(t, "DELETE", "/v1/blog/live-drafts/x?version=abc", nil, http.StatusBadRequest)
	f.do(t, "DELETE", "/v1/blog/live-drafts/x?version=1", nil, http.StatusNoContent)
	f.do(t, "GET", "/v1/blog/live-drafts/x", nil, http.StatusNoContent)
}

func TestBlogLiveDraft_只能讀自己的草稿(t *testing.T) {
	f := newBlogProfileFixture(t)
	f.do(t, "PUT", "/v1/blog/live-drafts/mine", map[string]any{"content": liveDraftContent("x"), "source": "mcp"}, http.StatusOK)

	other, err := f.srv.store.CreatePasswordUser("usr_other_draft", "別人", "#000000", "other-draft@example.com", "hash")
	if err != nil {
		t.Fatalf("建立使用者: %v", err)
	}
	otherToken, err := f.srv.signer.Sign(other.ID, other.Name)
	if err != nil {
		t.Fatalf("簽 token: %v", err)
	}
	doRequest(t, f.routes, "GET", "/v1/blog/live-drafts/mine", nil, otherToken, http.StatusNoContent)
}
