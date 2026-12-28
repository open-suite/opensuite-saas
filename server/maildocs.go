package main

// Mail attachments opened in the editors. Clicking a Word, Excel or
// PowerPoint attachment (and OpenDocument, text, Markdown, CSV) opens it as
// a document, spreadsheet or presentation; the browser converts the file and
// mints the document's id, so it opens at once, and this records which
// document an attachment became. Opening the same attachment again, on any
// device, opens that document instead of making another copy. The key is
// the mailbox (the person's own or a group's), the message and the
// attachment's blob, so for a group's mailbox the whole group shares one
// document: it is shared with the group as it is made.
//
// New documents are filed in one "From mail" folder at the top of the
// opener's own files, made the first time it is needed, so opening
// attachments never clutters the top level. No copy of the original file is
// kept; Download still gives the file itself.

import (
	"database/sql"
	"encoding/base64"
	"net/http"
	"sync"
)

const schemaMailDocs = `
CREATE TABLE IF NOT EXISTS mail_docs(
  account TEXT NOT NULL,
  email_id TEXT NOT NULL,
  blob_id TEXT NOT NULL,
  doc_id TEXT NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
  created INTEGER NOT NULL,
  PRIMARY KEY(account, email_id, blob_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS mail_docs_doc ON mail_docs(doc_id);
`

// fromMailFolder is the name of the folder documents opened from mail go in.
const fromMailFolder = "From mail"

func init() {
	migrations = append(migrations, func(w *sql.DB) error {
		_, err := w.Exec(schemaMailDocs)
		return err
	})
}

// mailDocsMu keeps two first opens of one attachment (two tabs, two
// colleagues in a group) from making two documents.
var mailDocsMu sync.Mutex

// openableDoc is a document as the caller's document list has it, or nil if
// they can no longer open it: deleted, in the trash, or in a trashed folder.
func (s *Server) openableDoc(u *User, id string) *Doc {
	role, _ := s.docRole(u, id)
	if role == "" {
		return nil
	}
	d := Doc{Role: role}
	if s.r.QueryRow(`SELECT id, kind, title, folder_id, access, owner_id, created, updated, trashed FROM docs WHERE id = ? AND org_id = ?`, id, u.OrgID).
		Scan(&d.ID, &d.Kind, &d.Title, &d.Folder, &d.Access, &d.Owner, &d.Created, &d.Updated, &d.Trashed) != nil || d.Trashed > 0 {
		return nil
	}
	if d.Folder != "" {
		if _, n, trashed := s.nodeRole(u, d.Folder); n != nil && trashed {
			return nil
		}
	}
	d.Shares = s.itemShares(docShareTables, id)
	return &d
}

// mailDoc is the document an attachment was opened as, if the caller can
// still open it.
func (s *Server) mailDoc(u *User, account, email, blob string) *Doc {
	var id string
	if s.r.QueryRow(`SELECT doc_id FROM mail_docs WHERE account = ? AND email_id = ? AND blob_id = ?`, account, email, blob).Scan(&id) != nil {
		return nil
	}
	return s.openableDoc(u, id)
}

// handleMailDocs answers which of a message's attachments have been opened
// as documents: { blobId: document }.
func (s *Server) handleMailDocs(w http.ResponseWriter, r *http.Request, u *User) {
	if !u.MailReady {
		fail(w, 503, "Your mailbox is being set up.")
		return
	}
	acct, code, msg := s.mailAccount(r, u)
	if code != 0 {
		fail(w, code, msg)
		return
	}
	email := r.URL.Query().Get("email")
	out := map[string]*Doc{}
	rows, err := s.r.Query(`SELECT blob_id, doc_id FROM mail_docs WHERE account = ? AND email_id = ?`, acct.ID, email)
	if err != nil {
		fail(w, 500, "database error")
		return
	}
	found := map[string]string{}
	for rows.Next() {
		var blob, doc string
		if rows.Scan(&blob, &doc) == nil {
			found[blob] = doc
		}
	}
	rows.Close()
	for blob, id := range found {
		if d := s.openableDoc(u, id); d != nil {
			out[blob] = d
		}
	}
	ok(w, out)
}

// handleMailDocCreate files the document an attachment was opened as. The
// browser has already made its content and opened it under the id it
// minted; if the attachment became a document elsewhere in the meantime,
// that one is returned instead and nothing is made.
func (s *Server) handleMailDocCreate(w http.ResponseWriter, r *http.Request, u *User) {
	if !u.MailReady {
		fail(w, 503, "Your mailbox is being set up.")
		return
	}
	acct, code, msg := s.mailAccount(r, u)
	if code != 0 {
		fail(w, code, msg)
		return
	}
	if acct.shared() && !acct.maySend() {
		fail(w, 403, acct.viewerRefused())
		return
	}
	var in struct{ Email, Blob, ID, Kind, Title, Snapshot string }
	if readJSON(r, &in) != nil || in.Email == "" || in.Blob == "" || len(in.Email) > 200 || len(in.Blob) > 200 || !docKinds[in.Kind] {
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
	mailDocsMu.Lock()
	defer mailDocsMu.Unlock()
	if d := s.mailDoc(u, acct.ID, in.Email, in.Blob); d != nil {
		ok(w, map[string]any{"doc": d})
		return
	}
	folder, made := s.fromMailFolder(u)
	d, code, msg := s.createDoc(u, in.ID, in.Kind, in.Title, folder, snap)
	if code != 0 {
		fail(w, code, msg)
		return
	}
	if acct.shared() {
		// Everyone the mailbox belongs to gets the same document.
		sh := Share{Group: acct.Group, Role: "edit"}
		if acct.Owner != "" {
			sh = Share{User: acct.Owner, Role: "edit"}
		}
		tx, err := s.w.Begin()
		if err == nil {
			writeShares(tx, docShareTables, d.ID, u.OrgID, []Share{sh}, "edit")
			tx.Commit()
			s.driveChanged(u.OrgID, docChange(d.ID))
		}
		d.Shares = s.itemShares(docShareTables, d.ID)
	}
	s.w.Exec(`INSERT OR REPLACE INTO mail_docs(account, email_id, blob_id, doc_id, created) VALUES(?,?,?,?,?)`, acct.ID, in.Email, in.Blob, d.ID, now())
	out := map[string]any{"doc": d}
	if made != nil {
		out["folder"] = made
	}
	ok(w, out)
}

// fromMailFolder finds the caller's "From mail" folder, or makes it (and
// returns it as made, for the browser's copy of the drive).
func (s *Server) fromMailFolder(u *User) (string, *Node) {
	var id string
	if s.r.QueryRow(`SELECT id FROM nodes WHERE org_id = ? AND owner_id = ? AND parent_id = '' AND kind = 'folder' AND name = ? AND trashed = 0 ORDER BY created LIMIT 1`,
		u.OrgID, u.ID, fromMailFolder).Scan(&id) == nil {
		return id, nil
	}
	t := now()
	n := &Node{ID: newID(14), Kind: "folder", Name: fromMailFolder, Owner: u.ID, Role: "owner", Access: "private", Created: t, Updated: t, Shares: []Share{}}
	if _, err := s.w.Exec(`INSERT INTO nodes(id, org_id, owner_id, parent_id, kind, name, created, updated) VALUES(?,?,?,?,?,?,?,?)`,
		n.ID, u.OrgID, u.ID, "", "folder", n.Name, t, t); err != nil {
		return "", nil
	}
	s.driveChanged(u.OrgID, nodeChange(n.ID))
	return n.ID, n
}
