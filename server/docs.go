package main

import (
	"context"
	"database/sql"
	"encoding/base64"
	"math"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
)

type Doc struct {
	ID      string  `json:"id"`
	Kind    string  `json:"kind"` // one of docKinds
	Title   string  `json:"title"`
	Folder  string  `json:"folder"` // the folder it is filed in; "" is the owner's top level
	Access  string  `json:"access"` // private | org
	Owner   string  `json:"owner"`
	Role    string  `json:"role"` // owner | edit | comment | view
	Created int64   `json:"created"`
	Updated int64   `json:"updated"`
	Trashed int64   `json:"trashed,omitempty"`
	Shares  []Share `json:"shares"`
}

// Share is one person (User) or one group (Group) an item is shared with.
type Share struct {
	User  string `json:"user,omitempty"`
	Group string `json:"group,omitempty"`
	Role  string `json:"role"`
}

// docKinds are the editors a document can belong to.
var docKinds = map[string]bool{"doc": true, "sheet": true, "slides": true}

// docList returns every document the user can open, newest first. A document
// filed in a folder is also open to whoever can open that folder.
func (s *Server) docList(u *User) []Doc {
	out := []Doc{}
	rows, err := s.r.Query(`SELECT d.id, d.kind, d.title, d.folder_id, d.access, d.owner_id, d.created, d.updated, d.trashed, coalesce(sh.role, ''), `+docViaGroups+` AS via
		FROM docs d LEFT JOIN doc_shares sh ON sh.doc_id = d.id AND sh.user_id = ?1
		WHERE d.org_id = ?2 AND (d.owner_id = ?1 OR d.access = 'org' OR sh.user_id IS NOT NULL OR d.folder_id != '' OR via != '')
		ORDER BY d.updated DESC LIMIT 2000`, u.ID, u.OrgID)
	if err != nil {
		return out
	}
	var tree *nodeTree
	idx := map[string]int{}
	for rows.Next() {
		var d Doc
		var share, via string
		rows.Scan(&d.ID, &d.Kind, &d.Title, &d.Folder, &d.Access, &d.Owner, &d.Created, &d.Updated, &d.Trashed, &share, &via)
		d.Role = roleOf(u, d.Owner, d.Access, bestRole(share, via))
		d.Shares = []Share{}
		if d.Folder != "" {
			if tree == nil {
				tree = s.nodeTree(u)
			}
			role, usable := tree.folder(d.Folder)
			if usable {
				d.Role = bestRole(d.Role, role)
			} else if tree.nodes[d.Folder] != nil && (d.Owner != u.ID || role == "owner") {
				continue // its folder is in the trash
			}
		}
		if d.Role == "" || (d.Trashed > 0 && d.Role != "owner") {
			continue
		}
		idx[d.ID] = len(out)
		out = append(out, d)
	}
	rows.Close()
	for id, list := range s.orgShares(docShareTables, "docs", u.OrgID) {
		if i, found := idx[id]; found {
			out[i].Shares = list
		}
	}
	return out
}

func roleOf(u *User, owner, access, share string) string {
	switch {
	case owner == u.ID:
		return "owner"
	case share == "edit" || access == "org":
		return "edit"
	case share == "comment":
		return "comment"
	case share == "view":
		return "view"
	}
	return ""
}

// docRole answers "may this user open this document, and how": as its
// owner, through the organisation, shared by name or with a group they are
// in, or through the folder it is filed in.
func (s *Server) docRole(u *User, id string) (role, kind string) {
	var owner, access, share, via, folder string
	var trashed int64
	err := s.r.QueryRow(`SELECT d.owner_id, d.access, d.kind, d.trashed, d.folder_id, coalesce(sh.role, ''), `+docViaGroups+` FROM docs d
		LEFT JOIN doc_shares sh ON sh.doc_id = d.id AND sh.user_id = ?1 WHERE d.id = ?2 AND d.org_id = ?3`, u.ID, id, u.OrgID).
		Scan(&owner, &access, &kind, &trashed, &folder, &share, &via)
	if err != nil {
		return "", ""
	}
	role = roleOf(u, owner, access, bestRole(share, via))
	if folder != "" && role != "owner" {
		inherited, _, _ := s.nodeRole(u, folder)
		role = bestRole(role, inherited)
	}
	return role, kind
}

// canEdit: may change the content, its title and its history.
func canEdit(role string) bool { return role == "owner" || role == "edit" }

// canWrite: may send updates on the live connection. A commenter's comments
// and suggestions live inside a text document's own state, so a commenter
// writes too; the app keeps a commenter out of the text itself. The server
// never parses documents and cannot tell the two apart, so "comment" is a
// courtesy between colleagues, not a security boundary. Spreadsheets have no
// comments, so there a commenter only reads.
func canWrite(role, kind string) bool {
	return canEdit(role) || (role == "comment" && kind == "doc")
}

func (s *Server) handleDocList(w http.ResponseWriter, r *http.Request, u *User) { ok(w, s.docList(u)) }

func (s *Server) handleDocCreate(w http.ResponseWriter, r *http.Request, u *User) {
	var in struct{ ID, Kind, Title, Snapshot, Folder string }
	if readJSON(r, &in) != nil || !docKinds[in.Kind] {
		fail(w, 400, "bad request")
		return
	}
	var snap []byte
	if in.Snapshot != "" {
		b, err := base64.StdEncoding.DecodeString(in.Snapshot)
		if err != nil {
			fail(w, 400, "bad snapshot")
			return
		}
		snap = b
	}
	d, code, msg := s.createDoc(u, in.ID, in.Kind, in.Title, in.Folder, snap)
	if code != 0 {
		fail(w, code, msg)
		return
	}
	ok(w, d)
}

// createDoc files a new document, optionally starting from a snapshot. The
// app may mint the id so a new document opens before the server has
// answered; otherwise one is made here.
func (s *Server) createDoc(u *User, id, kind, title, folder string, snap []byte) (*Doc, int, string) {
	if !docKinds[kind] {
		return nil, 400, "bad request"
	}
	if code, msg := s.placeIn(u, folder); code != 0 {
		return nil, code, msg
	}
	if len(id) != 14 || strings.Trim(id, idAlphabet) != "" {
		id = newID(14)
	}
	var seq int64
	if len(snap) > 0 {
		seq = 1
	}
	title = strings.TrimSpace(title)
	if len(title) > 200 {
		title = title[:200]
	}
	t := now()
	tx, err := s.w.Begin()
	if err == nil {
		defer tx.Rollback()
		_, err = tx.Exec(`INSERT INTO docs(id, org_id, owner_id, kind, title, folder_id, created, updated, seq) VALUES(?,?,?,?,?,?,?,?,?)`,
			id, u.OrgID, u.ID, kind, title, folder, t, t, seq)
	}
	if err == nil && seq > 0 {
		_, err = tx.Exec(setSnap, id, seq, snap)
	}
	if err == nil {
		err = tx.Commit()
	}
	if err != nil {
		return nil, 409, "That document already exists."
	}
	s.drive.changed(u.OrgID)
	return &Doc{ID: id, Kind: kind, Title: title, Folder: folder, Access: "private", Owner: u.ID, Role: "owner", Created: t, Updated: t, Shares: []Share{}}, 0, ""
}

func (s *Server) handleDocUpdate(w http.ResponseWriter, r *http.Request, u *User) {
	id := r.PathValue("id")
	role, _ := s.docRole(u, id)
	if !canEdit(role) {
		fail(w, 403, "You can't change this document.")
		return
	}
	var in struct {
		Title   *string
		Folder  *string
		Access  *string
		Trashed *bool
		Shares  *[]Share
	}
	if readJSON(r, &in) != nil {
		fail(w, 400, "bad request")
		return
	}
	if in.Folder != nil {
		// Filing a document somewhere else: into a folder the caller may add
		// to, or back to the top level of whoever owns it.
		var owner, from string
		s.r.QueryRow(`SELECT owner_id, folder_id FROM docs WHERE id = ?`, id).Scan(&owner, &from)
		if from != *in.Folder {
			if code, msg := s.mayMove(u, role, owner, from, *in.Folder); code != 0 {
				fail(w, code, msg)
				return
			}
			s.w.Exec(`UPDATE docs SET folder_id = ? WHERE id = ?`, *in.Folder, id)
		}
	}
	if in.Title != nil {
		title := strings.TrimSpace(*in.Title)
		if len(title) > 200 {
			title = title[:200]
		}
		s.w.Exec(`UPDATE docs SET title = ?, updated = ? WHERE id = ?`, title, now(), id)
		s.hub.notify(id, append([]byte{msgTitle}, title...))
	}
	if role == "owner" {
		if in.Access != nil && (*in.Access == "private" || *in.Access == "org") {
			s.w.Exec(`UPDATE docs SET access = ? WHERE id = ?`, *in.Access, id)
		}
		if in.Trashed != nil {
			t := int64(0)
			if *in.Trashed {
				t = now()
			}
			s.w.Exec(`UPDATE docs SET trashed = ? WHERE id = ?`, t, id)
		}
		if in.Shares != nil {
			tx, err := s.w.Begin()
			if err == nil {
				writeShares(tx, docShareTables, id, u.OrgID, *in.Shares, "edit", "comment", "view")
				tx.Commit()
			}
		}
		if in.Access != nil || in.Shares != nil {
			s.hub.rejoin(id, u.ID)
		}
	}
	s.drive.changed(u.OrgID)
	ok(w, map[string]bool{"ok": true})
}

func (s *Server) handleDocDelete(w http.ResponseWriter, r *http.Request, u *User) {
	id := r.PathValue("id")
	if role, _ := s.docRole(u, id); role != "owner" {
		fail(w, 403, "Only the owner can delete this document.")
		return
	}
	s.w.Exec(`DELETE FROM docs WHERE id = ?`, id)
	s.w.Exec(`DELETE FROM doc_updates WHERE doc_id = ?`, id)
	s.w.Exec(`DELETE FROM doc_versions WHERE doc_id = ?`, id)
	s.w.Exec(`DELETE FROM doc_editors WHERE doc_id = ?`, id)
	s.drive.changed(u.OrgID)
	ok(w, map[string]bool{"ok": true})
}

// ---------------------------------------------------------------------------
// Live sync. The server is deliberately ignorant of document formats: a
// document is a snapshot plus an ordered log of opaque updates. Text documents
// send Yjs updates (order-free), spreadsheets send engine diffs (ordered); the
// server gives every update a sequence number, stores it and fans it out.
// Each update starts with an 8-byte id chosen by its author so a resend is
// recognised instead of applied twice, however much later it comes
// (docops.go). An ordered update also says which sequence it was built on.

const (
	msgUpdate    = 1  // c->s: opid+data          s->c: seq, opid+data
	msgAwareness = 2  // c->s: payload            s->c: peer, payload
	msgSnapshot  = 3  // c->s: seq, state
	msgSynced    = 4  // s->c: seq
	msgAck       = 5  // s->c: seq, opid
	msgBase      = 6  // s->c: seq, state
	msgLeave     = 7  // s->c: peer
	msgHello     = 8  // s->c: peer, canEdit
	msgTitle     = 9  // s->c: title
	msgEdit      = 11 // c->s: base seq, opid+data  (an ordered update; fanned out as msgUpdate)
	msgStale     = 12 // s->c: opid                 (that update was refused: built on a state too old)
)

type Hub struct {
	s     *Server
	mu    sync.Mutex
	rooms map[string]*room
	ids   atomic.Uint64
}

type room struct {
	id      string
	holds   int // callers between Hub.room and Hub.release; guarded by Hub.mu
	mu      sync.Mutex
	seq     int64
	peers   map[*peer]struct{}
	ordered bool  // its updates are order-dependent (orderedKinds)
	floor   int64 // docs.op_floor: update ids below this may be forgotten

	// Version history bookkeeping (versions.go).
	updated int64               // when the last update was stored
	verAt   int64               // when the newest version was taken
	verSeq  int64               // the sequence the newest version covers
	editors map[string]struct{} // who has edited since then
}

type peer struct {
	id   uint64
	user string
	out  chan []byte
	conn *websocket.Conn
	edit bool
	base int64 // what its msgUpdates are built on (handleDocSync); guarded by room.mu
}

// noBase is the base of an update that names none: its connection's.
const noBase = -1

func newHub(s *Server) *Hub { return &Hub{s: s, rooms: map[string]*room{}} }

// room returns the one live room for a document. Every call is paired with
// release, and the room is kept until the last holder lets go, so two callers
// can never end up with separate rooms (and sequence counters) for one
// document.
func (h *Hub) room(id string) *room {
	h.mu.Lock()
	defer h.mu.Unlock()
	if rm := h.rooms[id]; rm != nil {
		rm.holds++
		return rm
	}
	rm := &room{id: id, holds: 1, peers: map[*peer]struct{}{}}
	var kind string
	h.s.r.QueryRow(`SELECT seq, updated, created, kind, op_floor FROM docs WHERE id = ?`, id).Scan(&rm.seq, &rm.updated, &rm.verAt, &kind, &rm.floor)
	rm.ordered = orderedKinds[kind]
	h.s.loadVersionState(rm)
	h.rooms[id] = rm
	return rm
}

func (h *Hub) release(rm *room) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if rm.holds--; rm.holds == 0 {
		delete(h.rooms, rm.id)
	}
}

// evict disconnects everyone working on these documents, which have just been
// deleted from under them (a demo reset). Their editors reconnect, are
// refused, and drop the document.
func (h *Hub) evict(ids []string) {
	h.mu.Lock()
	var open []*room
	for _, id := range ids {
		if rm := h.rooms[id]; rm != nil {
			open = append(open, rm)
		}
	}
	h.mu.Unlock()
	var conns []*websocket.Conn
	for _, rm := range open {
		rm.mu.Lock()
		for p := range rm.peers {
			conns = append(conns, p.conn)
		}
		rm.mu.Unlock()
	}
	for _, c := range conns {
		c.CloseNow()
	}
}

// rejoin disconnects everyone but its owner from a document whose sharing has
// just changed. A connection's right to write is fixed when it opens, so each
// editor reconnects (resuming from its sequence number) and is told its new
// role in the hello.
func (h *Hub) rejoin(id, by string) {
	h.mu.Lock()
	rm := h.rooms[id]
	h.mu.Unlock()
	if rm == nil {
		return
	}
	rm.mu.Lock()
	var conns []*websocket.Conn
	for p := range rm.peers {
		if p.user != by {
			conns = append(conns, p.conn)
		}
	}
	rm.mu.Unlock()
	for _, c := range conns {
		go c.Close(websocket.StatusServiceRestart, "access changed") // the handshake waits on the peer
	}
}

// notify sends a server-originated message to everyone in a room, if open.
func (h *Hub) notify(id string, msg []byte) {
	h.mu.Lock()
	rm := h.rooms[id]
	h.mu.Unlock()
	if rm == nil {
		return
	}
	rm.mu.Lock()
	defer rm.mu.Unlock()
	for p := range rm.peers {
		p.send(msg)
	}
}

// send never blocks the room: a peer that cannot keep up is disconnected and
// will resume from its last sequence number.
func (p *peer) send(msg []byte) {
	select {
	case p.out <- msg:
	default:
		p.conn.Close(websocket.StatusPolicyViolation, "slow")
	}
}

func (s *Server) handleDocSync(w http.ResponseWriter, r *http.Request, u *User) {
	id := r.PathValue("id")
	role, kind := s.docRole(u, id)
	if role == "" {
		fail(w, 403, "no access")
		return
	}
	since, _ := strconv.ParseInt(r.URL.Query().Get("since"), 10, 64)
	epoch := s.timeline(r, &since) // a copy from before a restore is not resumed (epoch.go)
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{CompressionMode: websocket.CompressionDisabled})
	if err != nil {
		return
	}
	defer conn.CloseNow()
	conn.SetReadLimit(64 << 20)
	ctx := r.Context()

	rm := s.hub.room(id)
	p := &peer{id: s.hub.ids.Add(1), user: u.ID, out: make(chan []byte, 512), conn: conn, edit: canWrite(role, kind)}

	// Collect the backlog and join the room atomically so no update falls in
	// the gap between "read history" and "receive live".
	rm.mu.Lock()
	// An msgUpdate carries no base. Whatever a device sends on this
	// connection it built on the sequence it asked to resume from, or on
	// something newer, so that is the base of its msgUpdates (an app from
	// before msgEdit sends spreadsheet edits that way). A device that says
	// it is ahead of the server has no base the server knows.
	p.base = since
	if since > rm.seq {
		p.base = -1
	}
	var backlog [][]byte
	var snap []byte
	var snapSeq int64
	s.r.QueryRow(`SELECT data, seq FROM doc_snaps WHERE doc_id = ?`, id).Scan(&snap, &snapSeq)
	if since < snapSeq || since > rm.seq {
		since = 0
		if snapSeq > 0 {
			backlog = append(backlog, append(varint([]byte{msgBase}, uint64(snapSeq)), snap...))
			since = snapSeq
		} else {
			backlog = append(backlog, varint([]byte{msgBase}, 0))
		}
	}
	rows, err := s.r.Query(`SELECT seq, data FROM doc_updates WHERE doc_id = ? AND seq > ? ORDER BY seq`, id, since)
	if err == nil {
		for rows.Next() {
			var seq int64
			var data []byte
			rows.Scan(&seq, &data)
			backlog = append(backlog, append(varint([]byte{msgUpdate}, uint64(seq)), data...))
		}
		rows.Close()
	}
	backlog = append(backlog, varint([]byte{msgSynced}, uint64(rm.seq)))
	rm.peers[p] = struct{}{}
	textFresh := s.textFresh(id, rm.seq)
	rm.mu.Unlock()

	defer func() {
		rm.mu.Lock()
		delete(rm.peers, p)
		bye := varint([]byte{msgLeave}, p.id)
		for o := range rm.peers {
			o.send(bye)
		}
		rm.mu.Unlock()
		s.hub.release(rm)
	}()

	go func() {
		write := func(msg []byte) bool {
			wctx, cancel := context.WithTimeout(ctx, 20*time.Second)
			defer cancel()
			return conn.Write(wctx, websocket.MessageBinary, msg) == nil
		}
		hello := varint([]byte{msgHello}, p.id)
		if p.edit {
			hello = append(hello, 1)
		} else {
			hello = append(hello, 0)
		}
		hello = append(hello, textFresh) // 0: the search index wants this document's text
		hello = append(hello, role[0])   // o(wner), e(dit), c(omment), v(iew): the app's mode follows it
		hello = varint(hello, epoch)     // the timeline the sequence numbers that follow are counted on
		if !write(hello) {
			return
		}
		for _, m := range backlog {
			if !write(m) {
				return
			}
		}
		backlog = nil
		for {
			select {
			case <-ctx.Done():
				return
			case m := <-p.out:
				if !write(m) {
					return
				}
			}
		}
	}()

	for {
		_, msg, err := conn.Read(ctx)
		if err != nil || len(msg) == 0 {
			return
		}
		switch msg[0] {
		case msgUpdate:
			if p.edit && len(msg) > 9 {
				s.applyUpdate(rm, p, noBase, msg[1:])
			}
		case msgEdit:
			if base, n := readVarint(msg[1:]); p.edit && n > 0 && len(msg) > 9+n {
				s.applyUpdate(rm, p, int64(min(base, math.MaxInt64)), msg[1+n:])
			}
		case msgAwareness:
			out := append(varint([]byte{msgAwareness}, p.id), msg[1:]...)
			rm.mu.Lock()
			for o := range rm.peers {
				if o != p {
					o.send(out)
				}
			}
			rm.mu.Unlock()
		case msgSnapshot:
			if p.edit {
				seq, n := readVarint(msg[1:])
				if n > 0 {
					s.applySnapshot(rm, int64(seq), msg[1+n:])
				}
			}
		case msgText:
			if p.edit {
				s.indexText(rm, msg[1:])
			}
		}
	}
}

// handleDocState returns a document's snapshot and log in one response, in
// the same frames the live connection uses, each prefixed with its length.
// The app uses it to place recent documents on a device before they are
// opened, so the first open there is as fast as every later one.
func (s *Server) handleDocState(w http.ResponseWriter, r *http.Request, u *User) {
	id := r.PathValue("id")
	if role, _ := s.docRole(u, id); role == "" {
		fail(w, 403, "no access")
		return
	}
	tx, err := s.r.BeginTx(r.Context(), &sql.TxOptions{ReadOnly: true})
	if err != nil {
		fail(w, 500, "storage error")
		return
	}
	defer tx.Rollback()
	var snap []byte
	var snapSeq, seq int64
	if tx.QueryRow(`SELECT s.data, coalesce(s.seq, 0), d.seq FROM docs d LEFT JOIN doc_snaps s ON s.doc_id = d.id WHERE d.id = ?`, id).Scan(&snap, &snapSeq, &seq) != nil {
		fail(w, 404, "not found")
		return
	}
	var out []byte
	frame := func(msg []byte) { out = append(varint(out, uint64(len(msg))), msg...) }
	frame(append(varint([]byte{msgBase}, uint64(snapSeq)), snap...))
	last := snapSeq
	rows, err := tx.Query(`SELECT seq, data FROM doc_updates WHERE doc_id = ? AND seq > ? ORDER BY seq`, id, snapSeq)
	if err == nil {
		for rows.Next() {
			var data []byte
			rows.Scan(&last, &data)
			frame(append(varint([]byte{msgUpdate}, uint64(last)), data...))
		}
		rows.Close()
	}
	frame(varint([]byte{msgSynced}, uint64(last)))
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Log-Epoch", strconv.FormatUint(s.logEpoch(), 10)) // a copy made from this records it
	w.Write(out)
}

// applyUpdate takes one update from a connection and answers it. base is
// the sequence its author built it on (noBase: the connection's).
//
//   - Its id is known: it was stored before and the acknowledgement was lost.
//     The author is told the sequence it has, and nothing is stored.
//   - The document is ordered and the update was built below the floor (or on
//     a sequence the server does not have): whether it was ever stored can no
//     longer be told, so it is refused. Appending it could apply an old edit
//     a second time, on top of everyone's later work.
//   - Otherwise it was never stored, and it goes at the head. An ordered
//     update lands on a state newer than the one it was built on; its author
//     replays it in that order too (base + log + its own, sheet-core.js), so
//     everyone converges.
func (s *Server) applyUpdate(rm *room, from *peer, base int64, payload []byte) {
	op := payload[:8]
	rm.mu.Lock()
	defer rm.mu.Unlock()
	if base == noBase {
		base = from.base
	}
	seq, known := s.opSeq(rm, op)
	switch {
	case known && seq > 0:
		from.send(append(varint([]byte{msgAck}, uint64(seq)), op...))
	case known:
		from.send(append([]byte{msgStale}, op...)) // refused before: refused for good
	case rm.ordered && (base < rm.floor || base > rm.seq):
		// The refusal is remembered like a stored id. An app from before
		// msgEdit ignores msgStale and sends the update again on its next
		// connection, whose base is newer; it must get the same answer.
		s.w.Exec(`INSERT OR IGNORE INTO doc_ops(doc_id, op, seq) VALUES(?,?,?)`, rm.id, op, -max(rm.seq, 1))
		from.send(append([]byte{msgStale}, op...))
	default:
		s.put(rm, from, from.user, payload)
	}
}

// put gives an update the next sequence, stores it with its id and sends it
// to everyone in the room. from is the connection it came on, which gets the
// acknowledgement instead, or nil when the API wrote it on the member's
// behalf (content.go); then everyone receives it as news. Called with rm.mu
// held; it reports whether the update was stored.
func (s *Server) put(rm *room, from *peer, user string, payload []byte) bool {
	op := payload[:8]
	t := now()
	// The state as it stood before this edit is kept as a version when the
	// edit opens a new sitting, or a long one has run on.
	s.autoVersion(rm, t)
	seq := rm.seq + 1
	tx, err := s.w.Begin()
	if err != nil {
		return false
	}
	_, e1 := tx.Exec(`INSERT INTO doc_updates(doc_id, seq, data) VALUES(?,?,?)`, rm.id, seq, payload)
	_, e2 := tx.Exec(`UPDATE docs SET seq = ?, updated = ? WHERE id = ?`, seq, t, rm.id)
	e3 := keepOp(tx, rm.id, op, seq)
	if e1 != nil || e2 != nil || e3 != nil || tx.Commit() != nil {
		tx.Rollback()
		return false
	}
	rm.seq = seq
	rm.updated = t
	s.noteEditor(rm, user, t)
	out := append(varint([]byte{msgUpdate}, uint64(seq)), payload...)
	for o := range rm.peers {
		if o == from {
			o.send(append(varint([]byte{msgAck}, uint64(seq)), op...))
		} else {
			o.send(out)
		}
	}
	return true
}

// applySnapshot replaces the log up to seq with one compact state. A client
// only offers a snapshot when its copy is exactly "everything up to seq".
func (s *Server) applySnapshot(rm *room, seq int64, state []byte) {
	rm.mu.Lock()
	defer rm.mu.Unlock()
	var snapSeq int64
	s.r.QueryRow(`SELECT seq FROM doc_snaps WHERE doc_id = ?`, rm.id).Scan(&snapSeq)
	if seq <= snapSeq || seq > rm.seq || len(state) == 0 {
		return
	}
	tx, err := s.w.Begin()
	if err != nil {
		return
	}
	tx.Exec(setSnap, rm.id, seq, state)
	tx.Exec(`DELETE FROM doc_updates WHERE doc_id = ? AND seq <= ?`, rm.id, seq)
	floor := trimOps(tx, rm, seq, 0) // the folded updates keep their ids (docops.go)
	if tx.Commit() == nil {
		rm.floor = floor
	}
}
