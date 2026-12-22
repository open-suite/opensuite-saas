package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// mailFake stands in for the mail engine where accounts matter. It answers
// as the engine was seen to: a create at an address it has names the account
// there (primaryKeyViolation), a destroy lists the id under destroyed, and
// one of an id it does not have under notDestroyed as notFound.
type mailFake struct {
	mu        sync.Mutex
	n         int
	accounts  map[string]*fakeAccount // by id
	down      bool                    // every request fails
	refuse    bool                    // destroys are refused
	onCreate  func()                  // runs while an account is being made
	rekeyed   []string                // accounts given other credentials
	renamed   []string                // the names accounts were given, in order
	destroyed []string
}

type fakeAccount struct {
	name, secret string
	mail         int
}

func newMailFake(t *testing.T) (*mailFake, func(*Config)) {
	f := &mailFake{accounts: map[string]*fakeAccount{}}
	srv := httptest.NewServer(f)
	t.Cleanup(srv.Close)
	return f, func(c *Config) { c.MailURL, c.MailAdmin = srv.URL, "admin:secret" }
}

// add puts an account in the engine that the app knows nothing about.
func (f *mailFake) add(name, secret string, mail int) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.n++
	id := "a" + itoa(f.n)
	f.accounts[id] = &fakeAccount{name, secret, mail}
	return id
}

// at returns the account at a name, and its id.
func (f *mailFake) at(name string) (string, *fakeAccount) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for id, a := range f.accounts {
		if a.name == name {
			return id, &fakeAccount{a.name, a.secret, a.mail}
		}
	}
	return "", nil
}

func (f *mailFake) set(change func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	change()
}

func (f *mailFake) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	down, hook := f.down, f.onCreate
	f.mu.Unlock()
	if down {
		http.Error(w, "unavailable", 503)
		return
	}
	var in struct{ MethodCalls [][]json.RawMessage }
	json.NewDecoder(r.Body).Decode(&in)
	var out [][]any
	for _, c := range in.MethodCalls {
		var name string
		var args map[string]json.RawMessage
		json.Unmarshal(c[0], &name)
		json.Unmarshal(c[1], &args)
		if name == "x:Account/set" && len(args["create"]) > 0 && hook != nil {
			hook()
		}
		f.mu.Lock()
		res := map[string]any{}
		switch name {
		case "x:Domain/query":
			res["ids"] = []string{"dom"}
		case "x:Account/query":
			var q struct{ Filter struct{ Name string } }
			json.Unmarshal(c[1], &q)
			ids := []string{}
			for id, a := range f.accounts {
				if a.name == q.Filter.Name {
					ids = append(ids, id)
				}
			}
			res["ids"] = ids
		case "x:Account/get":
			var ids []string
			json.Unmarshal(args["ids"], &ids)
			list := []map[string]string{}
			for _, id := range ids {
				if a := f.accounts[id]; a != nil {
					list = append(list, map[string]string{"id": id, "name": a.name})
				}
			}
			res["list"] = list
		case "Mailbox/get":
			var account string
			json.Unmarshal(args["accountId"], &account)
			total := 0
			if a := f.accounts[account]; a != nil {
				total = a.mail
			}
			res["list"] = []map[string]any{{"id": "in", "role": "inbox", "totalEmails": total}, {"id": "se", "role": "sent", "totalEmails": 0}}
		case "x:Account/set":
			f.accountSet(args, res)
		}
		f.mu.Unlock()
		out = append(out, []any{name, res, c[2]})
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]any{"methodResponses": out})
}

func (f *mailFake) accountSet(args map[string]json.RawMessage, res map[string]any) {
	var create map[string]struct {
		Name        string
		Credentials map[string]struct{ Secret string }
	}
	json.Unmarshal(args["create"], &create)
	created, notCreated := map[string]any{}, map[string]any{}
	for key, in := range create {
		taken := ""
		for id, a := range f.accounts {
			if a.name == in.Name {
				taken = id
			}
		}
		if taken != "" {
			notCreated[key] = map[string]any{"type": "primaryKeyViolation", "properties": []string{"email"}, "objectId": map[string]string{"object": "Account", "id": taken}}
			continue
		}
		f.n++
		id := "a" + itoa(f.n)
		f.accounts[id] = &fakeAccount{name: in.Name, secret: in.Credentials["0"].Secret}
		created[key] = map[string]string{"id": id}
	}
	var update map[string]map[string]json.RawMessage
	json.Unmarshal(args["update"], &update)
	updated := map[string]any{}
	for id, patch := range update {
		a := f.accounts[id]
		if a == nil {
			continue
		}
		if raw, found := patch["credentials/0/secret"]; found {
			json.Unmarshal(raw, &a.secret)
			f.rekeyed = append(f.rekeyed, id)
		}
		if raw, found := patch["name"]; found {
			json.Unmarshal(raw, &a.name)
			f.renamed = append(f.renamed, a.name)
		}
		updated[id] = nil
	}
	var destroy []string
	json.Unmarshal(args["destroy"], &destroy)
	gone, notDestroyed := []string{}, map[string]any{}
	for _, id := range destroy {
		switch {
		case f.accounts[id] == nil:
			notDestroyed[id] = map[string]string{"type": "notFound"}
		case f.refuse:
			notDestroyed[id] = map[string]string{"type": "forbidden"}
		default:
			delete(f.accounts, id)
			f.destroyed = append(f.destroyed, id)
			gone = append(gone, id)
		}
	}
	for key, v := range map[string]any{"created": created, "notCreated": notCreated, "updated": updated, "notDestroyed": notDestroyed} {
		if len(v.(map[string]any)) > 0 {
			res[key] = v
		}
	}
	if len(gone) > 0 {
		res["destroyed"] = gone
	}
}

// member is one row of users, as the tests look at it.
type member struct {
	ID, Status, MailID, MailSecret, MxLocal, MxToken string
	MailReady                                        bool
}

func memberAt(s *Server, email string) *member {
	m := &member{}
	if s.r.QueryRow(`SELECT id, status, mail_id, mail_secret, mx_local, mx_token, mail_ready FROM users WHERE email = ?`, email).
		Scan(&m.ID, &m.Status, &m.MailID, &m.MailSecret, &m.MxLocal, &m.MxToken, &m.MailReady) != nil {
		return nil
	}
	return m
}

// withMailbox waits for what adding a member starts in the background.
func withMailbox(t *testing.T, s *Server, email string) *member {
	t.Helper()
	for range 300 {
		if m := memberAt(s, email); m != nil && m.MailReady {
			return m
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("%s has no mailbox", email)
	return nil
}

type overview struct {
	People    []struct{ ID, Email string }
	Removing  []Removal
	NoMailbox []string
}

func (c *client) overview() overview {
	c.t.Helper()
	var o overview
	if code := c.do("GET", "/api/admin/overview", nil, &o); code != 200 {
		c.t.Fatalf("overview: %d", code)
	}
	return o
}

func (o overview) has(email string) bool {
	return slices.ContainsFunc(o.People, func(p struct{ ID, Email string }) bool { return p.Email == email })
}

// remove removes a member and returns the removal if it is still completing.
func (c *client) remove(id string) *Removal {
	c.t.Helper()
	var out struct {
		OK       bool
		Removing *Removal
	}
	if code := c.do("DELETE", "/api/admin/users/"+id, nil, &out); code != 200 || !out.OK {
		c.t.Fatalf("remove: %d", code)
	}
	return out.Removing
}

// Removing a person: everything they owned stays with the organisation,
// reachable by whoever removed them, and the quota counts it once.
func TestRemovedPersonsFiles(t *testing.T) {
	s, ts := newTestServer(t, nil)
	alice := newClient(t, ts)
	alice.signup("Alpha", "alice")
	carol, bob := alice.addColleague("carol"), alice.addColleague("bob")
	var f Node
	if code := carol.upload("contract.pdf", "", "application/pdf", []byte("%PDF-1.4 contract"), &f); code != 200 {
		t.Fatalf("upload: %d", code)
	}
	var folder, inside, linked Node
	carol.do("POST", "/api/files/folders", map[string]string{"name": "Clients"}, &folder)
	carol.upload("notes.txt", folder.ID, "text/plain", []byte("call them back"), &inside)
	carol.do("PATCH", "/api/files/"+folder.ID, map[string]bool{"link": true}, &linked)
	carol.do("PATCH", "/api/files/"+f.ID, map[string]any{"shares": []Share{{User: bob.me(), Role: "edit"}}}, nil)
	var loose, filed Doc
	carol.do("POST", "/api/docs", map[string]string{"kind": "doc", "title": "Handover"}, &loose)
	carol.do("POST", "/api/docs", map[string]string{"kind": "sheet", "title": "Budget", "folder": folder.ID}, &filed)
	var room Meeting
	carol.do("POST", "/api/meet", map[string]string{"title": "Weekly"}, &room)
	carolToken := carol.token("script", false)
	// Something of the remover's own, and something of theirs in carol's folder.
	var mine, guest Node
	alice.upload("mine.txt", "", "text/plain", []byte("mine"), &mine)
	carol.do("PATCH", "/api/files/"+folder.ID, map[string]any{"shares": []Share{{User: alice.me(), Role: "edit"}}}, nil)
	alice.upload("from-alice.txt", folder.ID, "text/plain", []byte("in carol's folder"), &guest)
	if len(linked.Link) < 30 || loose.ID == "" || filed.Folder != folder.ID || room.Code == "" || guest.ID == "" {
		t.Fatalf("setup: %+v %+v %+v %+v %+v", linked, loose, filed, room, guest)
	}

	carolID, aliceID := carol.me(), alice.me()
	org := s.userByID(aliceID).OrgID
	before := s.orgFileBytes(org)
	if pending := alice.remove(carolID); pending != nil {
		t.Fatalf("a removal with no engines is complete at once: %+v", pending)
	}

	files := alice.files()
	got, listed := files[f.ID]
	if !listed || got.Owner != aliceID || got.Role != "owner" {
		t.Errorf("the removed person's file as the remover lists it: %+v (listed %v)", got, listed)
	}
	res := alice.get("/api/files/" + f.ID + "/content")
	res.Body.Close()
	if res.StatusCode != 200 {
		t.Errorf("its content: %d, want 200", res.StatusCode)
	}
	if after := s.orgFileBytes(org); after != before {
		t.Errorf("bytes counted: %d before, %d after", before, after)
	}
	// What was at the top of their files is gathered in one folder of the
	// remover's; what was inside a folder is where it was.
	home := files[got.Parent]
	if home.Name != "carol's files" || home.Kind != "folder" || home.Parent != "" || home.Owner != aliceID || home.Access != "private" {
		t.Errorf("the folder their files went to: %+v", home)
	}
	if files[folder.ID].Parent != home.ID || files[folder.ID].Owner != aliceID || files[inside.ID].Parent != folder.ID || files[inside.ID].Owner != aliceID {
		t.Errorf("their folder %+v and the file in it %+v", files[folder.ID], files[inside.ID])
	}
	if files[mine.ID].Parent != "" || files[guest.ID].Parent != folder.ID || files[guest.ID].Owner != aliceID {
		t.Errorf("the remover's own files moved: %+v %+v", files[mine.ID], files[guest.ID])
	}
	if shares := files[folder.ID].Shares; len(shares) != 0 {
		t.Errorf("the new owner is still listed as someone it is shared with: %+v", shares)
	}
	// Shares and the public link are as they were.
	if b := bob.files()[f.ID]; b.Role != "edit" {
		t.Errorf("bob's share of the file: %+v", b)
	}
	if files[folder.ID].Link != linked.Link {
		t.Errorf("the public link changed: %q, was %q", files[folder.ID].Link, linked.Link)
	}
	if code := newClient(t, ts).do("GET", "/api/public/"+linked.Link, nil, nil); code != 200 {
		t.Errorf("the public link: %d", code)
	}
	var docs []Doc
	alice.do("GET", "/api/docs", nil, &docs)
	found := map[string]Doc{}
	for _, d := range docs {
		found[d.ID] = d
	}
	if d := found[loose.ID]; d.Owner != aliceID || d.Folder != home.ID {
		t.Errorf("their loose document: %+v", d)
	}
	if d := found[filed.ID]; d.Owner != aliceID || d.Folder != folder.ID {
		t.Errorf("their filed document: %+v", d)
	}
	var rooms []Meeting
	alice.do("GET", "/api/meet", nil, &rooms)
	if !slices.ContainsFunc(rooms, func(m Meeting) bool { return m.Code == room.Code && m.Owner == aliceID }) {
		t.Errorf("their meeting room is not the remover's: %+v", rooms)
	}
	// They are gone: no row, no session, no token, on no list.
	if s.userByID(carolID) != nil {
		t.Error("the row is still there")
	}
	if code := carol.do("GET", "/api/files", nil, nil); code != 401 {
		t.Errorf("their session: %d", code)
	}
	if code := bearer(t, ts, carolToken, "GET", "/api/v1/files", nil, nil); code != 401 {
		t.Errorf("their token: %d", code)
	}
	if o := alice.overview(); o.has("carol@office.test") || len(o.Removing) != 0 {
		t.Errorf("overview after removal: %+v", o)
	}
	var left int
	for _, q := range []string{
		`SELECT count(*) FROM nodes WHERE owner_id = ?1`, `SELECT count(*) FROM docs WHERE owner_id = ?1`, `SELECT count(*) FROM meetings WHERE owner_id = ?1`,
		`SELECT count(*) FROM blobs WHERE owner_id = ?1`, `SELECT count(*) FROM node_shares WHERE user_id = ?1`, `SELECT count(*) FROM doc_shares WHERE user_id = ?1`,
		`SELECT count(*) FROM sessions WHERE user_id = ?1`, `SELECT count(*) FROM api_tokens WHERE user_id = ?1`, `SELECT count(*) FROM user_removals WHERE user_id = ?1`,
	} {
		if s.r.QueryRow(q, carolID).Scan(&left); left != 0 {
			t.Errorf("%d left: %s", left, q)
		}
	}
	// A second person removed by the same administrator gets their own folder.
	var bobs Node
	bob.upload("bob.txt", "", "text/plain", []byte("bob"), &bobs)
	alice.remove(bob.me())
	files = alice.files()
	if other := files[files[bobs.ID].Parent]; other.Name != "bob's files" || other.ID == home.ID {
		t.Errorf("the second person's files went to %+v", other)
	}
}

// A mail engine that does not confirm the mailbox is gone leaves a removal
// that is tried again. Until it is done the person is out and off every list,
// but their address stays taken, so nobody can be given their mailbox.
func TestRemovalWaitsForTheMailEngine(t *testing.T) {
	engine, tweak := newMailFake(t)
	s, ts := newTestServer(t, tweak)
	ctx := context.Background()
	alice := newClient(t, ts)
	alice.signup("Alpha", "alice")
	carol := alice.addColleague("carol")
	var f Node
	carol.upload("contract.pdf", "", "application/pdf", []byte("%PDF-1.4 contract"), &f)
	was := withMailbox(t, s, "carol@office.test")
	if _, a := engine.at("carol"); a == nil || a.secret != was.MailSecret {
		t.Fatalf("carol's mailbox in the engine: %+v", a)
	}

	engine.set(func() { engine.down = true })
	pending := alice.remove(was.ID)
	if pending == nil || pending.Email != "carol@office.test" || pending.Error != "The mail service has not deleted the mailbox yet." || pending.NextTry <= now() {
		t.Fatalf("removal with the mail engine down: %+v", pending)
	}
	if strings.Contains(strings.ToLower(pending.Error), "stalwart") {
		t.Errorf("the engine is named: %q", pending.Error)
	}
	if m := memberAt(s, "carol@office.test"); m == nil || m.Status != "removing" || m.MailID != was.MailID || m.MailReady {
		t.Errorf("the row while the removal is pending: %+v", m)
	}
	// Out, and on no list; what they owned has passed on already.
	if code := carol.do("GET", "/api/files", nil, nil); code != 401 {
		t.Errorf("their session: %d", code)
	}
	if code := newClient(t, ts).do("POST", "/api/login", map[string]string{"email": "carol@office.test", "password": "a-long-password"}, nil); code == 200 {
		t.Error("someone being removed signed in")
	}
	o := alice.overview()
	if o.has("carol@office.test") || len(o.Removing) != 1 || o.Removing[0].ID != was.ID || o.Removing[0].Error != pending.Error {
		t.Errorf("overview while the removal is pending: %+v", o)
	}
	var boot struct{ People []struct{ Email string } }
	alice.do("GET", "/api/boot", nil, &boot)
	for _, p := range boot.People {
		if p.Email == "carol@office.test" {
			t.Error("someone being removed is in the directory")
		}
	}
	if got := alice.files()[f.ID]; got.Owner != alice.me() {
		t.Errorf("their file while the removal is pending: %+v", got)
	}
	if code := alice.do("PATCH", "/api/admin/users/"+was.ID, map[string]string{"status": "active"}, nil); code != 404 {
		t.Errorf("changing someone being removed: %d", code)
	}
	// The address is not free, so no new person can be given the mailbox.
	engine.set(func() { engine.down = false })
	var msg struct{ Error string }
	if code := alice.do("POST", "/api/admin/users", map[string]string{"name": "Carol Two", "username": "carol"}, &msg); code != 409 || !strings.Contains(msg.Error, "removal") {
		t.Errorf("re-using the address of a pending removal: %d %q", code, msg.Error)
	}
	if id, a := engine.at("carol"); id != was.MailID || a.secret != was.MailSecret || len(engine.rekeyed) != 0 {
		t.Errorf("the mailbox was touched: %s %+v, re-keyed %v", id, a, engine.rekeyed)
	}

	// Not due yet: the loop leaves it. A refusal by the engine is a failure
	// too, and removing them again is "try now".
	s.removalsDue(ctx, false)
	if memberAt(s, "carol@office.test") == nil {
		t.Fatal("a removal was tried before it was due")
	}
	engine.set(func() { engine.refuse = true })
	if again := alice.remove(was.ID); again == nil || again.NextTry <= pending.NextTry {
		t.Errorf("removal the engine refuses: %+v, first %+v", again, pending)
	}
	var tries int
	if s.r.QueryRow(`SELECT tries FROM user_removals WHERE user_id = ?`, was.ID).Scan(&tries); tries != 2 {
		t.Errorf("tries recorded: %d", tries)
	}
	// After a restart everything pending is tried, due or not.
	engine.set(func() { engine.refuse = false })
	s.removalsDue(ctx, true)
	if m := memberAt(s, "carol@office.test"); m != nil {
		t.Fatalf("the row after the engine confirmed: %+v", m)
	}
	if _, a := engine.at("carol"); a != nil || !slices.Contains(engine.destroyed, was.MailID) {
		t.Errorf("the mailbox is still in the engine: %+v", a)
	}
	if o := alice.overview(); len(o.Removing) != 0 {
		t.Errorf("overview after completion: %+v", o.Removing)
	}
	// Now the address is free, and its next holder starts with a new mailbox.
	alice.addColleague("carol")
	next := withMailbox(t, s, "carol@office.test")
	if id, a := engine.at("carol"); next.ID == was.ID || next.MailID == was.MailID || id != next.MailID || a.secret != next.MailSecret || len(engine.rekeyed) != 0 {
		t.Errorf("the next carol: %+v, in the engine %s %+v, re-keyed %v", next, id, a, engine.rekeyed)
	}

	// An agent never signs in, so a mailbox that could not be made when it
	// was added is made by the loop.
	engine.set(func() { engine.down = true })
	alice.do("POST", "/api/admin/users", map[string]any{"name": "Bot", "username": "bot", "agent": true}, nil)
	s.enginesOwed(ctx)
	if m := memberAt(s, "bot@office.test"); m == nil || m.MailReady {
		t.Fatalf("the agent with the engine down: %+v", m)
	}
	engine.set(func() { engine.down = false })
	s.enginesOwed(ctx)
	if m := memberAt(s, "bot@office.test"); !m.MailReady || m.MailID == "" {
		t.Errorf("the agent's mailbox was not made later: %+v", m)
	}
}

// A mailbox that is in the way of a new person's is never given to them.
func TestMailboxIsNeverAdopted(t *testing.T) {
	engine, tweak := newMailFake(t)
	s, ts := newTestServer(t, tweak)
	ctx := context.Background()
	alice := newClient(t, ts)
	alice.signup("Alpha", "alice")
	s.w.Exec(`UPDATE orgs SET plan = 'team'`)
	withMailbox(t, s, "alice@office.test")
	// add makes a member and settles their mailbox, whichever way it goes.
	add := func(name string) *member {
		alice.addColleague(name)
		m := memberAt(s, name+"@office.test")
		s.mailEnsureAccount(ctx, s.userByID(m.ID))
		return memberAt(s, name+"@office.test")
	}

	// Left behind with mail in it: refused, untouched, and nothing is shown.
	old := engine.add("dana", "the-old-secret", 3)
	dana := add("dana")
	if id, a := engine.at("dana"); dana.MailReady || dana.MailID != "" || id != old || a.secret != "the-old-secret" || len(engine.rekeyed) != 0 || len(engine.destroyed) != 0 {
		t.Fatalf("a mailbox with mail in the way: row %+v, engine %s %+v, re-keyed %v, destroyed %v", dana, id, a, engine.rekeyed, engine.destroyed)
	}
	// The administrator sees who has no mailbox.
	if o := alice.overview(); !slices.Equal(o.NoMailbox, []string{dana.ID}) {
		t.Errorf("members without a mailbox, as the overview has them: %v", o.NoMailbox)
	}
	// The operator has looked, and deletes it; the loop then makes a new one.
	if err := s.dropMailbox(ctx, "alice@office.test"); err == nil {
		t.Error("drop-mailbox deleted a member's mailbox")
	}
	if err := s.dropMailbox(ctx, "nobody@office.test"); err == nil {
		t.Error("drop-mailbox found a mailbox at an address without one")
	}
	if err := s.dropMailbox(ctx, "dana@office.test"); err != nil {
		t.Fatalf("drop-mailbox: %v", err)
	}
	if _, a := engine.at("alice"); a == nil || !slices.Equal(engine.destroyed, []string{old}) {
		t.Fatalf("destroyed by drop-mailbox: %v", engine.destroyed)
	}
	s.enginesOwed(ctx)
	dana = memberAt(s, "dana@office.test")
	if id, a := engine.at("dana"); !dana.MailReady || dana.MailID == old || id != dana.MailID || a.secret != dana.MailSecret || a.mail != 0 {
		t.Errorf("dana after the old mailbox was dropped: %+v, engine %s %+v", dana, id, a)
	}
	if o := alice.overview(); len(o.NoMailbox) != 0 {
		t.Errorf("members without a mailbox afterwards: %v", o.NoMailbox)
	}

	// Left behind and empty (a creation whose answer was lost): replaced.
	empty := engine.add("erin", "the-old-secret", 0)
	erin := add("erin")
	if id, a := engine.at("erin"); !erin.MailReady || erin.MailID == empty || id != erin.MailID || a.secret != erin.MailSecret || !slices.Contains(engine.destroyed, empty) || len(engine.rekeyed) != 0 {
		t.Errorf("an empty mailbox in the way: row %+v, engine %s %+v", erin, id, a)
	}

	// Carried by someone else here: refused, and not deleted.
	theirs := engine.add("frank", "someone-elses", 0)
	s.w.Exec(`UPDATE users SET mail_id = ? WHERE id = ?`, theirs, dana.ID)
	frank := add("frank")
	if id, a := engine.at("frank"); frank.MailReady || id != theirs || a.secret != "someone-elses" || slices.Contains(engine.destroyed, theirs) {
		t.Errorf("a member's mailbox in the way: row %+v, engine %s %+v", frank, id, a)
	}

	// Their own (the row carries the id): the credentials are set again.
	s.w.Exec(`UPDATE users SET mail_ready = 0 WHERE id = ?`, erin.ID)
	engine.set(func() { engine.accounts[erin.MailID].secret = "drifted" })
	s.mailEnsureAccount(ctx, s.userByID(erin.ID))
	if id, a := engine.at("erin"); id != erin.MailID || a.secret != erin.MailSecret || !memberAt(s, "erin@office.test").MailReady || !slices.Equal(engine.rekeyed, []string{erin.MailID}) {
		t.Errorf("their own mailbox: engine %s %+v, re-keyed %v", id, a, engine.rekeyed)
	}

	// Removed while the mailbox was being made: it is deleted again.
	engine.set(func() {
		engine.onCreate = func() { s.w.Exec(`UPDATE users SET status = 'removing' WHERE email = 'hank@office.test'`) }
	})
	alice.do("POST", "/api/admin/users", map[string]string{"name": "Hank", "username": "hank"}, nil)
	hank := memberAt(s, "hank@office.test")
	s.w.Exec(`UPDATE users SET status = 'active' WHERE id = ?`, hank.ID) // whichever call makes it, it is removed meanwhile
	s.mailEnsureAccount(ctx, s.userByID(hank.ID))
	for range 300 {
		if _, a := engine.at("hank"); a == nil {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if _, a := engine.at("hank"); a != nil || memberAt(s, "hank@office.test").MailReady {
		t.Errorf("a mailbox outlived the person it was made for: %+v", a)
	}
}

// chatFake stands in for the chat engine's account calls.
type chatFake struct {
	mu       sync.Mutex
	fail     bool // closing an account and signing out fail
	unknown  bool // the engine has no such account
	closed   []string
	attempts int // sign-outs asked for
}

func (f *chatFake) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	answer := func(code int, body string) { w.WriteHeader(code); w.Write([]byte(body)) }
	switch {
	case r.URL.Path == "/_synapse/admin/v1/register" && r.Method == "GET":
		answer(200, `{"nonce":"n"}`)
	case r.URL.Path == "/_matrix/client/v3/login":
		answer(200, `{"access_token":"a-chat-token"}`)
	case r.URL.Path == "/_matrix/client/v3/logout/all":
		f.attempts++
		if f.fail {
			answer(500, `{"errcode":"M_UNKNOWN"}`)
			return
		}
		answer(200, `{}`)
	case strings.HasPrefix(r.URL.Path, "/_synapse/admin/v1/deactivate/"):
		switch {
		case f.fail:
			answer(500, `{"errcode":"M_UNKNOWN"}`)
		case f.unknown:
			answer(404, `{"errcode":"M_NOT_FOUND","error":"User not found"}`)
		default:
			f.closed = append(f.closed, strings.TrimPrefix(r.URL.Path, "/_synapse/admin/v1/deactivate/"))
			answer(200, `{}`)
		}
	default:
		answer(200, `{}`)
	}
}

func (f *chatFake) set(change func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	change()
}

// The chat account is closed the same way: checked, and tried again.
func TestRemovalClosesTheChatAccount(t *testing.T) {
	engine := &chatFake{}
	fake := httptest.NewServer(engine)
	defer fake.Close()
	s, ts := newTestServer(t, func(c *Config) { c.MatrixURL, c.MatrixSecret = fake.URL, "secret" })
	alice := newClient(t, ts)
	alice.signup("Alpha", "alice")
	carol := alice.addColleague("carol")
	carolID := carol.me()
	was := memberAt(s, "carol@office.test")

	engine.set(func() { engine.fail = true })
	pending := alice.remove(carolID)
	if pending == nil || pending.Error != "The chat service has not closed the account yet." {
		t.Fatalf("removal with the chat engine failing: %+v", pending)
	}
	if m := memberAt(s, "carol@office.test"); m == nil || m.Status != "removing" || m.MxLocal != was.MxLocal || m.MxToken != "" {
		t.Errorf("the row while the removal is pending: %+v", m)
	}
	engine.set(func() { engine.fail = false })
	if again := alice.remove(carolID); again != nil {
		t.Fatalf("removal once the chat engine answers: %+v", again)
	}
	if memberAt(s, "carol@office.test") != nil || !slices.Equal(engine.closed, []string{s.mxid(was.MxLocal)}) {
		t.Errorf("accounts closed: %v", engine.closed)
	}
	// Someone who never opened chat has no account to close.
	bob := alice.addColleague("bob")
	engine.set(func() { engine.unknown = true })
	if pending := alice.remove(bob.me()); pending != nil || memberAt(s, "bob@office.test") != nil {
		t.Errorf("removal of someone the chat engine does not know: %+v", pending)
	}

	// Suspension: a sign-out that failed is still owed, and the token that
	// can do it is kept until it has happened.
	dave := alice.addColleague("dave")
	daveID := dave.me()
	if memberAt(s, "dave@office.test").MxToken == "" {
		t.Fatal("dave has no chat token")
	}
	engine.set(func() { engine.fail, engine.attempts = true, 0 })
	alice.do("PATCH", "/api/admin/users/"+daveID, map[string]string{"status": "suspended"}, nil)
	for range 300 {
		engine.mu.Lock()
		n := engine.attempts
		engine.mu.Unlock()
		if n > 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	time.Sleep(50 * time.Millisecond)
	if memberAt(s, "dave@office.test").MxToken == "" {
		t.Error("the chat token was forgotten although the sign-out failed")
	}
	engine.set(func() { engine.fail = false })
	s.enginesOwed(context.Background())
	if memberAt(s, "dave@office.test").MxToken != "" {
		t.Error("the suspended member's chat sessions were not closed later")
	}
}

// Installations that removed people before removal handed their files on
// have files and folders that belong to nobody. They go to an owner.
func TestRepairStranded(t *testing.T) {
	s, ts := newTestServer(t, nil)
	alice, dave := newClient(t, ts), newClient(t, ts)
	alice.signup("Alpha", "alice")
	dave.signup("Beta", "dave")
	carol := alice.addColleague("carol")
	var f, folder, inside, davesFile Node
	carol.upload("contract.pdf", "", "application/pdf", []byte("%PDF-1.4 contract"), &f)
	carol.do("POST", "/api/files/folders", map[string]string{"name": "Clients"}, &folder)
	carol.upload("notes.txt", folder.ID, "text/plain", []byte("call them back"), &inside)
	dave.upload("dave.txt", "", "text/plain", []byte("another organisation"), &davesFile)
	var doc Doc
	carol.do("POST", "/api/docs", map[string]string{"kind": "doc", "title": "Handover"}, &doc)
	carolID, aliceID := carol.me(), alice.me()
	org := s.userByID(aliceID).OrgID
	before := s.orgFileBytes(org)
	// What removal used to do, and one thing it did hand on.
	s.w.Exec(`UPDATE meetings SET owner_id = ? WHERE owner_id = ?`, aliceID, carolID)
	s.w.Exec(`INSERT INTO blobs(id, org_id, owner_id, name, mime, size, created) VALUES('blobblobblobbl', ?, ?, 'a.png', 'image/png', 3, 1)`, org, carolID)
	if _, err := s.w.Exec(`DELETE FROM users WHERE id = ?`, carolID); err != nil {
		t.Fatal(err)
	}
	if _, listed := alice.files()[f.ID]; listed {
		t.Fatal("the stranded file is listed before the repair")
	}

	s.repairStranded()
	files := alice.files()
	home := files[files[f.ID].Parent]
	if files[f.ID].Owner != aliceID || home.Name != "Recovered files" || home.Parent != "" || home.Owner != aliceID || home.Access != "private" {
		t.Errorf("the stranded file %+v in %+v", files[f.ID], home)
	}
	if files[folder.ID].Parent != home.ID || files[inside.ID].Parent != folder.ID || files[inside.ID].Owner != aliceID {
		t.Errorf("the stranded folder %+v and the file in it %+v", files[folder.ID], files[inside.ID])
	}
	res := alice.get("/api/files/" + inside.ID + "/content")
	res.Body.Close()
	if res.StatusCode != 200 {
		t.Errorf("content of a recovered file: %d", res.StatusCode)
	}
	var docs []Doc
	alice.do("GET", "/api/docs", nil, &docs)
	if !slices.ContainsFunc(docs, func(d Doc) bool { return d.ID == doc.ID && d.Owner == aliceID && d.Folder == home.ID }) {
		t.Errorf("the stranded document: %+v", docs)
	}
	var blobOwner string
	if s.r.QueryRow(`SELECT owner_id FROM blobs WHERE id = 'blobblobblobbl'`).Scan(&blobOwner); blobOwner != aliceID {
		t.Errorf("the stranded picture belongs to %q", blobOwner)
	}
	if after := s.orgFileBytes(org); after != before {
		t.Errorf("bytes counted: %d before, %d after", before, after)
	}
	if d := dave.files()[davesFile.ID]; d.Owner != dave.me() || d.Parent != "" {
		t.Errorf("another organisation's file: %+v", d)
	}
	// Again, as at every start: nothing more happens.
	var nodes, again int
	s.r.QueryRow(`SELECT count(*) FROM nodes`).Scan(&nodes)
	s.repairStranded()
	if s.r.QueryRow(`SELECT count(*) FROM nodes`).Scan(&again); again != nodes || alice.files()[f.ID].Parent != home.ID {
		t.Errorf("a second repair changed things: %d nodes, then %d", nodes, again)
	}
}

// move-address renames the mailbox first; if our row then refuses the new
// address, the mailbox is given its old one back.
func TestMoveAddressUndoesTheRename(t *testing.T) {
	engine, tweak := newMailFake(t)
	s, ts := newTestServer(t, tweak)
	ctx := context.Background()
	alice := newClient(t, ts)
	alice.signup("Alpha", "alice")
	alice.me()
	a := withMailbox(t, s, "alice@office.test")
	if _, err := s.w.Exec(`CREATE TRIGGER no_move BEFORE UPDATE OF email ON users BEGIN SELECT RAISE(ABORT, 'refused'); END`); err != nil {
		t.Fatal(err)
	}
	if err := s.moveAddress(ctx, "alice@office.test", "alicia@office.test"); err == nil {
		t.Fatal("the move succeeded although the row refused it")
	}
	if id, _ := engine.at("alice"); id != a.MailID || !slices.Equal(engine.renamed, []string{"alicia", "alice"}) || memberAt(s, "alice@office.test") == nil {
		t.Errorf("the mailbox after a refused move: renamed %v", engine.renamed)
	}
	s.w.Exec(`DROP TRIGGER no_move`)
	if err := s.moveAddress(ctx, "alice@office.test", "alicia@office.test"); err != nil {
		t.Fatal(err)
	}
	if id, _ := engine.at("alicia"); id != a.MailID || memberAt(s, "alicia@office.test") == nil {
		t.Errorf("the mailbox after a move: renamed %v", engine.renamed)
	}
}
