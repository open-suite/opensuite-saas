package main

import (
	"context"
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
