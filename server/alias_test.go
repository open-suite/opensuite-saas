package main

import (
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"
)

func TestWebAliases(t *testing.T) {
	s, _ := newTestServer(t, func(c *Config) { c.Aliases = []string{"demo.example.test"} })
	h := s.aliasRedirect(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(299) }))

	req := httptest.NewRequest("GET", "https://demo.example.test/mail?x=1", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != 301 || rec.Header().Get("Location") != "https://"+s.cfg.Domain+"/mail?x=1" {
		t.Fatalf("alias: %d %q", rec.Code, rec.Header().Get("Location"))
	}

	// The certificate challenge is answered on the alias itself.
	req = httptest.NewRequest("GET", "http://demo.example.test:80/.well-known/acme-challenge/abc", nil)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != 299 {
		t.Fatalf("challenge on the alias was redirected: %d", rec.Code)
	}

	// The primary name is served as before.
	req = httptest.NewRequest("GET", "https://"+s.cfg.Domain+"/", nil)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != 299 {
		t.Fatalf("primary name: %d", rec.Code)
	}

	if !slices.Contains(s.tls.domains(), "demo.example.test") {
		t.Fatalf("the alias gets no certificate: %v", s.tls.domains())
	}
}
