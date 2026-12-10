package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"log"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

// New mail. For each person with a device that wants mail, the server holds
// the mail engine's change feed for their mailbox (the same JMAP event
// stream the app uses while open, /api/mail/events) and, when their mail
// changes, asks what was created since. A message is news when it is in the
// Inbox (not Junk, Sent or any other folder), unread, not from the person
// themselves, and received in the last mailNewWithin: a message brought in
// by an import keeps its original date, so a mailbox being copied over does
// not ring for every old message. This catches every way mail arrives
// (delivery, imports that keep coming, a colleague's invitation) and needs
// nothing from the engine beyond what the app already relies on.
//
// Only a person's own mailbox: a group's (shared inbox) mail is seen by all
// its members and would ring everyone at once.

var mailNewWithin = 15 * time.Minute

var mailWatches = struct {
	sync.Mutex
	m map[string]context.CancelFunc // by user id
}{m: map[string]context.CancelFunc{}}

// mailPushSync starts a watch for everyone who wants mail and stops the rest.
func (s *Server) mailPushSync() {
	if s.cfg.MailURL == "" {
		return
	}
	want := map[string]bool{}
	rows, err := s.r.Query(`SELECT DISTINCT p.user_id FROM push_subs p JOIN users u ON u.id = p.user_id
		WHERE p.mail = 1 AND u.status = 'active' AND u.mail_ready = 1`)
	if err != nil {
		return
	}
	for rows.Next() {
		var id string
		rows.Scan(&id)
		want[id] = true
	}
	rows.Close()
	mailWatches.Lock()
	defer mailWatches.Unlock()
	for id, stop := range mailWatches.m {
		if !want[id] {
			stop()
			delete(mailWatches.m, id)
		}
	}
	for id := range want {
		if mailWatches.m[id] == nil {
			ctx, stop := context.WithCancel(s.lifetime())
			mailWatches.m[id] = stop
			go s.mailWatch(ctx, id)
		}
	}
}

func (s *Server) mailWatch(ctx context.Context, userID string) {
	var state, inbox string
	wait := 2 * time.Second
	for ctx.Err() == nil {
		u := s.userByID(userID)
		if u == nil || !u.MailReady {
			return
		}
		began := time.Now()
		err := s.mailWatchOnce(ctx, u, &state, &inbox)
		if ctx.Err() != nil {
			return
		}
		if time.Since(began) > time.Minute {
			wait = 2 * time.Second // it was up for a while: a fresh failure
		}
		if err != nil {
			log.Printf("push: mail watch for %s: %v", u.Email, err)
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
		wait = min(wait*2, 2*time.Minute)
	}
}

// mailWatchOnce holds one connection to the change feed until it drops.
// state is the mailbox's Email state last looked at; it survives a
// reconnect, so mail that arrived while the feed was down is still told.
func (s *Server) mailWatchOnce(ctx context.Context, u *User, state, inbox *string) error {
	if *inbox == "" || *state == "" {
		res, err := s.jmapAs(ctx, u, jmapUsing,
			jmapCall{"Mailbox/query", map[string]any{"accountId": u.MailID, "filter": map[string]string{"role": "inbox"}}},
			jmapCall{"Email/get", map[string]any{"accountId": u.MailID, "ids": []string{}}})
		if err != nil {
			return err
		}
		var q queryResult
		var g struct{ State string }
		json.Unmarshal(res[0].Args, &q)
		json.Unmarshal(res[1].Args, &g)
		if len(q.IDs) == 0 {
			return errf("no inbox")
		}
		*inbox = q.IDs[0]
		if *state == "" {
			*state = g.State
		}
	}
	feed, cancel := context.WithCancel(ctx)
	defer cancel()
	req, _ := http.NewRequestWithContext(feed, "GET", s.cfg.MailURL+"/jmap/eventsource/?types=Email&closeafter=no&ping=60", nil)
	req.SetBasicAuth(u.Email, u.MailSecret)
	req.Header.Set("Accept", "text/event-stream")
	res, err := mailClient.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return errf("event stream: %d", res.StatusCode)
	}
	// The engine pings every minute; three minutes of silence is a dead line.
	alive := time.AfterFunc(3*time.Minute, cancel)
	defer alive.Stop()
	br := bufio.NewReader(res.Body)
	for {
		line, err := br.ReadBytes('\n')
		if err != nil {
			return nil // dropped: reconnect
		}
		alive.Reset(3 * time.Minute)
		data, found := bytes.CutPrefix(bytes.TrimRight(line, "\r\n"), []byte("data:"))
		if !found {
			continue
		}
		var change struct {
			Changed map[string]map[string]string `json:"changed"`
		}
		if json.Unmarshal(bytes.TrimSpace(data), &change) != nil {
			continue
		}
		if now := change.Changed[u.MailID]["Email"]; now != "" && now != *state {
			s.mailNews(ctx, u, state, *inbox)
		}
	}
}

type mailHead struct {
	ID         string          `json:"id"`
	ThreadID   string          `json:"threadId"`
	MailboxIDs map[string]bool `json:"mailboxIds"`
	Keywords   map[string]bool `json:"keywords"`
	From       []struct {
		Name  string `json:"name"`
		Email string `json:"email"`
	} `json:"from"`
	Subject    string `json:"subject"`
	Preview    string `json:"preview"`
	ReceivedAt string `json:"receivedAt"`
}

// mailNews tells the person of the messages created since state.
func (s *Server) mailNews(ctx context.Context, u *User, state *string, inbox string) {
	var created []string
	for range 10 {
		res, err := s.jmapAs(ctx, u, jmapUsing, jmapCall{"Email/changes", map[string]any{"accountId": u.MailID, "sinceState": *state, "maxChanges": 200}})
		if err != nil {
			// Too far behind to say what changed: start again from now.
			res, err = s.jmapAs(ctx, u, jmapUsing, jmapCall{"Email/get", map[string]any{"accountId": u.MailID, "ids": []string{}}})
			if err == nil {
				var g struct{ State string }
				json.Unmarshal(res[0].Args, &g)
				*state = g.State
			}
			return
		}
		var ch struct {
			NewState       string   `json:"newState"`
			HasMoreChanges bool     `json:"hasMoreChanges"`
			Created        []string `json:"created"`
		}
		json.Unmarshal(res[0].Args, &ch)
		created = append(created, ch.Created...)
		*state = ch.NewState
		if !ch.HasMoreChanges {
			break
		}
	}
	if len(created) == 0 {
		return
	}
	if len(created) > 50 {
		created = created[len(created)-50:]
	}
	res, err := s.jmapAs(ctx, u, jmapUsing, jmapCall{"Email/get", map[string]any{"accountId": u.MailID, "ids": created,
		"properties": []string{"threadId", "mailboxIds", "keywords", "from", "subject", "preview", "receivedAt"}}})
	if err != nil {
		return
	}
	var g struct {
		List []mailHead `json:"list"`
	}
	json.Unmarshal(res[0].Args, &g)
	var news []mailHead
	for _, m := range g.List {
		if mailIsNews(m, inbox, u.Email, time.Now()) {
			news = append(news, m)
		}
	}
	// A burst (a filter run, a big delivery) is told as its newest few.
	if len(news) > 5 {
		news = news[len(news)-5:]
	}
	for _, m := range news {
		s.pushTo(u.ID, "mail", mailPush(m))
	}
}

func mailIsNews(m mailHead, inbox, self string, at time.Time) bool {
	if !m.MailboxIDs[inbox] || m.Keywords["$seen"] || m.Keywords["$draft"] {
		return false
	}
	for _, f := range m.From {
		if strings.EqualFold(f.Email, self) {
			return false
		}
	}
	got, err := time.Parse(time.RFC3339, m.ReceivedAt)
	return err == nil && at.Sub(got) < mailNewWithin
}

func mailPush(m mailHead) pushMsg {
	from := "New mail"
	if len(m.From) > 0 {
		from = m.From[0].Name
		if from == "" {
			from = m.From[0].Email
		}
	}
	body := strings.TrimSpace(m.Subject)
	if body == "" {
		body = strings.TrimSpace(m.Preview)
	}
	return pushMsg{Kind: "mail", Title: from, Body: body, Tag: "mail:" + m.ThreadID, URL: "/mail?open=" + url.QueryEscape(m.ThreadID)}
}
