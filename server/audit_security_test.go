package main

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
)

// TestJMAPPolicyHardening verifies that JMAP proxy policy checks cannot be
// bypassed via Core/echo, #-prefixed result references, case-insensitive
// duplicate JSON keys, or header:* properties (#89).
func TestJMAPPolicyHardening(t *testing.T) {
	var forwarded atomic.Int32
	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		forwarded.Add(1)
		w.Header().Set("Content-Type", "application/json")
		w.Write([]byte(`{"methodResponses":[]}`))
	}))
	defer engine.Close()
	s, ts := newTestServer(t, nil)
	a := newClient(t, ts)
	a.signup("Alpha", "alice")
	s.cfg.MailURL = engine.URL
	s.w.Exec(`UPDATE users SET mail_ready = 1, mail_id = id`)

	postRaw := func(body string) int {
		req, _ := http.NewRequest("POST", ts.URL+"/api/mail/jmap", bytes.NewBufferString(body))
		req.Header.Set("Content-Type", "application/json")
		res, err := a.http.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		return res.StatusCode
	}

	cases := []struct {
		name string
		body string
		want int
	}{
		{
			"Core/echo refused",
			`{"methodCalls":[["Core/echo",{"hello":"world"},"0"]]}`,
			403,
		},
		{
			"#create result reference refused",
			`{"methodCalls":[["Email/set",{"#create":{"resultOf":"0","name":"Email/get","path":"/list"}},"1"]]}`,
			403,
		},
		{
			"#fromAccountId result reference refused",
			`{"methodCalls":[["Email/copy",{"#fromAccountId":{"resultOf":"0","name":"Mailbox/get","path":"/accountId"}},"1"]]}`,
			403,
		},
		{
			"mail search: #emailIds on SearchSnippet/get allowed",
			`{"methodCalls":[["Email/query",{"filter":{"text":"a*"}},"q"],["SearchSnippet/get",{"filter":{"text":"a*"},"#emailIds":{"resultOf":"q","name":"Email/query","path":"/ids"}},"s"]]}`,
			200,
		},
		{
			"#emailIds on any other method refused",
			`{"methodCalls":[["Email/get",{"#emailIds":{"resultOf":"q","name":"Email/query","path":"/ids"}},"1"]]}`,
			403,
		},
		{
			"#ids on Email/get allowed",
			`{"methodCalls":[["Email/get",{"#ids":{"resultOf":"q","name":"Email/query","path":"/ids"}},"1"]]}`,
			200,
		},
		{
			"case-insensitive duplicate from/FROM refused",
			`{"methodCalls":[["Email/set",{"create":{"m":{"from":[{"email":"bob@office.test"}],"FROM":[{"email":"alice@office.test"}],"to":[{"email":"bob@office.test"}]}}},"0"],["EmailSubmission/set",{"create":{"s":{"identityId":"i","emailId":"#m"}}},"1"]]}`,
			403,
		},
		{
			"case-insensitive duplicate to/TO refused",
			`{"methodCalls":[["Email/set",{"create":{"m":{"from":[{"email":"alice@office.test"}],"to":[{"email":"outsider@gmail.com"}],"TO":[{"email":"bob@office.test"}]}}},"0"],["EmailSubmission/set",{"create":{"s":{"identityId":"i","emailId":"#m"}}},"1"]]}`,
			403,
		},
		{
			"header:From property refused",
			`{"methodCalls":[["Email/set",{"create":{"m":{"from":[{"email":"alice@office.test"}],"header:From":"bob@office.test","to":[{"email":"bob@office.test"}]}}},"0"]]}`,
			403,
		},
		{
			"header:To:asAddresses property refused",
			`{"methodCalls":[["Email/set",{"create":{"m":{"from":[{"email":"alice@office.test"}],"header:To:asAddresses":[{"email":"outsider@gmail.com"}]}}},"0"]]}`,
			403,
		},
		{
			"duplicate top-level create/CREATE refused",
			`{"methodCalls":[["Email/set",{"create":{},"CREATE":{}},"0"]]}`,
			400,
		},
	}

	for _, c := range cases {
		before := forwarded.Load()
		got := postRaw(c.body)
		if got != c.want {
			t.Errorf("%s: got HTTP %d, want %d", c.name, got, c.want)
		}
		if c.want != 200 && forwarded.Load() != before {
			t.Errorf("%s: refused request was forwarded to mail engine", c.name)
		}
	}
}

// TestDemoPublicOrgRestrictions verifies that demo restrictions apply to the
// entire public demo organisation (not just ada's email) and that the public
// demo login's photo cannot be overwritten (#93).
func TestDemoPublicOrgRestrictions(t *testing.T) {
	_, ts, ada, grace, _, _ := demoTest(t)

	// Ada cannot overwrite or delete her shared demo photo
	req, _ := http.NewRequest("PUT", ts.URL+"/api/v1/me/photo", bytes.NewReader([]byte{0x89, 'P', 'N', 'G'}))
	if res, err := ada.http.Do(req); err != nil || res.StatusCode != 403 {
		t.Fatalf("ada photo put: err=%v status=%v, want 403", err, res)
	}
	if code := ada.do("DELETE", "/api/v1/me/photo", nil, nil); code != 403 {
		t.Fatalf("ada photo delete: %d, want 403", code)
	}
	// Ada cannot add custom domains in the public demo org
	if code := ada.do("POST", "/api/admin/domains", map[string]string{"domain": "example.com"}, nil); code != 403 {
		t.Fatalf("ada domain add: %d, want 403", code)
	}

	// Grace also cannot create API tokens in the public demo org
	var tokOut map[string]any
	if code := grace.do("POST", "/api/v1/tokens", map[string]string{"name": "t1"}, &tokOut); code != 403 {
		t.Fatalf("grace token create: %d, want 403 (body=%v)", code, tokOut)
	}
}
