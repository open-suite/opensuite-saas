package main

import (
	"net/http"
	"testing"
)

// A session in use gets its full time again, at most once a day, and one
// that has run out or been ended never comes back.
func TestSessionIsKeptWhileUsed(t *testing.T) {
	s, ts := newTestServer(t, nil)
	c := newClient(t, ts)
	c.signup("Alpha", "alice")
	left := func() (secs int64) {
		s.r.QueryRow(`SELECT expires FROM sessions`).Scan(&secs)
		return secs - now()
	}
	set := func(secs int64) { s.w.Exec(`UPDATE sessions SET expires = ?`, now()+secs) }
	boot := func() (signedIn bool, cookie *http.Cookie) {
		res, err := c.http.Get(c.base + "/api/boot")
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		for _, k := range res.Cookies() {
			if k.Name == sessionCookie {
				cookie = k
			}
		}
		return c.do("GET", "/api/docs", nil, nil) == 200, cookie
	}

	set(sessionTTL - 3600)
	if in, k := boot(); !in || k != nil || left() > sessionTTL-3500 {
		t.Errorf("renewed twice in a day: signed in %v, cookie %v, %d s left", in, k, left())
	}
	set(3600)
	in, k := boot()
	if !in || left() < sessionTTL-60 {
		t.Errorf("a session in use was not renewed: signed in %v, %d s left", in, left())
	}
	if k == nil || k.MaxAge != sessionTTL || !k.HttpOnly || k.SameSite != http.SameSiteLaxMode {
		t.Errorf("cookie %+v", k)
	}
	set(-1)
	if in, k := boot(); in || k != nil || left() > 0 {
		t.Error("a session that had run out came back")
	}
	set(3600)
	s.w.Exec(`UPDATE users SET status = 'suspended'`)
	if in, k := boot(); in || k != nil || left() > 3600 {
		t.Error("a suspended person's session was renewed")
	}
}
