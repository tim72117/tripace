package api

// oauth_test.go 測遠端 MCP 的 OAuth 流程(見 oauth.go):註冊 → authorize → 核准 → 換 token
// → 用 token 打部落格 API / 被擋在其他 API 外 → refresh 輪替與重放偵測。

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/tim72117/tripace/internal/auth"
	"github.com/tim72117/tripace/internal/store"
)

const (
	testRedirect = "https://claude.ai/api/mcp/auth_callback"
	testVerifier = "dBjftJeZ4CVP-mJ92K9VjF4JvsCcDJ1yP3Aq8F1tNwUaaaaa"
	testIssuer   = "http://example.com"
)

type oauthFixture struct {
	srv       *Server
	routes    http.Handler
	userToken string
	userID    string
}

func newOAuthFixture(t *testing.T) *oauthFixture {
	t.Helper()
	t.Setenv("OAUTH_ISSUER", "")
	st := store.OpenTest(t)
	s := New(st, auth.NewSigner("test-secret", time.Hour), true, "")
	user, err := st.CreatePasswordUser("usr_mcp", "MCP 測試員", "#8C7B6A", "mcp@example.com", "hash")
	if err != nil {
		t.Fatalf("CreatePasswordUser: %v", err)
	}
	tok, _ := s.signer.Sign(user.ID, user.Name)
	return &oauthFixture{srv: s, routes: s.Routes(), userToken: tok, userID: user.ID}
}

func (f *oauthFixture) send(t *testing.T, req *http.Request) *httptest.ResponseRecorder {
	t.Helper()
	rec := httptest.NewRecorder()
	f.routes.ServeHTTP(rec, req)
	return rec
}

func (f *oauthFixture) register(t *testing.T) string {
	t.Helper()
	body, _ := json.Marshal(map[string]any{"client_name": "Claude", "redirect_uris": []string{testRedirect}})
	rec := f.send(t, httptest.NewRequest("POST", "/oauth/register", bytes.NewReader(body)))
	if rec.Code != http.StatusCreated {
		t.Fatalf("register → %d: %s", rec.Code, rec.Body.String())
	}
	var got map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &got)
	return got["client_id"].(string)
}

func authorizeURL(clientID string, extra url.Values) string {
	q := url.Values{
		"response_type": {"code"}, "client_id": {clientID}, "redirect_uri": {testRedirect},
		"state": {"xyz"}, "code_challenge": {pkceS256(testVerifier)}, "code_challenge_method": {"S256"},
		"scope": {"mcp:blog offline_access"}, "resource": {testIssuer + "/mcp"},
	}
	for k, v := range extra {
		q[k] = v
	}
	return "/oauth/authorize?" + q.Encode()
}

// authorizeAndApprove 走 authorize → 核准,回傳授權碼。
func (f *oauthFixture) authorizeAndApprove(t *testing.T, clientID string) string {
	t.Helper()
	rec := f.send(t, httptest.NewRequest("GET", authorizeURL(clientID, nil), nil))
	if rec.Code != http.StatusFound {
		t.Fatalf("authorize → %d: %s", rec.Code, rec.Body.String())
	}
	loc, _ := url.Parse(rec.Header().Get("Location"))
	if loc.Path != "/oauth/consent" {
		t.Fatalf("應導到核准頁,got %s", loc)
	}
	reqID := loc.Query().Get("request")

	rec = f.send(t, httptest.NewRequest("GET", "/v1/oauth/requests/"+reqID, nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"redirectHost":"claude.ai"`) {
		t.Fatalf("核准頁資訊 → %d: %s", rec.Code, rec.Body.String())
	}

	// 未登入不能核准。
	if rec := f.send(t, httptest.NewRequest("POST", "/v1/oauth/requests/"+reqID+"/approve", nil)); rec.Code != http.StatusUnauthorized {
		t.Fatalf("未登入核准應 401,got %d", rec.Code)
	}
	req := httptest.NewRequest("POST", "/v1/oauth/requests/"+reqID+"/approve", nil)
	req.Header.Set("Authorization", "Bearer "+f.userToken)
	rec = f.send(t, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("approve → %d: %s", rec.Code, rec.Body.String())
	}
	var got map[string]string
	_ = json.Unmarshal(rec.Body.Bytes(), &got)
	cb, _ := url.Parse(got["redirectUrl"])
	if cb.Host != "claude.ai" || cb.Query().Get("state") != "xyz" || cb.Query().Get("code") == "" {
		t.Fatalf("回呼網址不符: %s", got["redirectUrl"])
	}
	// 同一個核准連結不能用第二次。
	req = httptest.NewRequest("POST", "/v1/oauth/requests/"+reqID+"/approve", nil)
	req.Header.Set("Authorization", "Bearer "+f.userToken)
	if rec := f.send(t, req); rec.Code != http.StatusNotFound {
		t.Fatalf("重複核准應 404,got %d", rec.Code)
	}
	return cb.Query().Get("code")
}

func (f *oauthFixture) token(t *testing.T, form url.Values) (int, map[string]any) {
	t.Helper()
	req := httptest.NewRequest("POST", "/oauth/token", strings.NewReader(form.Encode()))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	rec := f.send(t, req)
	var got map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &got)
	return rec.Code, got
}

func codeForm(clientID, code string) url.Values {
	return url.Values{
		"grant_type": {"authorization_code"}, "client_id": {clientID}, "code": {code},
		"redirect_uri": {testRedirect}, "code_verifier": {testVerifier}, "resource": {testIssuer + "/mcp"},
	}
}

func TestOAuthMetadata(t *testing.T) {
	f := newOAuthFixture(t)
	rec := f.send(t, httptest.NewRequest("GET", "/.well-known/oauth-authorization-server", nil))
	var as map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &as)
	if as["issuer"] != testIssuer || as["token_endpoint"] != testIssuer+"/oauth/token" {
		t.Fatalf("AS metadata 不符: %v", as)
	}
	if methods, _ := as["code_challenge_methods_supported"].([]any); len(methods) != 1 || methods[0] != "S256" {
		t.Fatalf("必須宣告 S256: %v", as)
	}
	rec = f.send(t, httptest.NewRequest("GET", "/.well-known/oauth-protected-resource/mcp", nil))
	var prm map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &prm)
	if prm["resource"] != testIssuer+"/mcp" {
		t.Fatalf("PRM resource 不符: %v", prm)
	}

	t.Setenv("OAUTH_ISSUER", "https://tripace.io/")
	rec = f.send(t, httptest.NewRequest("GET", "/.well-known/oauth-protected-resource", nil))
	if !strings.Contains(rec.Body.String(), `"resource":"https://tripace.io/mcp"`) {
		t.Fatalf("設了 OAUTH_ISSUER 應以它為準: %s", rec.Body.String())
	}
}

func TestOAuthRegister_拒絕不安全的回呼網址(t *testing.T) {
	f := newOAuthFixture(t)
	for _, uris := range [][]string{
		{}, {"http://evil.example.com/cb"}, {"https://a.example.com/cb#frag"}, {"javascript:alert(1)"},
	} {
		body, _ := json.Marshal(map[string]any{"redirect_uris": uris})
		if rec := f.send(t, httptest.NewRequest("POST", "/oauth/register", bytes.NewReader(body))); rec.Code != http.StatusBadRequest {
			t.Fatalf("%v 應被拒絕,got %d", uris, rec.Code)
		}
	}
	body, _ := json.Marshal(map[string]any{"redirect_uris": []string{"http://127.0.0.1:33418/callback"}})
	if rec := f.send(t, httptest.NewRequest("POST", "/oauth/register", bytes.NewReader(body))); rec.Code != http.StatusCreated {
		t.Fatalf("loopback http 應允許,got %d", rec.Code)
	}
}

func TestOAuthAuthorize_驗證請求(t *testing.T) {
	f := newOAuthFixture(t)
	clientID := f.register(t)

	// client_id / redirect_uri 不對:不導回,直接 400。
	if rec := f.send(t, httptest.NewRequest("GET", authorizeURL("nope", nil), nil)); rec.Code != http.StatusBadRequest {
		t.Fatalf("無效 client 應 400,got %d", rec.Code)
	}
	if rec := f.send(t, httptest.NewRequest("GET", authorizeURL(clientID, url.Values{"redirect_uri": {"https://evil.example.com/cb"}}), nil)); rec.Code != http.StatusBadRequest {
		t.Fatalf("未註冊的 redirect_uri 應 400,got %d", rec.Code)
	}
	// 其他錯誤導回帶 error。
	cases := map[string]url.Values{
		"invalid_request": {"code_challenge_method": {"plain"}},
		"invalid_target":  {"resource": {"https://other.example.com/mcp"}},
		"invalid_scope":   {"scope": {"admin"}},
	}
	for want, extra := range cases {
		rec := f.send(t, httptest.NewRequest("GET", authorizeURL(clientID, extra), nil))
		loc, _ := url.Parse(rec.Header().Get("Location"))
		if rec.Code != http.StatusFound || loc.Host != "claude.ai" || loc.Query().Get("error") != want || loc.Query().Get("state") != "xyz" {
			t.Fatalf("%s: got %d %s", want, rec.Code, rec.Header().Get("Location"))
		}
	}
}

func TestOAuth_完整流程與token使用範圍(t *testing.T) {
	f := newOAuthFixture(t)
	clientID := f.register(t)
	code := f.authorizeAndApprove(t, clientID)

	// PKCE 錯誤不發 token,而且授權碼不會因此作廢(沒有 verifier 的人不能把它用掉),
	// 正牌用戶端接著用同一個授權碼仍換得到。
	bad := codeForm(clientID, code)
	bad.Set("code_verifier", strings.Repeat("a", 43))
	if status, _ := f.token(t, bad); status != http.StatusBadRequest {
		t.Fatalf("錯誤 verifier 應 400,got %d", status)
	}
	wrongRedirect := codeForm(clientID, code)
	wrongRedirect.Set("redirect_uri", "https://evil.example/cb")
	if status, _ := f.token(t, wrongRedirect); status != http.StatusBadRequest {
		t.Fatalf("錯誤 redirect_uri 應 400,got %d", status)
	}

	status, tok := f.token(t, codeForm(clientID, code))
	if status != http.StatusOK || tok["token_type"] != "Bearer" || tok["refresh_token"] == nil {
		t.Fatalf("換 token → %d %v", status, tok)
	}
	access := tok["access_token"].(string)

	// 授權碼重複使用:拒絕,且作廢已發出的 refresh token。
	if status, _ := f.token(t, codeForm(clientID, code)); status != http.StatusBadRequest {
		t.Fatalf("重複使用授權碼應 400,got %d", status)
	}
	if status, _ := f.token(t, url.Values{"grant_type": {"refresh_token"}, "client_id": {clientID}, "refresh_token": {tok["refresh_token"].(string)}}); status != http.StatusBadRequest {
		t.Fatalf("授權碼重放後 refresh token 應已作廢,got %d", status)
	}

	call := func(method, path, token string) int {
		req := httptest.NewRequest(method, path, nil)
		req.Header.Set("Authorization", "Bearer "+token)
		return f.send(t, req).Code
	}
	if c := call("GET", "/v1/blog/photos", access); c != http.StatusOK {
		t.Fatalf("MCP token 打部落格照片列表應 200,got %d", c)
	}
	if c := call("GET", "/v1/trips", access); c != http.StatusForbidden {
		t.Fatalf("MCP token 打行程 API 應 403,got %d", c)
	}
	if c := call("DELETE", "/v1/blog/articles/x", access); c != http.StatusForbidden {
		t.Fatalf("MCP token 不能刪文章,got %d", c)
	}
	if c := call("GET", "/v1/me", access); c != http.StatusForbidden {
		t.Fatalf("MCP token 打 /v1/me 應 403,got %d", c)
	}
	// 一般 Verify 不接受 MCP token(例如 /internal/* 的 internalAuth)。
	if _, err := f.srv.signer.Verify(access); err == nil {
		t.Fatalf("一般 Verify 不該接受 MCP token")
	}
}

func TestOAuth_refresh輪替與重放偵測(t *testing.T) {
	f := newOAuthFixture(t)
	clientID := f.register(t)
	_, tok := f.token(t, codeForm(clientID, f.authorizeAndApprove(t, clientID)))
	r1 := tok["refresh_token"].(string)

	refresh := func(rt string) (int, map[string]any) {
		return f.token(t, url.Values{"grant_type": {"refresh_token"}, "client_id": {clientID}, "refresh_token": {rt}})
	}
	status, tok2 := refresh(r1)
	if status != http.StatusOK || tok2["refresh_token"] == r1 {
		t.Fatalf("refresh → %d %v", status, tok2)
	}
	r2 := tok2["refresh_token"].(string)
	// 舊的 r1 再被使用:拒絕,且整個 family(含 r2)作廢。
	if status, _ := refresh(r1); status != http.StatusBadRequest {
		t.Fatalf("重放舊 refresh token 應 400,got %d", status)
	}
	if status, _ := refresh(r2); status != http.StatusBadRequest {
		t.Fatalf("重放後新 token 也應作廢,got %d", status)
	}
	// 別的 client 不能用。
	other := f.register(t)
	_, tok3 := f.token(t, codeForm(clientID, f.authorizeAndApprove(t, clientID)))
	if status, _ := f.token(t, url.Values{"grant_type": {"refresh_token"}, "client_id": {other}, "refresh_token": {tok3["refresh_token"].(string)}}); status != http.StatusBadRequest {
		t.Fatalf("別的 client 用 refresh token 應 400,got %d", status)
	}
}

func TestOAuth_沒要offline_access就不發refresh_token(t *testing.T) {
	f := newOAuthFixture(t)
	clientID := f.register(t)
	rec := f.send(t, httptest.NewRequest("GET", authorizeURL(clientID, url.Values{"scope": {"mcp:blog"}}), nil))
	loc, _ := url.Parse(rec.Header().Get("Location"))
	req := httptest.NewRequest("POST", "/v1/oauth/requests/"+loc.Query().Get("request")+"/approve", nil)
	req.Header.Set("Authorization", "Bearer "+f.userToken)
	var got map[string]string
	_ = json.Unmarshal(f.send(t, req).Body.Bytes(), &got)
	cb, _ := url.Parse(got["redirectUrl"])
	status, tok := f.token(t, codeForm(clientID, cb.Query().Get("code")))
	if status != http.StatusOK || tok["refresh_token"] != nil || tok["scope"] != "mcp:blog" {
		t.Fatalf("→ %d %v", status, tok)
	}
}

func TestOAuthDeny_導回帶access_denied(t *testing.T) {
	f := newOAuthFixture(t)
	clientID := f.register(t)
	rec := f.send(t, httptest.NewRequest("GET", authorizeURL(clientID, nil), nil))
	loc, _ := url.Parse(rec.Header().Get("Location"))
	rec = f.send(t, httptest.NewRequest("POST", "/v1/oauth/requests/"+loc.Query().Get("request")+"/deny", nil))
	var got map[string]string
	_ = json.Unmarshal(rec.Body.Bytes(), &got)
	cb, _ := url.Parse(got["redirectUrl"])
	if cb.Query().Get("error") != "access_denied" || cb.Query().Get("state") != "xyz" {
		t.Fatalf("拒絕後回呼不符: %v", got)
	}
}

func TestMCPProxy_未授權回401並指向resource_metadata(t *testing.T) {
	f := newOAuthFixture(t)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("upstream:" + r.URL.Path))
	}))
	t.Cleanup(upstream.Close)
	f.srv.mcpProxy = newMCPProxy(upstream.URL)

	rec := f.send(t, httptest.NewRequest("POST", "/mcp", nil))
	if rec.Code != http.StatusUnauthorized || !strings.Contains(rec.Header().Get("WWW-Authenticate"), `resource_metadata="`+testIssuer+`/.well-known/oauth-protected-resource/mcp"`) {
		t.Fatalf("→ %d %q", rec.Code, rec.Header().Get("WWW-Authenticate"))
	}
	// 一般登入 token 不能用在 /mcp。
	req := httptest.NewRequest("POST", "/mcp", nil)
	req.Header.Set("Authorization", "Bearer "+f.userToken)
	if rec := f.send(t, req); rec.Code != http.StatusUnauthorized {
		t.Fatalf("一般 token 打 /mcp 應 401,got %d", rec.Code)
	}
	access, _ := f.srv.signer.SignAudience(f.userID, "x", testIssuer+"/mcp", ScopeMCPBlog, time.Minute)
	req = httptest.NewRequest("POST", "/mcp", nil)
	req.Header.Set("Authorization", "Bearer "+access)
	if rec := f.send(t, req); rec.Code != http.StatusOK || rec.Body.String() != "upstream:/mcp" {
		t.Fatalf("有效 token 應轉接到 MCP 服務,got %d %s", rec.Code, rec.Body.String())
	}
	// audience 不同(別的網站發的)不接受。
	wrong, _ := f.srv.signer.SignAudience(f.userID, "x", "https://other.example.com/mcp", ScopeMCPBlog, time.Minute)
	req = httptest.NewRequest("POST", "/mcp", nil)
	req.Header.Set("Authorization", "Bearer "+wrong)
	if rec := f.send(t, req); rec.Code != http.StatusUnauthorized {
		t.Fatalf("audience 不符應 401,got %d", rec.Code)
	}
}

// 正式環境(非 devMode)沒設 OAUTH_ISSUER:不依 Host 推 issuer,整套 OAuth 與 /mcp 回 503。
func TestOAuth_正式環境沒設issuer就停用(t *testing.T) {
	t.Setenv("OAUTH_ISSUER", "")
	st := store.OpenTest(t)
	s := New(st, auth.NewSigner("test-secret", time.Hour), false, "")
	routes := s.Routes()
	for _, tc := range []struct{ method, path string }{
		{"GET", "/.well-known/oauth-authorization-server"},
		{"GET", "/.well-known/oauth-protected-resource/mcp"},
		{"POST", "/oauth/register"},
		{"GET", "/oauth/authorize"},
		{"POST", "/oauth/token"},
		{"POST", "/mcp"},
	} {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(tc.method, tc.path, nil)
		req.Host = "attacker.example"
		routes.ServeHTTP(rec, req)
		if rec.Code != http.StatusServiceUnavailable {
			t.Errorf("%s %s → %d,want 503", tc.method, tc.path, rec.Code)
		}
		if strings.Contains(rec.Body.String(), "attacker.example") {
			t.Errorf("%s %s 回應不該帶出請求的 Host", tc.method, tc.path)
		}
	}

	t.Setenv("OAUTH_ISSUER", "https://tripace.example")
	rec := httptest.NewRecorder()
	routes.ServeHTTP(rec, httptest.NewRequest("GET", "/.well-known/oauth-authorization-server", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"issuer":"https://tripace.example"`) {
		t.Fatalf("設了 OAUTH_ISSUER 應正常 → %d %s", rec.Code, rec.Body.String())
	}
}
