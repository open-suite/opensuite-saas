package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

const demoTestSetting = "org1,ada:ada-demo-password,grace.hopper:grace-demo-password"

// The server refuses to start when the public demo login could be an
// operator, or names a login the demo does not have.
func TestDemoSettings(t *testing.T) {
	cfg := func(demo, public string, operators ...string) Config {
		return Config{MailDomain: "demo.test", Demo: demo, DemoPublic: public, Operators: operators}
	}
	c, err := demoSettings(cfg(demoTestSetting, "ada", "ops@demo.test"))
	if err != nil || c.public != "ada" || c.publicEmail != "ada@demo.test" {
		t.Fatalf("demoSettings = %+v, %v", c, err)
	}
	if c, err := demoSettings(cfg(demoTestSetting, "ADA@demo.test")); err != nil || c.public != "ada" {
		t.Errorf("a whole address: %+v, %v", c, err)
	}
	if c, err := demoSettings(cfg(demoTestSetting, "", "ada@demo.test")); err != nil || c.public != "" {
		t.Errorf("no public login, ada an operator: %+v, %v", c, err)
	}
	if c, err := demoSettings(cfg("", "")); err != nil || c != nil {
		t.Errorf("no demo: %+v, %v", c, err)
	}
	for name, bad := range map[string]Config{
		"public login is an operator":         cfg(demoTestSetting, "ada", "ops@demo.test", "ada@demo.test"),
		"public login is an operator, bare":   cfg(demoTestSetting, "ada", "ada"),
		"public login not in OS_DEMO":         cfg(demoTestSetting, "charles"),
		"public login without a demo":         cfg("", "ada"),
		"public login on another mail domain": cfg(demoTestSetting, "ada@elsewhere.test"),
	} {
		if _, err := demoSettings(bad); err == nil {
			t.Errorf("%s: accepted", name)
		} else if name == "public login is an operator" && !strings.Contains(err.Error(), "OS_OPERATORS") {
			t.Errorf("%s: unclear error %q", name, err)
		}
	}
}

// demoTest makes a demo organisation whose owner, ada, is the public login,
// with a colleague, grace, and signs them both in.
func demoTest(t *testing.T) (s *Server, ts *httptest.Server, ada, grace *client, adaID, graceID string) {
	s, ts = newTestServer(t, nil)
	ada, grace = newClient(t, ts), newClient(t, ts)
	ada.signup("Analytical Engines", "ada")
	var made struct{ ID, Password string }
	if code := ada.do("POST", "/api/admin/users", map[string]string{"name": "Grace Hopper", "username": "grace.hopper"}, &made); code != 200 {
		t.Fatalf("add grace: %d", code)
	}
	if code := grace.do("POST", "/api/login", map[string]string{"email": "grace.hopper", "password": made.Password}, nil); code != 200 {
		t.Fatalf("grace signs in: %d", code)
	}
	graceID = made.ID
	var org string
	s.r.QueryRow(`SELECT id, org_id FROM users WHERE email = 'ada@office.test'`).Scan(&adaID, &org)
	s.w.Exec(`UPDATE orgs SET plan = 'team' WHERE id = ?`, org)
	s.w.Exec(`UPDATE users SET pw_hash = ? WHERE id = ?`, hashPassword("ada-demo-password"), adaID)
	var err error
	if s.demo, err = demoSettings(Config{MailDomain: "office.test", Demo: strings.Replace(demoTestSetting, "org1", org, 1), DemoPublic: "ada"}); err != nil {
		t.Fatal(err)
	}
	return
}

// The sign-in page carries the public login and its password, and nothing
// else of the demo's; with them, one request signs in.
func TestDemoPublicSignIn(t *testing.T) {
	s, ts, _, _, _, _ := demoTest(t)
	os.WriteFile(filepath.Join(s.cfg.WebDir, "index.html"), []byte("<!doctype html><!--BOOT-->"), 0o644)
	visitor := newClient(t, ts)
	res, err := visitor.http.Get(ts.URL + "/")
	if err != nil {
		t.Fatal(err)
	}
	page, _ := io.ReadAll(res.Body)
	res.Body.Close()
	if !strings.Contains(string(page), "ada-demo-password") {
		t.Error("the sign-in page's inlined boot object has no demo login")
	}
	var boot struct {
		Demo struct{ Login, Password string }
	}
	raw := map[string]any{}
	visitor.do("GET", "/api/boot", nil, &raw)
	b, _ := json.Marshal(raw)
	json.Unmarshal(b, &boot)
	if boot.Demo.Login != "ada@office.test" || boot.Demo.Password != "ada-demo-password" {
		t.Fatalf("boot demo = %+v", boot.Demo)
	}
	for _, where := range []string{string(b), string(page)} {
		if strings.Contains(where, "grace-demo-password") {
			t.Error("another demo password reached the browser")
		}
	}
	var signed struct {
		User struct {
			Email string
			Demo  bool
		}
	}
	if code := visitor.do("POST", "/api/login", map[string]string{"email": boot.Demo.Login, "password": boot.Demo.Password}, &signed); code != 200 || !signed.User.Demo {
		t.Errorf("try the demo: %d %+v", code, signed.User)
	}
	// Visitors behind one network address all sign in as the demo; other
	// addresses keep their limit of 10 attempts.
	for i := 0; i < 20; i++ {
		if code := visitor.do("POST", "/api/login", map[string]string{"email": boot.Demo.Login, "password": boot.Demo.Password}, nil); code != 200 {
			t.Fatalf("demo sign-in %d from one address: %d", i+2, code)
		}
	}
	last := 0
	for i := 0; i < 11; i++ {
		last = visitor.do("POST", "/api/login", map[string]string{"email": "grace.hopper", "password": "wrong-password"}, nil)
	}
	if last != 429 {
		t.Errorf("11th attempt on another address: %d, want 429", last)
	}
}

// Everything visitors share stays theirs to share: the public login cannot
// change its password, name or address, make tokens or connect apps, and
// nobody can suspend, remove, demote or reset it. Other people are not
// limited.
func TestDemoPublicLimits(t *testing.T) {
	s, _, ada, grace, adaID, graceID := demoTest(t)
	refused := func(what string, c *client, method, path string, body any) {
		t.Helper()
		var out struct{ Error string }
		if code := c.do(method, path, body, &out); code != 403 {
			t.Errorf("%s: %d, want 403", what, code)
		} else if !strings.Contains(out.Error, "public demo") {
			t.Errorf("%s: unfriendly refusal %q", what, out.Error)
		}
	}
	refused("own password", ada, "POST", "/api/account/password", map[string]string{"current": "ada-demo-password", "password": "mine-now-forever"})
	refused("own name", ada, "POST", "/api/account/profile", map[string]string{"name": "Mallory"})
	refused("own name as admin", ada, "PATCH", "/api/admin/users/"+adaID, map[string]string{"name": "Mallory"})
	refused("API token", ada, "POST", "/api/v1/tokens", map[string]any{"name": "mine"})
	refused("connected app", ada, "POST", "/api/oauth/approve", map[string]any{"query": ""})
	var agent struct{ ID string }
	if code := ada.do("POST", "/api/admin/users", map[string]any{"name": "Bot", "username": "bot", "agent": true}, &agent); code != 200 {
		t.Fatalf("add agent: %d", code)
	}
	refused("agent's token", ada, "POST", "/api/v1/admin/people/"+agent.ID+"/tokens", map[string]any{"name": "bot"})

	// A colleague made owner still cannot take the shared login away.
	if code := ada.do("PATCH", "/api/admin/users/"+graceID, map[string]string{"role": "owner"}, nil); code != 200 {
		t.Fatalf("make grace owner: %d", code)
	}
	refused("suspend", grace, "PATCH", "/api/admin/users/"+adaID, map[string]string{"status": "suspended"})
	refused("demote", grace, "PATCH", "/api/admin/users/"+adaID, map[string]string{"role": "member"})
	refused("reset password", grace, "PATCH", "/api/admin/users/"+adaID, map[string]bool{"resetPassword": true})
	refused("rename", grace, "PATCH", "/api/admin/users/"+adaID, map[string]string{"name": "Mallory"})
	refused("remove", grace, "DELETE", "/api/admin/users/"+adaID, nil)
	refused("own role", ada, "PATCH", "/api/admin/users/"+adaID, map[string]string{"role": "member"})
	// No request changes the address it signs in with.
	ada.do("PATCH", "/api/admin/users/"+adaID, map[string]string{"email": "mallory@office.test"}, nil)
	u := s.userByID(adaID)
	if u.Email != "ada@office.test" || u.Name != "Ada" || u.Role != "owner" || u.Status != "active" || u.MustChange {
		t.Errorf("the demo login changed: %+v", u)
	}
	var n int
	s.r.QueryRow(`SELECT count(*) FROM api_tokens`).Scan(&n)
	if n > 0 {
		t.Errorf("%d tokens were made", n)
	}
	if !checkPassword(func() string {
		var h string
		s.r.QueryRow(`SELECT pw_hash FROM users WHERE id = ?`, adaID).Scan(&h)
		return h
	}(), "ada-demo-password") {
		t.Error("the demo password changed")
	}

	// Profile renames for other members still work, but persistent credentials
	// (API tokens) stay disabled for the whole public demo organisation so a
	// visitor cannot bypass the public login restriction via another account.
	if code := grace.do("POST", "/api/account/profile", map[string]string{"name": "Grace B. Hopper"}, nil); code != 200 {
		t.Errorf("grace renames herself: %d", code)
	}
	if code := grace.do("POST", "/api/v1/tokens", map[string]any{"name": "grace"}, nil); code != 403 {
		t.Errorf("grace makes a token in public demo org: %d, want 403", code)
	}
	if code := ada.do("PATCH", "/api/admin/users/"+agent.ID, map[string]string{"name": "Robot"}, nil); code != 200 {
		t.Errorf("ada renames the agent: %d", code)
	}
	s.demo.public = ""
	if code := ada.do("POST", "/api/account/profile", map[string]string{"name": "Ada L."}, nil); code != 200 {
		t.Errorf("without a public login: %d", code)
	}
	if code := grace.do("POST", "/api/v1/tokens", map[string]any{"name": "grace"}, nil); code != 200 {
		t.Errorf("grace makes a token without public login: %d", code)
	}
}

// The demo organisation mails only addresses hosted here, although its plan
// allows more; without a public login its plan applies as before.
func TestDemoPublicMailStaysInside(t *testing.T) {
	var forwarded atomic.Int32
	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		forwarded.Add(1)
		w.Header().Set("Content-Type", "application/json")
		w.Write([]byte(`{"methodResponses":[]}`))
	}))
	defer engine.Close()
	s, _, ada, _, _, _ := demoTest(t)
	s.cfg.MailURL = engine.URL
	s.w.Exec(`UPDATE users SET mail_ready = 1, mail_id = id`)
	send := func(to string) []any {
		return []any{
			[]any{"Email/set", map[string]any{"create": map[string]any{"m": map[string]any{
				"from": []map[string]string{{"email": "ada@office.test"}}, "to": []map[string]string{{"email": to}}}}}, "0"},
			[]any{"EmailSubmission/set", map[string]any{"create": map[string]any{"s": map[string]any{"identityId": "i", "emailId": "#m"}}}, "1"},
		}
	}
	var out struct{ Error string }
	if code := ada.do("POST", "/api/mail/jmap", map[string]any{"methodCalls": send("someone@gmail.com")}, &out); code != 403 || !strings.Contains(out.Error, "public demo") {
		t.Errorf("outside: %d %q, want 403", code, out.Error)
	}
	if forwarded.Load() != 0 {
		t.Error("the refused message reached the mail engine")
	}
	if code := ada.do("POST", "/api/mail/jmap", map[string]any{"methodCalls": send("grace.hopper@office.test")}, nil); code != 200 {
		t.Errorf("colleague: %d", code)
	}
	var boot struct {
		Org struct {
			Demo   bool
			Limits Plan
		}
	}
	ada.do("GET", "/api/boot", nil, &boot)
	if !boot.Org.Demo || boot.Org.Limits.MailOutside || boot.Org.Limits.MaxUsers != 250 {
		t.Errorf("boot org = %+v: other limits of the plan must stay", boot.Org)
	}
	s.demo.public = ""
	if code := ada.do("POST", "/api/mail/jmap", map[string]any{"methodCalls": send("someone@gmail.com")}, nil); code != 200 {
		t.Errorf("without a public login, team plan: %d", code)
	}
}
