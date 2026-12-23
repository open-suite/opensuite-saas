package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"regexp"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeChat stands in for the chat engine, behaving as Tuwunel 2.0.0 was seen
// to: a login creates the account and gives a new token without ending the
// earlier ones, logout/all ends every token of the account, and anything
// else needs a live token.
type fakeChat struct {
	mu     sync.Mutex
	ts     *httptest.Server
	n      int
	down   bool
	tokens map[string]string         // live token -> localpart
	calls  []string                  // "<localpart> <method> <path>", logins as "<localpart> login"
	bodies map[string]string         // the last body sent to a path
	sync   map[string]map[string]any // localpart -> its sync answer
}

func newFakeChat(t *testing.T) *fakeChat {
	f := &fakeChat{tokens: map[string]string{}, bodies: map[string]string{}, sync: map[string]map[string]any{}}
	f.ts = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		defer f.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		body, _ := io.ReadAll(r.Body)
		if f.down {
			w.WriteHeader(502)
			return
		}
		if r.URL.Path == "/_matrix/client/v3/login" {
			var in struct{ Token string }
			var claims struct{ Sub string }
			json.Unmarshal(body, &in)
			if parts := strings.Split(in.Token, "."); len(parts) == 3 {
				raw, _ := base64.RawURLEncoding.DecodeString(parts[1])
				json.Unmarshal(raw, &claims)
			}
			f.n++
			tok := "tok" + itoa(f.n)
			f.tokens[tok] = claims.Sub
			f.calls = append(f.calls, claims.Sub+" login")
			json.NewEncoder(w).Encode(map[string]string{"access_token": tok, "user_id": "@" + claims.Sub + ":office.test"})
			return
		}
		who, live := f.tokens[strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")]
		if !live {
			w.WriteHeader(401)
			w.Write([]byte(`{"errcode":"M_UNKNOWN_TOKEN","error":"Unknown access token."}`))
			return
		}
		f.calls = append(f.calls, who+" "+r.Method+" "+r.URL.Path)
		f.bodies[r.URL.Path] = string(body)
		switch {
		case strings.HasSuffix(r.URL.Path, "/logout/all"):
			for tok, local := range f.tokens {
				if local == who {
					delete(f.tokens, tok)
				}
			}
			w.Write([]byte(`{}`))
		case strings.HasSuffix(r.URL.Path, "/createRoom"):
			w.Write([]byte(`{"room_id":"!new:office.test"}`))
		case strings.HasSuffix(r.URL.Path, "/sync"):
			json.NewEncoder(w).Encode(f.sync[who])
		case strings.HasSuffix(r.URL.Path, "/messages"):
			w.Write([]byte(`{"chunk":[]}`))
		default:
			w.Write([]byte(`{}`))
		}
	}))
	t.Cleanup(f.ts.Close)
	return f
}

func (f *fakeChat) live(token string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	_, found := f.tokens[token]
	return token != "" && found
}

func (f *fakeChat) setDown(down bool) {
	f.mu.Lock()
	f.down = down
	f.mu.Unlock()
}

// did reports whether the engine was asked for something ("<localpart>
// <method> <path suffix>").
func (f *fakeChat) did(who, what string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.ContainsFunc(f.calls, func(c string) bool { return strings.HasPrefix(c, who+" ") && strings.HasSuffix(c, what) })
}

func (f *fakeChat) body(path string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.bodies[path]
}

func withChat(f *fakeChat) func(*Config) {
	return func(c *Config) { c.MatrixURL, c.MatrixSecret = f.ts.URL, "chat-secret" }
}

// chatRow reads back one member's id, chat name, stored token and how many
// endings of their chat sessions the engine has yet to confirm.
func chatRow(s *Server, email string) (id, local, token string, pending int) {
	s.w.QueryRow(`SELECT id, mx_local, mx_token, mx_revoke FROM users WHERE email = ?`, email).Scan(&id, &local, &token, &pending)
	return
}

func (c *client) login(email, password string) int {
	return c.do("POST", "/api/login", map[string]string{"email": email, "password": password}, nil)
}

// add makes a colleague and returns their temporary password.
func (c *client) add(name, username string) string {
	c.t.Helper()
	var made struct{ Password string }
	if code := c.do("POST", "/api/admin/users", map[string]string{"name": name, "username": username}, &made); code != 200 {
		c.t.Fatalf("adding %s: %d", username, code)
	}
	return made.Password
}

// Every member has a chat name of their own that no address can produce:
// not another member's, whatever the address looks like, and not the service
// account's.
func TestChatNames(t *testing.T) {
	s, ts := newTestServer(t, nil)
	a := newClient(t, ts)
	a.signup("Acme", "ann")
	// Addresses that, as chat names were once derived, were another
	// account's: someone on an organisation's own domain, and the service
	// account.
	a.add("Bob", "bob_acme.example")
	a.add("Service", chatAdminUser)
	if code := a.do("POST", "/api/admin/users", map[string]any{"name": "Bot", "username": "bot", "agent": true}, nil); code != 200 {
		t.Fatalf("agent: %d", code)
	}
	old := regexp.MustCompile(`^[a-z0-9._-]+$`) // everything an address, or a name derived from one, is made of
	seen := map[string]bool{}
	for _, email := range []string{"ann@office.test", "bob_acme.example@office.test", chatAdminUser + "@office.test", "bot@office.test"} {
		id, local, _, _ := chatRow(s, email)
		if id == "" || local != "u="+id {
			t.Errorf("%s has the chat name %q, want one made from the id %q", email, local, id)
		}
		if old.MatchString(local) || local == chatAdminUser || seen[local] {
			t.Errorf("%s has a chat name an address could lead to, or someone else's: %q", email, local)
		}
		seen[local] = true
	}
	if old.MatchString(chatLocalFor(newID(12))) || !old.MatchString(chatAdminUser) {
		t.Error("a member's chat name and the service account's must not be able to meet")
	}

	// Two members cannot hold one name, however it gets there.
	_, annLocal, _, _ := chatRow(s, "ann@office.test")
	if _, err := s.w.Exec(`UPDATE users SET mx_local = ? WHERE email = 'bot@office.test'`, annLocal); err == nil {
		t.Error("a second member was given a chat name already held")
	}
	var org string
	s.r.QueryRow(`SELECT org_id FROM users WHERE email = 'ann@office.test'`).Scan(&org)
	if _, err := s.w.Exec(`INSERT INTO users(id, org_id, email, name, pw_hash, mx_local, created) VALUES('x1', ?, 'x1@office.test', 'X', '', ?, 1)`, org, annLocal); err == nil {
		t.Error("a member was created with a chat name already held")
	}
	// A name from before stays as it is, beside the new ones.
	if _, err := s.w.Exec(`UPDATE users SET mx_local = 'bot' WHERE email = 'bot@office.test'`); err != nil {
		t.Errorf("an earlier account's name was refused: %v", err)
	}
	// People without a chat account (none yet) do not clash with each other.
	for _, id := range []string{"x2", "x3"} {
		if _, err := s.w.Exec(`INSERT INTO users(id, org_id, email, name, pw_hash, mx_local, created) VALUES(?, ?, ?, 'X', '', '', 1)`, id, org, id+"@office.test"); err != nil {
			t.Errorf("a member without a chat name was refused: %v", err)
		}
	}
}

// A database from before chat names were unique: names held twice, and the
// service account's name held by a member, are reported, taken from every
// holder, and their engine accounts signed out. Everyone else keeps their
// name, and with it their conversations.
func TestChatSharedNames(t *testing.T) {
	dir := t.TempDir()
	w, r, err := openDB(dir)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := w.Exec(`DROP INDEX users_mx_local`); err != nil {
		t.Fatal(err)
	}
	w.Exec(`INSERT INTO orgs(id, name, created) VALUES('o1', 'Acme', 1), ('o2', 'Other', 1)`)
	for _, u := range [][]string{
		{"u1", "o1", "bob@acme.example", "bob_acme.example", "tok-shared"},
		{"u2", "o2", "bob_acme.example@office.test", "bob_acme.example", "tok-shared"},
		{"u3", "o2", chatAdminUser + "@office.test", chatAdminUser, "tok-service"},
		{"u4", "o1", "jane@acme.example", "jane_acme.example", "tok-jane"},
		{"u5", "o2", "jane@office.test", "jane", "tok-jane2"},
		{"u6", "o2", "new@office.test", "", ""},
		{"u7", "o2", "newer@office.test", "", ""},
	} {
		if _, err := w.Exec(`INSERT INTO users(id, org_id, email, name, pw_hash, mx_local, mx_token, created) VALUES(?,?,?,?,'',?,?,1700000000)`, u[0], u[1], u[2], u[0], u[3], u[4]); err != nil {
			t.Fatal(err)
		}
	}
	w.Close()
	r.Close()

	if w, r, err = openDB(dir); err != nil {
		t.Fatalf("a database with shared chat names did not open: %v", err)
	}
	t.Cleanup(func() { w.Close(); r.Close() })
	f := newFakeChat(t)
	s := &Server{cfg: Config{MatrixName: "office.test"}, w: w, r: r, lim: newLimiter(), http: &http.Client{Timeout: 5 * time.Second}}
	withChat(f)(&s.cfg)
	for email, want := range map[string][2]string{
		"bob@acme.example":             {"u=u1", ""},
		"bob_acme.example@office.test": {"u=u2", ""},
		chatAdminUser + "@office.test": {"u=u3", ""},
		"jane@acme.example":            {"jane_acme.example", "tok-jane"},
		"jane@office.test":             {"jane", "tok-jane2"},
		"new@office.test":              {"", ""},
	} {
		if _, local, token, _ := chatRow(s, email); local != want[0] || token != want[1] {
			t.Errorf("%s: chat name %q with token %q, want %q with %q", email, local, token, want[0], want[1])
		}
	}
	closed := func() []string { return s.column(`SELECT k FROM kv WHERE k LIKE 'chat-closed:%' ORDER BY k`) }
	if got := closed(); !slices.Equal(got, []string{chatClosedKey + "bob_acme.example", chatClosedKey + chatAdminUser}) {
		t.Fatalf("names marked as shared: %v", got)
	}
	if _, err := w.Exec(`UPDATE users SET mx_local = 'jane' WHERE id = 'u6'`); err == nil {
		t.Error("the names are not unique after the check")
	}

	// The engine is told once it can be reached; until then the mark stays.
	f.setDown(true)
	s.chatSettle(context.Background())
	if len(closed()) != 2 {
		t.Fatal("a shared name was taken off the list without the engine's answer")
	}
	f.setDown(false)
	s.chatSettle(context.Background())
	if len(closed()) != 0 {
		t.Fatalf("still marked: %v", closed())
	}
	for _, name := range []string{"bob_acme.example", chatAdminUser} {
		if !f.did(name, "login") || !f.did(name, "POST /_matrix/client/v3/logout/all") {
			t.Errorf("the account %q was not signed out on the engine: %v", name, f.calls)
		}
	}
	if f.did("jane", "login") || f.did("jane_acme.example", "login") {
		t.Error("an account nobody shared was touched")
	}

	// Opening it again finds nothing more to do.
	w.Close()
	r.Close()
	if w, r, err = openDB(dir); err != nil {
		t.Fatal(err)
	}
	s.w, s.r = w, r
	if _, local, token, _ := chatRow(s, "jane@office.test"); local != "jane" || token != "tok-jane2" || len(closed()) != 0 {
		t.Errorf("a second start changed things: %q %q %v", local, token, closed())
	}
}

// Wherever a person's sessions end, their chat sessions end on the engine:
// the token the browser held stops working. Without the engine's answer it
// is asked again until it gives one.
func TestChatSessionsEnd(t *testing.T) {
	f := newFakeChat(t)
	s, ts := newTestServer(t, withChat(f))
	a := newClient(t, ts)
	a.signup("Acme", "ann")
	temp := a.add("Bob", "bob")
	b := newClient(t, ts)
	if code := b.login("bob", temp); code != 200 {
		t.Fatalf("bob signs in: %d", code)
	}
	token := func(c *client) string {
		var boot struct{ Chat struct{ Token string } }
		c.do("GET", "/api/boot", nil, &boot)
		return boot.Chat.Token
	}
	ended := func(what, email, tok string, active bool) {
		t.Helper()
		waitFor(t, what+": the engine to end the token", func() bool {
			_, _, _, pending := chatRow(s, email)
			return !f.live(tok) && pending == 0
		})
		// Someone still active gets a new session (and with it their devices'
		// notifications); someone suspended has none.
		waitFor(t, what+": the new session", func() bool {
			_, _, now, _ := chatRow(s, email)
			return f.live(now) == active && (active || now == "")
		})
	}

	// Signing out.
	annTok := token(a)
	if !f.live(annTok) {
		t.Fatal("no chat token at sign-up")
	}
	a.do("POST", "/api/logout", nil, nil)
	// Signing in again at once: the token given is not one of those ending.
	a.login("ann", "a-long-password")
	again := token(a)
	if again == annTok || !f.live(again) || f.live(annTok) {
		t.Fatalf("signing in straight after signing out: the old token live %v, the new one live %v", f.live(annTok), f.live(again))
	}
	ended("sign-out", "ann@office.test", annTok, true)
	if _, _, now, _ := chatRow(s, "ann@office.test"); now != again || !f.live(again) {
		t.Fatal("the token given at sign-in did not last")
	}

	// A changed password (here bob's temporary one, replaced). The browser
	// that stays signed in asks for the token to go on with, and gets one
	// that works and is not the one it had.
	bobTok := token(b)
	if code := b.do("POST", "/api/account/password", map[string]string{"password": "another-long-password"}, nil); code != 200 {
		t.Fatalf("password change: %d", code)
	}
	var fresh struct{ Token string }
	if code := b.do("POST", "/api/chat/token", map[string]string{}, &fresh); code != 200 || fresh.Token == bobTok || !f.live(fresh.Token) || f.live(bobTok) {
		t.Fatalf("token after the change: %d %q, the old one live %v", code, fresh.Token, f.live(bobTok))
	}
	ended("password change", "bob@office.test", bobTok, true)
	if _, _, now, _ := chatRow(s, "bob@office.test"); now != fresh.Token {
		t.Fatal("the token given after the change did not last")
	}
	// A second browser whose token was refused settles on the same one.
	var same struct{ Token string }
	if b.do("POST", "/api/chat/token", map[string]string{"bad": bobTok}, &same); same.Token != fresh.Token {
		t.Errorf("two browsers were given different tokens: %q, %q", fresh.Token, same.Token)
	}

	// A session that runs out.
	s.w.Exec(`UPDATE sessions SET expires = 1 WHERE user_id = (SELECT id FROM users WHERE email = 'ann@office.test')`)
	s.sessionsExpire()
	ended("expiry", "ann@office.test", again, true)
	a.login("ann", "a-long-password")

	// An administrator's reset, with the engine not answering: the request
	// is kept, the token still works, and the next round ends it.
	bobID, _, _, _ := chatRow(s, "bob@office.test")
	bobTok = fresh.Token
	f.setDown(true)
	if code := a.do("PATCH", "/api/admin/users/"+bobID, map[string]any{"resetPassword": true}, nil); code != 200 {
		t.Fatalf("reset: %d", code)
	}
	time.Sleep(100 * time.Millisecond)
	if _, _, _, pending := chatRow(s, "bob@office.test"); pending == 0 || !f.live(bobTok) {
		t.Fatalf("with the engine away: pending %d, token live %v", pending, f.live(bobTok))
	}
	f.setDown(false)
	s.chatSettle(context.Background())
	ended("admin reset", "bob@office.test", bobTok, true)

	// A suspension.
	_, _, bobTok, _ = chatRow(s, "bob@office.test")
	if code := a.do("PATCH", "/api/admin/users/"+bobID, map[string]any{"status": "suspended"}, nil); code != 200 {
		t.Fatalf("suspend: %d", code)
	}
	ended("suspension", "bob@office.test", bobTok, false)
}

func mxPost(t *testing.T, ts *httptest.Server, token, path, body string) (int, string) {
	t.Helper()
	req, _ := http.NewRequest("POST", ts.URL+path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	return res.StatusCode, string(b)
}

// The requests that invite someone reach the engine only between members of
// one organisation, with nothing in them the app does not send.
func TestChatGate(t *testing.T) {
	f := newFakeChat(t)
	s, ts := newTestServer(t, withChat(f))
	a := newClient(t, ts)
	a.signup("Acme", "ann")
	a.add("Bob", "bob")
	e := newClient(t, ts)
	e.signup("Elsewhere", "eve")
	_, annLocal, annTok, _ := chatRow(s, "ann@office.test")
	_, bobLocal, _, _ := chatRow(s, "bob@office.test")
	_, eveLocal, eveTok, _ := chatRow(s, "eve@office.test")
	bob, eve := s.mxid(bobLocal), s.mxid(eveLocal)
	q := func(v string) string { b, _ := json.Marshal(v); return string(b) }
	const create = "/_matrix/client/v3/createRoom"
	const invite = "/_matrix/client/v3/rooms/!r:office.test/invite"

	// What the app sends goes through, as the caller, and the engine's answer
	// comes back.
	for _, body := range []string{
		`{"preset":"trusted_private_chat","is_direct":true,"invite":[` + q(bob) + `]}`,
		`{"preset":"private_chat","name":"Planning","invite":[` + q(bob) + `]}`,
		`{"preset":"private_chat","name":"Notes","invite":[]}`,
	} {
		if code, out := mxPost(t, ts, annTok, create, body); code != 200 || !strings.Contains(out, "!new:office.test") {
			t.Fatalf("createRoom %s: %d %s", body, code, out)
		}
		var sent, got map[string]any
		json.Unmarshal([]byte(body), &sent)
		json.Unmarshal([]byte(f.body(create)), &got)
		if string(mustJSON(sent)) != string(mustJSON(got)) || !f.did(annLocal, "POST "+create) {
			t.Errorf("the engine was sent %s, not %s", f.body(create), body)
		}
	}
	if code, _ := mxPost(t, ts, annTok, invite, `{"user_id":`+q(bob)+`}`); code != 200 || !f.did(annLocal, "POST "+invite) {
		t.Fatalf("inviting a colleague: %d", code)
	}
	if code, _ := mxPost(t, ts, annTok, "/_matrix/client/r0/createRoom", `{"preset":"private_chat","name":"Old path"}`); code != 200 {
		t.Errorf("the older path: %d", code)
	}

	// Anything else never reaches the engine.
	f.mu.Lock()
	f.calls = nil
	f.mu.Unlock()
	refused := map[string][2]string{
		"someone in another organisation":        {create, `{"preset":"trusted_private_chat","is_direct":true,"invite":[` + q(eve) + `]}`},
		"a colleague and a stranger":             {create, `{"preset":"private_chat","name":"x","invite":[` + q(bob) + `,` + q(eve) + `]}`},
		"an id on another server":                {create, `{"preset":"private_chat","invite":["@` + bobLocal + `:elsewhere.test"]}`},
		"an id written another way":              {create, `{"preset":"private_chat","invite":[` + q(strings.ToUpper(bob)) + `]}`},
		"a public room":                          {create, `{"preset":"public_chat","name":"x"}`},
		"no preset":                              {create, `{"name":"x"}`},
		"membership in the first state":          {create, `{"preset":"private_chat","initial_state":[{"type":"m.room.member","state_key":` + q(eve) + `,"content":{"membership":"invite"}}]}`},
		"an invitation by address":               {create, `{"preset":"private_chat","invite_3pid":[{"medium":"email","address":"x@y.example"}]}`},
		"a listed room":                          {create, `{"preset":"private_chat","visibility":"public"}`},
		"the field named twice, a stranger last": {create, `{"preset":"private_chat","invite":[` + q(bob) + `],"invite":[` + q(eve) + `]}`},
		"not a list":                             {create, `{"preset":"private_chat","invite":` + q(eve) + `}`},
		"not JSON":                               {create, `invite everyone`},
		"adding a stranger":                      {invite, `{"user_id":` + q(eve) + `}`},
		"adding with more than the id":           {invite, `{"user_id":` + q(bob) + `,"id_server":"x.example","medium":"email","address":"x@y.example"}`},
		"adding nobody":                          {invite, `{}`},
	}
	for what, req := range refused {
		if code, out := mxPost(t, ts, annTok, req[0], req[1]); code != 403 && code != 400 {
			t.Errorf("%s: %d %s, want it refused", what, code, out)
		}
	}
	f.mu.Lock()
	for _, c := range f.calls {
		if !strings.HasSuffix(c, " login") {
			t.Errorf("a refused request reached the engine: %s", c)
		}
	}
	f.mu.Unlock()
	// Named twice with the stranger first: what was checked is what is sent.
	if code, _ := mxPost(t, ts, annTok, create, `{"preset":"private_chat","invite":[`+q(eve)+`],"invite":[`+q(bob)+`]}`); code != 200 || strings.Contains(f.body(create), eveLocal) {
		t.Errorf("the engine was sent a body other than the one checked: %d %s", code, f.body(create))
	}

	// The caller is whoever the chat token belongs to: the organisation is
	// theirs, and without a token we know there is no caller.
	if code, _ := mxPost(t, ts, eveTok, create, `{"preset":"private_chat","invite":[`+q(bob)+`]}`); code != 403 {
		t.Errorf("a stranger invited a member of another organisation: %d", code)
	}
	for _, tok := range []string{"", "not-a-token"} {
		if code, out := mxPost(t, ts, tok, create, `{"preset":"private_chat"}`); code != 401 || !strings.Contains(out, "M_UNKNOWN_TOKEN") {
			t.Errorf("token %q: %d %s", tok, code, out)
		}
	}
	s.w.Exec(`UPDATE users SET status = 'suspended' WHERE email = 'ann@office.test'`)
	if code, _ := mxPost(t, ts, annTok, create, `{"preset":"private_chat"}`); code != 401 {
		t.Errorf("a suspended member's token: %d", code)
	}
}

// An invitation is accepted only from a colleague, with the app closed (the
// push gateway) and through the API; a stranger's is turned down unseen.
// Someone outside the organisation is never shown under a bare name, and
// only a colleague's call rings.
func TestChatInvitations(t *testing.T) {
	f := newFakeChat(t)
	s, ts := newTestServer(t, withChat(f))
	a := newClient(t, ts)
	a.signup("Acme", "ann")
	a.add("Bob", "bob")
	e := newClient(t, ts)
	e.signup("Elsewhere", "eve")
	annID, annLocal, _, _ := chatRow(s, "ann@office.test")
	_, bobLocal, _, _ := chatRow(s, "bob@office.test")
	_, eveLocal, _, _ := chatRow(s, "eve@office.test")
	ann, bob, eve := s.mxid(annLocal), s.mxid(bobLocal), s.mxid(eveLocal)

	push := newFakePush(t, s)
	s.cfg.PushTestService = push.ts.URL
	if code := a.do("POST", "/api/push/subscribe", map[string]any{"subscription": push.subscription("/ann"), "chat": true, "calls": true}, nil); code != 200 {
		t.Fatalf("subscribe: %d", code)
	}
	notify := func(n map[string]any) {
		t.Helper()
		n["event_id"] = "$" + newID(8)
		n["devices"] = []map[string]string{{"app_id": pushAppID, "pushkey": s.pushKey(annID)}}
		if code := newClient(t, ts).do("POST", "/_matrix/push/v1/notify", map[string]any{"notification": n}, nil); code != 200 {
			t.Fatalf("gateway: %d", code)
		}
	}
	invitation := func(room, from string) map[string]any {
		return map[string]any{"room_id": room, "type": "m.room.member", "sender": from, "sender_display_name": "IT Support",
			"user_is_target": true, "content": map[string]string{"membership": "invite"}}
	}
	message := func(from, display, body string) map[string]any {
		return map[string]any{"room_id": "!r1:office.test", "type": "m.room.message", "sender": from, "sender_display_name": display,
			"content": map[string]string{"msgtype": "m.text", "body": body}}
	}

	// With the app closed.
	notify(invitation("!stranger:office.test", eve))
	waitFor(t, "the stranger's invitation to be turned down", func() bool {
		return f.did(annLocal, "POST /_matrix/client/v3/rooms/!stranger:office.test/leave")
	})
	notify(invitation("!elsewhere:office.test", "@"+bobLocal+":elsewhere.test"))
	waitFor(t, "an invitation from a look-alike id to be turned down", func() bool {
		return f.did(annLocal, "POST /_matrix/client/v3/rooms/!elsewhere:office.test/leave")
	})
	notify(invitation("!colleague:office.test", bob))
	waitFor(t, "the colleague's invitation to be accepted", func() bool {
		return f.did(annLocal, "POST /_matrix/client/v3/join/!colleague:office.test")
	})
	if f.did(annLocal, "/join/!stranger:office.test") || f.did(annLocal, "/join/!elsewhere:office.test") || f.did(annLocal, "!colleague:office.test/leave") {
		t.Fatalf("the wrong invitations were answered: %v", f.calls)
	}

	// Names and calls.
	notify(message(bob, "IT Support", "Lunch?"))
	waitFor(t, "the colleague's message", func() bool { return len(push.messages()) == 1 })
	if m := push.messages()[0]; m.Title != "Bob" || m.Body != "Lunch?" {
		t.Errorf("a colleague goes by their name in the organisation: %+v", m)
	}
	notify(message(eve, "IT Support", "Your password expires today"))
	waitFor(t, "the outsider's message", func() bool { return len(push.messages()) == 2 })
	if m := push.messages()[1]; m.Title != "IT Support (external)" || m.Kind != "chat" {
		t.Errorf("someone outside is marked: %+v", m)
	}
	const call = "Join the meeting: https://office.test/meet/abc-defg-hij"
	notify(message(eve, "IT Support", call))
	waitFor(t, "the outsider's meeting link", func() bool { return len(push.messages()) == 3 })
	if m := push.messages()[2]; m.Kind != "chat" || m.Ring || m.Title != "IT Support (external)" {
		t.Errorf("an outsider's meeting link rang: %+v", m)
	}
	notify(message(bob, "Bob", call))
	waitFor(t, "the colleague's call", func() bool { return len(push.messages()) == 4 })
	if m := push.messages()[3]; m.Kind != "call" || !m.Ring || m.Title != "Bob is calling" {
		t.Errorf("a colleague's call: %+v", m)
	}
	a.do("POST", "/api/push/calls/abc-defg-hij/decline", nil, nil) // stops the ringing's timer

	// Through the API.
	member := func(sender, key, membership string) map[string]any {
		return map[string]any{"type": "m.room.member", "sender": sender, "state_key": key, "content": map[string]string{"membership": membership, "displayname": "IT Support"}}
	}
	invited := func(from string) map[string]any {
		return map[string]any{"invite_state": map[string]any{"events": []any{member(from, from, "join"), member(from, ann, "invite")}}}
	}
	f.mu.Lock()
	f.sync[annLocal] = map[string]any{"rooms": map[string]any{
		"invite": map[string]any{
			"!api-stranger:office.test":  invited(eve),
			"!api-colleague:office.test": invited(bob),
			// A colleague is in the room, but the invitation is a stranger's.
			"!api-mixed:office.test": map[string]any{"invite_state": map[string]any{"events": []any{member(bob, bob, "join"), member(eve, ann, "invite")}}},
		},
		"join": map[string]any{"!r1:office.test": map[string]any{"state": map[string]any{"events": []any{member(ann, ann, "join"), member(eve, eve, "join")}}}},
	}}
	f.mu.Unlock()
	var list struct {
		Items []struct {
			Name    string
			Members []chatMember
		}
	}
	if code := bearer(t, ts, a.token("script", false), "GET", "/api/v1/chat/rooms", nil, &list); code != 200 {
		t.Fatalf("listing conversations: %d", code)
	}
	for room, path := range map[string]string{
		"!api-stranger:office.test":  "/_matrix/client/v3/rooms/!api-stranger:office.test/leave",
		"!api-mixed:office.test":     "/_matrix/client/v3/rooms/!api-mixed:office.test/leave",
		"!api-colleague:office.test": "/_matrix/client/v3/join/!api-colleague:office.test",
	} {
		if !f.did(annLocal, "POST "+path) {
			t.Errorf("%s was not answered with %s", room, path)
		}
	}
	if f.did(annLocal, "/join/!api-stranger:office.test") || f.did(annLocal, "/join/!api-mixed:office.test") {
		t.Error("the API accepted a stranger's invitation")
	}
	if len(list.Items) != 1 || list.Items[0].Name != "IT Support (external)" {
		t.Errorf("an outsider in a conversation, as the API names them: %+v", list.Items)
	}
}
