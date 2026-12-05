package main

import (
	"strings"
	"testing"
)

// Domains are refused with a reason, a pasted address is cut to its host,
// and the web address is A/AAAA records, never a CNAME beside MX and TXT.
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
