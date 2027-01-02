package main

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"log"
	"net/http"
	"strings"
	"sync"
	"time"
)

// Push notifications: each person's devices (a browser, an installed app)
// subscribe with their browser's push service and choose what they want to
// hear about: chat messages, calls, new mail. Chat and calls come from the
// chat engine, which calls this server as its push gateway
// (pushchat.go); mail from a watch on each subscribed person's mailbox
// (pushmail.go). The service worker shows them (web/src/sw.js).

const schemaPush = `
CREATE TABLE IF NOT EXISTS push_subs(
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  chat INTEGER NOT NULL DEFAULT 1,
  calls INTEGER NOT NULL DEFAULT 1,
  mail INTEGER NOT NULL DEFAULT 1,
  created INTEGER NOT NULL,
  used INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS push_subs_user ON push_subs(user_id);
`

func init() {
	migrations = append(migrations, func(w *sql.DB) error {
		_, err := w.Exec(schemaPush)
		return err
	})
}

// A person may have this many devices subscribed; the oldest goes first.
const pushMaxDevices = 20

func pushSubID(endpoint string) string {
	h := sha256.Sum256([]byte(endpoint))
	return hex.EncodeToString(h[:16])
}

type pushPrefs struct {
	Chat  bool `json:"chat"`
	Calls bool `json:"calls"`
	Mail  bool `json:"mail"`
}

// GET /api/push: the server's key and this person's subscribed devices.
func (s *Server) handlePushGet(w http.ResponseWriter, r *http.Request, u *User) {
	_, key := s.vapid()
	type dev struct {
		ID string `json:"id"`
		pushPrefs
	}
	devs := []dev{}
	rows, err := s.r.Query(`SELECT id, chat, calls, mail FROM push_subs WHERE user_id = ?`, u.ID)
	if err == nil {
		defer rows.Close()
		for rows.Next() {
			var d dev
			rows.Scan(&d.ID, &d.Chat, &d.Calls, &d.Mail)
			devs = append(devs, d)
		}
	}
	ok(w, map[string]any{"key": key, "devices": devs})
}

// POST /api/push/subscribe {subscription, chat, calls, mail}: adds this
// device or changes what it hears about. With everything off it is removed.
func (s *Server) handlePushSubscribe(w http.ResponseWriter, r *http.Request, u *User) {
	var in struct {
		Subscription struct {
			Endpoint string `json:"endpoint"`
			Keys     struct {
				P256dh string `json:"p256dh"`
				Auth   string `json:"auth"`
			} `json:"keys"`
		} `json:"subscription"`
		// Replaces: the browser renewed the subscription (the service
		// worker's pushsubscriptionchange); the old one's choices carry over.
		Replaces string `json:"replaces"`
		pushPrefs
	}
	if readJSON(r, &in) != nil || in.Subscription.Endpoint == "" {
		fail(w, 400, "bad request")
		return
	}
	sub := in.Subscription
	old := ""
	if in.Replaces != "" {
		old = pushSubID(in.Replaces)
		if s.r.QueryRow(`SELECT chat, calls, mail FROM push_subs WHERE id = ? AND user_id = ?`, old, u.ID).Scan(&in.Chat, &in.Calls, &in.Mail) != nil {
			fail(w, 404, "no such device")
			return
		}
	}
	if !s.pushEndpointOK(sub.Endpoint) {
		fail(w, 400, "This browser's notification service isn't supported.")
		return
	}
	ua, err1 := decodeB64(sub.Keys.P256dh)
	secret, err2 := decodeB64(sub.Keys.Auth)
	if err1 != nil || err2 != nil || len(ua) != 65 || len(secret) != 16 {
		fail(w, 400, "bad subscription")
		return
	}
	id := pushSubID(sub.Endpoint)
	if old != "" && old != id {
		s.w.Exec(`DELETE FROM push_subs WHERE id = ? AND user_id = ?`, old, u.ID)
	}
	if !in.Chat && !in.Calls && !in.Mail {
		s.w.Exec(`DELETE FROM push_subs WHERE id = ? AND user_id = ?`, id, u.ID)
	} else {
		// One device is one person's: a browser signed in as someone else now
		// takes the subscription over.
		s.w.Exec(`INSERT INTO push_subs(id, user_id, endpoint, p256dh, auth, chat, calls, mail, created) VALUES(?,?,?,?,?,?,?,?,?)
			ON CONFLICT(id) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth,
			chat = excluded.chat, calls = excluded.calls, mail = excluded.mail`,
			id, u.ID, sub.Endpoint, sub.Keys.P256dh, sub.Keys.Auth, in.Chat, in.Calls, in.Mail, now())
		s.w.Exec(`DELETE FROM push_subs WHERE user_id = ? AND id NOT IN (SELECT id FROM push_subs WHERE user_id = ? ORDER BY created DESC LIMIT ?)`,
			u.ID, u.ID, pushMaxDevices)
	}
	s.pushChanged(u.ID)
	ok(w, map[string]any{"id": id, "chat": in.Chat, "calls": in.Calls, "mail": in.Mail})
}

// POST /api/push/unsubscribe {endpoint}
func (s *Server) handlePushUnsubscribe(w http.ResponseWriter, r *http.Request, u *User) {
	var in struct{ Endpoint string }
	readJSON(r, &in)
	s.w.Exec(`DELETE FROM push_subs WHERE id = ? AND user_id = ?`, pushSubID(in.Endpoint), u.ID)
	s.pushChanged(u.ID)
	ok(w, map[string]bool{"ok": true})
}

// pushChanged brings the chat engine's pusher and the mail watch in line with
// a person's subscriptions.
func (s *Server) pushChanged(userID string) {
	go s.chatPusherSync(userID)
	go s.mailPushSync()
}

// pushStart is run once at startup.
func (s *Server) pushStart(ctx context.Context) {
	s.mailPushSync()
	rows, err := s.r.Query(`SELECT DISTINCT user_id FROM push_subs WHERE chat = 1 OR calls = 1`)
	if err != nil {
		return
	}
	var ids []string
	for rows.Next() {
		var id string
		rows.Scan(&id)
		ids = append(ids, id)
	}
	rows.Close()
	for _, id := range ids {
		if ctx.Err() != nil {
			return
		}
		s.chatPusherSync(id)
	}
}

// A push message, as the service worker reads it.
type pushMsg struct {
	Kind  string `json:"kind"` // chat | call | mail
	Title string `json:"title"`
	Body  string `json:"body,omitempty"`
	Tag   string `json:"tag"`           // one notification per conversation, room or call
	URL   string `json:"url,omitempty"` // where a click opens the app
	// Close takes the notification with this tag away (a call answered or over).
	Close bool `json:"close,omitempty"`
	// Ring: a call that keeps the notification until it is acted on, with
	// Join and Decline.
	Ring bool  `json:"ring,omitempty"`
	TS   int64 `json:"ts"`
}

// Which devices hear of what. A device that has calls off still hears of a
// call as the chat message it is, if it has chat on.
var pushWants = map[string]string{
	"chat":          "p.chat = 1",
	"calls":         "p.calls = 1",
	"mail":          "p.mail = 1",
	"chat-no-calls": "p.chat = 1 AND p.calls = 0",
}

// pushTo sends a message to every device of a person that wants this kind.
// It returns how many accepted it. Devices the push service no longer knows
// are removed.
func (s *Server) pushTo(userID, want string, m pushMsg) int {
	if s.pushQuiet(userID) {
		return 0
	}
	cond := pushWants[want]
	if cond == "" {
		return 0
	}
	rows, err := s.r.Query(`SELECT p.id, p.endpoint, p.p256dh, p.auth FROM push_subs p JOIN users u ON u.id = p.user_id
		WHERE p.user_id = ? AND `+cond+` AND u.status = 'active'`, userID)
	if err != nil {
		return 0
	}
	type sub struct{ id, endpoint, p256dh, auth string }
	var subs []sub
	for rows.Next() {
		var x sub
		rows.Scan(&x.id, &x.endpoint, &x.p256dh, &x.auth)
		subs = append(subs, x)
	}
	rows.Close()
	if len(subs) == 0 {
		return 0
	}
	if m.TS == 0 {
		m.TS = time.Now().UnixMilli()
	}
	m.Body = clip(m.Body, 240)
	m.Title = clip(m.Title, 120)
	body, _ := json.Marshal(m)
	o := pushOpts{TTL: 86400, Urgency: "normal", Topic: m.Tag}
	switch {
	case m.Kind == "call":
		// A ring nobody sees within a minute is a missed call, sent as such.
		o.TTL, o.Urgency = 60, "high"
	case m.Kind == "chat":
		// No topic: with one, a message the phone has not had yet is replaced
		// by the next in its conversation, and is never seen.
		o.TTL, o.Urgency, o.Topic = 4*3600, "high", ""
	}
	sent := 0
	var wg sync.WaitGroup
	var mu sync.Mutex
	for _, x := range subs {
		if strings.HasPrefix(x.endpoint, pushAppPrefix) {
			// Our own app: over its connection to this server (pushapp.go).
			if s.pushAppSend(x.id, m, body, o.TTL) {
				mu.Lock()
				sent++
				mu.Unlock()
			}
			continue
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			ctx, cancel := context.WithTimeout(s.lifetime(), 15*time.Second)
			defer cancel()
			code, err := s.webPush(ctx, x.endpoint, x.p256dh, x.auth, body, o)
			switch {
			case err != nil:
				log.Printf("push: %s: %v", hostOf(x.endpoint), err)
			case code == 404 || code == 410:
				// The browser unsubscribed or the app was removed.
				s.w.Exec(`DELETE FROM push_subs WHERE id = ?`, x.id)
				s.pushChanged(userID)
			case code >= 300:
				log.Printf("push: %s answered %d", hostOf(x.endpoint), code)
			default:
				s.w.Exec(`UPDATE push_subs SET used = ? WHERE id = ?`, now(), x.id)
				mu.Lock()
				sent++
				mu.Unlock()
			}
		}()
	}
	wg.Wait()
	return sent
}

func clip(v string, n int) string {
	r := []rune(v)
	if len(r) <= n {
		return v
	}
	return string(r[:n-1]) + "…"
}

// Quiet: while the demo organisation is put back to its story, the messages
// and mail it makes are not news to anyone.
var pushQuietOrgs struct {
	sync.Mutex
	until map[string]time.Time
}

func (s *Server) pushQuietOrg(orgID string, d time.Duration) {
	pushQuietOrgs.Lock()
	defer pushQuietOrgs.Unlock()
	if pushQuietOrgs.until == nil {
		pushQuietOrgs.until = map[string]time.Time{}
	}
	pushQuietOrgs.until[orgID] = time.Now().Add(d)
}

func (s *Server) pushQuiet(userID string) bool {
	pushQuietOrgs.Lock()
	n := len(pushQuietOrgs.until)
	pushQuietOrgs.Unlock()
	if n == 0 {
		return false
	}
	var org string
	s.r.QueryRow(`SELECT org_id FROM users WHERE id = ?`, userID).Scan(&org)
	pushQuietOrgs.Lock()
	defer pushQuietOrgs.Unlock()
	return time.Now().Before(pushQuietOrgs.until[org])
}
