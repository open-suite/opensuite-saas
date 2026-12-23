package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
)

func getHealth(t *testing.T, ts *httptest.Server) (int, map[string]any, string) {
	t.Helper()
	res, err := http.Get(ts.URL + "/api/health")
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(res.Body)
	var got map[string]any
	json.Unmarshal(body, &got)
	return res.StatusCode, got, string(body)
}

// The deploy's probe: 200 while the process serves and reads its database,
// whatever the engines do; 503 once the database cannot be read.
func TestHealth(t *testing.T) {
	var asked atomic.Int32
	mail := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { asked.Add(1) }))
	defer mail.Close()
	down := httptest.NewServer(http.NotFoundHandler())
	down.Close() // an address nothing listens on
	s, ts := newTestServer(t, func(c *Config) {
		c.Signup = "closed"
		c.MailURL, c.MatrixURL = mail.URL, down.URL
	})

	// No sign-in, and nothing but the three facts.
	code, got, body := getHealth(t, ts)
	if code != 200 || got["ok"] != true || got["database"] != true || len(got) != 3 {
		t.Fatalf("health: %d %s", code, body)
	}
	// An engine that is down is reported and does not fail the probe; one
	// this installation does not have is left out.
	engines, _ := got["engines"].(map[string]any)
	if engines["mail"] != true || engines["chat"] != false || len(engines) != 2 {
		t.Errorf("engines = %v", engines)
	}
	// Asking again does not ask the engines again.
	getHealth(t, ts)
	getHealth(t, ts)
	if n := asked.Load(); n != 1 {
		t.Errorf("the mail engine was asked %d times for 3 probes", n)
	}

	s.r.Close()
	if code, got, body = getHealth(t, ts); code != 503 || got["ok"] != false || got["database"] != false {
		t.Errorf("health without a database: %d %s", code, body)
	}
}

func TestHealthWithoutEngines(t *testing.T) {
	_, ts := newTestServer(t, nil)
	code, got, body := getHealth(t, ts)
	if engines, _ := got["engines"].(map[string]any); code != 200 || len(engines) != 0 {
		t.Errorf("health: %d %s", code, body)
	}
}
