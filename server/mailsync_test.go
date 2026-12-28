package main

import (
	"testing"
	"time"
)

func TestSyncBackoff(t *testing.T) {
	base := 2 * time.Minute
	cases := []struct {
		fails int
		want  time.Duration
	}{
		{0, 2 * time.Minute},
		{1, 2 * time.Minute},
		{2, 5 * time.Minute},
		{3, 15 * time.Minute},
		{4, 30 * time.Minute},
		{10, 30 * time.Minute},
	}
	for _, c := range cases {
		if got := syncBackoff(base, c.fails); got != c.want {
			t.Errorf("syncBackoff(2m, %d) = %v, want %v", c.fails, got, c.want)
		}
	}
	// Fast test intervals (< 1s) stay fast.
	if got := syncBackoff(50*time.Millisecond, 3); got != 50*time.Millisecond {
		t.Errorf("syncBackoff(50ms, 3) = %v, want 50ms", got)
	}
}

func TestSyncEndpointRejectsOneShotAndExposesHasSecret(t *testing.T) {
	s, ts := newTestServer(t, nil)
	alice := newClient(t, ts)
	alice.signup("Alpha", "alice")
	var orgID, userID string
	s.r.QueryRow(`SELECT id, org_id FROM users WHERE email = 'alice@office.test'`).Scan(&userID, &orgID)
	s.w.Exec(`UPDATE users SET mail_ready = 1, mail_id = 'a1' WHERE id = ?`, userID)

	if _, err := s.w.Exec(`INSERT INTO mail_imports(id, org_id, created_by, target, account, host, port, security, username, status, runner, secret, follow, created)
		VALUES('oneshot','`+orgID+`','`+userID+`','alice@office.test','a1','imap.example.com',993,'tls','alice@example.com','done','app',NULL,0,0)`); err != nil {
		t.Fatal(err)
	}
	if _, err := s.w.Exec(`INSERT INTO mail_imports(id, org_id, created_by, target, account, host, port, security, username, status, runner, secret, follow, created)
		VALUES('synced','`+orgID+`','`+userID+`','alice@office.test','a1','imap.gmail.com',993,'tls','alice@gmail.com','failed','app',?,1,0)`, s.sealSecret("synced", "pw")); err != nil {
		t.Fatal(err)
	}

	// One-shot import cannot use /sync.
	if code := alice.do("POST", "/api/v1/mail/imports/oneshot/sync", map[string]any{}, nil); code != 409 {
		t.Fatalf("POST /sync on one-shot: %d, want 409", code)
	}

	// List reports hasSecret accurately without exposing secret bytes.
	var list struct {
		Items []struct {
			ID        string `json:"id"`
			Follow    bool   `json:"follow"`
			HasSecret bool   `json:"hasSecret"`
		} `json:"items"`
	}
	if code := alice.do("GET", "/api/v1/mail/imports", nil, &list); code != 200 {
		t.Fatalf("list imports: %d", code)
	}
	seen := map[string]bool{}
	for _, it := range list.Items {
		seen[it.ID] = it.HasSecret
	}
	if seen["oneshot"] {
		t.Errorf("oneshot hasSecret = true, want false")
	}
	if !seen["synced"] {
		t.Errorf("synced hasSecret = false, want true")
	}
}
