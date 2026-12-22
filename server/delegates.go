package main

// Mail delegation: a person (or agent) lets colleagues read their mailbox,
// the way an assistant's inbox is open to the person they work for. A reader
// sees the mailbox beside their own and their groups', reads its mail and
// marks it read, like a group's viewer; they do not send from it or change
// it. The person themselves and the organisation's administrators choose the
// readers.
//
// In the mail engine the person's folders are shared with each reader
// (shareWith, mayReadItems + maySetSeen), exactly as a group's folders are
// shared with its viewers, so the engine enforces it and the suite never
// holds the person's credentials. A folder the person makes later is shared
// the next time a reader opens the app (delegateSync from the mail events).

import (
	"context"
	"database/sql"
	"encoding/json"
	"log"
	"net/http"
	"strings"
	"time"
)

const schemaDelegates = `
CREATE TABLE IF NOT EXISTS mail_delegates(
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reader_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created INTEGER NOT NULL,
  PRIMARY KEY(owner_id, reader_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS mail_delegates_reader ON mail_delegates(reader_id);
`

func init() {
	migrations = append(migrations, func(w *sql.DB) error {
		_, err := w.Exec(schemaDelegates)
		return err
	})
}

// Delegated is a mailbox someone has opened to the caller, in the shape of
// a group the caller views, so the app and the API treat it as one: its id
// is the owner's, passed as `group` to the mail operations.
type Delegated struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Email     string `json:"email"`
	Role      string `json:"role"`
	AccountID string `json:"accountId"`
	Person    bool   `json:"person"`
}

// delegatedTo lists the mailboxes others have opened to u.
func (s *Server) delegatedTo(u *User) []Delegated {
	out := []Delegated{}
	rows, err := s.r.Query(`SELECT o.id, o.name, o.email, o.mail_id FROM mail_delegates d JOIN users o ON o.id = d.owner_id
		WHERE d.reader_id = ? AND o.org_id = ? AND o.mail_ready = 1 ORDER BY o.name COLLATE NOCASE`, u.ID, u.OrgID)
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		d := Delegated{Role: "viewer", Person: true}
		rows.Scan(&d.ID, &d.Name, &d.Email, &d.AccountID)
		out = append(out, d)
	}
	return out
}

// mailReaders maps each person to who can read their mail, as u may see it:
// administrators see everyone's, others only their own.
func (s *Server) mailReaders(u *User) map[string][]string {
	out := map[string][]string{}
	q, args := `SELECT d.owner_id, d.reader_id FROM mail_delegates d JOIN users o ON o.id = d.owner_id WHERE o.org_id = ?`, []any{u.OrgID}
	if !u.isAdmin() {
		q, args = q+` AND d.owner_id = ?`, append(args, u.ID)
	}
	rows, err := s.r.Query(q+` ORDER BY d.created`, args...)
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var owner, reader string
		rows.Scan(&owner, &reader)
		out[owner] = append(out[owner], reader)
	}
	return out
}

// delegatedMailbox is the mail account behind ?group= when key names
// someone who opened their mailbox to u (by id or address), or nil.
func (s *Server) delegatedMailbox(u *User, key string) *mailAccount {
	key = strings.ToLower(strings.TrimSpace(key))
	for _, d := range s.delegatedTo(u) {
		if d.ID == key || strings.ToLower(d.Email) == key {
			return &mailAccount{ID: d.AccountID, Email: d.Email, Name: d.Name, Owner: d.ID, Role: "viewer"}
		}
	}
	return nil
}

// delegateShare shares every folder of owner's mailbox with reader, read
// and mark-read only, or (on false) stops sharing them.
func (s *Server) delegateShare(ctx context.Context, owner, reader *User, on bool) error {
	res, err := s.groupEngine(ctx, jmapCall{"Mailbox/get", map[string]any{"accountId": owner.MailID, "properties": []string{"id"}}})
	if err != nil {
		return err
	}
	var boxes struct {
		List []struct{ ID string } `json:"list"`
	}
	json.Unmarshal(res[0].Args, &boxes)
	var share any
	if on {
		share = map[string]bool{"mayReadItems": true, "maySetSeen": true}
	}
	update := map[string]any{}
	for _, b := range boxes.List {
		update[b.ID] = map[string]any{"shareWith/" + reader.MailID: share}
	}
	if len(update) == 0 {
		return nil
	}
	res, err = s.groupEngine(ctx, jmapCall{"Mailbox/set", map[string]any{"accountId": owner.MailID, "update": update}})
	if err != nil {
		return err
	}
	var sr setResult
	if json.Unmarshal(res[0].Args, &sr); len(sr.NotUpdated) > 0 {
		return errf("mail engine refused to share the folders: %s", res[0].Args)
	}
	return nil
}

// delegateSync shares folders made since with each mailbox's reader u.
func (s *Server) delegateSync(u *User) {
	ctx, cancel := context.WithTimeout(s.lifetime(), 30*time.Second)
	defer cancel()
	for _, d := range s.delegatedTo(u) {
		if o := s.userByID(d.ID); o != nil {
			if err := s.delegateShare(ctx, o, u, true); err != nil {
				log.Printf("delegates: %s to %s: %v", o.Email, u.Email, err)
			}
		}
	}
}

// delegateSyncAll shares every delegated mailbox's folders with its readers
// when the server starts, so the engine matches mail_delegates even after a
// failed call or a delegation written straight into the database.
func (s *Server) delegateSyncAll() {
	if s.cfg.MailURL == "" {
		return
	}
	rows, err := s.r.Query(`SELECT DISTINCT d.reader_id FROM mail_delegates d JOIN users u ON u.id = d.reader_id WHERE u.mail_ready = 1`)
	if err != nil {
		return
	}
	var readers []string
	for rows.Next() {
		var id string
		rows.Scan(&id)
		readers = append(readers, id)
	}
	rows.Close()
	for _, id := range readers {
		if u := s.userByID(id); u != nil {
			s.delegateSync(u)
		}
	}
}

// --- the operations -------------------------------------------------------------

var readersResult = object(js{
	"id":      str("The person whose mailbox it is."),
	"readers": array(js{"type": "string"}, "Ids of the people who can read it."),
}, "id", "readers")

func (s *Server) delegateOps() []*apiOp {
	id := pathParam("id", "The person whose mailbox it is: their id or address.")
	reader := pathParam("reader", "Who may read it: their id or address.")
	return []*apiOp{
		{Method: "GET", Path: "/api/v1/people/{id}/mail-readers", ID: "list_mail_readers", Tag: "People", Summary: "List who can read a person's mail",
			Desc:   "The person themselves and the organisation's administrators can see this.",
			Params: []apiParam{id}, Result: readersResult, H: s.handleReaders},
		{Method: "PUT", Path: "/api/v1/people/{id}/mail-readers/{reader}", ID: "add_mail_reader", Tag: "People", Summary: "Let someone read a person's mail", Write: true,
			Desc: "Delegation: the reader sees the mailbox beside their own, reads its mail and marks it read, but does not send from it or change it. " +
				"To read it, pass the person's id as `group` to the mail operations. The person themselves and the organisation's administrators can do this.",
			Params: []apiParam{id, reader}, Result: readersResult, H: s.handleReaderAdd},
		{Method: "DELETE", Path: "/api/v1/people/{id}/mail-readers/{reader}", ID: "remove_mail_reader", Tag: "People", Summary: "Stop someone reading a person's mail", Write: true,
			Params: []apiParam{id, reader}, Result: readersResult, H: s.handleReaderRemove},
	}
}

// readersOwner finds the person a request names and checks the caller may
// manage who reads their mail.
func (s *Server) readersOwner(w http.ResponseWriter, r *http.Request, u *User) *User {
	p := s.personIn(u.OrgID, r.PathValue("id"))
	if p == nil {
		fail(w, 404, "No such person in your organisation.")
		return nil
	}
	if p.ID != u.ID && !u.isAdmin() {
		fail(w, 403, "Only the person themselves and the organisation's administrators choose who reads their mail.")
		return nil
	}
	return s.userByID(p.ID)
}

func (s *Server) readersOf(w http.ResponseWriter, owner *User) {
	ids := []string{}
	rows, err := s.r.Query(`SELECT reader_id FROM mail_delegates WHERE owner_id = ? ORDER BY created`, owner.ID)
	if err == nil {
		defer rows.Close()
		for rows.Next() {
			var id string
			rows.Scan(&id)
			ids = append(ids, id)
		}
	}
	ok(w, map[string]any{"id": owner.ID, "readers": ids})
}

func (s *Server) handleReaders(w http.ResponseWriter, r *http.Request, u *User) {
	if o := s.readersOwner(w, r, u); o != nil {
		s.readersOf(w, o)
	}
}

func (s *Server) readerChange(w http.ResponseWriter, r *http.Request, u *User) (*User, *User) {
	o := s.readersOwner(w, r, u)
	if o == nil {
		return nil, nil
	}
	p := s.personIn(u.OrgID, r.PathValue("reader"))
	if p == nil {
		fail(w, 404, "No such person in your organisation.")
		return nil, nil
	}
	if p.ID == o.ID {
		fail(w, 400, "Everyone reads their own mail already.")
		return nil, nil
	}
	t := s.userByID(p.ID)
	for _, x := range []*User{o, t} {
		if !x.MailReady {
			fail(w, 409, x.Name+"'s mailbox is still being set up. Try again in a minute.")
			return nil, nil
		}
	}
	if s.cfg.MailURL == "" {
		fail(w, 503, "Mail is not set up on this server.")
		return nil, nil
	}
	return o, t
}

func (s *Server) handleReaderAdd(w http.ResponseWriter, r *http.Request, u *User) {
	o, t := s.readerChange(w, r, u)
	if o == nil {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	if err := s.delegateShare(ctx, o, t, true); err != nil {
		log.Printf("delegates: %s to %s: %v", o.Email, t.Email, err)
		fail(w, 502, "The mail service could not share the mailbox. Try again in a minute.")
		return
	}
	s.w.Exec(`INSERT OR IGNORE INTO mail_delegates(owner_id, reader_id, created) VALUES(?,?,?)`, o.ID, t.ID, now())
	s.readersOf(w, o)
}

func (s *Server) handleReaderRemove(w http.ResponseWriter, r *http.Request, u *User) {
	o, t := s.readerChange(w, r, u)
	if o == nil {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	if err := s.delegateShare(ctx, o, t, false); err != nil {
		log.Printf("delegates: %s from %s: %v", o.Email, t.Email, err)
		fail(w, 502, "The mail service could not stop sharing the mailbox. Try again in a minute.")
		return
	}
	s.w.Exec(`DELETE FROM mail_delegates WHERE owner_id = ? AND reader_id = ?`, o.ID, t.ID)
	s.readersOf(w, o)
}
