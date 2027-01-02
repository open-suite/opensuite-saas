package main

import (
	"bufio"
	"context"
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"
)

type streamed struct {
	seq int64
	pushMsg
}

// openStream connects as the app does and returns its messages. The channel
// closes when the server ends the connection.
func openStream(t *testing.T, c *client, device string, after int64) (<-chan streamed, func()) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	req, _ := http.NewRequestWithContext(ctx, "GET", c.base+"/api/push/stream?device="+device+"&after="+strconv.FormatInt(after, 10), nil)
	res, err := c.http.Do(req)
	if err != nil || res.StatusCode != 200 {
		cancel()
		t.Fatalf("stream: %v %v", res, err)
	}
	out := make(chan streamed, 16)
	go func() {
		defer close(out)
		defer res.Body.Close()
		var m streamed
		for sc := bufio.NewScanner(res.Body); sc.Scan(); {
			if v, found := strings.CutPrefix(sc.Text(), "id: "); found {
				m.seq, _ = strconv.ParseInt(v, 10, 64)
			} else if v, found := strings.CutPrefix(sc.Text(), "data: "); found {
				m.pushMsg = pushMsg{}
				json.Unmarshal([]byte(v), &m.pushMsg)
				out <- m
			}
		}
	}()
	t.Cleanup(cancel)
	return out, cancel
}

func nextPush(t *testing.T, c <-chan streamed) streamed {
	t.Helper()
	select {
	case m, open := <-c:
		if !open {
			t.Fatal("the connection ended")
		}
		return m
	case <-time.After(5 * time.Second):
		t.Fatal("no message")
	}
	panic("unreachable")
}

func TestPushApp(t *testing.T) {
	pushAppPing = 100 * time.Millisecond
	defer func() { pushAppPing = 45 * time.Second }()
	s, ts := newTestServer(t, nil)
	a := newClient(t, ts)
	a.signup("Acme", "ann")
	b := newClient(t, ts)
	b.signup("Bmax", "bob")
	var ann string
	s.r.QueryRow(`SELECT id FROM users WHERE email LIKE 'ann@%'`).Scan(&ann)

	var dev struct{ ID string }
	on := map[string]any{"chat": true, "calls": true, "mail": true}
	if code := a.do("POST", "/api/push/app", on, &dev); code != 200 || dev.ID == "" {
		t.Fatalf("register: %d %+v", code, dev)
	}
	first := dev.ID
	a.do("POST", "/api/push/app", map[string]any{"device": first, "chat": true, "calls": true, "mail": false}, &dev)
	if dev.ID != first {
		t.Fatal("changing the switches made another device")
	}
	if n := s.pushTo(ann, "mail", pushMsg{Kind: "mail", Title: "off"}); n != 0 {
		t.Fatal("told of mail with mail off")
	}

	// Someone else can neither listen to a device nor take it over.
	if code := b.do("GET", "/api/push/stream?device="+first, nil, nil); code != 404 {
		t.Fatalf("another person's stream: %d", code)
	}
	var other struct{ ID string }
	b.do("POST", "/api/push/app", map[string]any{"device": first, "chat": true}, &other)
	if other.ID == first {
		t.Fatal("another person took the device over")
	}

	// Connected: a message arrives at once.
	live, hangUp := openStream(t, a, first, 0)
	s.pushTo(ann, "chat", pushMsg{Kind: "chat", Title: "Bob", Body: "one", Tag: "chat:r"})
	m := nextPush(t, live)
	if m.Body != "one" || m.Title != "Bob" {
		t.Fatalf("got %+v", m)
	}
	hangUp()

	// Away: every chat message is kept, only the latest state of a call, and
	// nothing already had comes again.
	s.pushTo(ann, "chat", pushMsg{Kind: "chat", Body: "two", Tag: "chat:r"})
	s.pushTo(ann, "calls", pushMsg{Kind: "call", Title: "ringing", Ring: true, Tag: "call:r"})
	s.pushTo(ann, "chat", pushMsg{Kind: "chat", Body: "three", Tag: "chat:r"})
	s.pushTo(ann, "calls", pushMsg{Kind: "call", Title: "missed", Tag: "call:r"})
	live, _ = openStream(t, a, first, m.seq)
	for _, want := range []string{"two", "three", "missed"} {
		if m = nextPush(t, live); m.Body+m.Title != want {
			t.Fatalf("got %+v, want %s", m, want)
		}
	}

	// A message whose time is up is not told.
	s.w.Exec(`INSERT INTO push_queue(device, tag, body, expires) VALUES(?, 'x', '{"title":"late"}', ?)`, first, now()-1)
	s.pushTo(ann, "chat", pushMsg{Kind: "chat", Body: "four", Tag: "chat:r"})
	if m = nextPush(t, live); m.Body != "four" {
		t.Fatalf("got %+v", m)
	}

	// Signing out ends the connection, keeps nothing for the device, and the
	// clean-up removes it.
	if code := a.do("POST", "/api/logout", nil, nil); code != 200 {
		t.Fatalf("logout: %d", code)
	}
	select {
	case _, open := <-live:
		if open {
			t.Fatal("told after signing out")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the connection outlived the session")
	}
	if n := s.pushTo(ann, "chat", pushMsg{Kind: "chat", Body: "five"}); n != 0 {
		t.Fatal("queued for a signed-out app")
	}
	s.pushAppJanitor()
	var n int
	s.r.QueryRow(`SELECT (SELECT count(*) FROM push_subs WHERE user_id = ?) + (SELECT count(*) FROM push_queue WHERE device = ?)`, ann, first).Scan(&n)
	if n != 0 {
		t.Fatalf("%d rows left of a signed-out app", n)
	}
}
