package main

// Files: the drive. Folders and uploaded files are "nodes" in a tree; the
// metadata lives in SQLite and the content on disk under <data>/files, written
// and read as streams. Documents and spreadsheets sit in the same folders
// through docs.folder_id.
//
// Access works like documents (owner, everyone in the organisation, named
// people, groups: shares.go) and is inherited: whoever may open a folder may open what is inside
// it, and the owner of a folder owns its contents.

import (
	"archive/zip"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const schemaFiles = `
CREATE TABLE IF NOT EXISTS nodes(
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL,
  parent_id TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  mime TEXT NOT NULL DEFAULT '',
  size INTEGER NOT NULL DEFAULT 0,
  access TEXT NOT NULL DEFAULT 'private',
  link TEXT NOT NULL DEFAULT '',
  created INTEGER NOT NULL,
  updated INTEGER NOT NULL,
  trashed INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS nodes_org ON nodes(org_id, parent_id);
CREATE UNIQUE INDEX IF NOT EXISTS nodes_link ON nodes(link) WHERE link != '';
CREATE TABLE IF NOT EXISTS node_shares(
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'edit',
  PRIMARY KEY(node_id, user_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS node_shares_user ON node_shares(user_id);
`

func init() {
	migrations = append(migrations, func(w *sql.DB) error {
		if _, err := w.Exec(schemaFiles); err != nil {
			return err
		}
		if err := ensureColumn(w, "docs", "folder_id", "TEXT NOT NULL DEFAULT ''"); err != nil {
			return err
		}
		return migrateDrive(w)
	})
}

const (
	maxFileSize  = 2 << 30  // one upload
	maxMailCopy  = 50 << 20 // what the mail engine accepts as one attachment
	maxNodeDepth = 32
	zipMaxPublic = 2000 // files in one public "Download all"
)

type Node struct {
	ID      string  `json:"id"`
	Kind    string  `json:"kind"` // folder | file
	Name    string  `json:"name"`
	Parent  string  `json:"parent"`
	Owner   string  `json:"owner"`
	Role    string  `json:"role"` // owner | edit | view, inherited from folders
	Access  string  `json:"access"`
	Mime    string  `json:"mime,omitempty"`
	Size    int64   `json:"size"`
	Created int64   `json:"created"`
	Updated int64   `json:"updated"`
	Trashed int64   `json:"trashed,omitempty"`
	Link    string  `json:"link,omitempty"` // public link token, shown to the owner only
	Shares  []Share `json:"shares"`

	share string // the caller's own role in node_shares, or through a group
}

const nodeCols = `n.id, n.kind, n.name, n.parent_id, n.owner_id, n.access, n.mime, n.size, n.created, n.updated, n.trashed, n.link`

func scanNode(row interface{ Scan(...any) error }, extra ...any) (*Node, error) {
	n := &Node{Shares: []Share{}}
	dest := append([]any{&n.ID, &n.Kind, &n.Name, &n.Parent, &n.Owner, &n.Access, &n.Mime, &n.Size, &n.Created, &n.Updated, &n.Trashed, &n.Link}, extra...)
	if err := row.Scan(dest...); err != nil {
		return nil, err
	}
	return n, nil
}

var roleRank = map[string]int{"": 0, "view": 1, "comment": 2, "edit": 3, "owner": 4}

func bestRole(a, b string) string {
	if roleRank[b] > roleRank[a] {
		return b
	}
	return a
}

// cleanName makes a display name safe to store and to put in a header.
func cleanName(s string) string {
	s = strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f || r == '/' || r == '\\' {
			return -1
		}
		return r
	}, s)
	s = strings.TrimSpace(s)
	for len(s) > 255 {
		_, n := utf8.DecodeLastRuneInString(s)
		s = s[:len(s)-n]
	}
	if s == "" || s == "." || s == ".." {
		return "Untitled"
	}
	return s
}

func validID(id string) bool { return len(id) == 14 && strings.Trim(id, idAlphabet) == "" }

func (s *Server) filePath(id string) string {
	return filepath.Join(s.cfg.DataDir, "files", id[:2], id)
}

// nodeRole answers "may this user reach this node, and how", walking up
// through its folders. trashed is true when the node or a folder above it is
// in the trash.
func (s *Server) nodeRole(u *User, id string) (role string, node *Node, trashed bool) {
	cur := id
	for depth := 0; cur != "" && depth <= maxNodeDepth+1; depth++ {
		var share, via string
		n, err := scanNode(s.r.QueryRow(`SELECT `+nodeCols+`, coalesce(sh.role, ''), `+nodeViaGroups+` FROM nodes n
			LEFT JOIN node_shares sh ON sh.node_id = n.id AND sh.user_id = ?1 WHERE n.id = ?2 AND n.org_id = ?3`, u.ID, cur, u.OrgID), &share, &via)
		if err != nil {
			if depth == 0 {
				return "", nil, false
			}
			break
		}
		if depth == 0 {
			node = n
		}
		if n.Trashed > 0 {
			trashed = true
		}
		role = bestRole(role, roleOf(u, n.Owner, n.Access, bestRole(share, via)))
		cur = n.Parent
	}
	if node != nil {
		node.Role = role
		if role != "owner" {
			node.Link = ""
		}
	}
	return role, node, trashed
}

func (s *Server) nodeShares(n *Node) { n.Shares = s.itemShares(nodeShareTables, n.ID) }

// orgFileBytes is the size of the organisation's files, from the counter the
// triggers of drive.go keep.
func (s *Server) orgFileBytes(orgID string) int64 {
	var n int64
	s.r.QueryRow(`SELECT file_bytes FROM orgs WHERE id = ?`, orgID).Scan(&n)
	return n
}

func (s *Server) orgQuota(orgID string) int64 {
	var plan string
	s.r.QueryRow(`SELECT plan FROM orgs WHERE id = ?`, orgID).Scan(&plan)
	return int64(planFor(plan).StorageGB) << 30
}

// Uploads in flight count against the quota before they are finished, so a
// burst of parallel uploads cannot overshoot it.
var quotaHold = struct {
	mu sync.Mutex
	m  map[string]int64
}{m: map[string]int64{}}

// reserve sets aside n bytes of an organisation's quota, or reports that
// they do not fit. The caller must release what it reserved.
func (s *Server) reserve(orgID string, n int64) bool {
	quotaHold.mu.Lock()
	defer quotaHold.mu.Unlock()
	if s.orgUsage(orgID)+quotaHold.m[orgID]+n > s.orgQuota(orgID) {
		return false
	}
	quotaHold.m[orgID] += n
	return true
}

func (s *Server) release(orgID string, n int64) {
	quotaHold.mu.Lock()
	defer quotaHold.mu.Unlock()
	if quotaHold.m[orgID] -= n; quotaHold.m[orgID] <= 0 {
		delete(quotaHold.m, orgID)
	}
}

func (s *Server) routesFiles(m *http.ServeMux) {
	m.HandleFunc("GET /api/files", s.auth(s.handleFileList))
	m.HandleFunc("GET /api/files/events", s.auth(s.handleDriveEvents))
	m.HandleFunc("POST /api/files/folders", s.auth(s.handleFolderCreate))
	m.HandleFunc("POST /api/files/upload", s.auth(s.handleFileUpload))
	m.HandleFunc("POST /api/files/from-mail", s.auth(s.handleFileFromMail))
	m.HandleFunc("PATCH /api/files/{id}", s.auth(s.handleNodeUpdate))
	m.HandleFunc("DELETE /api/files/{id}", s.auth(s.handleNodeDelete))
	m.HandleFunc("GET /api/files/{id}/content", s.auth(s.handleFileContent))
	m.HandleFunc("POST /api/files/{id}/to-mail", s.auth(s.handleFileToMail))
	// Public links: no account needed, the token is the permission.
	m.HandleFunc("GET /api/public/{token}", s.handlePublicInfo)
	m.HandleFunc("GET /api/public/{token}/content/{id}", s.handlePublicContent)
	m.HandleFunc("GET /api/public/{token}/zip", s.handlePublicZip)
}

// placeIn checks that the user may add something to a folder ("" is their
// own top level).
func (s *Server) placeIn(u *User, parent string) (int, string) {
	if parent == "" {
		return 0, ""
	}
	role, p, trashed := s.nodeRole(u, parent)
	if p == nil || role == "" {
		return 404, "That folder doesn't exist."
	}
	if p.Kind != "folder" || trashed {
		return 409, "That folder is not available."
	}
	if !canEdit(role) {
		return 403, "You can't add to this folder."
	}
	if s.nodeDepth(parent) >= maxNodeDepth {
		return 409, "Folders can't be nested any deeper."
	}
	return 0, ""
}

// topFolder is the outermost folder around a node ("" for no folder).
func (s *Server) topFolder(id string) string {
	top := id
	for depth := 0; id != "" && depth <= maxNodeDepth+1; depth++ {
		top = id
		if s.r.QueryRow(`SELECT parent_id FROM nodes WHERE id = ?`, id).Scan(&id) != nil {
			break
		}
	}
	return top
}

// mayMove decides whether something may go from one folder to another.
// Whoever owns it may put it anywhere they can add to. Someone who can only
// edit it may rearrange it inside the shared folder it lives in, but not
// carry it off into a folder of their own, where they would come to own it.
func (s *Server) mayMove(u *User, role, owner, from, to string) (int, string) {
	if to == "" && owner != u.ID {
		return 403, "Only the owner can move this out of the shared folder."
	}
	if role != "owner" && (from == "" || s.topFolder(from) != s.topFolder(to)) {
		return 403, "Only the owner can move this out of the shared folder."
	}
	return s.placeIn(u, to)
}

func (s *Server) nodeDepth(id string) int {
	d := 0
	for id != "" && d <= maxNodeDepth+1 {
		if s.r.QueryRow(`SELECT parent_id FROM nodes WHERE id = ?`, id).Scan(&id) != nil {
			break
		}
		d++
	}
	return d
}

func (s *Server) handleFolderCreate(w http.ResponseWriter, r *http.Request, u *User) {
	var in struct{ ID, Name, Parent string }
	if readJSON(r, &in) != nil {
		fail(w, 400, "bad request")
		return
	}
	if code, msg := s.placeIn(u, in.Parent); code != 0 {
		fail(w, code, msg)
		return
	}
	id := in.ID
	if !validID(id) {
		id = newID(14)
	}
	t := now()
	n := &Node{ID: id, Kind: "folder", Name: cleanName(in.Name), Parent: in.Parent, Owner: u.ID, Role: "owner", Access: "private", Created: t, Updated: t, Shares: []Share{}}
	if _, err := s.w.Exec(`INSERT INTO nodes(id, org_id, owner_id, parent_id, kind, name, created, updated) VALUES(?,?,?,?,?,?,?,?)`,
		id, u.OrgID, u.ID, n.Parent, "folder", n.Name, t, t); err != nil {
		fail(w, 409, "That folder already exists.")
		return
	}
	if in.Parent != "" {
		n.Role, _, _ = s.nodeRole(u, id)
	}
	s.driveChanged(u.OrgID, nodeChange(id))
	ok(w, n)
}

// storeFile streams a body to disk and records it as a new file. The caller
// has already checked the destination and reserved limit bytes of quota.
// freeName returns name, or name with the first number that no file in the
// folder (the person's own top level when parent is empty) has yet.
func (s *Server) freeName(u *User, parent, name string) string {
	stem, ext := name, ""
	if i := strings.LastIndex(name, "."); i > 0 {
		stem, ext = name[:i], name[i:]
	}
	for n := 2; ; n++ {
		var x int
		if s.r.QueryRow(`SELECT 1 FROM nodes WHERE org_id = ? AND parent_id = ? AND name = ? AND trashed = 0 AND (parent_id != '' OR owner_id = ?) LIMIT 1`,
			u.OrgID, parent, name, u.ID).Scan(&x) != nil {
			return name
		}
		name = fmt.Sprintf("%s (%d)%s", stem, n, ext)
	}
}

// distinct: a name already in the folder gets a number ("photo (2).jpg"),
// for copies made without a person choosing the name (Save to Files).
func (s *Server) storeFile(u *User, id, parent, name, ctype string, body io.Reader, limit int64, distinct bool) (*Node, int, string) {
	if !validID(id) {
		id = newID(14)
	}
	tmpDir := filepath.Join(s.cfg.DataDir, "files", "tmp")
	if err := os.MkdirAll(tmpDir, 0o750); err != nil {
		return nil, 500, "storage error"
	}
	tmp, err := os.CreateTemp(tmpDir, "up-*")
	if err != nil {
		return nil, 500, "storage error"
	}
	defer os.Remove(tmp.Name())
	// A name without an extension gets its type's, and a generic type is
	// replaced by what the extension or the first bytes say.
	in := newPeeker(io.LimitReader(body, limit+1))
	name, ctype = fileIdentity(cleanName(name), ctype, in.sniff)
	size, err := io.Copy(tmp, in.Reader())
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return nil, 400, "The upload was interrupted."
	}
	if size > limit {
		return nil, 413, "That file is too large."
	}
	name = cleanName(name)
	if distinct {
		name = s.freeName(u, parent, name)
	}
	t := now()
	if _, err := s.w.Exec(`INSERT INTO nodes(id, org_id, owner_id, parent_id, kind, name, mime, size, created, updated) VALUES(?,?,?,?,?,?,?,?,?,?)`,
		id, u.OrgID, u.ID, parent, "file", name, ctype, size, t, t); err != nil {
		return nil, 409, "That file already exists."
	}
	final := s.filePath(id)
	if err := os.MkdirAll(filepath.Dir(final), 0o750); err == nil {
		err = os.Rename(tmp.Name(), final)
	}
	if err != nil {
		s.w.Exec(`DELETE FROM nodes WHERE id = ?`, id)
		return nil, 500, "storage error"
	}
	n := &Node{ID: id, Kind: "file", Name: name, Parent: parent, Owner: u.ID, Role: "owner", Access: "private", Mime: ctype, Size: size, Created: t, Updated: t, Shares: []Share{}}
	if parent != "" {
		n.Role, _, _ = s.nodeRole(u, id)
	}
	s.driveChanged(u.OrgID, nodeChange(id))
	return n, 0, ""
}

// handleFileUpload takes one file as the raw request body:
// POST /api/files/upload?name=..&parent=..&id=.. with Content-Length set.
func (s *Server) handleFileUpload(w http.ResponseWriter, r *http.Request, u *User) {
	q := r.URL.Query()
	parent := q.Get("parent")
	if code, msg := s.placeIn(u, parent); code != 0 {
		fail(w, code, msg)
		return
	}
	size := r.ContentLength
	if size < 0 {
		fail(w, 411, "The upload must say how large it is.")
		return
	}
	if size > maxFileSize {
		fail(w, 413, "That file is too large (2 GB limit).")
		return
	}
	if !s.reserve(u.OrgID, size) {
		fail(w, 507, "Your organisation's storage is full.")
		return
	}
	defer s.release(u.OrgID, size)
	n, code, msg := s.storeFile(u, q.Get("id"), parent, q.Get("name"), r.Header.Get("Content-Type"), r.Body, size, false)
	if code != 0 {
		fail(w, code, msg)
		return
	}
	ok(w, n)
}

func (s *Server) handleNodeUpdate(w http.ResponseWriter, r *http.Request, u *User) {
	id := r.PathValue("id")
	role, n, _ := s.nodeRole(u, id)
	if n == nil || role == "" {
		fail(w, 404, "That item doesn't exist.")
		return
	}
	if !canEdit(role) {
		fail(w, 403, "You can't change this item.")
		return
	}
	var in struct {
		Name    *string
		Parent  *string
		Access  *string
		Trashed *bool
		Shares  *[]Share
		Link    *bool
	}
	if readJSON(r, &in) != nil {
		fail(w, 400, "bad request")
		return
	}
	// inherited: the change reaches what is inside a folder (where it is, who
	// may open it, whether it is in the trash), not only the folder's own row.
	// Such a change may take the item from people who could open it: who
	// they are is read before anything is written.
	inherited := false
	var was []string
	if in.Parent != nil || in.Access != nil || in.Trashed != nil || in.Shares != nil {
		was = s.seenBy("n", id)
	}
	if in.Parent != nil && *in.Parent != n.Parent {
		dest := *in.Parent
		if code, msg := s.mayMove(u, role, n.Owner, n.Parent, dest); code != 0 {
			fail(w, code, msg)
			return
		}
		// A folder cannot be moved into itself or anything inside it.
		for cur, depth := dest, 0; cur != "" && depth <= maxNodeDepth+1; depth++ {
			if cur == id {
				fail(w, 409, "A folder can't be moved into itself.")
				return
			}
			if s.r.QueryRow(`SELECT parent_id FROM nodes WHERE id = ?`, cur).Scan(&cur) != nil {
				break
			}
		}
		s.w.Exec(`UPDATE nodes SET parent_id = ? WHERE id = ?`, dest, id)
		inherited = true
	}
	if in.Name != nil {
		s.w.Exec(`UPDATE nodes SET name = ?, updated = ? WHERE id = ?`, cleanName(*in.Name), now(), id)
	}
	if role == "owner" {
		inherited = inherited || in.Access != nil || in.Trashed != nil || in.Shares != nil
		if in.Access != nil && (*in.Access == "private" || *in.Access == "org") {
			s.w.Exec(`UPDATE nodes SET access = ? WHERE id = ?`, *in.Access, id)
		}
		if in.Trashed != nil {
			t := int64(0)
			if *in.Trashed {
				t = now()
			}
			s.w.Exec(`UPDATE nodes SET trashed = ? WHERE id = ?`, t, id)
		}
		if in.Link != nil {
			link := ""
			if *in.Link {
				if link = n.Link; link == "" {
					link = newToken()
				}
			}
			s.w.Exec(`UPDATE nodes SET link = ? WHERE id = ?`, link, id)
		}
		if in.Shares != nil {
			if tx, err := s.w.Begin(); err == nil {
				writeShares(tx, nodeShareTables, id, u.OrgID, *in.Shares, "edit", "view")
				tx.Commit()
			}
		}
	}
	_, fresh, _ := s.nodeRole(u, id)
	if fresh == nil {
		fail(w, 404, "That item doesn't exist.")
		return
	}
	s.nodeShares(fresh)
	change := nodeChange(id)
	if inherited {
		change.deep, change.lost = n.Kind == "folder", was
		if n.Kind == "folder" {
			// Re-check active document WebSockets inside this folder subtree.
			fids := []string{id}
			for i := 0; i < len(fids); i++ {
				if rows, err := s.r.Query(`SELECT id FROM nodes WHERE org_id = ? AND parent_id = ? AND kind = 'folder'`, u.OrgID, fids[i]); err == nil {
					for rows.Next() {
						var cid string
						if rows.Scan(&cid) == nil {
							fids = append(fids, cid)
						}
					}
					rows.Close()
				}
			}
			for _, fid := range fids {
				if rows, err := s.r.Query(`SELECT id FROM docs WHERE org_id = ? AND folder_id = ?`, u.OrgID, fid); err == nil {
					for rows.Next() {
						var did string
						if rows.Scan(&did) == nil {
							s.hub.rejoin(did, u.ID)
						}
					}
					rows.Close()
				}
			}
		}
	}
	s.driveChanged(u.OrgID, change)
	ok(w, fresh)
}

// purgeNode removes a node, everything inside it and the documents filed
// there, for good, and records it as one change to the drive.
func (s *Server) purgeNode(orgID, id string) {
	// Deep: a device drops what it held inside a folder that is gone. What
	// someone may hold without the folders above it (heldApart) is named too.
	// Each is told to those who could open it, read before anything goes.
	changes := []driveChange{folderChange(id).lostBy(s.seenBy("n", id))}
	var owner string
	s.r.QueryRow(`SELECT owner_id FROM nodes WHERE id = ?`, id).Scan(&owner)
	apart := func(kind, query, parent string) (ids []string) {
		var named []string
		rows, err := s.r.Query(query, owner, orgID, parent)
		if err != nil {
			return nil
		}
		for rows.Next() {
			var c string
			var is bool
			rows.Scan(&c, &is)
			ids = append(ids, c)
			if is {
				named = append(named, c)
			}
		}
		rows.Close()
		for _, c := range named {
			changes = append(changes, driveChange{kind: kind, id: c, lost: s.seenBy(kind, c)})
		}
		return ids
	}
	ids := []string{id}
	for i := 0; i < len(ids); i++ {
		ids = append(ids, apart("n", `SELECT n.id, `+heldApart("node")+` FROM nodes n WHERE n.org_id = ?2 AND n.parent_id = ?3`, ids[i])...)
	}
	var purgedDocs []string
	for _, n := range ids {
		purgedDocs = append(purgedDocs, apart("d", `SELECT n.id, `+heldApart("doc")+` FROM docs n WHERE n.org_id = ?2 AND n.folder_id = ?3`, n)...)
	}
	for _, n := range ids {
		s.w.Exec(`DELETE FROM doc_updates WHERE doc_id IN (SELECT id FROM docs WHERE folder_id = ?)`, n)
		s.w.Exec(`DELETE FROM docs WHERE folder_id = ?`, n)
		s.w.Exec(`DELETE FROM nodes WHERE id = ?`, n)
		os.Remove(s.filePath(n))
	}
	if len(purgedDocs) > 0 {
		s.hub.evict(purgedDocs)
	}
	s.driveChanged(orgID, changes...)
}

func (s *Server) handleNodeDelete(w http.ResponseWriter, r *http.Request, u *User) {
	id := r.PathValue("id")
	role, n, _ := s.nodeRole(u, id)
	if n == nil || role == "" {
		fail(w, 404, "That item doesn't exist.")
		return
	}
	if role != "owner" {
		fail(w, 403, "Only the owner can delete this.")
		return
	}
	s.purgeNode(u.OrgID, id)
	ok(w, map[string]bool{"ok": true})
}

// filesJanitor empties what has been in the trash for a month, clears
// uploads that never finished and trims the record of drive changes.
func (s *Server) filesJanitor() {
	rows, err := s.r.Query(`SELECT id, org_id FROM nodes WHERE trashed > 0 AND trashed < ?`, now()-30*86400)
	if err == nil {
		var ids [][2]string
		for rows.Next() {
			var id, org string
			rows.Scan(&id, &org)
			ids = append(ids, [2]string{org, id})
		}
		rows.Close()
		for _, n := range ids {
			s.purgeNode(n[0], n[1])
		}
	}
	s.drivePrune()
	tmp := filepath.Join(s.cfg.DataDir, "files", "tmp")
	if entries, err := os.ReadDir(tmp); err == nil {
		for _, e := range entries {
			if info, err := e.Info(); err == nil && time.Since(info.ModTime()) > 24*time.Hour {
				os.Remove(filepath.Join(tmp, e.Name()))
			}
		}
	}
}

// --- serving content ------------------------------------------------------
//
// Everything in the drive was uploaded by someone and is served from our own
// origin, so nothing here may ever run as a page of ours. Only types on this
// list are shown in place, each as inert data; anything else is a download.

var inlineTypes = map[string]string{
	"image/png": "image/png", "image/jpeg": "image/jpeg", "image/gif": "image/gif", "image/webp": "image/webp",
	"image/avif": "image/avif", "image/bmp": "image/bmp", "image/svg+xml": "image/svg+xml",
	"video/mp4": "video/mp4", "video/webm": "video/webm", "video/ogg": "video/ogg", "video/quicktime": "video/quicktime",
	"audio/mpeg": "audio/mpeg", "audio/mp4": "audio/mp4", "audio/ogg": "audio/ogg", "audio/wav": "audio/wav",
	"audio/x-wav": "audio/wav", "audio/webm": "audio/webm", "audio/flac": "audio/flac", "audio/aac": "audio/aac",
	"audio/x-m4a":     "audio/mp4",
	"application/pdf": "application/pdf",
}

// sandboxPolicy goes on every response made of uploaded bytes (files, and
// the pictures inside documents): a sandboxed response has no origin and
// runs no script, even if a browser were talked into rendering it.
const sandboxPolicy = "sandbox; default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'self'"

// servedType maps what the uploader claimed to what we are willing to say.
// Text of every flavour (HTML, scripts, Markdown, JSON) goes out as plain
// text, which a browser displays and never interprets.
func servedType(stored string) (ctype string, inline bool) {
	if t, found := inlineTypes[stored]; found {
		return t, true
	}
	if strings.HasPrefix(stored, "text/") || stored == "application/json" || stored == "application/xml" ||
		scriptTypes[stored] || stored == "application/x-sh" || stored == "application/x-yaml" {
		return "text/plain; charset=utf-8", true
	}
	return "application/octet-stream", false
}

func (s *Server) serveFile(w http.ResponseWriter, r *http.Request, n *Node) {
	f, err := os.Open(s.filePath(n.ID))
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()
	// Files stored before fileIdentity existed may lack an extension or a
	// type; they get both on the way out.
	name, kind := fileIdentity(n.Name, n.Mime, func() string {
		t := newPeeker(f).sniff()
		f.Seek(0, io.SeekStart)
		return t
	})
	ctype, inline := servedType(kind)
	disposition := "inline"
	if !inline || r.URL.Query().Has("dl") {
		ctype, disposition = downloadType(kind), "attachment"
	}
	h := w.Header()
	h.Set("Content-Type", ctype)
	h.Set("Content-Disposition", disposition+"; filename*=UTF-8''"+url.PathEscape(name))
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
	h.Set("Referrer-Policy", "no-referrer")
	// The built-in PDF viewer refuses to start inside a sandbox, so a PDF
	// gets a policy that forbids everything a document could load or run
	// instead.
	if ctype == "application/pdf" {
		h.Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'self'")
	} else {
		h.Set("Content-Security-Policy", sandboxPolicy)
	}
	// A file's content never changes under one version (?v= its updated
	// time, as the app asks), so the browser may keep it: a picture or PDF
	// fetched ahead of the click is then the one the preview shows.
	if v := r.URL.Query().Get("v"); v != "" && v == strconv.FormatInt(n.Updated, 10) {
		h.Set("Cache-Control", "private, max-age=31536000, immutable")
	} else {
		h.Set("Cache-Control", "private, no-cache")
	}
	http.ServeContent(w, r, "", time.Unix(n.Updated, 0), f)
}

func (s *Server) handleFileContent(w http.ResponseWriter, r *http.Request, u *User) {
	role, n, _ := s.nodeRole(u, r.PathValue("id"))
	if n == nil || role == "" || n.Kind != "file" {
		fail(w, 404, "That file doesn't exist.")
		return
	}
	s.serveFile(w, r, n)
}

// --- public links ---------------------------------------------------------

// publicNode resolves a link token, and optionally an item inside the linked
// folder. It returns the linked node and the requested one.
func (s *Server) publicNode(token, id string) (root, at *Node) {
	if len(token) < 20 {
		return nil, nil
	}
	var orgID string
	root, err := scanNode(s.r.QueryRow(`SELECT `+nodeCols+`, n.org_id FROM nodes n WHERE n.link = ?`, token), &orgID)
	if err != nil {
		return nil, nil
	}
	// A link stops working while the item, or a folder above it, is in the trash.
	for cur, depth := root.ID, 0; cur != "" && depth <= maxNodeDepth+1; depth++ {
		var trashed int64
		if s.r.QueryRow(`SELECT parent_id, trashed FROM nodes WHERE id = ?`, cur).Scan(&cur, &trashed) != nil {
			break
		}
		if trashed > 0 {
			return nil, nil
		}
	}
	if id == "" || id == root.ID {
		return root, root
	}
	at, err = scanNode(s.r.QueryRow(`SELECT `+nodeCols+` FROM nodes n WHERE n.id = ? AND n.org_id = ?`, id, orgID))
	if err != nil || at.Trashed > 0 {
		return nil, nil
	}
	// The requested item must sit inside the linked folder.
	for cur, depth := at.Parent, 0; depth <= maxNodeDepth+1; depth++ {
		if cur == root.ID {
			return root, at
		}
		var trashed int64
		if cur == "" || s.r.QueryRow(`SELECT parent_id, trashed FROM nodes WHERE id = ?`, cur).Scan(&cur, &trashed) != nil || trashed > 0 {
			break
		}
	}
	return nil, nil
}

type publicItem struct {
	ID      string `json:"id"`
	Kind    string `json:"kind"`
	Name    string `json:"name"`
	Mime    string `json:"mime,omitempty"`
	Size    int64  `json:"size"`
	Updated int64  `json:"updated"`
}

func publicView(n *Node) publicItem {
	return publicItem{n.ID, n.Kind, n.Name, n.Mime, n.Size, n.Updated}
}

func (s *Server) handlePublicInfo(w http.ResponseWriter, r *http.Request) {
	if !s.lim.allow("public:"+clientIP(r), 600, time.Minute) {
		fail(w, 429, "Too many requests. Try again in a minute.")
		return
	}
	root, at := s.publicNode(r.PathValue("token"), r.URL.Query().Get("at"))
	if root == nil {
		// The page's title already says the link isn't available; this is why.
		fail(w, 404, "It may have been switched off by the person who shared it.")
		return
	}
	var orgName string
	s.r.QueryRow(`SELECT o.name FROM orgs o JOIN nodes n ON n.org_id = o.id WHERE n.id = ?`, root.ID).Scan(&orgName)
	out := map[string]any{"root": publicView(root), "at": publicView(at), "org": orgName, "parent": ""}
	if at.ID != root.ID && at.Parent != root.ID {
		out["parent"] = at.Parent // a folder inside the linked one
	}
	if at.Kind == "folder" {
		items := []publicItem{}
		rows, err := s.r.Query(`SELECT `+nodeCols+` FROM nodes n WHERE n.parent_id = ? AND n.trashed = 0 ORDER BY n.kind DESC, n.name COLLATE NOCASE LIMIT 5000`, at.ID)
		if err == nil {
			defer rows.Close()
			for rows.Next() {
				if n, err := scanNode(rows); err == nil {
					items = append(items, publicView(n))
				}
			}
		}
		out["items"] = items
		// The way back up, never past the linked folder.
		path := []publicItem{}
		for cur := at; cur != nil && cur.ID != root.ID && len(path) <= maxNodeDepth; {
			path = append([]publicItem{publicView(cur)}, path...)
			next, err := scanNode(s.r.QueryRow(`SELECT `+nodeCols+` FROM nodes n WHERE n.id = ?`, cur.Parent))
			if err != nil {
				break
			}
			cur = next
		}
		out["path"] = path
	}
	ok(w, out)
}

func (s *Server) handlePublicContent(w http.ResponseWriter, r *http.Request) {
	if !s.lim.allow("public:"+clientIP(r), 600, time.Minute) {
		fail(w, 429, "Too many requests. Try again in a minute.")
		return
	}
	_, at := s.publicNode(r.PathValue("token"), r.PathValue("id"))
	if at == nil || at.Kind != "file" {
		http.NotFound(w, r)
		return
	}
	s.serveFile(w, r, at)
}

// handlePublicZip is "Download all" on a public folder page: the folder
// (?at= one inside the linked one) with everything in it, as one zip,
// stored and streamed like the mail attachments' (handleMailZip).
func (s *Server) handlePublicZip(w http.ResponseWriter, r *http.Request) {
	if !s.lim.allow("public:"+clientIP(r), 600, time.Minute) {
		fail(w, 429, "Too many requests. Try again in a minute.")
		return
	}
	_, at := s.publicNode(r.PathValue("token"), r.URL.Query().Get("at"))
	if at == nil || at.Kind != "folder" {
		http.NotFound(w, r)
		return
	}
	// Collected first, so the zip never holds a database read open.
	type entry struct {
		path string
		n    *Node
	}
	var files []entry
	var walk func(id, dir string, depth int)
	walk = func(id, dir string, depth int) {
		rows, err := s.r.Query(`SELECT `+nodeCols+` FROM nodes n WHERE n.parent_id = ? AND n.trashed = 0 ORDER BY n.kind DESC, n.name COLLATE NOCASE`, id)
		if err != nil {
			return
		}
		var sub []*Node
		for rows.Next() {
			if n, err := scanNode(rows); err == nil {
				if n.Kind == "folder" {
					sub = append(sub, n)
				} else if len(files) < zipMaxPublic {
					files = append(files, entry{dir, n})
				}
			}
		}
		rows.Close()
		for _, f := range sub {
			if depth < maxNodeDepth {
				walk(f.ID, dir+f.Name+"/", depth+1)
			}
		}
	}
	walk(at.ID, "", 0)
	h := w.Header()
	h.Set("Cache-Control", "no-store")
	h.Set("Content-Type", "application/zip")
	h.Set("Content-Disposition", "attachment; filename*=UTF-8''"+url.PathEscape(at.Name+".zip"))
	h.Set("X-Content-Type-Options", "nosniff")
	zw := zip.NewWriter(w)
	used := map[string]bool{}
	for _, e := range files {
		f, err := os.Open(s.filePath(e.n.ID))
		if err != nil {
			continue
		}
		name, _ := fileIdentity(e.n.Name, e.n.Mime, nil)
		zf, err := zw.CreateHeader(&zip.FileHeader{Name: freeZipName(used, e.path+name), Method: zip.Store, Modified: time.Unix(e.n.Updated, 0)})
		if err == nil {
			_, err = io.Copy(zf, f)
		}
		f.Close()
		if err != nil {
			return // the zip is cut short; the browser reports a failed download
		}
	}
	zw.Close()
}

// --- mail -----------------------------------------------------------------

// handleFileFromMail copies an attachment from the caller's mailbox (or with
// ?group= a group's) into the drive, engine to disk, without a trip through
// the browser.
func (s *Server) handleFileFromMail(w http.ResponseWriter, r *http.Request, u *User) {
	var in struct{ ID, BlobID, Name, Type, Parent string }
	if readJSON(r, &in) != nil || in.BlobID == "" {
		fail(w, 400, "bad request")
		return
	}
	s.copyFromMail(w, r, u, in.BlobID, in.ID, in.Name, in.Type, in.Parent)
}

func (s *Server) copyFromMail(w http.ResponseWriter, r *http.Request, u *User, blobID, id, name, ctype, parent string) {
	if !u.MailReady || s.cfg.MailURL == "" {
		fail(w, 503, "Your mailbox is being set up.")
		return
	}
	acct, code, msg := s.mailAccount(r, u)
	if code != 0 {
		fail(w, code, msg)
		return
	}
	if code, msg := s.placeIn(u, parent); code != 0 {
		fail(w, code, msg)
		return
	}
	res, err := s.mailBlob(r.Context(), u, acct, blobID)
	if err != nil {
		fail(w, 502, "The mail service is not responding.")
		return
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		fail(w, 404, "That attachment is no longer available.")
		return
	}
	hold := int64(maxMailCopy)
	if res.ContentLength >= 0 && res.ContentLength < hold {
		hold = res.ContentLength
	}
	if !s.reserve(u.OrgID, hold) {
		fail(w, 507, "Your organisation's storage is full.")
		return
	}
	defer s.release(u.OrgID, hold)
	n, code, msg := s.storeFile(u, id, parent, name, ctype, res.Body, hold, true)
	if code != 0 {
		fail(w, code, msg)
		return
	}
	ok(w, n)
}

// handleFileToMail hands a file to the mail engine as an attachment for the
// message the caller is writing, in their own mailbox or with ?group= a
// group's they send from.
func (s *Server) handleFileToMail(w http.ResponseWriter, r *http.Request, u *User) {
	p, code, msg := s.fileToMail(r, u, r.PathValue("id"))
	if code != 0 {
		fail(w, code, msg)
		return
	}
	ok(w, map[string]any{"blobId": p.BlobID, "type": p.Type, "name": p.Name, "size": p.Size})
}

func (s *Server) fileToMail(r *http.Request, u *User, id string) (*jmapPart, int, string) {
	role, n, _ := s.nodeRole(u, id)
	if n == nil || role == "" || n.Kind != "file" {
		return nil, 404, "That file doesn't exist."
	}
	f, err := os.Open(s.filePath(n.ID))
	if err != nil {
		return nil, 404, "That file doesn't exist."
	}
	defer f.Close()
	name, ctype := fileIdentity(n.Name, n.Mime, func() string {
		t := newPeeker(f).sniff()
		f.Seek(0, io.SeekStart)
		return t
	})
	return s.bytesToMail(r, u, name, ctype, f, n.Size)
}

// bytesToMail puts a file in the mail engine, for the mailbox the request
// works in, as something to attach.
func (s *Server) bytesToMail(r *http.Request, u *User, name, ctype string, body io.Reader, size int64) (*jmapPart, int, string) {
	if !u.MailReady || s.cfg.MailURL == "" {
		return nil, 503, "Your mailbox is being set up."
	}
	acct, code, msg := s.mailAccount(r, u)
	if code != 0 {
		return nil, code, msg
	}
	if !acct.maySend() {
		return nil, 403, acct.viewerRefused()
	}
	if size > maxMailCopy {
		return nil, 413, "That file is too large to attach (50 MB limit). Share a link to it instead."
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Minute)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, "POST", s.cfg.MailURL+"/jmap/upload/"+url.PathEscape(acct.ID)+"/", body)
	if err != nil {
		return nil, 500, "mail error"
	}
	req.ContentLength = size
	req.SetBasicAuth(u.Email, u.MailSecret)
	req.Header.Set("Content-Type", ctype)
	res, err := mailClient.Do(req)
	if err != nil {
		return nil, 502, "The mail service is not responding."
	}
	defer res.Body.Close()
	var up struct {
		BlobID string `json:"blobId"`
	}
	if res.StatusCode >= 300 || json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(&up) != nil || up.BlobID == "" {
		return nil, 502, "The mail service refused that file."
	}
	return &jmapPart{BlobID: up.BlobID, Type: ctype, Name: name, Size: size}, 0, ""
}

// ensureColumn adds a column to a table created by an earlier version.
func ensureColumn(w *sql.DB, table, column, def string) error {
	if has, err := hasColumn(w, table, column); err != nil || has {
		return err
	}
	_, err := w.Exec(`ALTER TABLE ` + table + ` ADD COLUMN ` + column + ` ` + def)
	return err
}
