package main

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapserver"
	"github.com/emersion/go-imap/v2/imapserver/imapmemserver"
)

func TestPlanFolder(t *testing.T) {
	// The in-memory test server ignores special-use attributes, so they are
	// checked here only.
	sent := []imap.MailboxAttr{imap.MailboxAttrSent}
	cases := []struct {
		name  string
		delim rune
		attrs []imap.MailboxAttr
		role  string
		path  string
		skip  bool
	}{
		{"INBOX", '.', nil, "inbox", "Inbox", false},
		{"Inbox", '/', nil, "inbox", "Inbox", false},
		{"INBOX.Sent", '.', nil, "sent", "Sent", false},
		{"Sent Items", '/', nil, "sent", "Sent", false},
		{"Sent Messages", '/', nil, "sent", "Sent", false},
		{"Gesendet", '/', sent, "sent", "Sent", false},
		{"INBOX.Drafts", '.', nil, "drafts", "Drafts", false},
		{"INBOX.spam", '.', nil, "junk", "Junk", false},
		{"Junk E-mail", '/', nil, "junk", "Junk", false},
		{"INBOX.Trash", '.', nil, "trash", "Trash", false},
		{"Deleted Messages", '/', nil, "trash", "Trash", false},
		{"Deleted Items", '/', nil, "trash", "Trash", false},
		{"Archive", '/', nil, "archive", "Archive", false},
		{"INBOX.Clients.Acme", '.', nil, "", "Clients/Acme", false},
		{"Clients/Acme/2019", '/', nil, "", "Clients/Acme/2019", false},
		{"Work/Sent", '/', nil, "", "Work/Sent", false},
		{"INBOX.Sent.2019", '.', nil, "", "Sent/2019", false},
		{"Receipts", '/', nil, "", "Receipts", false},
		{"[Gmail]/All Mail", '/', []imap.MailboxAttr{imap.MailboxAttrAll}, "", "", true},
		{"[Gmail]/Starred", '/', []imap.MailboxAttr{imap.MailboxAttrFlagged}, "", "", true},
		{"[Gmail]", '/', []imap.MailboxAttr{imap.MailboxAttrNoSelect}, "", "", true},
	}
	for _, c := range cases {
		f := planFolder(c.name, c.delim, c.attrs)
		if (f.Skip != "") != c.skip {
			t.Errorf("%s: skip %q, want %v", c.name, f.Skip, c.skip)
			continue
		}
		if c.skip {
			continue
		}
		if f.Role != c.role || strings.Join(f.Path, "/") != c.path {
			t.Errorf("%s: role %q path %q, want %q %q", c.name, f.Role, strings.Join(f.Path, "/"), c.role, c.path)
		}
	}
}

func TestImportKeywords(t *testing.T) {
	kw, deleted := importKeywords([]imap.Flag{`\Seen`, `\Flagged`, `\Answered`, `\Draft`, `\Recent`, "$Forwarded", "$Junk", "Bad(Flag", "NonJunk"})
	want := []string{"$seen", "$flagged", "$answered", "$draft", "$forwarded", "$junk", "nonjunk"}
	if deleted || len(kw) != len(want) {
		t.Fatalf("got %v deleted %v", kw, deleted)
	}
	for _, k := range want {
		if !kw[k] {
			t.Errorf("missing %s in %v", k, kw)
		}
	}
	if _, deleted := importKeywords([]imap.Flag{`\Deleted`, `\Seen`}); !deleted {
		t.Error("\\Deleted not reported")
	}
}

func TestMessageID(t *testing.T) {
	for in, want := range map[string]string{
		"Message-ID: <abc@example.org>\r\n\r\n":        "abc@example.org",
		"message-id:\r\n  <folded@example.org>\r\n\r\n": "folded@example.org",
		"Message-Id: bare@example.org\r\n":              "bare@example.org",
		"\r\n":                                          "",
	} {
		if got := messageID([]byte(in)); got != want {
			t.Errorf("%q: %q, want %q", in, got, want)
		}
	}
}

// --- a source and a destination for the tests -----------------------------------

type literal struct{ *bytes.Reader }

func (l literal) Size() int64 { return l.Reader.Size() }

type imapSource struct {
	user *imapmemserver.User
	host string
	port int
}

func newIMAPSource(t *testing.T, folders map[string][]imap.MailboxAttr) *imapSource {
	t.Helper()
	mem := imapmemserver.New()
	user := imapmemserver.NewUser("alice@old.example", "old-password")
	for name, use := range folders {
		if err := user.Create(name, &imap.CreateOptions{SpecialUse: use}); err != nil {
			t.Fatal(err)
		}
	}
	mem.AddUser(user)
	srv := imapserver.New(&imapserver.Options{
		NewSession:   func(*imapserver.Conn) (imapserver.Session, *imapserver.GreetingData, error) { return mem.NewSession(), nil, nil },
		Caps:         imap.CapSet{imap.CapIMAP4rev1: {}, imap.CapSpecialUse: {}, imap.CapListExtended: {}},
		InsecureAuth: true,
	})
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go srv.Serve(ln)
	t.Cleanup(func() { srv.Close() })
	return &imapSource{user: user, host: "127.0.0.1", port: ln.Addr().(*net.TCPAddr).Port}
}

func (src *imapSource) add(t *testing.T, folder, id string, flags []imap.Flag, at time.Time) {
	t.Helper()
	raw := "From: someone@example.org\r\nTo: alice@old.example\r\nSubject: " + id + "\r\n"
	if id != "" {
		raw += "Message-ID: <" + id + "@example.org>\r\n"
	}
	raw += "\r\nBody of " + id + ".\r\n"
	if _, err := src.user.Append(folder, literal{bytes.NewReader([]byte(raw))}, &imap.AppendOptions{Flags: flags, Time: at}); err != nil {
		t.Fatal(err)
	}
}

func (src *imapSource) source() importSource {
	return importSource{Host: src.host, Port: src.port, Security: "none", Username: "alice@old.example"}
}

type fakeEmail struct {
	id, box, msgID, receivedAt string
	keywords               map[string]bool
}

// fakeSink is a destination mailbox in memory. refuse names Message-IDs the
// next import refuses once; failUploadAfter makes uploads fail (as if the
// engine went away) after that many.
type fakeSink struct {
	mu              sync.Mutex
	boxes           []sinkBox
	blobs           map[string][]byte
	emails          []fakeEmail
	n, uploads      int
	refuse          map[string]bool
	failUploadAfter int
}

func newFakeSink() *fakeSink {
	return &fakeSink{blobs: map[string][]byte{}, refuse: map[string]bool{}, boxes: []sinkBox{
		{ID: "in", Name: "Inbox", Role: "inbox"}, {ID: "se", Name: "Sent Items", Role: "sent"}, {ID: "tr", Name: "Deleted Items", Role: "trash"}}}
}

func (f *fakeSink) mailboxes(context.Context) ([]sinkBox, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.boxes), nil
}

func (f *fakeSink) createMailbox(_ context.Context, name, parent, role string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.n++
	id := "b" + strconv.Itoa(f.n)
	f.boxes = append(f.boxes, sinkBox{ID: id, Name: name, ParentID: parent, Role: role})
	return id, nil
}

func (f *fakeSink) messageIDs(_ context.Context, box string) (map[string]string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := map[string]string{}
	for _, e := range f.emails {
		if (box == "" || e.box == box) && e.msgID != "" {
			out[e.msgID] = e.id
		}
	}
	return out, nil
}

func (f *fakeSink) addToMailbox(_ context.Context, ids []string, box string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, id := range ids {
		if slices.ContainsFunc(f.emails, func(e fakeEmail) bool { return e.id == id && e.box == box }) {
			continue
		}
		if i := slices.IndexFunc(f.emails, func(e fakeEmail) bool { return e.id == id }); i >= 0 {
			c := f.emails[i]
			c.box = box
			f.emails = append(f.emails, c)
		}
	}
	return nil
}

func (f *fakeSink) upload(_ context.Context, r io.Reader, size int64) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.failUploadAfter > 0 && f.uploads >= f.failUploadAfter {
		return "", fmt.Errorf("connection refused")
	}
	f.uploads++
	b, err := io.ReadAll(r)
	if err != nil || int64(len(b)) != size {
		return "", fmt.Errorf("short upload")
	}
	f.n++
	id := "blob" + strconv.Itoa(f.n)
	f.blobs[id] = b
	return id, nil
}

func (f *fakeSink) importEmails(_ context.Context, emails map[string]sinkEmail) (map[string]string, map[string]string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	created, refused := map[string]string{}, map[string]string{}
	for k, e := range emails {
		raw := f.blobs[e.BlobID]
		id := messageID(raw)
		if f.refuse[id] {
			delete(f.refuse, id)
			refused[k] = "refused for the test"
			continue
		}
		f.n++
		created[k] = "e" + strconv.Itoa(f.n)
		for box := range e.MailboxIDs {
			f.emails = append(f.emails, fakeEmail{id: created[k], box: box, msgID: id, receivedAt: e.ReceivedAt, keywords: e.Keywords})
		}
	}
	return created, refused, nil
}

// boxesOf lists the folders one message is in.
func (f *fakeSink) boxesOf(msgID string) []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []string
	for _, e := range f.emails {
		if e.msgID == msgID {
			out = append(out, e.box)
		}
	}
	slices.Sort(out)
	return out
}

func (f *fakeSink) count(box string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, e := range f.emails {
		if e.box == box {
			n++
		}
	}
	return n
}

// duplicates lists Message-IDs that are in one folder more than once.
func (f *fakeSink) duplicates() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	seen, dup := map[string]bool{}, []string{}
	for _, e := range f.emails {
		if seen[e.box+e.msgID] && e.msgID != "" {
			dup = append(dup, e.msgID)
		}
		seen[e.box+e.msgID] = true
	}
	return dup
}

func (f *fakeSink) boxByName(name string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, b := range f.boxes {
		if b.Name == name {
			return b.ID
		}
	}
	return ""
}

// --- resume and idempotence -----------------------------------------------------------

func TestImportResume(t *testing.T) {
	s, ts := newTestServer(t, nil)
	newClient(t, ts).signup("Alpha", "alice")
	var orgID, userID string
	s.r.QueryRow(`SELECT org_id, id FROM users WHERE email = 'alice@office.test'`).Scan(&orgID, &userID)

	src := newIMAPSource(t, map[string][]imap.MailboxAttr{"INBOX": nil, "Sent": {imap.MailboxAttrSent}, "Trash": nil, "Clients/Acme": nil})
	day := time.Date(2021, 5, 4, 9, 30, 0, 0, time.UTC)
	for i := 1; i <= 23; i++ {
		var flags []imap.Flag
		if i%2 == 0 {
			flags = append(flags, imap.FlagSeen)
		}
		if i == 5 {
			flags = append(flags, imap.FlagFlagged, imap.FlagAnswered)
		}
		if i == 7 {
			flags = append(flags, imap.FlagDeleted)
		}
		src.add(t, "INBOX", "in"+strconv.Itoa(i), flags, day.Add(time.Duration(i)*time.Hour))
	}
	src.add(t, "INBOX", "", nil, day) // no Message-ID
	for i := 1; i <= 4; i++ {
		src.add(t, "Sent", "sent"+strconv.Itoa(i), []imap.Flag{imap.FlagSeen}, day)
		src.add(t, "Clients/Acme", "acme"+strconv.Itoa(i), nil, day)
	}

	sink := newFakeSink()
	target := &importTarget{Email: "alice@office.test", Account: "acct", OrgID: orgID}
	id, err := s.upsertImport(orgID, userID, target, src.source(), nil, 0, false)
	if err != nil {
		t.Fatal(err)
	}
	run := func(ctx context.Context) (*importRun, error) {
		if !s.claimImport(id, "test") {
			t.Fatal("could not claim the import")
		}
		r := &importRun{s: s, job: s.importJob(id), password: "old-password", sink: sink, anyHost: true, batch: 5}
		err := r.run(ctx)
		s.finishImport(id, err, nil)
		return r, err
	}

	// 1. Interrupted part-way: the engine goes away after 12 uploads. The
	// batch in flight is not recorded, and nothing is imported twice later.
	sink.failUploadAfter = 12
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	r, err := run(ctx)
	cancel()
	if err == nil {
		t.Fatal("run should have failed")
	}
	var last uint32
	s.r.QueryRow(`SELECT last_uid FROM mail_import_folders WHERE import_id = ? AND name = 'INBOX'`, id).Scan(&last)
	if last == 0 || last >= 24 {
		t.Fatalf("INBOX should be part done, last UID %d", last)
	}
	sink.failUploadAfter = 0

	// 2. Resumed: everything arrives exactly once.
	sink.refuse["acme2@example.org"] = true
	if r, err = run(context.Background()); err != nil {
		t.Fatal(err)
	}
	inbox, sent, acme := sink.boxByName("Inbox"), sink.boxByName("Sent Items"), sink.boxByName("Acme")
	if n := sink.count(inbox); n != 23 { // 24 less the one marked deleted
		t.Fatalf("inbox has %d", n)
	}
	if n := sink.count(sent); n != 4 {
		t.Fatalf("sent has %d", n)
	}
	if n := sink.count(acme); n != 3 || r.failed != 1 {
		t.Fatalf("Acme has %d, failed %d", n, r.failed)
	}
	if d := sink.duplicates(); len(d) > 0 {
		t.Fatalf("imported twice: %v", d)
	}
	var clients string
	for _, b := range sink.boxes {
		if b.ID == acme {
			clients = b.ParentID
		}
	}
	if clients == "" || sink.boxByName("Clients") != clients {
		t.Fatalf("Acme is not inside Clients: %+v", sink.boxes)
	}
	for _, e := range sink.emails {
		switch e.msgID {
		case "in5@example.org":
			if !e.keywords["$flagged"] || !e.keywords["$answered"] || e.keywords["$seen"] {
				t.Errorf("in5 keywords %v", e.keywords)
			}
			if e.receivedAt != "2021-05-04T14:30:00Z" {
				t.Errorf("in5 received %s", e.receivedAt)
			}
		case "in4@example.org":
			if !e.keywords["$seen"] {
				t.Errorf("in4 keywords %v", e.keywords)
			}
		case "in7@example.org":
			t.Error("a message marked deleted was imported")
		}
	}
	var errs int
	s.r.QueryRow(`SELECT count(*) FROM mail_import_errors WHERE import_id = ?`, id).Scan(&errs)
	if errs != 1 {
		t.Fatalf("%d errors recorded", errs)
	}

	// 3. Top-up: only new mail comes over, and the refused message is tried again.
	src.add(t, "INBOX", "new1", nil, day)
	src.add(t, "INBOX", "new2", nil, day)
	if r, err = run(context.Background()); err != nil {
		t.Fatal(err)
	}
	if r.imported != 3 || r.failed != 0 || sink.count(inbox) != 25 || sink.count(acme) != 4 {
		t.Fatalf("top-up imported %d failed %d; inbox %d, Acme %d", r.imported, r.failed, sink.count(inbox), sink.count(acme))
	}
	s.r.QueryRow(`SELECT count(*) FROM mail_import_errors WHERE import_id = ?`, id).Scan(&errs)
	if errs != 0 {
		t.Fatalf("%d errors left", errs)
	}

	// 4. State lost (or the source's UIDs reset): Message-IDs stop duplicates.
	// Only the one message without a Message-ID cannot be recognised.
	s.w.Exec(`UPDATE mail_import_folders SET last_uid = 0 WHERE import_id = ?`, id)
	if r, err = run(context.Background()); err != nil {
		t.Fatal(err)
	}
	if r.imported != 1 || len(sink.duplicates()) > 0 {
		t.Fatalf("after losing state imported %d, duplicates %v", r.imported, sink.duplicates())
	}
	src.user.Delete("Sent")
	src.user.Create("Sent", &imap.CreateOptions{SpecialUse: []imap.MailboxAttr{imap.MailboxAttrSent}})
	for i := 1; i <= 4; i++ {
		src.add(t, "Sent", "sent"+strconv.Itoa(i), nil, day)
	}
	if r, err = run(context.Background()); err != nil {
		t.Fatal(err)
	}
	if r.imported != 0 || r.skipped != 4 || sink.count(sent) != 4 {
		t.Fatalf("new UIDVALIDITY: imported %d skipped %d, sent %d", r.imported, r.skipped, sink.count(sent))
	}
	v := s.importView(id, true)
	if v.Status != "done" || v.Total != v.Done || v.Total != 26+4+4 {
		t.Fatalf("view %+v", v)
	}

	// 5. A refused login is said plainly and not retried.
	r = &importRun{s: s, job: s.importJob(id), password: "wrong", sink: sink, anyHost: true}
	start := time.Now()
	if err := r.run(context.Background()); err == nil || !strings.Contains(err.Error(), "refused the login") || time.Since(start) > 2*time.Second {
		t.Fatalf("wrong password: %v after %s", err, time.Since(start))
	}
}

func TestImportSecret(t *testing.T) {
	s, _ := newTestServer(t, nil)
	sealed := s.sealSecret("imp1", "hunter2")
	if bytes.Contains(sealed, []byte("hunter2")) {
		t.Fatal("password stored in the clear")
	}
	if pw, err := s.openSecret("imp1", sealed); err != nil || pw != "hunter2" {
		t.Fatalf("%q %v", pw, err)
	}
	if _, err := s.openSecret("imp2", sealed); err == nil {
		t.Fatal("a sealed password opened for another import")
	}
}

func TestImportRefusesPrivateHosts(t *testing.T) {
	for _, ip := range []string{"127.0.0.1", "10.1.2.3", "192.168.1.1", "169.254.169.254", "::1", "fd00::1"} {
		if publicAddress(net.ParseIP(ip)) {
			t.Errorf("%s counted as public", ip)
		}
	}
	if !publicAddress(net.ParseIP("95.217.109.206")) {
		t.Error("a public address refused")
	}
	_, err := dialSource(context.Background(), importSource{Host: "127.0.0.1", Port: 1, Security: "tls", Username: "x"}, "y", false)
	if err == nil || !strings.Contains(err.Error(), "not a public address") {
		t.Fatalf("loopback reached: %v", err)
	}
}

// --- who may import into what -----------------------------------------------------------

func TestImportAuthorization(t *testing.T) {
	o := newGroupOrg(t)
	o.s.importAnyHost = true
	sinks := &sync.Map{}
	o.s.testSink = func(account string) mailSink {
		sk, _ := sinks.LoadOrStore(account, newFakeSink())
		return sk.(*fakeSink)
	}
	var g Group
	if code := o.alice.do("POST", "/api/v1/groups", map[string]string{"name": "Sales", "username": "sales"}, &g); code != 200 {
		t.Fatalf("group: %d", code)
	}
	src := newIMAPSource(t, map[string][]imap.MailboxAttr{"INBOX": nil})
	src.add(t, "INBOX", "m1", nil, time.Now())
	start := func(c *client, mailbox, password string) (int, importView) {
		var v importView
		code := c.do("POST", "/api/v1/mail/imports", map[string]any{"host": src.host, "port": src.port, "security": "tls",
			"username": "alice@old.example", "password": password, "mailbox": mailbox}, &v)
		return code, v
	}
	// The fake source has no TLS; the tests reach it in plain text through
	// the operator's path, so only the refusals are checked over HTTP...
	cases := []struct {
		who     *client
		mailbox string
		want    int
	}{
		{o.bob, "carol@office.test", 403},
		{o.bob, o.ids["carol"], 403},
		{o.bob, "sales@office.test", 403},
		{o.bob, g.ID, 403},
		{o.dave, "bob@office.test", 404},
		{o.dave, "sales@office.test", 404},
		{o.bob, "nobody@office.test", 404},
	}
	for _, c := range cases {
		if code, _ := start(c.who, c.mailbox, "old-password"); code != c.want {
			t.Errorf("into %s: %d, want %d", c.mailbox, code, c.want)
		}
	}
	// ...and what is allowed gets as far as connecting (TLS to a plain
	// server fails there, after every permission check).
	for _, c := range []struct {
		who     *client
		mailbox string
	}{{o.bob, ""}, {o.bob, "bob@office.test"}, {o.alice, "bob@office.test"}, {o.alice, "sales@office.test"}, {o.alice, g.ID}} {
		if code, _ := start(c.who, c.mailbox, "old-password"); code != 502 {
			t.Errorf("into %q: %d, want to reach the source (502)", c.mailbox, code)
		}
	}

	// The same checks decide; run imports through them with a plain source.
	bob := o.s.userByID(o.ids["bob"])
	alice := o.s.userByID(o.ids["alice"])
	for _, c := range []struct {
		u       *User
		mailbox string
		group   bool
	}{{bob, "", false}, {alice, "bob@office.test", false}, {alice, "sales@office.test", true}} {
		tg, code, msg := o.s.importTargetFor(c.u, c.mailbox)
		if code != 0 || tg.Group != c.group {
			t.Fatalf("%s into %q: %d %s", c.u.Email, c.mailbox, code, msg)
		}
		src := src.source()
		if c.u == alice && !c.group {
			src.Username = "other" // a second import of the same mailbox
		}
		id, err := o.s.upsertImport(tg.OrgID, c.u.ID, tg, src, nil, 0, false)
		if err != nil {
			t.Fatal(err)
		}
		o.s.w.Exec(`UPDATE mail_imports SET created = ? WHERE id = ?`, time.Now().UnixNano(), id)
	}
	var mine, all, other struct{ Items []importView }
	o.bob.do("GET", "/api/v1/mail/imports", nil, &mine)
	o.alice.do("GET", "/api/v1/mail/imports", nil, &all)
	o.dave.do("GET", "/api/v1/mail/imports", nil, &other)
	if len(mine.Items) != 2 || len(all.Items) != 3 || len(other.Items) != 0 {
		t.Fatalf("bob sees %d, alice %d, dave %d", len(mine.Items), len(all.Items), len(other.Items))
	}
	var groupImport string
	for _, v := range all.Items {
		if v.Mailbox == "sales@office.test" {
			groupImport = v.ID
		}
	}
	if code := o.bob.do("GET", "/api/v1/mail/imports/"+groupImport, nil, nil); code != 404 {
		t.Errorf("bob read the group's import: %d", code)
	}
	if code := o.dave.do("DELETE", "/api/v1/mail/imports/"+groupImport, nil, nil); code != 404 {
		t.Errorf("dave deleted another organisation's import: %d", code)
	}
	if code := o.alice.do("GET", "/api/v1/mail/imports/"+groupImport, nil, nil); code != 200 {
		t.Errorf("alice could not read the group's import: %d", code)
	}
	// A read-only token cannot start one.
	if code := bearer(t, o.ts, o.bob.token("ro", true), "POST", "/api/v1/mail/imports", map[string]any{"host": "imap.example.com", "username": "x", "password": "y"}, nil); code != 403 {
		t.Errorf("read-only token: %d", code)
	}
}

// TestImportInBackground runs an import the way the app does, through the
// background runner, and checks that a stopped one can be picked up again.
func TestImportInBackground(t *testing.T) {
	o := newGroupOrg(t)
	o.s.importAnyHost = true
	sink := newFakeSink()
	o.s.testSink = func(string) mailSink { return sink }
	src := newIMAPSource(t, map[string][]imap.MailboxAttr{"INBOX": nil})
	for i := 0; i < 30; i++ {
		src.add(t, "INBOX", "bg"+strconv.Itoa(i), nil, time.Now())
	}
	bob := o.s.userByID(o.ids["bob"])
	tg, _, _ := o.s.importTargetFor(bob, "")
	id, _ := o.s.upsertImport(tg.OrgID, bob.ID, tg, src.source(), nil, 0, false)
	o.s.w.Exec(`UPDATE mail_imports SET secret = ? WHERE id = ?`, o.s.sealSecret(id, "old-password"), id)
	// As after a restart: the pending import is found and resumed.
	o.s.mailImportResume(context.Background())
	deadline := time.Now().Add(10 * time.Second)
	for o.s.importRunning(id) && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	var v importView
	if code := o.bob.do("GET", "/api/v1/mail/imports/"+id, nil, &v); code != 200 || v.Status != "done" || v.Imported != 30 || v.Done != 30 {
		t.Fatalf("%d %+v", code, v)
	}
	var secret []byte
	o.s.r.QueryRow(`SELECT secret FROM mail_imports WHERE id = ?`, id).Scan(&secret)
	if secret != nil {
		t.Fatal("the password was kept after the import finished")
	}
	if code := o.bob.do("DELETE", "/api/v1/mail/imports/"+id, nil, nil); code != 200 {
		t.Fatalf("delete: %d", code)
	}
}
