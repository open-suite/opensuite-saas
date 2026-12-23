package main

import "testing"

func signupMode(t *testing.T, c *client) string {
	t.Helper()
	var boot struct{ Signup string }
	c.do("GET", "/api/boot", nil, &boot)
	return boot.Signup
}

var newOrg = map[string]string{"org": "Alpha", "name": "Alice", "username": "alice", "password": "a-long-password"}

func orgWith(m map[string]string, k, v string) map[string]string {
	out := map[string]string{k: v}
	for mk, mv := range m {
		if mk != k {
			out[mk] = mv
		}
	}
	return out
}

// Sign-up is closed unless the installation says open or code: no setting at
// all, and a mode nobody knows, are both closed.
func TestSignupClosedUnlessSaid(t *testing.T) {
	for _, mode := range []string{"closed", "", "opne"} {
		s, ts := newTestServer(t, func(c *Config) { c.Signup = mode })
		s.claimed.Store(true) // an installation that already has its owner
		if code := newClient(t, ts).do("POST", "/api/signup", newOrg, nil); code != 403 {
			t.Errorf("OS_SIGNUP=%q: sign-up answered %d, want 403", mode, code)
		}
	}
	_, ts := newTestServer(t, func(c *Config) { c.Signup, c.SignupCode = "code", "" })
	if code := newClient(t, ts).do("POST", "/api/signup", newOrg, nil); code != 403 {
		t.Errorf("code mode without a code set: %d, want 403", code)
	}
	_, ts = newTestServer(t, func(c *Config) { c.Signup, c.SignupCode = "code", "letmein" })
	if code := newClient(t, ts).do("POST", "/api/signup", orgWith(newOrg, "code", "wrong"), nil); code != 403 {
		t.Errorf("code mode with the wrong code: %d, want 403", code)
	}
	if code := newClient(t, ts).do("POST", "/api/signup", orgWith(newOrg, "code", " letmein\n"), nil); code != 200 {
		t.Errorf("code mode with the code: %d, want 200", code)
	}
}

// A closed installation with nobody in it takes one sign-up, with the setup
// code only the server's operator can read; that is its first owner.
func TestFirstOwnerSetupCode(t *testing.T) {
	s, ts := newTestServer(t, func(c *Config) { c.Signup = "closed" })
	visitor := newClient(t, ts)
	if got := signupMode(t, visitor); got != "code" {
		t.Fatalf("an empty closed installation offers sign-up as %q, want code", got)
	}
	mode, setup := s.signupRule()
	if mode != "code" || len(setup) != 20 {
		t.Fatalf("setup rule = %q %q", mode, setup)
	}
	for name, code := range map[string]string{"no code": "", "a guess": "00000000000000000000", "the sign-up code setting": s.cfg.SignupCode} {
		if got := visitor.do("POST", "/api/signup", orgWith(newOrg, "code", code), nil); got != 403 {
			t.Errorf("first sign-up with %s: %d, want 403", name, got)
		}
	}
	owner := newClient(t, ts)
	var boot struct {
		User struct{ Role string } `json:"user"`
	}
	if got := owner.do("POST", "/api/signup", orgWith(newOrg, "code", setup), &boot); got != 200 || boot.User.Role != "owner" {
		t.Fatalf("first sign-up with the setup code: %d, role %q", got, boot.User.Role)
	}
	// Spent: the installation is closed like any other from here on.
	if got := signupMode(t, visitor); got != "closed" {
		t.Errorf("after the first organisation sign-up is %q, want closed", got)
	}
	second := orgWith(orgWith(newOrg, "code", setup), "username", "bob")
	if got := visitor.do("POST", "/api/signup", second, nil); got != 403 {
		t.Errorf("a second sign-up with the setup code: %d, want 403", got)
	}
	if mode, code := s.signupRule(); mode != "closed" || code != "" {
		t.Errorf("rule after the first organisation = %q %q", mode, code)
	}

	// An installation that is open or takes its own code has no setup code.
	open, _ := newTestServer(t, nil)
	if mode, code := open.signupRule(); mode != "open" || code != "" {
		t.Errorf("open installation: %q %q", mode, code)
	}
}
