// oauth.go——遠端 MCP(https://<站台>/mcp)用的 OAuth 2.1 授權伺服器,依 MCP 授權規格
// (2025-11-25):
//
//   - GET  /.well-known/oauth-protected-resource[/mcp]  受保護資源描述(RFC 9728)
//   - GET  /.well-known/oauth-authorization-server      授權伺服器描述(RFC 8414)
//   - POST /oauth/register   動態註冊用戶端(RFC 7591),Claude 第一次連線時自動呼叫
//   - GET  /oauth/authorize  驗證請求後導到前端核准頁 /oauth/consent?request=<id>
//   - GET  /v1/oauth/requests/{id}          核准頁讀取「誰要存取、導回哪個網站」
//   - POST /v1/oauth/requests/{id}/approve  已登入使用者允許 → 回傳帶授權碼的回呼網址
//   - POST /v1/oauth/requests/{id}/deny     拒絕 → 回傳帶 access_denied 的回呼網址
//   - POST /oauth/token      授權碼(必須通過 PKCE S256)或 refresh token 換 access token
//
// access token 是限定 audience(<issuer>/mcp)與 scope(mcp:blog)的 JWT(auth.SignAudience),
// 一般的 Verify 不接受它;只有 mcpTokenGate 放行的部落格 API 與 /mcp 轉接認得它。
// 所以 MCP 拿到的 token 動不了行程、帳號等其他功能。
package api

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"regexp"
	"strings"
	"time"
	"unicode"

	"github.com/tim72117/tripace/internal/auth"
	"github.com/tim72117/tripace/internal/model"
	"github.com/tim72117/tripace/internal/store"
)

const (
	// ScopeMCPBlog:讀寫自己的部落格文章、照片、即時草稿。
	ScopeMCPBlog = "mcp:blog"
	// ScopeOfflineAccess:要求 refresh token(Claude 在 scopes_supported 有列出時會要求)。
	ScopeOfflineAccess = "offline_access"

	mcpAccessTokenTTL = time.Hour

	oauthRegisterWindow   = time.Hour
	oauthRegisterMaxCalls = 20
)

var oauthScopesSupported = []string{ScopeMCPBlog, ScopeOfflineAccess}

// pkceVerifierRE:RFC 7636 §4.1,43~128 個 unreserved 字元。
var pkceVerifierRE = regexp.MustCompile(`^[A-Za-z0-9\-._~]{43,128}$`)

// oauthIssuer 回傳授權伺服器的 issuer(也是 MCP 資源網址的前綴),不含結尾斜線。
// 正式環境用環境變數 OAUTH_ISSUER 固定(例如 https://tripace.io);沒設時(本機開發)
// 依這次請求的 Host 推出。token 的 audience 是 issuer+"/mcp",所以正式環境一定要設,
// 否則經由不同網域(例如 *.run.app)進來的請求會拿到不同 audience 的 token。
func oauthIssuer(r *http.Request) string {
	if v := configuredOAuthIssuer(); v != "" {
		return v
	}
	scheme := "http"
	if r.TLS != nil {
		scheme = "https"
	}
	return scheme + "://" + r.Host
}

func configuredOAuthIssuer() string {
	return strings.TrimSuffix(strings.TrimSpace(os.Getenv("OAUTH_ISSUER")), "/")
}

// oauthEnabled:正式環境(非 devMode)沒設 OAUTH_ISSUER 時,整套 OAuth 與 /mcp 停用(回 503)。
// 依請求 Host 推 issuer 只適合本機開發:正式環境在 TLS 終止的代理後面,推出來會是 http://,
// 跟 Claude 送來的 https resource 對不上;Host 標頭也能被偽造,讓描述檔指向別的網站。
func (s *Server) oauthEnabled(w http.ResponseWriter) bool {
	if s.devMode || configuredOAuthIssuer() != "" {
		return true
	}
	oauthError(w, http.StatusServiceUnavailable, "temporarily_unavailable", "遠端 MCP 尚未設定(缺少 OAUTH_ISSUER)")
	return false
}

// withOAuth 包住 OAuth/MCP 端點:沒啟用時回 503。
func (s *Server) withOAuth(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.oauthEnabled(w) {
			return
		}
		h(w, r)
	}
}

func mcpResourceURL(r *http.Request) string { return oauthIssuer(r) + "/mcp" }

func mcpResourceMetadataURL(r *http.Request) string {
	return oauthIssuer(r) + "/.well-known/oauth-protected-resource/mcp"
}

// GET /.well-known/oauth-protected-resource 與 /.well-known/oauth-protected-resource/mcp
func (s *Server) handleOAuthProtectedResource(w http.ResponseWriter, r *http.Request) {
	issuer := oauthIssuer(r)
	writeJSON(w, http.StatusOK, map[string]any{
		"resource":                 issuer + "/mcp",
		"authorization_servers":    []string{issuer},
		"scopes_supported":         oauthScopesSupported,
		"bearer_methods_supported": []string{"header"},
		"resource_name":            "Tripace 部落格",
	})
}

// GET /.well-known/oauth-authorization-server
func (s *Server) handleOAuthServerMetadata(w http.ResponseWriter, r *http.Request) {
	issuer := oauthIssuer(r)
	writeJSON(w, http.StatusOK, map[string]any{
		"issuer":                                issuer,
		"authorization_endpoint":                issuer + "/oauth/authorize",
		"token_endpoint":                        issuer + "/oauth/token",
		"registration_endpoint":                 issuer + "/oauth/register",
		"response_types_supported":              []string{"code"},
		"grant_types_supported":                 []string{"authorization_code", "refresh_token"},
		"code_challenge_methods_supported":      []string{"S256"},
		"token_endpoint_auth_methods_supported": []string{"none"},
		"scopes_supported":                      oauthScopesSupported,
	})
}

// validRedirectURI:只接受 https,或本機 loopback 的 http(桌面/CLI 用戶端),不能帶 fragment。
func validRedirectURI(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || u.Fragment != "" || u.Host == "" || u.User != nil {
		return false
	}
	switch u.Scheme {
	case "https":
		return true
	case "http":
		h := u.Hostname()
		return h == "localhost" || h == "127.0.0.1" || h == "::1"
	}
	return false
}

func cleanClientName(name string) string {
	name = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return -1
		}
		return r
	}, strings.TrimSpace(name))
	if r := []rune(name); len(r) > 80 {
		name = string(r[:80])
	}
	if name == "" {
		name = "MCP 用戶端"
	}
	return name
}

// oauthError 寫 RFC 6749 格式的錯誤({error, error_description})。
func oauthError(w http.ResponseWriter, status int, code, desc string) {
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, status, map[string]string{"error": code, "error_description": desc})
}

// POST /oauth/register(RFC 7591)。public client:一律 token_endpoint_auth_method=none。
func (s *Server) handleOAuthRegister(w http.ResponseWriter, r *http.Request) {
	if !s.oauthRegisterLimiter.AllowWithLimit(clientIP(r), oauthRegisterWindow, oauthRegisterMaxCalls) {
		oauthError(w, http.StatusTooManyRequests, "rate_limited", "註冊太頻繁,請稍後再試")
		return
	}
	var body struct {
		RedirectURIs []string `json:"redirect_uris"`
		ClientName   string   `json:"client_name"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10)).Decode(&body); err != nil {
		oauthError(w, http.StatusBadRequest, "invalid_client_metadata", "無法解析註冊內容")
		return
	}
	if len(body.RedirectURIs) == 0 || len(body.RedirectURIs) > 5 {
		oauthError(w, http.StatusBadRequest, "invalid_redirect_uri", "redirect_uris 需要 1~5 個")
		return
	}
	for _, u := range body.RedirectURIs {
		if len(u) > 2000 || !validRedirectURI(u) {
			oauthError(w, http.StatusBadRequest, "invalid_redirect_uri", "redirect_uri 必須是 https,或本機 loopback 的 http")
			return
		}
	}
	client, err := s.store.CreateOAuthClient(cleanClientName(body.ClientName), body.RedirectURIs)
	if err != nil {
		oauthError(w, http.StatusInternalServerError, "server_error", "註冊失敗")
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusCreated, map[string]any{
		"client_id":                  client.ClientID,
		"client_id_issued_at":        client.CreatedAt.Unix(),
		"client_name":                client.ClientName,
		"redirect_uris":              client.RedirectURIs,
		"token_endpoint_auth_method": "none",
		"grant_types":                []string{"authorization_code", "refresh_token"},
		"response_types":             []string{"code"},
	})
}

// normalizeScope 檢查 scope 只含支援的值,並一定包含 mcp:blog。回傳空字串代表不合法。
func normalizeScope(raw string) string {
	set := map[string]bool{ScopeMCPBlog: true}
	for _, sc := range strings.Fields(raw) {
		if sc != ScopeMCPBlog && sc != ScopeOfflineAccess {
			return ""
		}
		set[sc] = true
	}
	out := []string{ScopeMCPBlog}
	if set[ScopeOfflineAccess] {
		out = append(out, ScopeOfflineAccess)
	}
	return strings.Join(out, " ")
}

func hasScope(scope, want string) bool {
	for _, sc := range strings.Fields(scope) {
		if sc == want {
			return true
		}
	}
	return false
}

// redirectWithParams 在回呼網址加上查詢參數(保留原本的查詢字串)。
func redirectWithParams(redirectURI string, params map[string]string) string {
	u, err := url.Parse(redirectURI)
	if err != nil {
		return redirectURI
	}
	q := u.Query()
	for k, v := range params {
		if v != "" {
			q.Set(k, v)
		}
	}
	u.RawQuery = q.Encode()
	return u.String()
}

// GET /oauth/authorize
// client_id 或 redirect_uri 有問題時直接顯示錯誤、不導回(避免把使用者導到未經驗證的網址);
// 其餘錯誤依 RFC 6749 §4.1.2.1 導回 redirect_uri 帶 error 參數。
func (s *Server) handleOAuthAuthorize(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	client, err := s.store.GetOAuthClient(q.Get("client_id"))
	if err != nil {
		http.Error(w, "無效的 client_id", http.StatusBadRequest)
		return
	}
	redirectURI := q.Get("redirect_uri")
	if redirectURI == "" && len(client.RedirectURIs) == 1 {
		redirectURI = client.RedirectURIs[0]
	}
	registered := false
	for _, u := range client.RedirectURIs {
		if u == redirectURI {
			registered = true
			break
		}
	}
	if !registered {
		http.Error(w, "redirect_uri 與註冊時不符", http.StatusBadRequest)
		return
	}
	state := q.Get("state")
	fail := func(code, desc string) {
		http.Redirect(w, r, redirectWithParams(redirectURI, map[string]string{
			"error": code, "error_description": desc, "state": state,
		}), http.StatusFound)
	}
	if q.Get("response_type") != "code" {
		fail("unsupported_response_type", "只支援 response_type=code")
		return
	}
	challenge := q.Get("code_challenge")
	if challenge == "" || q.Get("code_challenge_method") != "S256" || len(challenge) < 43 || len(challenge) > 128 {
		fail("invalid_request", "必須使用 PKCE(code_challenge_method=S256)")
		return
	}
	if len(state) > 1024 {
		fail("invalid_request", "state 過長")
		return
	}
	resource := mcpResourceURL(r)
	if v := q.Get("resource"); v != "" && strings.TrimSuffix(v, "/") != resource {
		fail("invalid_target", "resource 必須是 "+resource)
		return
	}
	scope := normalizeScope(q.Get("scope"))
	if scope == "" {
		fail("invalid_scope", "不支援的 scope")
		return
	}
	id, err := s.store.CreateOAuthAuthRequest(store.OAuthAuthRequest{
		ClientID: client.ClientID, RedirectURI: redirectURI, State: state,
		CodeChallenge: challenge, Scope: scope, Resource: resource,
	})
	if err != nil {
		fail("server_error", "無法建立授權請求")
		return
	}
	http.Redirect(w, r, oauthIssuer(r)+"/oauth/consent?request="+url.QueryEscape(id), http.StatusFound)
}

// GET /v1/oauth/requests/{id}——核准頁顯示用。redirectHost 一定要顯示給使用者看(規格要求),
// 避免有人用假名稱的用戶端騙使用者把授權碼送到別的網站。
func (s *Server) handleOAuthRequestGet(w http.ResponseWriter, r *http.Request) {
	req, err := s.store.GetPendingOAuthAuthRequest(r.PathValue("id"))
	if err != nil {
		writeErr(w, http.StatusNotFound, "oauth_request_not_found", "這個授權連結不存在或已過期")
		return
	}
	host := ""
	if u, err := url.Parse(req.RedirectURI); err == nil {
		host = u.Host
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"clientName":   req.ClientName,
		"redirectHost": host,
		"scopes":       strings.Fields(req.Scope),
	})
}

// POST /v1/oauth/requests/{id}/approve——必須是已登入的真實使用者(不接受訪客),
// 理由同 handleApproveCliAuth。
func (s *Server) handleOAuthRequestApprove(w http.ResponseWriter, r *http.Request) {
	user, ok := s.authenticatedUserForApproval(w, r)
	if !ok {
		return
	}
	req, code, err := s.store.ApproveOAuthAuthRequest(r.PathValue("id"), user.ID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "oauth_request_not_found", "這個授權連結不存在、已過期或已處理過")
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{
		"redirectUrl": redirectWithParams(req.RedirectURI, map[string]string{
			"code": code, "state": req.State, "iss": oauthIssuer(r),
		}),
	})
}

// POST /v1/oauth/requests/{id}/deny
func (s *Server) handleOAuthRequestDeny(w http.ResponseWriter, r *http.Request) {
	req, err := s.store.DenyOAuthAuthRequest(r.PathValue("id"))
	if err != nil {
		writeErr(w, http.StatusNotFound, "oauth_request_not_found", "這個授權連結不存在、已過期或已處理過")
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{
		"redirectUrl": redirectWithParams(req.RedirectURI, map[string]string{
			"error": "access_denied", "error_description": "使用者拒絕授權", "state": req.State,
		}),
	})
}

func pkceS256(verifier string) string {
	sum := sha256.Sum256([]byte(verifier))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

// POST /oauth/token(application/x-www-form-urlencoded)
func (s *Server) handleOAuthToken(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 16<<10)
	if err := r.ParseForm(); err != nil {
		oauthError(w, http.StatusBadRequest, "invalid_request", "無法解析請求")
		return
	}
	clientID := r.PostForm.Get("client_id")
	if clientID == "" {
		oauthError(w, http.StatusUnauthorized, "invalid_client", "缺少 client_id")
		return
	}
	if _, err := s.store.GetOAuthClient(clientID); err != nil {
		oauthError(w, http.StatusUnauthorized, "invalid_client", "無效的 client_id")
		return
	}
	resource := r.PostForm.Get("resource")

	var grant store.OAuthGrant
	switch r.PostForm.Get("grant_type") {
	case "authorization_code":
		verifier := r.PostForm.Get("code_verifier")
		errMismatch := errors.New("mismatch")
		req, err := s.store.ConsumeOAuthCode(r.PostForm.Get("code"), func(req store.OAuthAuthRequest) error {
			if req.ClientID != clientID || req.RedirectURI != r.PostForm.Get("redirect_uri") ||
				!pkceVerifierRE.MatchString(verifier) || pkceS256(verifier) != req.CodeChallenge {
				return errMismatch
			}
			return nil
		})
		if errors.Is(err, errMismatch) {
			oauthError(w, http.StatusBadRequest, "invalid_grant", "client_id、redirect_uri 或 code_verifier 不符")
			return
		}
		if err != nil {
			oauthError(w, http.StatusBadRequest, "invalid_grant", "授權碼無效、過期或已使用")
			return
		}
		grant = store.OAuthGrant{ClientID: req.ClientID, UserID: req.UserID, Scope: req.Scope, Resource: req.Resource, FamilyID: req.FamilyID}
	case "refresh_token":
		g, err := s.store.RotateOAuthRefreshToken(r.PostForm.Get("refresh_token"), clientID)
		if err != nil {
			oauthError(w, http.StatusBadRequest, "invalid_grant", "refresh token 無效或已過期")
			return
		}
		grant = g
	default:
		oauthError(w, http.StatusBadRequest, "unsupported_grant_type", "只支援 authorization_code 與 refresh_token")
		return
	}
	if resource != "" && strings.TrimSuffix(resource, "/") != grant.Resource {
		oauthError(w, http.StatusBadRequest, "invalid_target", "resource 與授權時不符")
		return
	}

	user, err := s.store.FindUserByID(grant.UserID)
	if err != nil {
		oauthError(w, http.StatusBadRequest, "invalid_grant", "使用者不存在")
		return
	}
	access, err := s.signer.SignAudience(user.ID, user.Name, grant.Resource, grant.Scope, mcpAccessTokenTTL)
	if err != nil {
		oauthError(w, http.StatusInternalServerError, "server_error", "簽發 token 失敗")
		return
	}
	resp := map[string]any{
		"access_token": access,
		"token_type":   "Bearer",
		"expires_in":   int(mcpAccessTokenTTL / time.Second),
		"scope":        grant.Scope,
	}
	if hasScope(grant.Scope, ScopeOfflineAccess) {
		refresh, err := s.store.IssueOAuthRefreshToken(grant)
		if err != nil {
			oauthError(w, http.StatusInternalServerError, "server_error", "簽發 refresh token 失敗")
			return
		}
		resp["refresh_token"] = refresh
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Pragma", "no-cache")
	writeJSON(w, http.StatusOK, resp)
}

// ── MCP token 的使用範圍 ─────────────────────────────────────────────

type mcpUserCtxKey struct{}

// mcpBlogRoutes:mcp:blog token 能呼叫的後端 API(MCP 服務實際用到的那幾支)。
// 不含發布、刪除文章或照片——這些仍只能在網頁上由使用者自己操作。
var mcpBlogRoutes = []struct {
	method string
	re     *regexp.Regexp
}{
	{"GET", regexp.MustCompile(`^/v1/blog/articles$`)},
	{"POST", regexp.MustCompile(`^/v1/blog/articles$`)},
	{"GET", regexp.MustCompile(`^/v1/blog/articles/[^/]+$`)},
	{"PUT", regexp.MustCompile(`^/v1/blog/articles/[^/]+$`)},
	{"GET", regexp.MustCompile(`^/v1/blog/photos$`)},
	{"PATCH", regexp.MustCompile(`^/v1/blog/photos/[^/]+/note$`)},
	{"GET", regexp.MustCompile(`^/v1/blog/live-drafts/[^/]+$`)},
	{"PUT", regexp.MustCompile(`^/v1/blog/live-drafts/[^/]+$`)},
	{"DELETE", regexp.MustCompile(`^/v1/blog/live-drafts/[^/]+$`)},
}

func mcpBlogRouteAllowed(method, path string) bool {
	for _, rt := range mcpBlogRoutes {
		if rt.method == method && rt.re.MatchString(path) {
			return true
		}
	}
	return false
}

// mcpTokenGate 認出 MCP 的 access token(audience = <issuer>/mcp):
//   - 打允許清單內的部落格 API:把使用者放進 context,userFor 會用它。
//   - 打其他 API:回 403 insufficient_scope(一般的 Verify 本來也不接受這種 token,
//     這裡明確擋下,錯誤訊息比較清楚)。
//
// 不是 MCP token 的請求(一般登入 token、沒帶 token)原樣交給後面處理。
func (s *Server) mcpTokenGate(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		tok, err := auth.ParseBearer(r.Header.Get("Authorization"))
		if err != nil || r.URL.Path == "/mcp" {
			next.ServeHTTP(w, r)
			return
		}
		if !s.devMode && configuredOAuthIssuer() == "" {
			next.ServeHTTP(w, r)
			return
		}
		claims, err := s.signer.VerifyAudience(tok, mcpResourceURL(r))
		if err != nil {
			next.ServeHTTP(w, r)
			return
		}
		if !hasScope(claims.Scope, ScopeMCPBlog) || !mcpBlogRouteAllowed(r.Method, r.URL.Path) {
			writeErr(w, http.StatusForbidden, "insufficient_scope", "這個 token 只能存取部落格文章與照片")
			return
		}
		user, err := s.store.FindUserByID(claims.Sub)
		if err != nil {
			writeErr(w, http.StatusUnauthorized, "user_not_found", "使用者不存在,請重新授權")
			return
		}
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), mcpUserCtxKey{}, user)))
	})
}

// mcpUserFromContext:mcpTokenGate 放進 context 的使用者。
func mcpUserFromContext(r *http.Request) (model.User, bool) {
	u, ok := r.Context().Value(mcpUserCtxKey{}).(model.User)
	return u, ok
}

// ── /mcp 轉接 ────────────────────────────────────────────────────────

// handleMCP 驗證 MCP access token 後轉接到 MCP 服務(MCP_UPSTREAM_URL)。
// 沒有或無效的 token 回 401,WWW-Authenticate 帶 resource_metadata,讓 Claude 自動走 OAuth。
func (s *Server) handleMCP(w http.ResponseWriter, r *http.Request) {
	challenge := func(extra string) {
		v := `Bearer resource_metadata="` + mcpResourceMetadataURL(r) + `", scope="` + ScopeMCPBlog + `"`
		if extra != "" {
			v += ", " + extra
		}
		w.Header().Set("WWW-Authenticate", v)
	}
	tok, err := auth.ParseBearer(r.Header.Get("Authorization"))
	if err != nil {
		challenge("")
		writeErr(w, http.StatusUnauthorized, "unauthorized", "需要授權")
		return
	}
	claims, err := s.signer.VerifyAudience(tok, mcpResourceURL(r))
	if err != nil {
		challenge(`error="invalid_token"`)
		writeErr(w, http.StatusUnauthorized, "invalid_token", "token 無效或已過期")
		return
	}
	if !hasScope(claims.Scope, ScopeMCPBlog) {
		challenge(`error="insufficient_scope"`)
		writeErr(w, http.StatusForbidden, "insufficient_scope", "需要 mcp:blog 權限")
		return
	}
	if _, err := s.store.FindUserByID(claims.Sub); err != nil {
		challenge(`error="invalid_token"`)
		writeErr(w, http.StatusUnauthorized, "invalid_token", "使用者不存在")
		return
	}
	if s.mcpProxy == nil {
		writeErr(w, http.StatusServiceUnavailable, "mcp_disabled", "MCP 服務目前未啟用")
		return
	}
	s.mcpProxy.ServeHTTP(w, r)
}

// newMCPProxy 建立轉接到 MCP 服務的 reverse proxy;upstream 空字串代表沒啟用(回 nil)。
// FlushInterval=-1:Streamable HTTP 可能回 SSE 串流,要即時送出、不能被緩衝。
func newMCPProxy(upstream string) http.Handler {
	upstream = strings.TrimSpace(upstream)
	if upstream == "" {
		return nil
	}
	u, err := url.Parse(upstream)
	if err != nil || u.Host == "" {
		log.Printf("!!! MCP_UPSTREAM_URL 格式錯誤,/mcp 停用: %q", upstream)
		return nil
	}
	p := httputil.NewSingleHostReverseProxy(u)
	p.FlushInterval = -1
	director := p.Director
	p.Director = func(req *http.Request) {
		director(req)
		req.Host = u.Host
	}
	return p
}
