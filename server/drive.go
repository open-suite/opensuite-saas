package main

// The drive as one person's device follows it. A device keeps its own copy of
// every folder, file and document its person can reach, and must never pay
// for the whole organisation again because one thing changed:
//
//   - Each organisation has a drive version (orgs.drive_seq). Every change to
//     a folder, file or document raises it and writes what changed to
//     drive_changes. A device that says which version it holds
//     (GET /api/files?since=) is answered "unchanged" from one row, or with
//     only the changed items as its person sees them now.
//   - A change to a folder that reaches what is inside it (moved, shared,
//     trashed, deleted) is written once, as "deep"; the answer then carries
//     what the person sees inside that folder and the device drops the rest.
//   - What changes a person's view without touching an item (joining or
//     leaving a group) raises that person's floor; what rewrites the drive
//     (removing a person, the demo reset) raises the organisation's. A device
//     below a floor lists again, a page at a time.
//   - Permissions are worked out per item by reading the folders above it,
//     never by loading the organisation (nodeTree), and before any limit.
//   - Storage in use is a counter on the organisation's row, kept by
//     triggers, not four sums on every listing.

import (
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"sort"
	"strconv"
)

const schemaDrive = `
CREATE TABLE IF NOT EXISTS drive_changes(
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  id TEXT NOT NULL,
  deep INTEGER NOT NULL DEFAULT 0,
  -- Who could open the item before a change that may have taken it from
  -- them: '' nobody lost it, '*' anyone in the organisation, or a JSON list
  -- of user ids. Only they are told it is gone.
  lost TEXT NOT NULL DEFAULT '',
  PRIMARY KEY(org_id, seq, kind, id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS nodes_org_id ON nodes(org_id, id);
CREATE INDEX IF NOT EXISTS nodes_folders ON nodes(org_id, parent_id) WHERE kind = 'folder';
CREATE INDEX IF NOT EXISTS docs_org_id ON docs(org_id, id);
CREATE INDEX IF NOT EXISTS docs_folder ON docs(folder_id);
CREATE INDEX IF NOT EXISTS docs_owner ON docs(owner_id, updated DESC);
CREATE INDEX IF NOT EXISTS docs_open ON docs(org_id, updated DESC) WHERE access = 'org';
CREATE INDEX IF NOT EXISTS doc_shares_user ON doc_shares(user_id);
CREATE INDEX IF NOT EXISTS blobs_org ON blobs(org_id);
CREATE INDEX IF NOT EXISTS meetings_owner ON meetings(org_id, owner_id);
`

// driveTriggers keep orgs.usage (every stored byte that counts towards the
// plan: files, pictures in documents, document snapshots and their logs) and
// orgs.file_bytes (files only), whichever code writes the rows. A document's
// snapshot and log are taken off with the document; their rows, deleted
// after it, find no organisation and change nothing. A snapshot still in the
// docs row of a database from before doc_snaps is counted when moveDocSnaps
// moves it.
//
// The last one notes a document edited after a minute's rest as changed, so
// its place among recent documents follows on other devices without a drive
// change for every keystroke.
const driveTriggers = `
CREATE TRIGGER IF NOT EXISTS usage_nodes_ai AFTER INSERT ON nodes WHEN new.size != 0 BEGIN
  UPDATE orgs SET usage = usage + new.size, file_bytes = file_bytes + new.size WHERE id = new.org_id;
END;
CREATE TRIGGER IF NOT EXISTS usage_nodes_au AFTER UPDATE OF size ON nodes WHEN new.size != old.size BEGIN
  UPDATE orgs SET usage = usage + new.size - old.size, file_bytes = file_bytes + new.size - old.size WHERE id = new.org_id;
END;
CREATE TRIGGER IF NOT EXISTS usage_nodes_ad AFTER DELETE ON nodes WHEN old.size != 0 BEGIN
  UPDATE orgs SET usage = usage - old.size, file_bytes = file_bytes - old.size WHERE id = old.org_id;
END;
CREATE TRIGGER IF NOT EXISTS usage_blobs_ai AFTER INSERT ON blobs BEGIN
  UPDATE orgs SET usage = usage + new.size WHERE id = new.org_id;
END;
CREATE TRIGGER IF NOT EXISTS usage_blobs_au AFTER UPDATE OF size ON blobs BEGIN
  UPDATE orgs SET usage = usage + new.size - old.size WHERE id = new.org_id;
END;
CREATE TRIGGER IF NOT EXISTS usage_blobs_ad AFTER DELETE ON blobs BEGIN
  UPDATE orgs SET usage = usage - old.size WHERE id = old.org_id;
END;
CREATE TRIGGER IF NOT EXISTS usage_snap_ai AFTER INSERT ON doc_snaps BEGIN
  UPDATE orgs SET usage = usage + length(new.data) WHERE id = (SELECT org_id FROM docs WHERE id = new.doc_id);
END;
CREATE TRIGGER IF NOT EXISTS usage_snap_au AFTER UPDATE OF data ON doc_snaps BEGIN
  UPDATE orgs SET usage = usage + length(new.data) - length(old.data) WHERE id = (SELECT org_id FROM docs WHERE id = new.doc_id);
END;
CREATE TRIGGER IF NOT EXISTS usage_snap_ad AFTER DELETE ON doc_snaps BEGIN
  UPDATE orgs SET usage = usage - length(old.data) WHERE id = (SELECT org_id FROM docs WHERE id = old.doc_id);
END;
CREATE TRIGGER IF NOT EXISTS usage_docs_bd BEFORE DELETE ON docs BEGIN
  UPDATE orgs SET usage = usage - (SELECT coalesce(sum(length(data)), 0) FROM doc_snaps WHERE doc_id = old.id)
    - (SELECT coalesce(sum(length(data)), 0) FROM doc_updates WHERE doc_id = old.id) WHERE id = old.org_id;
END;
CREATE TRIGGER IF NOT EXISTS usage_log_ai AFTER INSERT ON doc_updates BEGIN
  UPDATE orgs SET usage = usage + length(new.data) WHERE id = (SELECT org_id FROM docs WHERE id = new.doc_id);
END;
CREATE TRIGGER IF NOT EXISTS usage_log_ad AFTER DELETE ON doc_updates BEGIN
  UPDATE orgs SET usage = usage - length(old.data) WHERE id = (SELECT org_id FROM docs WHERE id = old.doc_id);
END;
CREATE TRIGGER IF NOT EXISTS drive_doc_edited AFTER UPDATE OF updated ON docs WHEN new.updated >= old.updated + 60 BEGIN
  UPDATE orgs SET drive_seq = drive_seq + 1 WHERE id = new.org_id;
  INSERT OR REPLACE INTO drive_changes(org_id, seq, kind, id) SELECT id, drive_seq, 'd', new.id FROM orgs WHERE id = new.org_id;
END;
`

// usageRecount sets the counters from the rows themselves: once, when the
// counters are added to a database that already has content.
const usageRecount = `UPDATE orgs SET
  file_bytes = (SELECT coalesce(sum(size), 0) FROM nodes WHERE org_id = orgs.id),
  usage = (SELECT coalesce(sum(size), 0) FROM nodes WHERE org_id = orgs.id)
    + (SELECT coalesce(sum(size), 0) FROM blobs WHERE org_id = orgs.id)
    + (SELECT coalesce(sum(length(p.data)), 0) FROM doc_snaps p JOIN docs d ON d.id = p.doc_id WHERE d.org_id = orgs.id)
    + (SELECT coalesce(sum(length(u.data)), 0) FROM doc_updates u JOIN docs d ON d.id = u.doc_id WHERE d.org_id = orgs.id)`

// migrateDrive runs after the tables of files.go exist. The counters, their
// triggers and their first values go in together, so a start that is cut
// short leaves either none of them or all.
func migrateDrive(w *sql.DB) error {
	if _, err := w.Exec(schemaDrive); err != nil {
		return err
	}
	for _, c := range [][2]string{{"orgs", "drive_seq"}, {"orgs", "drive_floor"}, {"users", "drive_floor"}} {
		if err := ensureColumn(w, c[0], c[1], "INTEGER NOT NULL DEFAULT 0"); err != nil {
			return err
		}
	}
	if err := ensureColumn(w, "drive_changes", "lost", "TEXT NOT NULL DEFAULT ''"); err != nil {
		return err
	}
	counted, err := hasColumn(w, "orgs", "usage")
	if err != nil {
		return err
	}
	tx, err := w.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	steps := []string{driveTriggers}
	if !counted {
		steps = []string{
			`ALTER TABLE orgs ADD COLUMN usage INTEGER NOT NULL DEFAULT 0`,
			`ALTER TABLE orgs ADD COLUMN file_bytes INTEGER NOT NULL DEFAULT 0`,
			driveTriggers, usageRecount,
		}
	}
	for _, q := range steps {
		if _, err := tx.Exec(q); err != nil {
			return err
		}
	}
	return tx.Commit()
}

const (
	drivePage     = 5000  // rows read for one page of a listing from the start
	driveDeltaMax = 5000  // items one answer to ?since= may carry; past it the device lists again
	driveLogKeep  = 20000 // versions a device may be behind and still be answered with a delta
	bootDocs      = 100   // recent documents in the boot object, for the first paint
)

// A driveChange names an item whose listing may differ from before. deep: a
// folder whose change reaches everything inside it.
type driveChange struct {
	kind string // "n": a folder or file, "d": a document
	id   string
	deep bool
	// Who could open the item before the change, when the change may have
	// taken it from them (seenBy, asked before the rows are written): they,
	// and nobody else, are told it is gone.
	lost []string
}

func nodeChange(id string) driveChange   { return driveChange{kind: "n", id: id} }
func folderChange(id string) driveChange { return driveChange{kind: "n", id: id, deep: true} }
func docChange(id string) driveChange    { return driveChange{kind: "d", id: id} }

// lostBy marks a change that may take the item out of someone's sight (a
// share removed, a move, the trash, a delete) with who could open it before.
func (c driveChange) lostBy(was []string) driveChange {
	c.lost = was
	return c
}

// everyone, alone in a list of people, stands for the whole organisation.
const everyone = "*"

// seenBy lists who can open a folder, file ("n") or document ("d") as it is
// now: its owner, the people and groups it is shared with, and the same for
// every folder above it; everyone when any of them is open to the
// organisation. The trash is not looked at: these are the people who may
// know the item exists.
func (s *Server) seenBy(kind, id string) []string {
	users := map[string]bool{}
	add := func(query, of string) {
		rows, err := s.r.Query(query, of)
		if err != nil {
			return
		}
		defer rows.Close()
		for rows.Next() {
			var user string
			if rows.Scan(&user) == nil {
				users[user] = true
			}
		}
	}
	at := id
	if kind == "d" {
		var owner, access string
		if s.r.QueryRow(`SELECT owner_id, access, folder_id FROM docs WHERE id = ?`, id).Scan(&owner, &access, &at) != nil {
			return nil
		}
		if access == "org" {
			return []string{everyone}
		}
		users[owner] = true
		add(`SELECT user_id FROM doc_shares WHERE doc_id = ?1 UNION
			SELECT m.user_id FROM doc_group_shares g JOIN mail_group_members m ON m.group_id = g.group_id WHERE g.doc_id = ?1`, id)
	}
	for depth := 0; at != "" && depth <= maxNodeDepth+2; depth++ {
		var owner, access, parent string
		if s.r.QueryRow(`SELECT owner_id, access, parent_id FROM nodes WHERE id = ?`, at).Scan(&owner, &access, &parent) != nil {
			break
		}
		if access == "org" {
			return []string{everyone}
		}
		users[owner] = true
		add(`SELECT user_id FROM node_shares WHERE node_id = ?1 UNION
			SELECT m.user_id FROM node_group_shares g JOIN mail_group_members m ON m.group_id = g.group_id WHERE g.node_id = ?1`, at)
		at = parent
	}
	out := make([]string, 0, len(users))
	for user := range users {
		out = append(out, user)
	}
	sort.Strings(out)
	return out
}

// lostText is how drive_changes keeps a change's lost.
func lostText(lost []string) string {
	if len(lost) == 0 {
		return ""
	}
	for _, user := range lost {
		if user == everyone {
			return everyone
		}
	}
	return jsonList(lost)
}

// driveChanged raises the organisation's drive version, records what the new
// version changed and tells its open Files screens. Call it once the rows
// are written: a device then never holds a version without its changes. A
// change that could not be recorded is not left out silently: every device
// of the organisation lists the drive again instead.
func (s *Server) driveChanged(org string, changes ...driveChange) {
	if err := s.driveRecord(org, changes); err != nil && !errors.Is(err, sql.ErrNoRows) {
		log.Printf("drive: a change in %s was not recorded (%v): its devices list the drive again", org, err)
		s.driveReset(org, "")
	}
}

func (s *Server) driveRecord(org string, changes []driveChange) error {
	if s.drive.owes(org) {
		return errors.New("an earlier change was not recorded either")
	}
	// The same item twice in one version keeps the wider change.
	var order [][2]string
	merged := map[[2]string]driveChange{}
	for _, c := range changes {
		key := [2]string{c.kind, c.id}
		have, twice := merged[key]
		if !twice {
			order = append(order, key)
		}
		c.deep = c.deep || have.deep
		c.lost = append(append([]string{}, have.lost...), c.lost...)
		merged[key] = c
	}
	tx, err := s.w.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var seq int64
	if err := tx.QueryRow(`UPDATE orgs SET drive_seq = drive_seq + 1 WHERE id = ? RETURNING drive_seq`, org).Scan(&seq); err != nil {
		return err
	}
	for _, key := range order {
		c := merged[key]
		if _, err := tx.Exec(`INSERT INTO drive_changes(org_id, seq, kind, id, deep, lost) VALUES(?,?,?,?,?,?)`, org, seq, c.kind, c.id, c.deep, lostText(c.lost)); err != nil {
			return err
		}
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	s.drive.changed(org, seq)
	return nil
}

// driveReset makes devices list the drive again: one person's (their view
// changed through a group), or with user empty the whole organisation's. A
// reset that cannot be written is owed: it is tried again before the next
// change is recorded, and every hour.
func (s *Server) driveReset(org, user string) {
	whole := user == "" || s.drive.owes(org)
	seq, err := func() (seq int64, err error) {
		tx, err := s.w.Begin()
		if err != nil {
			return 0, err
		}
		defer tx.Rollback()
		if err := tx.QueryRow(`UPDATE orgs SET drive_seq = drive_seq + 1 WHERE id = ? RETURNING drive_seq`, org).Scan(&seq); err != nil {
			return 0, err
		}
		if whole {
			if _, err = tx.Exec(`UPDATE orgs SET drive_floor = ? WHERE id = ?`, seq, org); err == nil {
				_, err = tx.Exec(`DELETE FROM drive_changes WHERE org_id = ?`, org)
			}
		} else {
			_, err = tx.Exec(`UPDATE users SET drive_floor = ? WHERE id = ? AND org_id = ?`, seq, user, org)
		}
		if err != nil {
			return 0, err
		}
		return seq, tx.Commit()
	}()
	if errors.Is(err, sql.ErrNoRows) { // the organisation is gone, and its devices with it
		s.drive.owe(org, false)
		return
	}
	if err != nil {
		log.Printf("drive: the devices of %s could not be told to list the drive again: %v", org, err)
		s.drive.owe(org, true)
		return
	}
	if whole {
		s.drive.owe(org, false)
	}
	s.drive.changed(org, seq)
}

// drivePrune forgets changes no device is answered from any more, and makes
// good the resets that are owed. The floor is raised before the rows go: a
// delta read around this is checked against the floor again (handleFileList).
func (s *Server) drivePrune() {
	for _, org := range s.drive.owing() {
		s.driveReset(org, "")
	}
	s.w.Exec(`UPDATE orgs SET drive_floor = drive_seq - ?1 WHERE drive_floor < drive_seq - ?1`, driveLogKeep)
	s.w.Exec(`DELETE FROM drive_changes WHERE seq <= (SELECT drive_floor FROM orgs WHERE id = drive_changes.org_id)`)
}

// purgeTrashedDocs deletes documents that have been in the trash for a month.
func (s *Server) purgeTrashedDocs() {
	rows, err := s.r.Query(`SELECT id, org_id FROM docs WHERE trashed > 0 AND trashed < ?`, now()-30*86400)
	if err != nil {
		return
	}
	gone := map[string][]driveChange{}
	for rows.Next() {
		var id, org string
		if rows.Scan(&id, &org) == nil {
			gone[org] = append(gone[org], docChange(id))
		}
	}
	rows.Close()
	for org, list := range gone {
		evictIDs := make([]string, 0, len(list))
		for i, c := range list {
			list[i] = c.lostBy(s.seenBy("d", c.id))
			s.w.Exec(`DELETE FROM docs WHERE id = ?`, c.id)
			evictIDs = append(evictIDs, c.id)
		}
		if len(evictIDs) > 0 {
			s.hub.evict(evictIDs)
		}
		s.driveChanged(org, list...)
	}
}

type driveState struct{ seq, floor, usage, quota int64 }

// driveState is the one row a device that is up to date costs.
func (s *Server) driveState(u *User) (st driveState) {
	var plan string
	s.r.QueryRow(`SELECT o.drive_seq, max(o.drive_floor, p.drive_floor), o.usage, o.plan FROM orgs o JOIN users p ON p.org_id = o.id WHERE p.id = ?`, u.ID).
		Scan(&st.seq, &st.floor, &st.usage, &plan)
	st.quota = int64(planFor(plan).StorageGB) << 30
	return st
}

// heldApart is a condition on a row n of nodes or docs (kind "node" or
// "doc"): someone may hold it on their device without the folders above it,
// because it is another person's than ?1, open to the organisation or shared
// in its own right.
func heldApart(kind string) string {
	return `(n.owner_id != ?1 OR n.access != 'private'
		OR EXISTS(SELECT 1 FROM ` + kind + `_shares WHERE ` + kind + `_id = n.id)
		OR EXISTS(SELECT 1 FROM ` + kind + `_group_shares WHERE ` + kind + `_id = n.id))`
}

func jsonList(ids []string) string {
	b, _ := json.Marshal(ids)
	return string(b)
}

// --- what one person sees ---------------------------------------------------

// nodeTree is the part of an organisation's folder structure an answer needs,
// as one person sees it: the nodes asked about and every folder above them,
// read as they are needed.
type nodeTree struct {
	s     *Server
	u     *User
	nodes map[string]*Node // nil: looked for, and not there
	seen  map[string]nodeSight
}

// nodeSight is a node's inherited role. gone: a folder above it is in the
// trash; kept: and that folder is the person's own, so their Files keeps
// what is inside it, out of sight, for a restore to show at once.
type nodeSight struct {
	role       string
	gone, kept bool
}

func (s *Server) nodeTree(u *User) *nodeTree {
	return &nodeTree{s: s, u: u, nodes: map[string]*Node{}, seen: map[string]nodeSight{}}
}

var nodeSelect = `SELECT ` + nodeCols + `, coalesce(sh.role, ''), ` + nodeViaGroups + ` FROM nodes n
	LEFT JOIN node_shares sh ON sh.node_id = n.id AND sh.user_id = ?1 WHERE n.org_id = ?2 AND `

// read returns the organisation's nodes that match where (parameters from ?3).
func (t *nodeTree) read(where string, args ...any) []*Node {
	var out []*Node
	rows, err := t.s.r.Query(nodeSelect+where, append([]any{t.u.ID, t.u.OrgID}, args...)...)
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var share, via string
		if n, err := scanNode(rows, &share, &via); err == nil {
			n.share = bestRole(share, via)
			out = append(out, n)
		}
	}
	return out
}

// take puts nodes that were read into the tree with the folders above them,
// and returns the tree's own copy of each, once.
func (t *nodeTree) take(list []*Node) []*Node {
	out := make([]*Node, 0, len(list))
	added := map[string]bool{}
	var above []string
	for _, n := range list {
		if added[n.ID] {
			continue
		}
		added[n.ID] = true
		if have := t.nodes[n.ID]; have != nil {
			n = have
		} else {
			t.nodes[n.ID] = n
			above = append(above, n.Parent)
		}
		out = append(out, n)
	}
	t.load(above)
	return out
}

// load reads these nodes and every folder above them, a level at a time.
func (t *nodeTree) load(ids []string) {
	for depth := 0; depth <= maxNodeDepth+2; depth++ {
		var want []string
		for _, id := range ids {
			if _, known := t.nodes[id]; !known && id != "" {
				t.nodes[id] = nil
				want = append(want, id)
			}
		}
		if len(want) == 0 {
			return
		}
		ids = ids[:0]
		for _, n := range t.read(`n.id IN (SELECT value FROM json_each(?3))`, jsonList(want)) {
			t.nodes[n.ID] = n
			ids = append(ids, n.Parent)
		}
	}
}

func (t *nodeTree) sight(id string, depth int) nodeSight {
	n := t.nodes[id]
	if n == nil || depth > maxNodeDepth+1 {
		return nodeSight{}
	}
	if s, done := t.seen[id]; done {
		return s
	}
	s := nodeSight{role: roleOf(t.u, n.Owner, n.Access, n.share)}
	if p := t.nodes[n.Parent]; p != nil {
		above := t.sight(n.Parent, depth+1)
		s.role = bestRole(s.role, above.role)
		switch {
		case above.gone:
			s.gone, s.kept = true, above.kept
		case p.Trashed > 0:
			s.gone, s.kept = true, above.role == "owner"
		}
	}
	t.seen[id] = s
	return s
}

// folder reports the caller's role in a folder and whether it is usable (not
// in the trash). Used to place documents.
func (t *nodeTree) folder(id string) (role string, usable bool) {
	n := t.nodes[id]
	if n == nil {
		return "", false
	}
	s := t.sight(id, 0)
	return s.role, !s.gone && n.Trashed == 0
}

// nodesSeen returns, of nodes that were read, those the person reaches, as
// they see them and with their shares. Trashed items are for their owner
// only. What is inside a trashed folder is left out, except with kept: then
// the folder's owner gets it too.
func (t *nodeTree) nodesSeen(list []*Node, kept bool) []*Node {
	out := []*Node{}
	var ids []string
	for _, n := range t.take(list) {
		s := t.sight(n.ID, 0)
		if s.role == "" || (s.gone && !(kept && s.kept)) || (!s.gone && n.Trashed > 0 && s.role != "owner") {
			continue
		}
		n.Role = s.role
		if s.role != "owner" {
			n.Link = ""
		}
		out = append(out, n)
		ids = append(ids, n.ID)
	}
	shares := t.s.sharesFor(nodeShareTables, ids)
	for _, n := range out {
		if list := shares[n.ID]; list != nil {
			n.Shares = list
		}
	}
	return out
}

// nodePage reads the organisation's next limit nodes after one id and
// returns those the person sees; more says there are nodes after last.
func (t *nodeTree) nodePage(after string, limit int, kept bool) (out []*Node, last string, more bool) {
	list := t.read(`n.id > ?3 ORDER BY n.id LIMIT ?4`, after, limit+1)
	if len(list) > limit {
		more, list = true, list[:limit]
	}
	if len(list) > 0 {
		last = list[len(list)-1].ID
	}
	return t.nodesSeen(list, kept), last, more
}

var docSelect = `SELECT d.id, d.kind, d.title, d.folder_id, d.access, d.owner_id, d.created, d.updated, d.trashed, coalesce(sh.role, ''), ` + docViaGroups + `
	FROM docs d LEFT JOIN doc_shares sh ON sh.doc_id = d.id AND sh.user_id = ?1 WHERE d.org_id = ?2 AND `

// readDocs returns the organisation's documents that match where (parameters
// from ?3), each with the role the person holds on the document itself.
func (t *nodeTree) readDocs(where string, args ...any) []Doc {
	var out []Doc
	rows, err := t.s.r.Query(docSelect+where, append([]any{t.u.ID, t.u.OrgID}, args...)...)
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var d Doc
		var share, via string
		if rows.Scan(&d.ID, &d.Kind, &d.Title, &d.Folder, &d.Access, &d.Owner, &d.Created, &d.Updated, &d.Trashed, &share, &via) == nil {
			d.Role = roleOf(t.u, d.Owner, d.Access, bestRole(share, via))
			d.Shares = []Share{}
			out = append(out, d)
		}
	}
	return out
}

// docsSeen returns, of documents that were read, those the person can open,
// with their shares. A document filed in a folder is also open to whoever
// can open that folder, and goes out of sight with a folder in the trash,
// unless it is the person's own in a folder that is not.
func (t *nodeTree) docsSeen(list []Doc) []Doc {
	out := []Doc{}
	var folders, ids []string
	for _, d := range list {
		folders = append(folders, d.Folder)
	}
	t.load(folders)
	for _, d := range list {
		if d.Folder != "" {
			role, usable := t.folder(d.Folder)
			if usable {
				d.Role = bestRole(d.Role, role)
			} else if t.nodes[d.Folder] != nil && (d.Owner != t.u.ID || role == "owner") {
				continue // its folder is in the trash
			}
		}
		if d.Role == "" || (d.Trashed > 0 && d.Role != "owner") {
			continue
		}
		out = append(out, d)
		ids = append(ids, d.ID)
	}
	shares := t.s.sharesFor(docShareTables, ids)
	for i := range out {
		if list := shares[out[i].ID]; list != nil {
			out[i].Shares = list
		}
	}
	return out
}

func (t *nodeTree) docPage(after string, limit int) (out []Doc, last string, more bool) {
	list := t.readDocs(`d.id > ?3 ORDER BY d.id LIMIT ?4`, after, limit+1)
	if len(list) > limit {
		more, list = true, list[:limit]
	}
	if len(list) > 0 {
		last = list[len(list)-1].ID
	}
	return t.docsSeen(list), last, more
}

// fileList returns every folder and file the user can reach. Trashed items
// are listed for their owner only, and only the item that was trashed, not
// what is inside it.
func (s *Server) fileList(u *User) []*Node {
	t := s.nodeTree(u)
	out := []*Node{}
	for after, more := "", true; more; {
		var page []*Node
		page, after, more = t.nodePage(after, drivePage, false)
		out = append(out, page...)
	}
	return out
}

// docList returns every document the user can open, newest first.
func (s *Server) docList(u *User) []Doc {
	t := s.nodeTree(u)
	out := []Doc{}
	for after, more := "", true; more; {
		var page []Doc
		page, after, more = t.docPage(after, drivePage)
		out = append(out, page...)
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].Updated > out[j].Updated })
	return out
}

// docSeen is one document as the user's list has it, or nil.
func (s *Server) docSeen(u *User, id string) *Doc {
	t := s.nodeTree(u)
	if list := t.docsSeen(t.readDocs(`d.id = ?3`, id)); len(list) == 1 {
		return &list[0]
	}
	return nil
}

// docsWithin is a condition on d: a document the person (?1, in organisation
// ?2) may be able to open, found from their side and never by reading the
// organisation's documents: their own and those open to the organisation
// (the ?3 newest of each), those shared with them or with a group of theirs,
// and those filed in a folder that is theirs, open, shared with them, or
// inside one that is. docsSeen has the last word (the trash).
const docsWithin = `d.id IN (
	SELECT id FROM (SELECT id FROM docs WHERE owner_id = ?1 ORDER BY updated DESC LIMIT ?3)
	UNION SELECT id FROM (SELECT id FROM docs WHERE org_id = ?2 AND access = 'org' ORDER BY updated DESC LIMIT ?3)
	UNION SELECT doc_id FROM doc_shares WHERE user_id = ?1
	UNION SELECT g.doc_id FROM doc_group_shares g JOIN mail_group_members m ON m.group_id = g.group_id WHERE m.user_id = ?1
	UNION SELECT id FROM docs WHERE folder_id IN (
		WITH RECURSIVE reach(id) AS (
			SELECT n.id FROM nodes n WHERE n.org_id = ?2 AND n.kind = 'folder' AND (n.owner_id = ?1 OR n.access = 'org'
				OR EXISTS(SELECT 1 FROM node_shares s WHERE s.node_id = n.id AND s.user_id = ?1)
				OR EXISTS(SELECT 1 FROM node_group_shares g JOIN mail_group_members m ON m.group_id = g.group_id AND m.user_id = ?1 WHERE g.node_id = n.id))
			UNION SELECT c.id FROM reach r CROSS JOIN nodes c WHERE c.org_id = ?2 AND c.parent_id = r.id AND c.kind = 'folder'
		) SELECT id FROM reach))`

// recentDocs returns the user's n most recently changed documents.
func (s *Server) recentDocs(u *User, n int) []Doc {
	t := s.nodeTree(u)
	for limit := n; ; limit *= 4 {
		// +: sorted after the documents are found, not found by reading the
		// organisation's in order.
		list := t.readDocs(docsWithin+` ORDER BY +d.updated DESC LIMIT ?3`, limit)
		out := t.docsSeen(list)
		if len(out) >= n || len(list) < limit {
			if len(out) > n {
				out = out[:n]
			}
			return out
		}
	}
}

// --- the listing a device follows -------------------------------------------

// driveDelta is what changed for one person between two versions.
type driveDelta struct {
	Nodes    []*Node  // folders and files to add or replace
	Docs     []Doc    // documents to add or replace
	Gone     []string // folders and files they no longer see
	GoneDocs []string // documents they no longer see
	// Folders whose change reached their contents: Nodes and Docs hold all
	// the person now sees inside each; the device drops whatever else it
	// had there.
	Deep []string
}

// driveDelta works out what changed for u after version since, up to seq.
// It returns nil when that is more than one answer should carry.
func (s *Server) driveDelta(u *User, since, seq int64) *driveDelta {
	// lost: the change may have taken the item from this person, who could
	// open it before.
	rows, err := s.r.Query(`SELECT kind, id, max(deep), max(CASE lost WHEN '' THEN 0 WHEN '*' THEN 1
			ELSE EXISTS(SELECT 1 FROM json_each(lost) WHERE value = ?1) END)
		FROM drive_changes WHERE org_id = ?2 AND seq > ?3 AND seq <= ?4 GROUP BY kind, id LIMIT ?5`,
		u.ID, u.OrgID, since, seq, driveDeltaMax+1)
	if err != nil {
		return nil
	}
	d := &driveDelta{Gone: []string{}, GoneDocs: []string{}, Deep: []string{}}
	var nodeIDs, docIDs, deepIDs []string
	lost := map[string]bool{}
	for count := 0; rows.Next(); count++ {
		var kind, id string
		var deep, mine bool
		if rows.Scan(&kind, &id, &deep, &mine) != nil || count == driveDeltaMax {
			rows.Close()
			return nil
		}
		if mine {
			lost[id] = true
		}
		switch {
		case kind == "d":
			docIDs = append(docIDs, id)
		case deep:
			deepIDs = append(deepIDs, id)
			fallthrough
		default:
			nodeIDs = append(nodeIDs, id)
		}
	}
	rows.Close()

	// Everything inside the folders changed deeply, a level at a time.
	t := s.nodeTree(u)
	found := t.read(`n.id IN (SELECT value FROM json_each(?3))`, jsonList(nodeIDs))
	reached := map[string]bool{} // by a deep change: the folder itself or anything inside it
	for _, id := range deepIDs {
		reached[id] = true
	}
	walked := map[string]bool{}
	filedIn := append([]string{}, deepIDs...)
	for level := deepIDs; len(level) > 0; {
		for _, id := range level {
			walked[id] = true
		}
		inside := t.read(`n.parent_id IN (SELECT value FROM json_each(?3))`, jsonList(level))
		if len(found)+len(inside) > driveDeltaMax {
			return nil
		}
		found = append(found, inside...)
		level = nil
		for _, n := range inside {
			reached[n.ID] = true
			if n.Kind == "folder" && !walked[n.ID] {
				level = append(level, n.ID)
				filedIn = append(filedIn, n.ID)
			}
		}
	}
	changedDocs := len(docIDs)
	if len(filedIn) > 0 {
		filed, err := s.r.Query(`SELECT id FROM docs WHERE folder_id IN (SELECT value FROM json_each(?))`, jsonList(filedIn))
		if err != nil {
			return nil
		}
		for filed.Next() {
			var id string
			filed.Scan(&id)
			docIDs = append(docIDs, id)
		}
		filed.Close()
	}
	if len(found)+len(docIDs) > driveDeltaMax {
		return nil
	}

	// A person is told an item is gone only when they could open it before:
	// the change took it from them (lost), or it is theirs, shared with them
	// or open to all, and a deep change above it put it out of sight (they
	// may hold it without the folders above it). Nobody learns the id of an
	// item they never had; and a folder named gone is one whose contents,
	// as far as the person still sees them, are in this answer.
	d.Nodes = t.nodesSeen(found, true)
	listed := map[string]bool{}
	for _, n := range d.Nodes {
		listed[n.ID] = true
	}
	gone := func(list *[]string, id string) {
		if !listed[id] {
			listed[id] = true
			*list = append(*list, id)
		}
	}
	for _, id := range deepIDs {
		if listed[id] || lost[id] {
			d.Deep = append(d.Deep, id)
		}
	}
	for _, id := range nodeIDs {
		if lost[id] {
			gone(&d.Gone, id)
		}
	}
	for _, n := range found {
		if reached[n.ID] && roleOf(u, n.Owner, n.Access, n.share) != "" {
			gone(&d.Gone, n.ID)
		}
	}
	read := t.readDocs(`d.id IN (SELECT value FROM json_each(?3))`, jsonList(docIDs))
	d.Docs = t.docsSeen(read)
	for _, doc := range d.Docs {
		listed[doc.ID] = true
	}
	for _, id := range docIDs[:changedDocs] {
		if lost[id] {
			gone(&d.GoneDocs, id)
		}
	}
	for _, doc := range read {
		if doc.Role != "" {
			gone(&d.GoneDocs, doc.ID)
		}
	}
	return d
}

// handleFileList is the drive as a device follows it.
//
// With ?since=<version> the answer is what changed after that version, as
// the person sees it now: "unchanged", or nodes and docs to add or replace
// with gone, goneDocs and deep (driveDelta), or "resync" when the device
// must list again. Without it, a listing from the start, a page at a time:
// "next" is the ?cursor= of the following page, and the version to keep is
// the first page's (what changes while the pages are read is in the delta
// after it). Every answer carries the storage in use.
func (s *Server) handleFileList(w http.ResponseWriter, r *http.Request, u *User) {
	st := s.driveState(u)
	out := map[string]any{"seq": st.seq, "usage": st.usage, "quota": st.quota, "maxFile": int64(maxFileSize)}
	q := r.URL.Query()
	if q.Has("since") {
		since, err := strconv.ParseInt(q.Get("since"), 10, 64)
		var d *driveDelta
		switch {
		case err != nil || since < st.floor || since > st.seq:
		case since == st.seq:
			out["unchanged"] = true
			ok(w, out)
			return
		default:
			// The record of changes may have been trimmed, or the drive reset,
			// between the floor being read and the changes: the floor is
			// raised before any row goes, so a second look at it tells.
			if d = s.driveDelta(u, since, st.seq); since < s.driveState(u).floor {
				d = nil
			}
		}
		if d == nil {
			out["resync"] = true
		} else {
			out["nodes"], out["docs"], out["gone"], out["goneDocs"], out["deep"] = d.Nodes, d.Docs, d.Gone, d.GoneDocs, d.Deep
		}
		ok(w, out)
		return
	}
	t := s.nodeTree(u)
	nodes, docs := []*Node{}, []Doc{}
	cursor, next := q.Get("cursor"), ""
	inDocs := len(cursor) > 0 && cursor[0] == 'd'
	if !inDocs {
		after := ""
		if len(cursor) > 0 {
			after = cursor[1:]
		}
		var more bool
		if nodes, after, more = t.nodePage(after, drivePage, true); more {
			next = "n" + after
		} else {
			inDocs, cursor = true, "d"
		}
	}
	if inDocs {
		var after string
		var more bool
		if docs, after, more = t.docPage(cursor[1:], drivePage); more {
			next = "d" + after
		}
	}
	out["nodes"], out["docs"] = nodes, docs
	if next != "" {
		out["next"] = next
	}
	ok(w, out)
}
