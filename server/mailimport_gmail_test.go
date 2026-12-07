package main

import (
	"context"
	"slices"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"
)

// gmailSource is a source that behaves like Gmail: labels are folders over
// one store, so a message shows in INBOX, under each label and in All Mail.
// The test server marks no special folders, so they are found by name, as
// gmailSystemFolder does when Gmail leaves them unmarked.
func gmailSource(t *testing.T) *imapSource {
	old := sourceHasLabels
	sourceHasLabels = func(*imapclient.Client) bool { return true }
	t.Cleanup(func() { sourceHasLabels = old })
	return newIMAPSource(t, map[string][]imap.MailboxAttr{
		"INBOX": nil, "[Gmail]/All Mail": nil, "[Gmail]/Sent Mail": nil, "[Gmail]/Starred": nil, "Suppliers": nil,
	})
}

// put adds one message under the labels (and in All Mail, as Gmail does).
func (src *imapSource) put(t *testing.T, id string, at time.Time, labels ...string) {
	t.Helper()
	for _, l := range append(labels, "[Gmail]/All Mail") {
		src.add(t, l, id, nil, at)
	}
}

// From Gmail, labels become folders without copying a message twice,
// archived mail goes to Archive, and a start day leaves older mail behind.
func TestImportGmailLabels(t *testing.T) {
	s, ts := newTestServer(t, nil)
	newClient(t, ts).signup("Alpha", "alice")
	var orgID, userID string
	s.r.QueryRow(`SELECT org_id, id FROM users WHERE email = 'alice@office.test'`).Scan(&orgID, &userID)

	src := gmailSource(t)
	recent, old := time.Now().Add(-24*time.Hour), time.Now().AddDate(-1, 0, 0)
	src.put(t, "both", recent, "INBOX", "Suppliers")
	src.put(t, "archived", recent)
	src.put(t, "sent", recent, "[Gmail]/Sent Mail")
	src.put(t, "starred", recent, "INBOX", "[Gmail]/Starred")
	src.put(t, "old", old, "INBOX")

	sink := newFakeSink()
	target := &importTarget{Email: "alice@office.test", Account: "acct", OrgID: orgID}
	since := time.Now().AddDate(0, -6, 0).Unix()
	id, err := s.upsertImport(orgID, userID, target, src.source(), nil, since, false)
	if err != nil {
		t.Fatal(err)
	}
	run := func() *importRun {
		if !s.claimImport(id, "test") {
			t.Fatal("could not claim the import")
		}
		r := &importRun{s: s, job: s.importJob(id), password: "old-password", sink: sink, anyHost: true, batch: 2}
		err := r.run(context.Background())
		s.finishImport(id, err, nil)
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	run()
	inbox, sent, archive, suppliers := sink.boxByName("Inbox"), sink.boxByName("Sent Items"), sink.boxByName("Archive"), sink.boxByName("Suppliers")
	if archive == "" || suppliers == "" {
		t.Fatalf("folders %+v", sink.boxes)
	}
	want := map[string][]string{
		"both@example.org":     {inbox, suppliers},
		"archived@example.org": {archive},
		"sent@example.org":     {sent},
		"starred@example.org":  {inbox},
		"old@example.org":      nil,
	}
	for msg, boxes := range want {
		slices.Sort(boxes)
		if got := sink.boxesOf(msg); !slices.Equal(got, boxes) {
			t.Errorf("%s is in %v, want %v", msg, got, boxes)
		}
	}
	ids := map[string]bool{}
	for _, e := range sink.emails {
		if e.msgID == "both@example.org" {
			ids[e.id] = true
		}
	}
	if len(ids) != 1 {
		t.Errorf("a message under two labels was imported %d times", len(ids))
	}
	v := s.importView(id, true)
	if v.Since == "" || v.Total != v.Done {
		t.Errorf("view %+v", v)
	}

	// A run later brings only the new message, into its labels.
	src.put(t, "later", time.Now(), "INBOX", "Suppliers")
	if r := run(); r.imported != 1 {
		t.Fatalf("second run imported %d", r.imported)
	}
	if got := sink.boxesOf("later@example.org"); len(got) != 2 {
		t.Fatalf("later is in %v", got)
	}
	if d := sink.duplicates(); len(d) > 0 {
		t.Fatalf("imported twice: %v", d)
	}
}

// A following import goes on bringing new mail after it is done, keeps the
// password for that, and forgets it once stopped.
func TestImportFollow(t *testing.T) {
	o := newGroupOrg(t)
	o.s.importAnyHost = true
	o.s.importFollowGap = 50 * time.Millisecond
	sink := newFakeSink()
	o.s.testSink = func(string) mailSink { return sink }
	src := gmailSource(t)
	src.put(t, "first", time.Now(), "INBOX")
	bob := o.s.userByID(o.ids["bob"])
	tg, _, _ := o.s.importTargetFor(bob, "")
	id, _ := o.s.upsertImport(tg.OrgID, bob.ID, tg, src.source(), nil, 0, true)
	o.s.w.Exec(`UPDATE mail_imports SET secret = ? WHERE id = ?`, o.s.sealSecret(id, "old-password"), id)
	o.s.startImport(context.Background(), o.s.importJob(id), "old-password")

	waitFor := func(what string, ok func() bool) {
		t.Helper()
		for deadline := time.Now().Add(10 * time.Second); !ok(); time.Sleep(20 * time.Millisecond) {
			if time.Now().After(deadline) {
				t.Fatalf("timed out waiting for %s", what)
			}
		}
	}
	status := func() string {
		var st string
		o.s.r.QueryRow(`SELECT status FROM mail_imports WHERE id = ?`, id).Scan(&st)
		return st
	}
	waitFor("following", func() bool { return status() == "following" })
	src.put(t, "second", time.Now(), "INBOX")
	waitFor("the new message", func() bool { return len(sink.boxesOf("second@example.org")) == 1 })
	var v importView
	if code := o.bob.do("GET", "/api/v1/mail/imports/"+id, nil, &v); code != 200 || !v.Follow || v.Imported != 2 {
		t.Fatalf("%d %+v", code, v)
	}
	if code := o.bob.do("DELETE", "/api/v1/mail/imports/"+id, nil, nil); code != 409 {
		t.Fatalf("deleted while following: %d", code)
	}
	if code := o.bob.do("POST", "/api/v1/mail/imports/"+id+"/stop", nil, nil); code != 200 {
		t.Fatalf("stop: %d", code)
	}
	waitFor("stopped", func() bool { return status() == "stopped" })
	var secret []byte
	o.s.r.QueryRow(`SELECT secret FROM mail_imports WHERE id = ?`, id).Scan(&secret)
	if secret != nil {
		t.Fatal("the password was kept after the import was stopped")
	}
}

func TestParseSince(t *testing.T) {
	if v, msg := parseSince(""); v != 0 || msg != "" {
		t.Fatal("empty")
	}
	if v, msg := parseSince("2026-06-01"); msg != "" || time.Unix(v, 0).UTC().Format(time.DateOnly) != "2026-06-01" {
		t.Fatalf("%d %q", v, msg)
	}
	if _, msg := parseSince("1 June"); msg == "" {
		t.Fatal("accepted 1 June")
	}
}
