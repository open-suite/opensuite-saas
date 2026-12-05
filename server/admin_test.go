package main

import (
	"strings"
	"testing"
)

// A bare name signs in when exactly one person here has it, whatever their
// organisation's domain; when several do, the answer says to type it all.
func TestLoginBareName(t *testing.T) {
	_, ts := newTestServer(t, func(c *Config) { c.OrgDomainSuffix = "orgs.test" })
	signup := func(org, user string) {
		if code := newClient(t, ts).do("POST", "/api/signup", map[string]string{"org": org, "name": "Owner", "username": user, "password": "a-long-password"}, nil); code != 200 {
			t.Fatalf("signup %s: %d", org, code)
		}
	}
	signup("Lotus Kitchen", "owner")
	login := func(email string) (int, string) {
		var out struct{ Error string }
		code := newClient(t, ts).do("POST", "/api/login", map[string]string{"email": email, "password": "a-long-password"}, &out)
		return code, out.Error
	}
	if code, msg := login("Owner "); code != 200 {
		t.Errorf("bare name of the only owner: %d %s", code, msg)
	}
	// "own" is a prefix of "owner" but not a name anyone has.
	if code, _ := login("own"); code != 401 {
		t.Errorf("a name nobody has: %d, want 401", code)
	}
	signup("Second Org", "owner")
	if code, msg := login("owner"); code != 400 || !strings.Contains(msg, "whole email address") {
		t.Errorf("a name two people have: %d %q", code, msg)
	}
	if code, _ := login("owner@second-org.orgs.test"); code != 200 {
		t.Errorf("the whole address: %d", code)
	}
}

// A new password must differ from the one in use, temporary or not.
func TestNewPasswordDiffers(t *testing.T) {
	_, ts := newTestServer(t, nil)
	a := newClient(t, ts)
	a.signup("Alpha", "alice")
	var made struct{ Password string }
	a.do("POST", "/api/admin/users", map[string]string{"name": "Kim", "username": "kim"}, &made)
	kim := newClient(t, ts)
	if code := kim.do("POST", "/api/login", map[string]string{"email": "kim@office.test", "password": made.Password}, nil); code != 200 {
		t.Fatalf("login: %d", code)
	}
	var out struct{ Error string }
	if code := kim.do("POST", "/api/account/password", map[string]string{"password": made.Password}, &out); code != 400 || !strings.Contains(out.Error, "temporary") {
		t.Errorf("keeping the temporary password: %d %q", code, out.Error)
	}
	if code := kim.do("POST", "/api/account/password", map[string]string{"password": "kims-own-password"}, nil); code != 200 {
		t.Errorf("a new password: %d", code)
	}
	if code := kim.do("POST", "/api/account/password", map[string]string{"current": "kims-own-password", "password": "kims-own-password"}, nil); code != 400 {
		t.Errorf("the same password again: %d", code)
	}
}

func TestDomainAdd(t *testing.T) {
	_, ts := newTestServer(t, func(c *Config) { c.OrgDomainSuffix = "orgs.test"; c.PublicIPs = []string{"192.0.2.7", "2001:db8::7"} })
	a := newClient(t, ts)
	if code := a.do("POST", "/api/signup", map[string]string{"org": "Lotus", "name": "Olivia", "username": "owner", "password": "a-long-password"}, nil); code != 200 {
		t.Fatal("signup")
	}
	add := func(d string) (int, string, []Domain) {
		var out struct {
			Error   string
			Domains []Domain
		}
		code := a.do("POST", "/api/admin/domains", map[string]string{"domain": d}, &out)
		return code, out.Error, out.Domains
	}
	for typed, want := range map[string]string{
		"lotus.orgs.test": "already your organisation's address",
		"other.orgs.test": "belongs to Open Suite",
		"gmail.com":       "public mail service",
		"not a domain":    "Enter a domain you own",
	} {
		if code, msg, _ := add(typed); code != 400 || !strings.Contains(msg, want) {
			t.Errorf("adding %q: %d %q, want %q", typed, code, msg, want)
		}
	}
	code, msg, domains := add(" https://Lotus.example/contact?x=1 ")
	if code != 200 {
		t.Fatalf("a pasted address: %d %s", code, msg)
	}
	d := domains[len(domains)-1]
	if d.Domain != "lotus.example" {
		t.Errorf("domain %q", d.Domain)
	}
	// The domain carries MX and TXT records, so the web address is A/AAAA,
	// never a CNAME.
	var a4, a6 bool
	for _, r := range d.Records {
		if r.Type == "CNAME" {
			t.Errorf("CNAME record %+v", r)
		}
		a4 = a4 || r.Type == "A" && r.Name == "lotus.example" && r.Value == "192.0.2.7"
		a6 = a6 || r.Type == "AAAA" && r.Name == "lotus.example" && r.Value == "2001:db8::7"
	}
	if !a4 || !a6 {
		t.Errorf("address records missing: %+v", d.Records)
	}
	if code, msg, _ := add("LOTUS.EXAMPLE."); code != 409 || msg != "You've already added lotus.example." {
		t.Errorf("adding it again: %d %q", code, msg)
	}
}
