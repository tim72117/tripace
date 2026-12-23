package main

import (
	"net/http/httptest"
	"testing"
)

func TestSetNoFrameHeaders_核准頁不能被嵌入(t *testing.T) {
	for _, tc := range []struct {
		path string
		deny bool
	}{
		{"/oauth/consent", true},
		{"/cli-auth", true},
		{"/cli-auth/x", true},
		{"/oauth/consentx", false},
		{"/", false},
		{"/blog/weekend", false},
	} {
		rec := httptest.NewRecorder()
		setNoFrameHeaders(rec, tc.path)
		got := rec.Header().Get("X-Frame-Options") == "DENY" && rec.Header().Get("Content-Security-Policy") == "frame-ancestors 'none'"
		if got != tc.deny {
			t.Errorf("%s: deny=%v,want %v", tc.path, got, tc.deny)
		}
	}
}
