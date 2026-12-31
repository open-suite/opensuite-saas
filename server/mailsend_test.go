package main

import (
	"strings"
	"testing"
)

func TestSMTPForIMAP(t *testing.T) {
	cases := []struct {
		in   string
		host string
		port int
		ok   bool
	}{
		{"imap.gmail.com", "smtp.gmail.com", 587, true},
		{"imap.googlemail.com", "smtp.gmail.com", 587, true},
		{"outlook.office365.com", "smtp.office365.com", 587, true},
		{"imap.fastmail.com", "smtp.fastmail.com", 465, true},
		{"imap.example.org", "smtp.example.org", 587, true},
		{"mail.example.org", "", 0, false},
	}
	for _, tc := range cases {
		h, p, ok := smtpForIMAP(tc.in)
		if h != tc.host || p != tc.port || ok != tc.ok {
			t.Errorf("smtpForIMAP(%q) = (%q,%d,%v), want (%q,%d,%v)", tc.in, h, p, ok, tc.host, tc.port, tc.ok)
		}
	}
}

func TestSendExternalSyncedAddress(t *testing.T) {
	s, ts := newTestServer(t, nil)

	alice := newClient(t, ts)
	alice.signup("Kenton Asian", "alice")

	// Upgrade org to team plan so MailOutside is allowed
	s.w.Exec(`UPDATE orgs SET plan = 'team'`)

	// Add office (user in shared) and viewer (viewer in shared)
	var officeRes, viewerRes map[string]any
	alice.do("POST", "/api/admin/users", map[string]any{"name": "Office", "username": "office", "role": "member"}, &officeRes)
	alice.do("POST", "/api/admin/users", map[string]any{"name": "Viewer", "username": "viewer", "role": "member"}, &viewerRes)
	officeID := officeRes["id"].(string)
	viewerID := viewerRes["id"].(string)

	office := newClient(t, ts)
	office.login("office@office.test", officeRes["password"].(string))
	office.do("POST", "/api/account/password", map[string]any{"password": "office-password-123"}, nil)

	viewer := newClient(t, ts)
	viewer.login("viewer@office.test", viewerRes["password"].(string))
	viewer.do("POST", "/api/account/password", map[string]any{"password": "viewer-password-123"}, nil)

	// Create shared group directly in DB with mail_id = 'grp_shared'
	var orgID string
	s.r.QueryRow(`SELECT id FROM orgs LIMIT 1`).Scan(&orgID)
	s.w.Exec(`INSERT INTO mail_groups(id, org_id, email, name, mail_id, created) VALUES('g1', ?, 'shared@office.test', 'Shared', 'grp_shared', ?)`, orgID, now())
	s.w.Exec(`INSERT INTO mail_group_members(group_id, user_id, role) VALUES('g1', ?, 'user'), ('g1', ?, 'viewer')`, officeID, viewerID)

	// Insert an active continuous Gmail sync into grp_shared
	jobID := "sync12345678"
	sealed := s.sealSecret(jobID, "gmail-app-secret-xyz")
	s.w.Exec(`INSERT INTO mail_imports(id, org_id, target, account, host, port, security, username, status, follow, secret, created)
		VALUES(?, ?, 'shared@office.test', 'grp_shared', 'imap.gmail.com', 993, 'tls', 'kentonasian@gmail.com', 'following', 1, ?, ?)`,
		jobID, orgID, sealed, now())

	// 1. Boot includes sendAs for office (user), NOT for viewer
	var bootOffice, bootViewer map[string]any
	office.do("GET", "/api/boot?docs=0", nil, &bootOffice)
	groupsO := bootOffice["groups"].([]any)
	gO := groupsO[0].(map[string]any)
	sendAsO, _ := gO["sendAs"].([]any)
	if len(sendAsO) != 1 || sendAsO[0].(map[string]any)["email"] != "kentonasian@gmail.com" {
		t.Fatalf("expected sendAs=[kentonasian@gmail.com] for office, got %v", gO["sendAs"])
	}

	viewer.do("GET", "/api/boot?docs=0", nil, &bootViewer)
	gV := viewerBootGroup(bootViewer)
	if gV["sendAs"] != nil {
		t.Fatalf("expected no sendAs for viewer, got %v", gV["sendAs"])
	}

	// Capture SMTP calls
	var gotHost, gotUser, gotPass, gotFrom string
	var gotPort int
	var gotRcpts []string
	var gotRaw string
	s.testSMTPSend = func(host string, port int, user, pass, from string, rcpts []string, raw []byte) error {
		gotHost, gotPort, gotUser, gotPass, gotFrom, gotRcpts, gotRaw = host, port, user, pass, from, rcpts, string(raw)
		return nil
	}

	// 2. Viewer is blocked (403)
	if st := viewer.do("POST", "/api/mail/send-external?group=g1", map[string]any{
		"fromEmail": "kentonasian@gmail.com",
		"to":        []map[string]string{{"email": "guest@example.com"}},
		"subject":   "Test",
		"text":      "Hi",
	}, nil); st != 403 {
		t.Fatalf("expected 403 for viewer, got %d", st)
	}

	// 3. Unsynced external address is blocked (403)
	if st := office.do("POST", "/api/mail/send-external?group=g1", map[string]any{
		"fromEmail": "someoneelse@gmail.com",
		"to":        []map[string]string{{"email": "guest@example.com"}},
		"subject":   "Test",
		"text":      "Hi",
	}, nil); st != 403 {
		t.Fatalf("expected 403 for unsynced address, got %d", st)
	}

	// 4. Office sends as kentonasian@gmail.com -> routed to smtp.gmail.com:587 with unsealed secret
	var res map[string]any
	if st := office.do("POST", "/api/mail/send-external?group=g1", map[string]any{
		"fromEmail": "kentonasian@gmail.com",
		"fromName":  "Kenton Asian",
		"to":        []map[string]string{{"name": "Guest", "email": "guest@example.com"}},
		"subject":   "Booking confirmed",
		"text":      "See you tonight!",
		"html":      "<p>See you tonight!</p>",
	}, &res); st != 200 {
		t.Fatalf("expected 200 for office send-external, got %d %v", st, res)
	}
	if gotHost != "smtp.gmail.com" || gotPort != 587 || gotUser != "kentonasian@gmail.com" || gotPass != "gmail-app-secret-xyz" || gotFrom != "kentonasian@gmail.com" {
		t.Fatalf("unexpected smtp params: %s:%d user=%s pass=%s from=%s", gotHost, gotPort, gotUser, gotPass, gotFrom)
	}
	if len(gotRcpts) != 1 || gotRcpts[0] != "guest@example.com" {
		t.Fatalf("unexpected rcpts: %v", gotRcpts)
	}
	if !strings.Contains(gotRaw, "From: \"Kenton Asian\" <kentonasian@gmail.com>") || !strings.Contains(gotRaw, "Booking confirmed") {
		t.Fatalf("unexpected MIME: %s", gotRaw)
	}
}

func viewerBootGroup(b map[string]any) map[string]any {
	return b["groups"].([]any)[0].(map[string]any)
}
