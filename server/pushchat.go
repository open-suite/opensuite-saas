package main

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"io"
	"log"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"
)

// Chat and calls. Every person with a device that wants chat or calls has one
// HTTP pusher on the chat engine, pointing at this server as its push
// gateway (/_matrix/push/v1/notify). The engine evaluates the person's push
// rules first, so a muted conversation, or one set to stay quiet, never
// reaches the gateway, and nor does anyone's own message. The gateway turns
// what it is sent into a Web Push message for each of the person's devices.
//
// A call is the message the Meet button posts in a conversation ("Join the
// meeting: <link>", MEET_NOTE in lib/chat-view.js). It rings: a notification
// that stays until it is acted on, with Join and Decline. It is taken away
// when the person joins the meeting or declines on any device, and becomes
// "Missed call" after callRingFor or when the meeting ends (the video
// engine's webhook, /api/meet/events).

const pushAppID = "online.opensuite.web"

// callRingFor is how long a call rings before it is a missed call.
var callRingFor = 45 * time.Second

// chatPusherSync registers or removes a person's pusher on the chat engine.
// The engine only accepts gateways on public addresses, so it is given the
// app's own public address; nginx passes that one path to the app.
func (s *Server) chatPusherSync(userID string) {
	if s.cfg.MatrixURL == "" {
		return
	}
	u := s.userByID(userID)
	if u == nil || u.MxToken == "" {
		return
	}
	var n int
	s.r.QueryRow(`SELECT count(*) FROM push_subs WHERE user_id = ? AND (chat = 1 OR calls = 1)`, userID).Scan(&n)
	body := map[string]any{"app_id": pushAppID, "pushkey": s.pushKey(userID), "kind": nil}
	if n > 0 && u.Status == "active" {
		body = map[string]any{
			"kind": "http", "app_id": pushAppID, "pushkey": s.pushKey(userID),
			"app_display_name": "Open Suite", "device_display_name": "Open Suite", "lang": "en",
			"data": map[string]any{"url": s.cfg.PushGateway}, "append": false,
		}
	}
	ctx, cancel := context.WithTimeout(s.lifetime(), 10*time.Second)
	defer cancel()
	if _, err := s.matrix(ctx, "POST", "/_matrix/client/v3/pushers/set", u.MxToken, body, nil); err != nil && n > 0 {
		log.Printf("push: chat pusher for %s: %v", u.Email, err)
	}
}

type mxNotification struct {
	EventID           string          `json:"event_id"`
	RoomID            string          `json:"room_id"`
	Type              string          `json:"type"`
	Sender            string          `json:"sender"`
	SenderDisplayName string          `json:"sender_display_name"`
	RoomName          string          `json:"room_name"`
	UserIsTarget      bool            `json:"user_is_target"`
	Content           json.RawMessage `json:"content"`
	Devices           []struct {
		AppID   string `json:"app_id"`
		Pushkey string `json:"pushkey"`
	} `json:"devices"`
}

// handlePushGateway is the Matrix push gateway API's notify endpoint. It is
// reachable from anywhere (the engine calls it over the public address), so
// a device is only believed when its push key carries our MAC.
func (s *Server) handlePushGateway(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Notification mxNotification `json:"notification"`
	}
	if json.NewDecoder(io.LimitReader(r.Body, 256<<10)).Decode(&in) != nil {
		fail(w, 400, "bad request")
		return
	}
	n := in.Notification
	rejected := []string{}
	for _, d := range n.Devices {
		uid := s.pushKeyUser(d.Pushkey)
		var subs int
		if uid != "" {
			s.r.QueryRow(`SELECT count(*) FROM push_subs WHERE user_id = ? AND (chat = 1 OR calls = 1)`, uid).Scan(&subs)
		}
		// A key we did not make, or a person with no device left: the engine
		// removes a rejected pusher.
		if d.AppID != pushAppID || uid == "" || subs == 0 {
			rejected = append(rejected, d.Pushkey)
			continue
		}
		go s.chatNotify(uid, n)
	}
	ok(w, map[string]any{"rejected": rejected})
}

// chatNotify tells one person about one event.
func (s *Server) chatNotify(userID string, n mxNotification) {
	u := s.userByID(userID)
	if u == nil || u.Status != "active" || n.EventID == "" || n.Sender == s.mxid(u.MxLocal) {
		return
	}
	var c struct {
		MsgType    string `json:"msgtype"`
		Body       string `json:"body"`
		Membership string `json:"membership"`
		Relates    struct {
			RelType string `json:"rel_type"`
		} `json:"m.relates_to"`
	}
	json.Unmarshal(n.Content, &c)
	var text string
	switch {
	case n.Type == "m.room.member" && c.Membership == "invite" && n.UserIsTarget:
		s.chatAccept(u, n)
		return
	case n.Type == "m.room.encrypted":
		text = "New message"
	case n.Type != "m.room.message" || c.Relates.RelType == "m.replace":
		return // edits, reactions, membership: not news on a phone
	case c.MsgType == "m.image":
		text = "Sent a photo"
	case c.MsgType == "m.file" || c.MsgType == "m.video" || c.MsgType == "m.audio":
		text = "Sent a file: " + c.Body
	default:
		text = strings.TrimSpace(c.Body)
	}
	if text == "" {
		return
	}
	sender, colleague := s.chatName(u.OrgID, n.Sender, n.SenderDisplayName)
	room := strings.TrimSpace(n.RoomName)
	direct := room == "" || room == sender || room == n.SenderDisplayName
	tag := "chat:" + n.RoomID
	link := "/chat/" + url.PathEscape(n.RoomID)

	// Only a colleague's call rings; from anyone else it is a message.
	if code := s.callCode(text); code != "" && colleague {
		where := room
		if direct {
			where = "Call"
		}
		s.callRing(u, code, n.EventID, n.RoomID, sender, where)
		// Devices that hear of chat but not of calls get the message itself.
		text = "Started a call"
		m := pushMsg{Kind: "chat", Title: sender, Body: text, Tag: tag, URL: "/meet/" + code}
		if !direct {
			m.Title, m.Body = room, sender+": "+text
		}
		s.pushTo(userID, "chat-no-calls", m)
		return
	}
	m := pushMsg{Kind: "chat", Title: sender, Body: text, Tag: tag, URL: link}
	if !direct {
		m.Title, m.Body = room, sender+": "+text
	}
	s.pushTo(userID, "chat", m)
}

// chatAccept accepts an invitation while the app is closed, as the app does
// when it is open (applySync in lib/matrix.js): a new conversation arrives as
// an invitation, and until the person is in the room the engine sends nothing
// about it. What was said before the join (usually the first message, sent
// with the invitation) is told here; everything after it comes from the
// engine as usual. An invitation from anyone but a colleague is turned down
// and nothing is told.
func (s *Server) chatAccept(u *User, inv mxNotification) {
	ctx, cancel := context.WithTimeout(s.lifetime(), 15*time.Second)
	defer cancel()
	room := url.PathEscape(inv.RoomID)
	if !s.isColleague(u.OrgID, inv.Sender) {
		if _, err := s.matrix(ctx, "POST", "/_matrix/client/v3/rooms/"+room+"/leave", u.MxToken, map[string]any{}, nil); err != nil {
			log.Printf("push: turning down an invitation for %s: %v", u.Email, err)
		}
		return
	}
	if _, err := s.matrix(ctx, "POST", "/_matrix/client/v3/join/"+room, u.MxToken, map[string]any{}, nil); err != nil {
		log.Printf("push: accepting an invitation for %s: %v", u.Email, err)
		return
	}
	var page struct {
		Chunk []struct {
			EventID  string          `json:"event_id"`
			Type     string          `json:"type"`
			Sender   string          `json:"sender"`
			StateKey *string         `json:"state_key"`
			Content  json.RawMessage `json:"content"`
		} `json:"chunk"`
	}
	if _, err := s.matrix(ctx, "GET", "/_matrix/client/v3/rooms/"+room+"/messages?dir=b&limit=20", u.MxToken, nil, &page); err != nil {
		return
	}
	me := s.mxid(u.MxLocal)
	var before []mxNotification // newest first, back to our join
	for _, ev := range page.Chunk {
		var m struct {
			Membership string `json:"membership"`
		}
		if ev.Type == "m.room.member" && ev.StateKey != nil && *ev.StateKey == me && json.Unmarshal(ev.Content, &m) == nil && m.Membership == "join" {
			break
		}
		if ev.Type == "m.room.message" || ev.Type == "m.room.encrypted" {
			before = append(before, mxNotification{EventID: ev.EventID, RoomID: inv.RoomID, Type: ev.Type, Sender: ev.Sender, RoomName: inv.RoomName, Content: ev.Content})
		}
	}
	if len(before) > 3 {
		before = before[:3]
	}
	for i := len(before) - 1; i >= 0; i-- {
		s.chatNotify(u.ID, before[i])
	}
}

// chatName is how the sender of a message is called, and whether they are a
// colleague: a colleague by their name in the organisation, anyone else by
// what the chat engine says, marked as external.
func (s *Server) chatName(orgID, mxid, display string) (string, bool) {
	if name, found := s.colleagueName(orgID, mxid); found {
		return name, true
	}
	return externalName(mxid, display), false
}

// callCode reads the meeting out of a Meet button's message, or "". The link
// is on whichever address the caller used (an organisation's own domain).
func (s *Server) callCode(body string) string {
	m := meetNoteRe.FindStringSubmatch(body)
	if m == nil {
		return ""
	}
	return m[1]
}

var meetNoteRe = regexp.MustCompile(`^Join the meeting: https?://[^/\s]+/meet/([a-z]{3}-[a-z]{4}-[a-z]{3})$`)

type call struct {
	code, event, room, caller, where string
	ringing                          map[string]bool // people whose devices ring
	timer                            *time.Timer
}

var calls = struct {
	sync.Mutex
	m map[string]*call // by meeting code
}{m: map[string]*call{}}

func callTag(room string) string { return "call:" + room }

// callRing rings one person's devices for a call.
func (s *Server) callRing(u *User, code, event, room, caller, where string) {
	calls.Lock()
	c := calls.m[code]
	if c == nil || c.event != event {
		if c != nil {
			c.timer.Stop()
		}
		c = &call{code: code, event: event, room: room, caller: caller, where: where, ringing: map[string]bool{}}
		c.timer = time.AfterFunc(callRingFor, func() { s.callOver(code, event) })
		calls.m[code] = c
	}
	c.ringing[u.ID] = true
	// Called again from the same conversation: this ring has taken the
	// earlier one's place (callTag), so that one's end must not stop it.
	for k, old := range calls.m {
		if old != c && old.room == room && old.ringing[u.ID] {
			delete(old.ringing, u.ID)
			if len(old.ringing) == 0 {
				old.timer.Stop()
				delete(calls.m, k)
			}
		}
	}
	calls.Unlock()
	s.pushTo(u.ID, "calls", pushMsg{Kind: "call", Ring: true, Title: caller + " is calling", Body: where, Tag: callTag(room), URL: "/meet/" + code})
}

// callAnswered stops the ringing on all of a person's devices: they joined
// the meeting, or declined. A device not in use is told why, quietly.
func (s *Server) callAnswered(code, userID string) {
	s.callStop(code, userID, "Answered on another device")
}

func (s *Server) callStop(code, userID, why string) {
	calls.Lock()
	c := calls.m[code]
	if c == nil || !c.ringing[userID] {
		calls.Unlock()
		return
	}
	delete(c.ringing, userID)
	if len(c.ringing) == 0 {
		c.timer.Stop()
		delete(calls.m, code)
	}
	calls.Unlock()
	s.pushTo(userID, "calls", pushMsg{Kind: "call", Close: true, Title: "Call from " + c.caller, Body: why, Tag: callTag(c.room), URL: "/meet/" + c.code})
}

// callOver turns the ringing of everyone who did not answer into a missed
// call: nobody answered in time, or the meeting ended.
func (s *Server) callOver(code, event string) {
	calls.Lock()
	c := calls.m[code]
	if c == nil || (event != "" && c.event != event) {
		calls.Unlock()
		return
	}
	c.timer.Stop()
	delete(calls.m, code)
	calls.Unlock()
	for uid := range c.ringing {
		s.pushTo(uid, "calls", pushMsg{Kind: "call", Title: "Missed call from " + c.caller, Body: c.where, Tag: callTag(c.room), URL: "/meet/" + c.code})
	}
}

// POST /api/push/calls/{code}/decline: Decline on one device stops the others.
func (s *Server) handleCallDecline(w http.ResponseWriter, r *http.Request, u *User) {
	s.callStop(r.PathValue("code"), u.ID, "Declined on another device")
	ok(w, map[string]bool{"ok": true})
}

// handleMeetEvents is the video engine's webhook: someone joining a meeting
// has answered its call; a meeting that ends ends its call. The engine signs
// each request with the API secret (a JWT whose sha256 claim is the body's).
func (s *Server) handleMeetEvents(w http.ResponseWriter, r *http.Request) {
	body, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil || !s.liveKitSigned(strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "), body) {
		fail(w, 401, "unsigned")
		return
	}
	var ev struct {
		Event string `json:"event"`
		Room  struct {
			Name string `json:"name"`
		} `json:"room"`
		Participant struct {
			Identity string `json:"identity"`
		} `json:"participant"`
	}
	json.Unmarshal(body, &ev)
	switch ev.Event {
	case "participant_joined":
		s.callAnswered(ev.Room.Name, ev.Participant.Identity)
	case "room_finished":
		s.callOver(ev.Room.Name, "")
	}
	ok(w, map[string]bool{"ok": true})
}

func (s *Server) liveKitSigned(tok string, body []byte) bool {
	parts := strings.Split(tok, ".")
	if len(parts) != 3 || s.cfg.LiveKitSecret == "" {
		return false
	}
	m := hmac.New(sha256.New, []byte(s.cfg.LiveKitSecret))
	m.Write([]byte(parts[0] + "." + parts[1]))
	sig, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil || !hmac.Equal(sig, m.Sum(nil)) {
		return false
	}
	raw, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return false
	}
	var claims struct {
		Iss    string `json:"iss"`
		Exp    int64  `json:"exp"`
		Sha256 string `json:"sha256"`
	}
	if json.Unmarshal(raw, &claims) != nil || claims.Iss != s.cfg.LiveKitKey || claims.Exp <= now() {
		return false
	}
	h := sha256.Sum256(body)
	return claims.Sha256 == base64.StdEncoding.EncodeToString(h[:]) || claims.Sha256 == base64.RawURLEncoding.EncodeToString(h[:])
}
