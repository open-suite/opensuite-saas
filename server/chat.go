package main

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha1"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"io"
	"log"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"sync"
	"time"
)

// The chat engine is a Matrix homeserver that never shows a login page. We
// vouch for people with short-lived signed assertions; the homeserver creates
// the account on first use and returns an access token the browser then uses
// directly against /_matrix on our own origin.
//
// The engine knows nothing of organisations: every account on it can reach
// every other. The boundary is kept here. Whoever holds a name is that
// account (chatLocalFor, the unique index), a conversation is only ever
// started with, and an invitation only ever accepted from, a member of one's
// own organisation (chatgate.go, chatAccept, chatRooms, applySync in
// lib/matrix.js), and ending a person's sessions ends their chat sessions
// (chatRevoke).

const chatDevice = "OPENSUITE"

// chatAdminUser is our service account on the engine, a server admin there.
// No member can hold its name: theirs contain "=" (chatLocalFor), and a
// database from before that is checked at startup (chatSeparate).
const chatAdminUser = "opensuite-service"

// chatLocalFor names a new member's chat account after their id, which never
// changes and is never given out twice. An address cannot contain "=", so no
// address, whatever it looks like, leads to another member's name or to the
// service account's. Accounts made before 2026-12-22 keep the name they had
// (their address, with "_" for "@" off the shared mail domain) and with it
// their conversations; those names are made of letters, digits, ".", "_" and
// "-" only, so an old name and a new one are never the same.
func chatLocalFor(userID string) string { return "u=" + userID }

// chatClosedKey marks, in kv, a chat name that more than one member held:
// the engine account behind it is signed out everywhere (chatSettle).
const chatClosedKey = "chat-closed:"

func init() {
	migrations = append(migrations, func(w *sql.DB) error {
		// mx_revoke counts the times a person's chat sessions were to be
		// ended and the engine has not confirmed it yet (chatRevoke).
		if err := ensureColumn(w, "users", "mx_revoke", "INTEGER NOT NULL DEFAULT 0"); err != nil {
			return err
		}
		if err := chatSeparate(w); err != nil {
			return err
		}
		_, err := w.Exec(`CREATE UNIQUE INDEX IF NOT EXISTS users_mx_local ON users(mx_local) WHERE mx_local != ''`)
		return err
	})
}

// chatSeparate is the check for a database from before chat names were
// unique: a name held by more than one member, or the service account's name
// held by a member, means each of them could act as the same chat account.
// It is reported in the log, every holder gets a name of their own, and the
// name is marked so the account behind it is signed out everywhere. Nobody
// keeps it: which holder it belonged to cannot be told from here. To give it
// back to its owner once that is known, set their mx_local to the name
// (and mx_token to ”) and restart.
func chatSeparate(w *sql.DB) error {
	rows, err := w.Query(`SELECT id, mx_local, email, created FROM users WHERE mx_local = ?1 OR mx_local IN
		(SELECT mx_local FROM users WHERE mx_local != '' GROUP BY mx_local HAVING count(*) > 1) ORDER BY mx_local, created, id`, chatAdminUser)
	if err != nil {
		return err
	}
	type holder struct{ id, email string }
	shared := map[string][]holder{}
	said := map[string][]string{}
	for rows.Next() {
		var h holder
		var name string
		var created int64
		rows.Scan(&h.id, &name, &h.email, &created)
		shared[name] = append(shared[name], h)
		said[name] = append(said[name], h.email+" (added "+time.Unix(created, 0).UTC().Format("2006-01-02")+")")
	}
	rows.Close()
	if len(shared) == 0 {
		return nil
	}
	tx, err := w.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	names := make([]string, 0, len(shared))
	for name := range shared {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		who := strings.Join(said[name], ", ")
		if name == chatAdminUser {
			log.Printf("chat: SHARED NAME: %s held the chat service account's name %q, which administers the chat engine. They now have chat accounts of their own and the service account is being signed out everywhere; review what was done with it.", who, name)
		} else {
			log.Printf("chat: SHARED NAME: the chat account %q was held by %s, so each could read and write as it. They now have chat accounts of their own; the shared one is being signed out everywhere and belongs to nobody.", name, who)
		}
		if _, err := tx.Exec(`INSERT OR REPLACE INTO kv(k, v) VALUES(?, ?)`, chatClosedKey+name, who); err != nil {
			return err
		}
		for _, h := range shared[name] {
			if _, err := tx.Exec(`UPDATE users SET mx_local = ?, mx_token = '' WHERE id = ?`, chatLocalFor(h.id), h.id); err != nil {
				return err
			}
		}
	}
	return tx.Commit()
}

func (s *Server) mxid(local string) string {
	if local == "" {
		return ""
	}
	return "@" + local + ":" + s.cfg.MatrixName
}

// colleagueName tells whether a chat id is a member of the organisation, and
// their name there.
func (s *Server) colleagueName(orgID, mxid string) (string, bool) {
	local, server, _ := strings.Cut(mxid, ":")
	if !strings.HasPrefix(local, "@") || len(local) < 2 || server != s.cfg.MatrixName {
		return "", false
	}
	var name string
	err := s.r.QueryRow(`SELECT name FROM users WHERE org_id = ? AND mx_local = ?`, orgID, local[1:]).Scan(&name)
	return name, err == nil
}

func (s *Server) isColleague(orgID, mxid string) bool {
	_, found := s.colleagueName(orgID, mxid)
	return found
}

// externalName is how someone outside the organisation is called. The name
// is the one they gave themselves on the chat engine, so it is marked: it
// must not pass for a colleague's.
func externalName(mxid, display string) string {
	if display = strings.TrimSpace(display); display == "" {
		display = strings.TrimPrefix(strings.SplitN(mxid, ":", 2)[0], "@")
	}
	return display + " (external)"
}

func (s *Server) matrix(ctx context.Context, method, path, token string, body, out any) (int, error) {
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, s.cfg.MatrixURL+path, rd)
	if err != nil {
		return 0, err
	}
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	res, err := s.http.Do(req)
	if err != nil {
		return 0, err
	}
	defer res.Body.Close()
	// A first sync of someone in many conversations is the largest answer.
	b, _ := io.ReadAll(io.LimitReader(res.Body, 32<<20))
	if out != nil && res.StatusCode < 300 {
		json.Unmarshal(b, out)
	}
	if res.StatusCode >= 300 {
		return res.StatusCode, errf("matrix %s %s: %d %s", method, path, res.StatusCode, b)
	}
	return res.StatusCode, nil
}

// chatToken logs a localpart in (creating it if new) and returns a token.
// Tokens it returned before stay valid: only chatSignOutAll ends them.
func (s *Server) chatToken(ctx context.Context, local string) (string, error) {
	t := now()
	assertion := signHS256([]byte(s.cfg.MatrixSecret), map[string]any{
		"sub": local, "iss": "opensuite", "aud": "chat", "nbf": t - 30, "exp": t + 120,
	})
	var out struct {
		AccessToken string `json:"access_token"`
	}
	_, err := s.matrix(ctx, "POST", "/_matrix/client/v3/login", "", map[string]any{
		"type": "org.matrix.login.jwt", "token": assertion,
		"device_id": chatDevice, "initial_device_display_name": "Open Suite",
	}, &out)
	if err == nil && out.AccessToken == "" {
		err = errf("matrix login as %s: no token", local)
	}
	return out.AccessToken, err
}

// chatTurns lets one thing at a time change a person's chat sessions (user
// id -> a one-place channel): a token is never handed out while the sessions
// before it are still being ended, and two requests for a token settle on
// one.
var chatTurns sync.Map

// chatTurn waits for the person's turn. The caller calls done when finished.
func chatTurn(ctx context.Context, userID string) (done func(), ok bool) {
	v, _ := chatTurns.LoadOrStore(userID, make(chan struct{}, 1))
	turn := v.(chan struct{})
	select {
	case turn <- struct{}{}:
		return func() { <-turn }, true
	case <-ctx.Done():
		return nil, false
	}
}

// chatEnsure leaves u with a chat token that works, or none if the engine
// cannot give one now. The stored token is the one, unless there is none or
// it is bad (the engine refused it): then the person is logged in again.
// Sessions that were to be ended (chatRevoke) are ended first.
func (s *Server) chatEnsure(ctx context.Context, u *User, bad string) {
	if s.cfg.MatrixURL == "" || u.MxLocal == "" {
		return
	}
	u.MxToken = ""
	done, ok := chatTurn(ctx, u.ID)
	if !ok {
		return
	}
	defer done()
	if !s.chatEnd(ctx, u) {
		return
	}
	var stored string
	s.r.QueryRow(`SELECT mx_token FROM users WHERE id = ?`, u.ID).Scan(&stored)
	if stored != "" && stored != bad {
		u.MxToken = stored
		return
	}
	tok, err := s.chatToken(ctx, u.MxLocal)
	if err != nil {
		log.Printf("chat: provisioning %s: %v", u.Email, err)
		return
	}
	// Asked to end the sessions meanwhile: this one goes with them, and the
	// next turn makes another.
	if res, err := s.w.Exec(`UPDATE users SET mx_token = ? WHERE id = ? AND mx_revoke = 0`, tok, u.ID); err != nil {
		return
	} else if n, _ := res.RowsAffected(); n == 0 {
		return
	}
	u.MxToken = tok
	s.chatSetName(u)
	// A pusher belongs to the session that made it: a new one is set again.
	var subs int
	if s.r.QueryRow(`SELECT count(*) FROM push_subs WHERE user_id = ?`, u.ID).Scan(&subs); subs > 0 {
		go s.chatPusherSync(u.ID)
	}
}

// handleChatToken gives a browser the current chat token: after its own was
// rejected (bad), or after it ended the person's sessions itself (a changed
// password). If another browser already renewed it, that one is returned, so
// several open sessions settle on a single token instead of evicting each
// other in turn.
func (s *Server) handleChatToken(w http.ResponseWriter, r *http.Request, u *User) {
	var in struct{ Bad string }
	readJSON(r, &in)
	ctx, cancel := context.WithTimeout(r.Context(), 8*time.Second)
	defer cancel()
	s.chatEnsure(ctx, u, in.Bad)
	if u.MxToken == "" {
		fail(w, 503, "Chat is not available right now.")
		return
	}
	ok(w, map[string]string{"token": u.MxToken})
}

func (s *Server) chatSetName(u *User) {
	if s.cfg.MatrixURL == "" || u.MxToken == "" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	s.matrix(ctx, "PUT", "/_matrix/client/v3/profile/"+url.PathEscape(s.mxid(u.MxLocal))+"/displayname", u.MxToken,
		map[string]string{"displayname": u.Name}, nil)
}

// chatSignOutAll ends every session of a chat account, on every device. A
// new login does not end the earlier ones (the engine keeps each token it
// gave out), so this is the only way a token stops working. It needs no
// stored token: it logs in for one. An account the engine has closed has no
// sessions left.
func (s *Server) chatSignOutAll(ctx context.Context, local string) error {
	tok, err := s.chatToken(ctx, local)
	if err != nil {
		if strings.Contains(err.Error(), "M_USER_DEACTIVATED") {
			return nil
		}
		return err
	}
	_, err = s.matrix(ctx, "POST", "/_matrix/client/v3/logout/all", tok, map[string]any{}, nil)
	return err
}

// chatRevoke ends a person's chat sessions. It is called wherever their
// sessions here are ended (sign-out, a changed or reset password, a
// suspension): the chat token is in the browser beside the session, and
// would otherwise outlive it. The request is written to the person's row at
// once and only taken off when the engine has confirmed; chatWatch tries
// again for as long as it has not.
func (s *Server) chatRevoke(userID string) {
	if s.cfg.MatrixURL == "" {
		return
	}
	s.w.Exec(`UPDATE users SET mx_token = '', mx_revoke = mx_revoke + 1 WHERE id = ? AND mx_local != ''`, userID)
	go s.chatRevokeRun(userID)
}

// chatEnd ends the sessions chatRevoke asked to end, in the person's turn
// (chatTurn), and reports whether none are left to end.
func (s *Server) chatEnd(ctx context.Context, u *User) bool {
	var asked int
	s.r.QueryRow(`SELECT mx_revoke FROM users WHERE id = ?`, u.ID).Scan(&asked)
	if asked == 0 {
		return true
	}
	if err := s.chatSignOutAll(ctx, u.MxLocal); err != nil {
		log.Printf("chat: the chat sessions of %s are not ended yet, trying again: %v", u.Email, err)
		return false
	}
	// Asked again meanwhile: that request stays, and is done in its turn.
	res, err := s.w.Exec(`UPDATE users SET mx_revoke = 0 WHERE id = ? AND mx_revoke = ?`, u.ID, asked)
	if err != nil {
		return false
	}
	n, _ := res.RowsAffected()
	return n == 1
}

// chatRevokeRun does what chatRevoke asked for. Someone still active then
// gets a new session, and their devices' notifications back (the engine drops
// a pusher with its session); someone suspended gets none until they are
// active and sign in again.
func (s *Server) chatRevokeRun(userID string) {
	u := s.userByID(userID)
	if u == nil || u.MxLocal == "" {
		return
	}
	ctx, cancel := context.WithTimeout(s.lifetime(), 20*time.Second)
	defer cancel()
	if u.Status == "active" {
		s.chatEnsure(ctx, u, "")
		return
	}
	if done, ok := chatTurn(ctx, userID); ok {
		s.chatEnd(ctx, u)
		done()
	}
}

// chatWatch finishes, at startup and every minute, what the engine has not
// confirmed yet.
func (s *Server) chatWatch(ctx context.Context) {
	if s.cfg.MatrixURL == "" {
		return
	}
	t := time.NewTicker(time.Minute)
	defer t.Stop()
	for {
		s.chatSettle(ctx)
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

// chatSettle signs out the accounts behind names that were shared
// (chatSeparate) and ends the sessions chatRevoke could not.
func (s *Server) chatSettle(ctx context.Context) {
	for _, key := range s.column(`SELECT k FROM kv WHERE substr(k, 1, length(?1)) = ?1`, chatClosedKey) {
		name := strings.TrimPrefix(key, chatClosedKey)
		c, cancel := context.WithTimeout(ctx, 20*time.Second)
		err := s.chatSignOutAll(c, name)
		cancel()
		if err != nil {
			log.Printf("chat: the shared chat account %q is not signed out yet, trying again: %v", name, err)
			continue
		}
		if name == chatAdminUser {
			chatAdmin.mu.Lock()
			chatAdmin.token = ""
			chatAdmin.mu.Unlock()
		}
		s.w.Exec(`DELETE FROM kv WHERE k = ?`, key)
		log.Printf("chat: the shared chat account %q is signed out everywhere", name)
	}
	for _, id := range s.column(`SELECT id FROM users WHERE mx_revoke > 0`) {
		if ctx.Err() != nil {
			return
		}
		s.chatRevokeRun(id)
	}
}

// column reads a one-column answer.
func (s *Server) column(query string, args ...any) []string {
	var out []string
	rows, err := s.r.Query(query, args...)
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var v string
		rows.Scan(&v)
		out = append(out, v)
	}
	return out
}

var chatAdmin struct {
	mu    sync.Mutex
	token string
}

// chatAdminToken returns a token for our service account on the homeserver,
// registering it as a server admin the first time.
func (s *Server) chatAdminToken(ctx context.Context) (string, error) {
	chatAdmin.mu.Lock()
	defer chatAdmin.mu.Unlock()
	if chatAdmin.token != "" {
		return chatAdmin.token, nil
	}
	var nonce struct {
		Nonce string `json:"nonce"`
	}
	if _, err := s.matrix(ctx, "GET", "/_synapse/admin/v1/register", "", nil, &nonce); err == nil && nonce.Nonce != "" {
		pw := s.deriveHex("chat-admin-password")
		mac := hmac.New(sha1.New, []byte(s.cfg.MatrixSecret))
		mac.Write([]byte(nonce.Nonce + "\x00" + chatAdminUser + "\x00" + pw + "\x00admin"))
		// "User already exists" on later runs is expected.
		s.matrix(ctx, "POST", "/_synapse/admin/v1/register", "", map[string]any{
			"nonce": nonce.Nonce, "username": chatAdminUser, "password": pw, "admin": true, "mac": hex.EncodeToString(mac.Sum(nil)),
		}, nil)
	}
	tok, err := s.chatToken(ctx, chatAdminUser)
	if err != nil {
		return "", err
	}
	chatAdmin.token = tok
	return tok, nil
}

// chatDeactivate permanently closes a removed person's chat account. An
// account the engine does not know (they never opened chat) is closed too.
func (s *Server) chatDeactivate(ctx context.Context, u *User) error {
	tok, err := s.chatAdminToken(ctx)
	if err != nil {
		return err
	}
	code, err := s.matrix(ctx, "POST", "/_synapse/admin/v1/deactivate/"+url.PathEscape(s.mxid(u.MxLocal)), tok, map[string]any{"erase": false}, nil)
	if err != nil && code == 404 && strings.Contains(err.Error(), "M_NOT_FOUND") {
		return nil
	}
	if code == 401 {
		// Our service token was revoked; the next try signs in again.
		chatAdmin.mu.Lock()
		chatAdmin.token = ""
		chatAdmin.mu.Unlock()
	}
	return err
}

// provision makes sure a person exists in the chat and mail engines. It is
// safe to call repeatedly and never blocks sign-in for long.
func (s *Server) provision(u *User) {
	if u == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
	defer cancel()
	var wg sync.WaitGroup
	if u.MxToken == "" {
		wg.Add(1)
		go func() { defer wg.Done(); s.chatEnsure(ctx, u, "") }()
	}
	if !u.MailReady {
		wg.Add(1)
		go func() { defer wg.Done(); s.mailEnsureAccount(ctx, u) }()
	}
	wg.Wait()
}
