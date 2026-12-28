package main

import (
	"context"
	"errors"
	"io"
	"testing"
)

// TestFinishImportShutdownPreservesSecret verifies that a server shutdown
// (context.Canceled) mid-IMAP-fetch — where the IMAP client surfaces a
// transport error like io.ErrUnexpectedEOF instead of context.Canceled —
// leaves the import queued with its sealed secret intact instead of marking
// it failed and wiping the secret.
func TestFinishImportShutdownPreservesSecret(t *testing.T) {
	s, _ := newTestServer(t, nil)
	if _, err := s.w.Exec(`INSERT INTO orgs(id, name, plan, created) VALUES('o1','Org','team',0)`); err != nil {
		t.Fatal(err)
	}
	if _, err := s.w.Exec(`INSERT INTO mail_imports(id, org_id, created_by, target, account, host, port, security, username, status, runner, secret, follow, created)
		VALUES('imp1','o1','u1','shared@office.test','a1','imap.gmail.com',993,'tls','u@gmail.com','running','app',?,1,0)`, []byte("sealed-secret")); err != nil {
		t.Fatal(err)
	}

	status := s.finishImport("imp1", io.ErrUnexpectedEOF, context.Canceled)
	if status != "interrupted" {
		t.Fatalf("status = %q, want interrupted", status)
	}
	var dbStatus string
	var secret []byte
	s.r.QueryRow(`SELECT status, secret FROM mail_imports WHERE id = 'imp1'`).Scan(&dbStatus, &secret)
	if dbStatus != "queued" {
		t.Fatalf("db status = %q, want queued", dbStatus)
	}
	if string(secret) != "sealed-secret" {
		t.Fatalf("secret was cleared on shutdown (got %q)", string(secret))
	}
}

// TestFinishImportSecretRetention verifies that:
//   - follow=1 syncs keep their sealed secret on failure (only Stop clears it),
//   - follow=0 one-shot imports still clear their sealed secret on done/failed.
func TestFinishImportSecretRetention(t *testing.T) {
	s, _ := newTestServer(t, nil)
	if _, err := s.w.Exec(`INSERT INTO orgs(id, name, plan, created) VALUES('o1','Org','team',0)`); err != nil {
		t.Fatal(err)
	}
	insert := func(id string, follow int) {
		if _, err := s.w.Exec(`INSERT INTO mail_imports(id, org_id, created_by, target, account, host, port, security, username, status, runner, secret, follow, created)
			VALUES(?,'o1','u1','shared@office.test',?,'imap.gmail.com',993,'tls',?,'running','app',?,?,0)`,
			id, "a-"+id, id+"@gmail.com", []byte("sealed-"+id), follow); err != nil {
			t.Fatal(err)
		}
	}
	readSecret := func(id string) []byte {
		var b []byte
		s.r.QueryRow(`SELECT secret FROM mail_imports WHERE id = ?`, id).Scan(&b)
		return b
	}

	insert("follow-fail", 1)
	s.finishImport("follow-fail", errors.New("provider error"), nil)
	if got := string(readSecret("follow-fail")); got != "sealed-follow-fail" {
		t.Fatalf("follow=1 failed cleared secret: got %q", got)
	}

	insert("follow-stop", 1)
	s.finishImport("follow-stop", context.Canceled, errImportStopped)
	if got := readSecret("follow-stop"); len(got) != 0 {
		t.Fatalf("follow=1 stopped kept secret: got %q", string(got))
	}

	insert("oneshot-fail", 0)
	s.finishImport("oneshot-fail", errors.New("provider error"), nil)
	if got := readSecret("oneshot-fail"); len(got) != 0 {
		t.Fatalf("follow=0 failed kept secret: got %q", string(got))
	}
}
