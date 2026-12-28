package main

// Removing a person or an agent. A member's things live in three stores: our
// database (documents, files, meeting rooms, sessions, tokens), the mail
// engine (the mailbox) and the chat engine (the account). Removal is a
// recorded job, so that none of them is left half done:
//
//  1. One transaction marks the row `removing`, which signs the person out,
//     stops their tokens and takes them off every list, records the job in
//     user_removals, and hands what they owned to an heir (removalBegin).
//  2. The engine accounts are deleted, each result checked. What is still
//     owed is kept on the row itself: mail_id until the mailbox is gone,
//     mx_local until the chat account is closed (removalRun).
//  3. Only then is the row dropped, and the address free again.
//
// The row holds the address for as long as a mailbox may exist behind it, so
// nobody can be given that address and inherit the mailbox. A step that
// fails is tried again by removalLoop, with a growing pause, also after a
// restart; administrators see what is still completing in Admin.

import (
	"context"
	"database/sql"
	"log"
	"sync"
	"time"
)

const schemaRemovals = `
CREATE TABLE IF NOT EXISTS user_removals(
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  org_id TEXT NOT NULL,
  started INTEGER NOT NULL,
  tries INTEGER NOT NULL DEFAULT 0,
  next_try INTEGER NOT NULL DEFAULT 0,
  error TEXT NOT NULL DEFAULT ''
) WITHOUT ROWID;
`

func init() {
	migrations = append(migrations, func(w *sql.DB) error {
		_, err := w.Exec(schemaRemovals)
		return err
	})
}

// Removal is a removal that has not finished, as an administrator sees it.
type Removal struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Email   string `json:"email"`
	Agent   bool   `json:"agent,omitempty"`
	Started int64  `json:"started"`
	Error   string `json:"error"`   // what it is waiting for
	NextTry int64  `json:"nextTry"` // when it is tried again by itself
}

const removalCols = `u.id, u.name, u.email, u.kind = 'agent', x.started, x.error, x.next_try FROM user_removals x JOIN users u ON u.id = x.user_id`

func scanRemoval(row interface{ Scan(...any) error }) (*Removal, error) {
	p := &Removal{}
	if err := row.Scan(&p.ID, &p.Name, &p.Email, &p.Agent, &p.Started, &p.Error, &p.NextTry); err != nil {
		return nil, err
	}
	return p, nil
}

// removals lists the organisation's removals that are still completing.
func (s *Server) removals(orgID string) []Removal {
	out := []Removal{}
	rows, err := s.r.Query(`SELECT `+removalCols+` WHERE x.org_id = ? ORDER BY x.started`, orgID)
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		if p, err := scanRemoval(rows); err == nil {
			out = append(out, *p)
		}
	}
	return out
}

// removeUser removes t and gives what they owned to heir. It returns nil
// once the removal is complete, or the removal as it stands when an engine
// has not confirmed its part yet; the loop then finishes it. Called again for
// someone already being removed, it tries the owed steps at once.
func (s *Server) removeUser(t *User, heir string) (*Removal, error) {
	if t.Status != "removing" {
		if err := s.removalBegin(t, heir); err != nil {
			return nil, err
		}
	}
	// Not tied to the request: a removal is carried on if the page is closed.
	ctx, cancel := context.WithTimeout(s.lifetime(), 30*time.Second)
	defer cancel()
	s.removalRun(ctx, t.ID)
	p, err := scanRemoval(s.r.QueryRow(`SELECT `+removalCols+` WHERE x.user_id = ?`, t.ID))
	if err != nil {
		return nil, nil // the row is gone, and the job with it
	}
	return p, nil
}

// removalBegin is the part of a removal that happens in our own database,
// all of it or none.
func (s *Server) removalBegin(t *User, heir string) error {
	if heir == "" || heir == t.ID {
		return errf("there is nobody to give what %s owned to", t.Email)
	}
	tx, err := s.w.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	// Open editors of these documents reconnect, and the removed person's
	// own connections are refused.
	docs, err := txIDs(tx, `SELECT id FROM docs WHERE owner_id = ?1 UNION SELECT doc_id FROM doc_shares WHERE user_id = ?1`, t.ID)
	if err != nil {
		return err
	}
	var imports []string
	if t.MailID != "" {
		if imports, err = txIDs(tx, `SELECT id FROM mail_imports WHERE account = ?`, t.MailID); err != nil {
			return err
		}
	}
	// The mailbox counts as gone from here on; mail_id stays until the engine
	// has deleted it. Their chat sessions are to be ended like at any sign-out
	// (chatRevoke): closing the account does that, and until the engine has
	// closed it chatWatch keeps trying to end them.
	res, err := tx.Exec(`UPDATE users SET status = 'removing', mail_ready = 0, mx_token = '', mx_revoke = mx_revoke + (mx_local != ''),
		photo = 0, photo_type = '' WHERE id = ? AND status != 'removing'`, t.ID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil // begun by another request, or gone already
	}
	for _, q := range []string{
		`DELETE FROM sessions WHERE user_id = ?1`,
		`DELETE FROM api_tokens WHERE user_id = ?1`,
		`DELETE FROM oauth_codes WHERE user_id = ?1`,
		`DELETE FROM push_subs WHERE user_id = ?1`,
		`DELETE FROM doc_shares WHERE user_id = ?1`,
		`DELETE FROM node_shares WHERE user_id = ?1`,
		`DELETE FROM mail_group_members WHERE user_id = ?1`,
		`DELETE FROM mail_delegates WHERE owner_id = ?1 OR reader_id = ?1`,
		`DELETE FROM mail_deliveries WHERE user_id = ?1`,
	} {
		if _, err := tx.Exec(q, t.ID); err != nil {
			return err
		}
	}
	if t.MailID != "" {
		// Imports into the mailbox (each holds a sealed password of another
		// provider) and the record of which attachment became which document.
		for _, q := range []string{`DELETE FROM mail_imports WHERE account = ?`, `DELETE FROM mail_docs WHERE account = ?`} {
			if _, err := tx.Exec(q, t.MailID); err != nil {
				return err
			}
		}
	}
	if _, err := tx.Exec(`INSERT INTO user_removals(user_id, org_id, started) VALUES(?,?,?)`, t.ID, t.OrgID, now()); err != nil {
		return err
	}
	if err := inherit(tx, t.OrgID, t.ID, heir, cleanName(t.Name+"'s files")); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	for _, id := range imports {
		s.stopImport(id)
	}
	for _, id := range docs {
		s.hub.rejoin(id, "")
	}
	s.hub.evictUser(t.ID)
	revokeUserStreams(t.ID)
	s.driveReset(t.OrgID, "") // owners and shares changed across the drive: every device lists it again
	go s.refreshPolicies(t.OrgID) // restricted groups no longer hear from the address
	return nil
}

func txIDs(tx *sql.Tx, query string, args ...any) ([]string, error) {
	rows, err := tx.Query(query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

// inherit makes heir the owner of everything `from` owned in the
// organisation: files and folders (their shares and public links stay as
// they are), documents, meeting rooms and the pictures inside documents.
// What sat at the top of from's files is gathered in one folder at the top
// of heir's, so it is found again and collides with nothing; what sits in
// someone's folder stays where it is.
func inherit(tx *sql.Tx, orgID, from, heir, folder string) error {
	var loose int
	if err := tx.QueryRow(`SELECT (SELECT count(*) FROM nodes WHERE org_id = ?1 AND owner_id = ?2 AND parent_id = '')
		+ (SELECT count(*) FROM docs WHERE org_id = ?1 AND owner_id = ?2 AND folder_id = '')`, orgID, from).Scan(&loose); err != nil {
		return err
	}
	if loose > 0 {
		var id string
		err := tx.QueryRow(`SELECT id FROM nodes WHERE org_id = ? AND owner_id = ? AND parent_id = '' AND kind = 'folder' AND name = ? AND trashed = 0 ORDER BY created LIMIT 1`,
			orgID, heir, folder).Scan(&id)
		if err == sql.ErrNoRows {
			id = newID(14)
			_, err = tx.Exec(`INSERT INTO nodes(id, org_id, owner_id, parent_id, kind, name, created, updated) VALUES(?,?,?,'','folder',?,?,?)`,
				id, orgID, heir, folder, now(), now())
		}
		if err != nil {
			return err
		}
		for _, q := range []string{
			`UPDATE nodes SET parent_id = ?1 WHERE org_id = ?2 AND owner_id = ?3 AND parent_id = ''`,
			`UPDATE docs SET folder_id = ?1 WHERE org_id = ?2 AND owner_id = ?3 AND folder_id = ''`,
		} {
			if _, err := tx.Exec(q, id, orgID, from); err != nil {
				return err
			}
		}
	}
	for _, q := range []string{
		`UPDATE nodes SET owner_id = ?1 WHERE org_id = ?2 AND owner_id = ?3`,
		`UPDATE docs SET owner_id = ?1 WHERE org_id = ?2 AND owner_id = ?3`,
		`UPDATE meetings SET owner_id = ?1 WHERE org_id = ?2 AND owner_id = ?3`,
		`UPDATE blobs SET owner_id = ?1 WHERE org_id = ?2 AND owner_id = ?3`,
	} {
		if _, err := tx.Exec(q, heir, orgID, from); err != nil {
			return err
		}
	}
	// An owner needs no share on what is now theirs.
	for _, q := range []string{
		`DELETE FROM doc_shares WHERE user_id = ?1 AND doc_id IN (SELECT id FROM docs WHERE org_id = ?2 AND owner_id = ?1)`,
		`DELETE FROM node_shares WHERE user_id = ?1 AND node_id IN (SELECT id FROM nodes WHERE org_id = ?2 AND owner_id = ?1)`,
	} {
		if _, err := tx.Exec(q, heir, orgID); err != nil {
			return err
		}
	}
	return nil
}

// removalMu lets one run at a time at a removal: the request that started it
// and the loop must not both be deleting the same accounts.
var removalMu sync.Mutex

// removalRun does what a removal still owes in the engines and, when nothing
// is owed any more, drops the row. Every step can be repeated.
func (s *Server) removalRun(ctx context.Context, id string) {
	removalMu.Lock()
	defer removalMu.Unlock()
	t := s.userByID(id)
	if t == nil || t.Status != "removing" {
		return
	}
	owed := ""
	if s.cfg.MailURL != "" && t.MailID != "" {
		err := s.mailDestroyAccount(ctx, t.MailID)
		if err == nil {
			// Never deleted twice: the engine may give the id to another account.
			_, err = s.w.Exec(`UPDATE users SET mail_id = '' WHERE id = ?`, id)
		}
		if err != nil {
			log.Printf("removal: mailbox of %s: %v", t.Email, err)
			owed = "The mail service has not deleted the mailbox yet."
		}
	}
	if s.cfg.MatrixURL != "" && t.MxLocal != "" {
		err := s.chatDeactivate(ctx, t)
		if err == nil {
			_, err = s.w.Exec(`UPDATE users SET mx_local = '', mx_revoke = 0 WHERE id = ?`, id)
		}
		if err != nil {
			log.Printf("removal: chat account of %s: %v", t.Email, err)
			if owed == "" {
				owed = "The chat service has not closed the account yet."
			} else {
				owed = "The mail and chat services have not deleted the mailbox and the chat account yet."
			}
		}
	}
	if owed == "" {
		s.dropPhoto(id)
		_, err := s.w.Exec(`DELETE FROM users WHERE id = ? AND status = 'removing'`, id)
		if err == nil {
			log.Printf("removal: %s is removed", t.Email)
			return
		}
		log.Printf("removal: dropping %s: %v", t.Email, err)
		owed = "The removal could not be recorded as finished yet."
	}
	var tries int
	s.r.QueryRow(`SELECT tries FROM user_removals WHERE user_id = ?`, id).Scan(&tries)
	s.w.Exec(`UPDATE user_removals SET tries = ?, next_try = ?, error = ? WHERE user_id = ?`, tries+1, now()+removalPause(tries), owed, id)
}

// removalPause is how long to wait after a failed try: a minute, doubling to
// an hour.
func removalPause(tries int) int64 {
	return min(int64(60)<<min(tries, 6), 3600)
}

// removalsDue runs the removals whose next try has come; with all, every
// pending one (at start: a restart is as good a moment as any).
func (s *Server) removalsDue(ctx context.Context, all bool) {
	due := now()
	if all {
		due = 1 << 62
	}
	for _, id := range s.userIDs(true, `SELECT user_id FROM user_removals WHERE next_try <= ? ORDER BY next_try, started`, due) {
		if ctx.Err() != nil {
			return
		}
		rctx, cancel := context.WithTimeout(ctx, 30*time.Second)
		s.removalRun(rctx, id)
		cancel()
	}
}

// enginesOwed makes up what a failed engine call left undone for members who
// stay: a mailbox that could not be made when the member was added (an agent
// never signs in, which is what tries again for a person). The record is the
// row itself: mail_ready still 0. Chat sessions that could not be ended are
// chatWatch's (mx_revoke).
func (s *Server) enginesOwed(ctx context.Context) {
	for _, id := range s.userIDs(s.cfg.MailURL != "", `SELECT id FROM users WHERE status = 'active' AND mail_ready = 0`) {
		if u := s.userByID(id); u != nil && ctx.Err() == nil {
			mctx, cancel := context.WithTimeout(ctx, 20*time.Second)
			s.mailEnsureAccount(mctx, u)
			cancel()
		}
	}
}

func (s *Server) userIDs(on bool, query string, args ...any) []string {
	if !on {
		return nil
	}
	var ids []string
	rows, err := s.r.Query(query, args...)
	if err != nil {
		return nil
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		rows.Scan(&id)
		ids = append(ids, id)
	}
	return ids
}

// removalLoop finishes removals an engine did not confirm at the time, and
// the other engine work that is owed. It starts with everything pending, so
// a restart loses nothing.
func (s *Server) removalLoop(ctx context.Context) {
	s.removalsDue(ctx, true)
	s.enginesOwed(ctx)
	t := time.NewTicker(time.Minute)
	defer t.Stop()
	for n := 1; ; n++ {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			s.removalsDue(ctx, false)
			if n%10 == 0 {
				s.enginesOwed(ctx)
			}
		}
	}
}

// orgHeir is who inherits in an organisation when nobody chose: its first
// owner, one who can sign in if there is one.
func (s *Server) orgHeir(orgID string) string {
	var id string
	s.r.QueryRow(`SELECT id FROM users WHERE org_id = ? AND role = 'owner' AND status != 'removing' ORDER BY status = 'active' DESC, created, id LIMIT 1`, orgID).Scan(&id)
	return id
}

// repairStranded gives what belongs to nobody to an owner of its
// organisation. Removal used to leave a person's files and folders with
// their id, which made them unreachable (owned by no one, shared with no
// one) while still counting against the quota. Run at every start; after the
// first time it finds nothing.
func (s *Server) repairStranded() {
	rows, err := s.r.Query(`SELECT org_id, owner_id FROM nodes WHERE owner_id NOT IN (SELECT id FROM users)
		UNION SELECT org_id, owner_id FROM docs WHERE owner_id NOT IN (SELECT id FROM users)
		UNION SELECT org_id, owner_id FROM meetings WHERE owner_id NOT IN (SELECT id FROM users)
		UNION SELECT org_id, owner_id FROM blobs WHERE owner_id NOT IN (SELECT id FROM users)`)
	if err != nil {
		log.Printf("repair: %v", err)
		return
	}
	var stranded [][2]string
	for rows.Next() {
		var x [2]string
		rows.Scan(&x[0], &x[1])
		stranded = append(stranded, x)
	}
	rows.Close()
	changed := map[string]bool{}
	for _, x := range stranded {
		org, gone := x[0], x[1]
		heir := s.orgHeir(org)
		if heir == "" {
			log.Printf("repair: organisation %s has no owner to give the things of the removed member %s to", org, gone)
			continue
		}
		tx, err := s.w.Begin()
		if err != nil {
			log.Printf("repair: %v", err)
			return
		}
		if err = inherit(tx, org, gone, heir, "Recovered files"); err == nil {
			err = tx.Commit()
		}
		if err != nil {
			tx.Rollback()
			log.Printf("repair: organisation %s, removed member %s: %v", org, gone, err)
			continue
		}
		log.Printf("repair: organisation %s: what the removed member %s owned now belongs to %s", org, gone, heir)
		changed[org] = true
	}
	for org := range changed {
		s.driveReset(org, "")
	}
}
