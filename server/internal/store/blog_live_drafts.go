// blog_live_drafts.go——部落格文章即時草稿的讀寫(見 model.BlogLiveDraft 的完整說明)。
//
// 寫入用 version 做樂觀鎖:網頁編輯器與 MCP 可能同時改同一篇,帶錯 baseVersion 的寫入回 ErrVersionConflict,
// 呼叫端重新讀取最新版本、在它之上重做這次修改。
package store

import (
	"encoding/json"
	"errors"
	"time"

	"github.com/tim72117/tripace/internal/model"
	"gorm.io/gorm"
)

// ErrVersionConflict:寫入時帶的 baseVersion 不是目前版本(別人已經先改過)。
var ErrVersionConflict = errors.New("version conflict")

func toBlogLiveDraft(r blogLiveDraftRow) model.BlogLiveDraft {
	return model.BlogLiveDraft{
		ArticleKey: r.ArticleKey,
		Content:    json.RawMessage(r.Content),
		Version:    r.Version,
		UpdatedBy:  r.UpdatedBy,
		UpdatedAt:  r.UpdatedAt,
	}
}

// GetBlogLiveDraft 讀一篇文章的即時草稿;沒有時回 ErrNotFound。
func (s *Store) GetBlogLiveDraft(ownerID, articleKey string) (model.BlogLiveDraft, error) {
	var r blogLiveDraftRow
	if err := s.db.Where("owner_id = ? AND article_key = ?", ownerID, articleKey).First(&r).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return model.BlogLiveDraft{}, ErrNotFound
		}
		return model.BlogLiveDraft{}, err
	}
	return toBlogLiveDraft(r), nil
}

// PutBlogLiveDraft 寫入即時草稿。baseVersion=0 代表「目前還沒有草稿」,其餘必須等於目前版本;
// 不符時回 ErrVersionConflict。成功回傳寫入後的草稿(版本 = baseVersion+1)。
func (s *Store) PutBlogLiveDraft(ownerID, articleKey, content, updatedBy string, baseVersion int) (model.BlogLiveDraft, error) {
	now := time.Now().UTC()
	if baseVersion == 0 {
		row := blogLiveDraftRow{
			OwnerID: ownerID, ArticleKey: articleKey, Content: content,
			Version: 1, UpdatedBy: updatedBy, UpdatedAt: now,
		}
		if err := s.db.Create(&row).Error; err != nil {
			// 主鍵衝突:另一邊剛好先建立了。不解析 driver 專屬錯誤字串,改查一次確認(同 CreateContentPage 的做法)。
			if _, getErr := s.GetBlogLiveDraft(ownerID, articleKey); getErr == nil {
				return model.BlogLiveDraft{}, ErrVersionConflict
			}
			return model.BlogLiveDraft{}, err
		}
		return toBlogLiveDraft(row), nil
	}
	res := s.db.Model(&blogLiveDraftRow{}).
		Where("owner_id = ? AND article_key = ? AND version = ?", ownerID, articleKey, baseVersion).
		Updates(map[string]any{
			"content":    content,
			"version":    baseVersion + 1,
			"updated_by": updatedBy,
			"updated_at": now,
		})
	if res.Error != nil {
		return model.BlogLiveDraft{}, res.Error
	}
	if res.RowsAffected == 0 {
		return model.BlogLiveDraft{}, ErrVersionConflict
	}
	return s.GetBlogLiveDraft(ownerID, articleKey)
}

// DeleteBlogLiveDraft 刪除即時草稿(文章存檔或放棄變更後)。沒有這筆也不算錯。
// version > 0 時只在目前仍是那個版本才刪:存檔的一方讀完草稿後,另一邊又改了,就保留那份新的修改。
func (s *Store) DeleteBlogLiveDraft(ownerID, articleKey string, version int) error {
	q := s.db.Where("owner_id = ? AND article_key = ?", ownerID, articleKey)
	if version > 0 {
		q = q.Where("version = ?", version)
	}
	return q.Delete(&blogLiveDraftRow{}).Error
}
