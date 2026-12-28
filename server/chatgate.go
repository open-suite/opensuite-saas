package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strings"
)

// The browser talks to the chat engine itself, with its own chat token, and
// the engine lets any account invite any other. So the two requests that
// invite someone do not go to the engine: nginx hands them to the app
// (deploy/nginx/opensuite.conf), which lets them through only between
// members of one organisation. Invitations are also checked where they are
// accepted, but that only binds a browser running this build; this binds
// every browser, and anything else holding a chat token.
//
// What the server itself asks of the engine (the demo's conversations, the
// public API) goes to the engine directly and has made the same check.

func (s *Server) routesChat(m *http.ServeMux) {
	m.HandleFunc("POST /api/chat/token", s.auth(s.handleChatToken))
	m.HandleFunc("POST /_matrix/client/{version}/createRoom", s.handleChatCreateRoom)
	m.HandleFunc("POST /_matrix/client/{version}/rooms/{room}/invite", s.handleChatInvite)
}

// mxFail answers as the chat engine would, so the app treats a refusal here
// like one from the engine (an unknown token makes it fetch the current one).
func mxFail(w http.ResponseWriter, code int, errcode, msg string) {
	writeJSON(w, code, map[string]string{"errcode": errcode, "error": msg})
}

// chatGate reads a request meant for the chat engine: who sent it, by their
// chat token, and its JSON body. Only the fields in allowed may be present.
func (s *Server) chatGate(w http.ResponseWriter, r *http.Request, allowed ...string) (*User, map[string]json.RawMessage) {
	if s.cfg.MatrixURL == "" {
		mxFail(w, 404, "M_UNRECOGNIZED", "Chat is not available on this server.")
		return nil, nil
	}
	tok, bearer := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	var u *User
	if bearer && tok != "" {
		u, _ = scanUser(s.r.QueryRow(`SELECT `+userCols+` FROM users u WHERE u.mx_token = ? AND u.status = 'active'`, tok))
	}
	if u == nil {
		mxFail(w, 401, "M_UNKNOWN_TOKEN", "Unknown access token.")
		return nil, nil
	}
	var in map[string]json.RawMessage
	if json.NewDecoder(io.LimitReader(r.Body, 256<<10)).Decode(&in) != nil {
		mxFail(w, 400, "M_BAD_JSON", "The request is not a JSON object.")
		return nil, nil
	}
	for key := range in {
		known := false
		for _, a := range allowed {
			known = known || a == key
		}
		if !known {
			mxFail(w, 403, "M_FORBIDDEN", "\""+key+"\" is not available here.")
			return nil, nil
		}
	}
	return u, in
}

// chatRelay passes a checked request on to the engine and returns its
// answer. The body is written again from what was checked, so the engine
// reads exactly that.
func (s *Server) chatRelay(w http.ResponseWriter, r *http.Request, in map[string]json.RawMessage) {
	ver := r.PathValue("version")
	if ver != "v3" && ver != "r0" {
		mxFail(w, 404, "M_UNRECOGNIZED", "Unknown chat API version.")
		return
	}
	var target string
	if room := r.PathValue("room"); room != "" {
		target = s.cfg.MatrixURL + "/_matrix/client/" + ver + "/rooms/" + url.PathEscape(room) + "/invite"
	} else {
		target = s.cfg.MatrixURL + "/_matrix/client/" + ver + "/createRoom"
	}
	body, _ := json.Marshal(in)
	req, err := http.NewRequestWithContext(r.Context(), r.Method, target, bytes.NewReader(body))
	if err != nil {
		mxFail(w, 500, "M_UNKNOWN", "Chat could not do that.")
		return
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", r.Header.Get("Authorization"))
	res, err := s.http.Do(req)
	if err != nil {
		mxFail(w, 502, "M_UNKNOWN", "Chat is not responding.")
		return
	}
	defer res.Body.Close()
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(res.StatusCode)
	io.Copy(w, io.LimitReader(res.Body, 1<<20))
}

// A new conversation is private and its first members are colleagues. The
// fields are the ones the app sends (lib/matrix.js); anything else a room
// can be created with (public rooms, aliases, initial state, invitations by
// mail address) is refused.
func (s *Server) handleChatCreateRoom(w http.ResponseWriter, r *http.Request) {
	u, in := s.chatGate(w, r, "preset", "name", "is_direct", "invite")
	if u == nil {
		return
	}
	var preset string
	var invite []string
	if json.Unmarshal(in["preset"], &preset) != nil || (preset != "private_chat" && preset != "trusted_private_chat") {
		mxFail(w, 403, "M_FORBIDDEN", "Conversations are private.")
		return
	}
	if raw, given := in["invite"]; given && json.Unmarshal(raw, &invite) != nil {
		mxFail(w, 400, "M_BAD_JSON", "\"invite\" is a list of user ids.")
		return
	}
	for _, id := range invite {
		if !s.isColleague(u.OrgID, id) {
			mxFail(w, 403, "M_FORBIDDEN", "You can only start a conversation with people in your organisation.")
			return
		}
	}
	s.chatRelay(w, r, in)
}

func (s *Server) handleChatInvite(w http.ResponseWriter, r *http.Request) {
	u, in := s.chatGate(w, r, "user_id")
	if u == nil {
		return
	}
	var id string
	if json.Unmarshal(in["user_id"], &id) != nil || !s.isColleague(u.OrgID, id) {
		mxFail(w, 403, "M_FORBIDDEN", "You can only add people in your organisation.")
		return
	}
	s.chatRelay(w, r, in)
}
