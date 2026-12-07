package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

func TestSenderName(t *testing.T) {
	for _, c := range [][3]string{
		{"Acme", "Sales", "Acme Sales"},
		{"Acme", "Acme Sales", "Acme Sales"},
		{"Acme", "acme sales", "acme sales"},
		{"", "Sales", "Sales"},
		{" Acme ", " HR ", "Acme HR"},
	} {
		if got := senderName(c[0], c[1]); got != c[2] {
			t.Errorf("senderName(%q, %q) = %q, want %q", c[0], c[1], got, c[2])
		}
	}
}

// A new address gets an account on the relay and its own route; an address
// already in OS_MAIL_RELAY, one the relay already has and one on a domain the
// relay does not serve get nothing.
func TestRelayEnsure(t *testing.T) {
	var mu sync.Mutex
	var made []string
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-API-Key") != "key" || r.Header.Get("X-Username") != "panel" || r.Header.Get("X-Server") != "mx.example" {
			w.WriteHeader(401)
			return
		}
		var in struct{ Username, Password string }
		json.NewDecoder(r.Body).Decode(&in)
		switch {
		case strings.HasPrefix(r.URL.Path, "/domains/other.test/"):
			w.WriteHeader(404)
		case in.Username == "old":
			w.WriteHeader(409)
		case len(in.Password) < 20:
			w.WriteHeader(400)
		default:
			mu.Lock()
			made = append(made, in.Username)
			mu.Unlock()
			w.WriteHeader(201)
		}
	}))
	defer api.Close()
	defer func(old string) { mxrouteAPI = old }(mxrouteAPI)
	mxrouteAPI = api.URL

	var routes []string
	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		var in struct{ MethodCalls [][]json.RawMessage }
		json.Unmarshal(body, &in)
		var out [][]any
		for _, c := range in.MethodCalls {
			var name string
			json.Unmarshal(c[0], &name)
			if name == "x:MtaOutboundStrategy/set" {
				routes = append(routes, string(c[1]))
			}
			out = append(out, []any{name, map[string]any{"list": []any{}}, "0"})
		}
		json.NewEncoder(w).Encode(map[string]any{"methodResponses": out})
	}))
	defer engine.Close()

	s, _ := newTestServer(t, nil)
	s.cfg.MailURL = engine.URL
	t.Setenv("OS_MAIL_RELAY", "mx.example:587:website@a.test:pw\nmx.example:587:al@a.test:pw2")
	t.Setenv("OS_MAIL_RELAY_ACCOUNTS", "mxroute:panel:key")

	s.relayEnsure("HR@a.test", "al@a.test", "old@a.test", "x@other.test")
	if len(made) != 1 || made[0] != "hr" {
		t.Fatalf("made %v", made)
	}
	logins := s.relayLogins([]relayLogin{{"mx.example", 587, "website@a.test", "pw"}})
	if len(logins) != 2 || logins[1].User != "hr@a.test" || logins[1].Host != "mx.example" || len(logins[1].Password) < 20 {
		t.Fatalf("logins %+v", logins)
	}
	if len(routes) != 1 || !strings.Contains(routes[0], "sender == 'hr@a.test'") || !strings.Contains(routes[0], "sender == 'al@a.test'") {
		t.Fatalf("routes %v", routes)
	}

	// Asked again, nothing more is made or applied.
	s.relayEnsure("hr@a.test")
	if len(made) != 1 || len(routes) != 1 {
		t.Fatalf("again: made %v, routes %d", made, len(routes))
	}
}

func TestParseRelayAccounts(t *testing.T) {
	if c, err := parseRelayAccounts(""); c != nil || err != nil {
		t.Fatalf("empty: %v %v", c, err)
	}
	if c, err := parseRelayAccounts("mxroute:u:k:with:colons"); err != nil || c.User != "u" || c.Key != "k:with:colons" {
		t.Fatalf("mxroute: %+v %v", c, err)
	}
	for _, bad := range []string{"gmail:u:k", "mxroute:u", "mxroute::k"} {
		if _, err := parseRelayAccounts(bad); err == nil {
			t.Errorf("%q accepted", bad)
		}
	}
}
