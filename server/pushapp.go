package main

import (
	"database/sql"
	"fmt"
	"net/http"
	"strconv"
	"sync"
	"time"
)

// Notifications for the Android app. The app holds one connection to this
// server and is told over it, so no push service (Google's, for a browser on
// Android) is in between. It is a row in push_subs like any browser, with an
// endpoint of our own ("app:<id>"), so everything that asks who wants to
// hear of what treats it the same.
//
// A message is written to push_queue first and sent from there. A phone that
// is out of reach gets what it missed when it is back, until the message's
// time is up (pushOpts.TTL): the app says the last one it has (?after=),
// which also clears those.
//
// The connection is signed in with the app's session cookie, and the device
// belongs to that session. Signing out, or being signed out, ends both.

const schemaPushApp = `
CREATE TABLE IF NOT EXISTS push_apps(
  id TEXT PRIMARY KEY REFERENCES push_subs(id) ON DELETE CASCADE,
  session TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS push_queue(
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  device TEXT NOT NULL REFERENCES push_subs(id) ON DELETE CASCADE,
  tag TEXT NOT NULL,
  body TEXT NOT NULL,
  expires INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS push_queue_device ON push_queue(device, seq);
`

func init() {
	migrations = append(migrations, func(w *sql.DB) error {
		_, err := w.Exec(schemaPushApp)
		return err
	})
}

const pushAppPrefix = "app:"

// pushAppPing keeps the connection open through nginx (60 s by default) and
// mobile networks, and is how the app knows that it still is.
var pushAppPing = 45 * time.Second

// Connected apps, woken when something is queued for them.
var pushAppLive = struct {
	sync.Mutex
	m map[string]map[chan struct{}]struct{}
}{m: map[string]map[chan struct{}]struct{}{}}

func pushAppListen(device string) (chan struct{}, func()) {
	c := make(chan struct{}, 1)
	pushAppLive.Lock()
	defer pushAppLive.Unlock()
	if pushAppLive.m[device] == nil {
		pushAppLive.m[device] = map[chan struct{}]struct{}{}
	}
	pushAppLive.m[device][c] = struct{}{}
	return c, func() {
		pushAppLive.Lock()
		defer pushAppLive.Unlock()
		delete(pushAppLive.m[device], c)
		if len(pushAppLive.m[device]) == 0 {
			delete(pushAppLive.m, device)
		}
	}
}

// POST /api/push/app {device, chat, calls, mail}: registers the app on this
// phone, or changes what it hears about. device is the id it was given
// before, if any. With everything off it is removed.
func (s *Server) handlePushApp(w http.ResponseWriter, r *http.Request, u *User) {
	var in struct {
		Device string `json:"device"`
		pushPrefs
	}
	if readJSON(r, &in) != nil {
		fail(w, 400, "bad request")
		return
	}
	c, err := r.Cookie(sessionCookie)
	if err != nil {
		fail(w, 401, "signed out")
		return
	}
	session := hashToken(c.Value)
	id := in.Device
	if id != "" && s.r.QueryRow(`SELECT p.id FROM push_subs p JOIN push_apps a ON a.id = p.id WHERE p.id = ? AND p.user_id = ?`, id, u.ID).Scan(&id) != nil {
		id = "" // someone else's from before, or removed meanwhile: start anew
	}
	if !in.Chat && !in.Calls && !in.Mail {
		if id != "" {
			s.w.Exec(`DELETE FROM push_subs WHERE id = ?`, id)
			s.pushChanged(u.ID)
		}
		ok(w, map[string]any{"id": "", "chat": false, "calls": false, "mail": false})
		return
	}
	if id == "" {
		id = newID(20)
	}
	tx, err := s.w.Begin()
	if err != nil {
		fail(w, 500, "storage error")
		return
	}
	defer tx.Rollback()
	_, err1 := tx.Exec(`INSERT INTO push_subs(id, user_id, endpoint, p256dh, auth, chat, calls, mail, created) VALUES(?,?,?,'','',?,?,?,?)
		ON CONFLICT(id) DO UPDATE SET chat = excluded.chat, calls = excluded.calls, mail = excluded.mail`,
		id, u.ID, pushAppPrefix+id, in.Chat, in.Calls, in.Mail, now())
	_, err2 := tx.Exec(`INSERT INTO push_apps(id, session) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET session = excluded.session`, id, session)
	_, err3 := tx.Exec(`DELETE FROM push_subs WHERE user_id = ? AND id NOT IN (SELECT id FROM push_subs WHERE user_id = ? ORDER BY created DESC LIMIT ?)`,
		u.ID, u.ID, pushMaxDevices)
	if err1 != nil || err2 != nil || err3 != nil || tx.Commit() != nil {
		fail(w, 500, "storage error")
		return
	}
	s.pushChanged(u.ID)
	ok(w, map[string]any{"id": id, "chat": in.Chat, "calls": in.Calls, "mail": in.Mail})
}

// pushAppSend queues a message for one app and wakes its connection. It
// reports false when the app's session is over.
func (s *Server) pushAppSend(device string, m pushMsg, body []byte, ttl int) bool {
	var n int
	s.r.QueryRow(`SELECT count(*) FROM push_apps a JOIN sessions s ON s.id = a.session WHERE a.id = ? AND s.expires > ?`, device, now()).Scan(&n)
	if n == 0 {
		return false
	}
	if m.Kind == "call" {
		// Only a call's latest state matters to a phone that was away.
		s.w.Exec(`DELETE FROM push_queue WHERE device = ? AND tag = ?`, device, m.Tag)
	}
	if _, err := s.w.Exec(`INSERT INTO push_queue(device, tag, body, expires) VALUES(?,?,?,?)`, device, m.Tag, string(body), now()+int64(ttl)); err != nil {
		return false
	}
	pushAppLive.Lock()
	defer pushAppLive.Unlock()
	for c := range pushAppLive.m[device] {
		select {
		case c <- struct{}{}:
		default: // already due to look
		}
	}
	return true
}

// GET /api/push/stream?device=ID&after=SEQ: the app's connection, as server
// sent events whose id is the message's number. 404 means the device is not
// registered (any more) and the app must register again.
func (s *Server) handlePushStream(w http.ResponseWriter, r *http.Request, u *User) {
	fl, okFlush := w.(http.Flusher)
	if !okFlush {
		fail(w, 500, "streaming unsupported")
		return
	}
	device := r.URL.Query().Get("device")
	after, _ := strconv.ParseInt(r.URL.Query().Get("after"), 10, 64)
	c, _ := r.Cookie(sessionCookie)
	registered := func() bool {
		var n int
		s.r.QueryRow(`SELECT count(*) FROM push_apps a JOIN push_subs p ON p.id = a.id WHERE a.id = ? AND p.user_id = ? AND a.session = ?`,
			device, u.ID, hashToken(c.Value)).Scan(&n)
		return n == 1
	}
	if !registered() {
		fail(w, 404, "no such device")
		return
	}
	ctx, stopStream := trackUserStream(r.Context(), u.ID)
	defer stopStream()
	wake, stop := pushAppListen(device)
	defer stop()
	s.w.Exec(`DELETE FROM push_queue WHERE device = ? AND (seq <= ? OR expires < ?)`, device, after, now())
	s.w.Exec(`UPDATE push_subs SET used = ? WHERE id = ?`, now(), device)

	h := w.Header()
	h.Set("Content-Type", "text/event-stream")
	h.Set("Cache-Control", "no-store")
	h.Set("X-Accel-Buffering", "no")
	w.WriteHeader(200)
	w.Write([]byte(": connected\n\n"))

	type item struct {
		seq  int64
		body string
	}
	send := func() error {
		rows, err := s.r.Query(`SELECT seq, body FROM push_queue WHERE device = ? AND seq > ? AND expires >= ? ORDER BY seq`, device, after, now())
		if err != nil {
			return err
		}
		var due []item
		for rows.Next() {
			var x item
			rows.Scan(&x.seq, &x.body)
			due = append(due, x)
		}
		rows.Close()
		for _, x := range due {
			if _, err := fmt.Fprintf(w, "id: %d\ndata: %s\n\n", x.seq, x.body); err != nil {
				return err
			}
			after = x.seq
		}
		fl.Flush()
		return nil
	}
	if send() != nil {
		return
	}
	ping := time.NewTicker(pushAppPing)
	defer ping.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-wake:
			if send() != nil {
				return
			}
		case <-ping.C:
			// Signed out, or turned off, since: the connection ends.
			if s.sessionUser(r) == nil || !registered() {
				return
			}
			if _, err := w.Write([]byte(": ping\n\n")); err != nil {
				return
			}
			fl.Flush()
		}
	}
}

// pushAppJanitor drops messages whose time is up and apps whose session is
// over.
func (s *Server) pushAppJanitor() {
	s.w.Exec(`DELETE FROM push_queue WHERE expires < ?`, now())
	gone := s.column(`SELECT DISTINCT p.user_id FROM push_subs p JOIN push_apps a ON a.id = p.id WHERE a.session NOT IN (SELECT id FROM sessions WHERE expires > ?)`, now())
	s.w.Exec(`DELETE FROM push_subs WHERE id IN (SELECT id FROM push_apps WHERE session NOT IN (SELECT id FROM sessions WHERE expires > ?))`, now())
	for _, id := range gone {
		s.pushChanged(id)
	}
}
