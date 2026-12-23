package store

// oauth.go——遠端 MCP 用的 OAuth 2.1 授權伺服器資料(見 internal/api/oauth.go 的流程說明)。
//
//   - oauth_clients:動態註冊(RFC 7591)的用戶端,例如 Claude。public client,沒有 secret,
//     靠 PKCE 與「回呼網址必須完全符合註冊值」保護。
//   - oauth_auth_requests:一次授權流程。/oauth/authorize 建立(待核准),使用者在核准頁
//     按允許後寫入 user_id 與授權碼雜湊,/oauth/token 用一次就標記 used。
//   - oauth_refresh_tokens:可輪替的 refresh token,只存 SHA-256 雜湊。同一次授權衍生的
//     token 共用 family_id;舊 token 被重複使用(疑似外洩)時整個 family 一起作廢。
//
// 授權碼與 refresh token 都只存雜湊:資料庫外洩時拿不到可用的憑證。

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"gorm.io/gorm"
)

const (
	// OAuthRequestTTL:從 /oauth/authorize 到使用者按下允許的期限。
	OAuthRequestTTL = 10 * time.Minute
	// OAuthCodeTTL:授權碼發出後到換 token 的期限(RFC 6749 建議 10 分鐘內)。
	OAuthCodeTTL = 5 * time.Minute
	// OAuthRefreshTTL:refresh token 的存活時間,每次輪替重新計算。
	OAuthRefreshTTL = 30 * 24 * time.Hour
)

var (
	ErrOAuthNotFound = errors.New("oauth: not found or expired")
	// ErrOAuthCodeReused:授權碼已用過——呼叫端應視為攻擊跡象,作廢衍生出的 token。
	ErrOAuthCodeReused = errors.New("oauth: authorization code reused")
	// ErrOAuthRefreshReused:已輪替掉的 refresh token 又被拿來用,整個 family 已作廢。
	ErrOAuthRefreshReused = errors.New("oauth: refresh token reused")
)

type oauthClientRow struct {
	ClientID     string    `gorm:"primaryKey;column:client_id"`
	ClientName   string    `gorm:"column:client_name;not null"`
	RedirectURIs string    `gorm:"column:redirect_uris;not null"` // JSON 陣列
	CreatedAt    time.Time `gorm:"column:created_at;not null"`
}

func (oauthClientRow) TableName() string { return "oauth_clients" }

type oauthAuthRequestRow struct {
	ID            string     `gorm:"primaryKey;column:id"`
	ClientID      string     `gorm:"column:client_id;not null;index"`
	RedirectURI   string     `gorm:"column:redirect_uri;not null"`
	State         string     `gorm:"column:state;not null"`
	CodeChallenge string     `gorm:"column:code_challenge;not null"`
	Scope         string     `gorm:"column:scope;not null"`
	Resource      string     `gorm:"column:resource;not null"`
	UserID        string     `gorm:"column:user_id;not null;default:''"`
	CodeHash      string     `gorm:"column:code_hash;not null;default:'';index"`
	CodeExpiresAt *time.Time `gorm:"column:code_expires_at"`
	Used          bool       `gorm:"column:used;not null;default:false"`
	Denied        bool       `gorm:"column:denied;not null;default:false"`
	FamilyID      string     `gorm:"column:family_id;not null"`
	ExpiresAt     time.Time  `gorm:"column:expires_at;not null"`
	CreatedAt     time.Time  `gorm:"column:created_at;not null"`
}

func (oauthAuthRequestRow) TableName() string { return "oauth_auth_requests" }

type oauthRefreshTokenRow struct {
	TokenHash string     `gorm:"primaryKey;column:token_hash"`
	FamilyID  string     `gorm:"column:family_id;not null;index"`
	ClientID  string     `gorm:"column:client_id;not null"`
	UserID    string     `gorm:"column:user_id;not null;index"`
	Scope     string     `gorm:"column:scope;not null"`
	Resource  string     `gorm:"column:resource;not null"`
	ExpiresAt time.Time  `gorm:"column:expires_at;not null"`
	RotatedAt *time.Time `gorm:"column:rotated_at"`
	RevokedAt *time.Time `gorm:"column:revoked_at"`
	CreatedAt time.Time  `gorm:"column:created_at;not null"`
}

func (oauthRefreshTokenRow) TableName() string { return "oauth_refresh_tokens" }

// OAuthClient 是註冊過的用戶端。
type OAuthClient struct {
	ClientID     string
	ClientName   string
	RedirectURIs []string
	CreatedAt    time.Time
}

// OAuthAuthRequest 是一次授權流程(待核准或已核准)。
type OAuthAuthRequest struct {
	ID            string
	ClientID      string
	ClientName    string
	RedirectURI   string
	State         string
	CodeChallenge string
	Scope         string
	Resource      string
	UserID        string
	FamilyID      string
}

// OAuthGrant 是換 token 時確認過的授權內容。
type OAuthGrant struct {
	ClientID string
	UserID   string
	Scope    string
	Resource string
	FamilyID string
}

// oauthRandom 產生 n bytes 的隨機值,base64url 編碼(放進網址/回呼都安全)。
func oauthRandom(n int) (string, error) {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

// OAuthHash 是授權碼/refresh token 存進資料庫前的雜湊。
func OAuthHash(v string) string {
	h := sha256.Sum256([]byte(v))
	return hex.EncodeToString(h[:])
}

// CreateOAuthClient 註冊一個 public client,回傳產生的 client_id。
// 回呼網址的格式檢查由呼叫端(API handler)負責。
func (s *Store) CreateOAuthClient(name string, redirectURIs []string) (OAuthClient, error) {
	id, err := oauthRandom(18)
	if err != nil {
		return OAuthClient{}, err
	}
	uris, _ := json.Marshal(redirectURIs)
	row := oauthClientRow{ClientID: "mcpc_" + id, ClientName: name, RedirectURIs: string(uris), CreatedAt: now()}
	if err := s.db.Create(&row).Error; err != nil {
		return OAuthClient{}, fmt.Errorf("oauth: create client: %w", err)
	}
	return OAuthClient{ClientID: row.ClientID, ClientName: name, RedirectURIs: redirectURIs, CreatedAt: row.CreatedAt}, nil
}

// GetOAuthClient 讀取用戶端;不存在回 ErrOAuthNotFound。
func (s *Store) GetOAuthClient(clientID string) (OAuthClient, error) {
	var row oauthClientRow
	if err := s.db.Where("client_id = ?", clientID).First(&row).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return OAuthClient{}, ErrOAuthNotFound
		}
		return OAuthClient{}, err
	}
	var uris []string
	_ = json.Unmarshal([]byte(row.RedirectURIs), &uris)
	return OAuthClient{ClientID: row.ClientID, ClientName: row.ClientName, RedirectURIs: uris, CreatedAt: row.CreatedAt}, nil
}

// CreateOAuthAuthRequest 登記一次待核准的授權流程,回傳 opaque id(放進核准頁網址)。
func (s *Store) CreateOAuthAuthRequest(req OAuthAuthRequest) (string, error) {
	id, err := oauthRandom(24)
	if err != nil {
		return "", err
	}
	family, err := oauthRandom(12)
	if err != nil {
		return "", err
	}
	t := now()
	row := oauthAuthRequestRow{
		ID: id, ClientID: req.ClientID, RedirectURI: req.RedirectURI, State: req.State,
		CodeChallenge: req.CodeChallenge, Scope: req.Scope, Resource: req.Resource,
		FamilyID: family, ExpiresAt: t.Add(OAuthRequestTTL), CreatedAt: t,
	}
	if err := s.db.Create(&row).Error; err != nil {
		return "", fmt.Errorf("oauth: create auth request: %w", err)
	}
	return id, nil
}

// GetPendingOAuthAuthRequest 讀取還沒核准/拒絕、未過期的授權流程(核准頁顯示用)。
func (s *Store) GetPendingOAuthAuthRequest(id string) (OAuthAuthRequest, error) {
	var row oauthAuthRequestRow
	err := s.db.Where("id = ? AND expires_at > ? AND user_id = '' AND denied = ?", id, now(), false).First(&row).Error
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return OAuthAuthRequest{}, ErrOAuthNotFound
		}
		return OAuthAuthRequest{}, err
	}
	out := authRequestFromRow(row)
	if c, err := s.GetOAuthClient(row.ClientID); err == nil {
		out.ClientName = c.ClientName
	}
	return out, nil
}

func authRequestFromRow(row oauthAuthRequestRow) OAuthAuthRequest {
	return OAuthAuthRequest{
		ID: row.ID, ClientID: row.ClientID, RedirectURI: row.RedirectURI, State: row.State,
		CodeChallenge: row.CodeChallenge, Scope: row.Scope, Resource: row.Resource,
		UserID: row.UserID, FamilyID: row.FamilyID,
	}
}

// ApproveOAuthAuthRequest 由已登入使用者核准,產生授權碼(只回傳一次,資料庫存雜湊)。
// 已核准/拒絕過或過期的流程回 ErrOAuthNotFound——同一個核准頁連結不能用第二次。
func (s *Store) ApproveOAuthAuthRequest(id, userID string) (OAuthAuthRequest, string, error) {
	code, err := oauthRandom(32)
	if err != nil {
		return OAuthAuthRequest{}, "", err
	}
	exp := now().Add(OAuthCodeTTL)
	res := s.db.Model(&oauthAuthRequestRow{}).
		Where("id = ? AND expires_at > ? AND user_id = '' AND denied = ?", id, now(), false).
		Updates(map[string]any{"user_id": userID, "code_hash": OAuthHash(code), "code_expires_at": exp})
	if res.Error != nil {
		return OAuthAuthRequest{}, "", res.Error
	}
	if res.RowsAffected == 0 {
		return OAuthAuthRequest{}, "", ErrOAuthNotFound
	}
	var row oauthAuthRequestRow
	if err := s.db.Where("id = ?", id).First(&row).Error; err != nil {
		return OAuthAuthRequest{}, "", err
	}
	return authRequestFromRow(row), code, nil
}

// DenyOAuthAuthRequest 使用者拒絕授權;回傳流程內容(呼叫端要導回 redirect_uri 帶 access_denied)。
func (s *Store) DenyOAuthAuthRequest(id string) (OAuthAuthRequest, error) {
	res := s.db.Model(&oauthAuthRequestRow{}).
		Where("id = ? AND expires_at > ? AND user_id = '' AND denied = ?", id, now(), false).
		Update("denied", true)
	if res.Error != nil {
		return OAuthAuthRequest{}, res.Error
	}
	if res.RowsAffected == 0 {
		return OAuthAuthRequest{}, ErrOAuthNotFound
	}
	var row oauthAuthRequestRow
	if err := s.db.Where("id = ?", id).First(&row).Error; err != nil {
		return OAuthAuthRequest{}, err
	}
	return authRequestFromRow(row), nil
}

// ConsumeOAuthCode 用授權碼換取授權內容,一碼只能用一次。
//   - 找不到/過期:ErrOAuthNotFound。
//   - 已用過:ErrOAuthCodeReused,並作廢這次授權衍生的所有 refresh token(RFC 6749 §4.1.2 建議)。
//
// check 由呼叫端比對 client_id、redirect_uri、PKCE;check 回錯誤時直接回傳該錯誤,授權碼不標記為已用——
// 否則拿到授權碼但沒有 code_verifier 的人,隨便送一次就能把它作廢,害正牌用戶端換不到 token。
func (s *Store) ConsumeOAuthCode(code string, check func(OAuthAuthRequest) error) (OAuthAuthRequest, error) {
	var row oauthAuthRequestRow
	err := s.db.Where("code_hash = ? AND code_hash <> ''", OAuthHash(code)).First(&row).Error
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return OAuthAuthRequest{}, ErrOAuthNotFound
		}
		return OAuthAuthRequest{}, err
	}
	if row.Used {
		_ = s.RevokeOAuthFamily(row.FamilyID)
		return OAuthAuthRequest{}, ErrOAuthCodeReused
	}
	if row.CodeExpiresAt == nil || !row.CodeExpiresAt.After(now()) {
		return OAuthAuthRequest{}, ErrOAuthNotFound
	}
	if err := check(authRequestFromRow(row)); err != nil {
		return OAuthAuthRequest{}, err
	}
	// 條件更新確保併發的兩個請求只有一個成功。
	res := s.db.Model(&oauthAuthRequestRow{}).Where("id = ? AND used = ?", row.ID, false).Update("used", true)
	if res.Error != nil {
		return OAuthAuthRequest{}, res.Error
	}
	if res.RowsAffected == 0 {
		_ = s.RevokeOAuthFamily(row.FamilyID)
		return OAuthAuthRequest{}, ErrOAuthCodeReused
	}
	return authRequestFromRow(row), nil
}

// IssueOAuthRefreshToken 發一個新的 refresh token(回傳明文,只會出現這一次)。
func (s *Store) IssueOAuthRefreshToken(g OAuthGrant) (string, error) {
	tok, err := oauthRandom(32)
	if err != nil {
		return "", err
	}
	t := now()
	row := oauthRefreshTokenRow{
		TokenHash: OAuthHash(tok), FamilyID: g.FamilyID, ClientID: g.ClientID, UserID: g.UserID,
		Scope: g.Scope, Resource: g.Resource, ExpiresAt: t.Add(OAuthRefreshTTL), CreatedAt: t,
	}
	if err := s.db.Create(&row).Error; err != nil {
		return "", fmt.Errorf("oauth: issue refresh token: %w", err)
	}
	return "mcpr_" + tok, nil
}

// RotateOAuthRefreshToken 用 refresh token 換授權內容,並把它標記為已輪替(呼叫端接著發新的)。
//   - 找不到/過期/已作廢,或 client_id 不符:ErrOAuthNotFound。
//   - 已輪替過又被拿來用:ErrOAuthRefreshReused,整個 family 作廢(疑似外洩)。
func (s *Store) RotateOAuthRefreshToken(token, clientID string) (OAuthGrant, error) {
	const prefix = "mcpr_"
	if len(token) <= len(prefix) || token[:len(prefix)] != prefix {
		return OAuthGrant{}, ErrOAuthNotFound
	}
	var row oauthRefreshTokenRow
	err := s.db.Where("token_hash = ?", OAuthHash(token[len(prefix):])).First(&row).Error
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return OAuthGrant{}, ErrOAuthNotFound
		}
		return OAuthGrant{}, err
	}
	if row.ClientID != clientID || row.RevokedAt != nil || !row.ExpiresAt.After(now()) {
		return OAuthGrant{}, ErrOAuthNotFound
	}
	if row.RotatedAt != nil {
		_ = s.RevokeOAuthFamily(row.FamilyID)
		return OAuthGrant{}, ErrOAuthRefreshReused
	}
	t := now()
	res := s.db.Model(&oauthRefreshTokenRow{}).Where("token_hash = ? AND rotated_at IS NULL", row.TokenHash).Update("rotated_at", t)
	if res.Error != nil {
		return OAuthGrant{}, res.Error
	}
	if res.RowsAffected == 0 {
		_ = s.RevokeOAuthFamily(row.FamilyID)
		return OAuthGrant{}, ErrOAuthRefreshReused
	}
	return OAuthGrant{ClientID: row.ClientID, UserID: row.UserID, Scope: row.Scope, Resource: row.Resource, FamilyID: row.FamilyID}, nil
}

// RevokeOAuthFamily 作廢同一次授權衍生的所有 refresh token。
func (s *Store) RevokeOAuthFamily(familyID string) error {
	return s.db.Model(&oauthRefreshTokenRow{}).
		Where("family_id = ? AND revoked_at IS NULL", familyID).
		Update("revoked_at", now()).Error
}
