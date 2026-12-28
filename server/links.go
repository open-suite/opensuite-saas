package main

// Spreadsheets that read cells of other spreadsheets. A workbook keeps the
// values it read last in a hidden sheet for each link (sheet-links.js in the
// app); here they are brought up to date, and here it is decided what may be
// read.
//
// Nothing in the workbook is trusted for that: anyone who may edit it could
// write a link into it that asks for a spreadsheet only a colleague can
// open, and wait for the colleague to open this one. So a person lets
// through exactly the areas they add themselves (linkGrant), each is kept in
// sheet_links with who that was, and an area is read only while they can
// still open the spreadsheet it is in.
//
// A spreadsheet that others read is remembered when it changes
// (linksChanged) and theirs are refreshed a moment later.

import (
	"context"
	"database/sql"
	"encoding/json"
	"log"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"
)

// A row lets the spreadsheet `target` read one area through one of its links
// (key). source and tab are the spreadsheet and the sheet's own id in it. A
// link to a file that is not here yet has no source but the name it waits
// for (want, by linkName).
const schemaSheetLinks = `
CREATE TABLE IF NOT EXISTS sheet_links(
  target TEXT NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  area TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT '',
  tab INTEGER NOT NULL DEFAULT 0,
  want TEXT NOT NULL DEFAULT '',
  by_user TEXT NOT NULL,
  PRIMARY KEY(target, key, area)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS sheet_links_source ON sheet_links(source);
CREATE INDEX IF NOT EXISTS sheet_links_want ON sheet_links(want);
`

func init() {
	migrations = append(migrations, func(w *sql.DB) error {
		_, err := w.Exec(schemaSheetLinks)
		return err
	})
}

const linkProblem = "Why its values are not up to date: unconnected (no spreadsheet of that name yet), many (several have it), gone, sheet (it has no such sheet), access (nobody who let this be read can open it now); empty when all is well."

var linkSchema = object(js{
	"title":   str("The other spreadsheet's title, as formulas name it."),
	"tab":     str("The sheet in it."),
	"doc":     str("Its id; empty when not connected."),
	"file":    str("The file name it had in an Excel file."),
	"problem": str(linkProblem),
	"areas":   array(str(""), "The cells read."),
})

var linkedResult = object(js{"ok": boolean(""), "links": array(linkSchema, "Links that could not be read, if any.")})

type sheetLink struct {
	Key     string   `json:"key"`
	Doc     string   `json:"doc"`
	File    string   `json:"file"`
	Title   string   `json:"title"`
	Tab     string   `json:"tab"`
	TabID   int64    `json:"tabId"`
	Problem string   `json:"problem"`
	Areas   []string `json:"areas"`
}

// linkGrant is what the person asking lets the spreadsheet read with their
// access: everything it asks for, or the areas of some links.
type linkGrant struct {
	All   bool
	Areas map[string][]string
}

func (g linkGrant) covers(key, area string) bool {
	if g.All {
		return true
	}
	for _, a := range g.Areas[key] {
		if a == area {
			return true
		}
	}
	return false
}

func (g linkGrant) touches(key string) bool { return g.All || len(g.Areas[key]) > 0 }

var (
	fileEnding = regexp.MustCompile(`(?i)\.(xlsx|xlsm|xls|ods)$`)
	nameGaps   = regexp.MustCompile(`[-_\s]+`)
	brackets   = strings.NewReplacer("[", "(", "]", ")")
)

// linkName is what two names of one spreadsheet have in common (nameKey in
// sheet-links.js).
func linkName(title string) string {
	if title == "" {
		title = "Untitled"
	}
	t := brackets.Replace(fileEnding.ReplaceAllString(title, ""))
	return strings.ToLower(strings.TrimSpace(nameGaps.ReplaceAllString(t, " ")))
}

// findSheet is the spreadsheet of that name, or id, that a member can open.
// but is the one asking, which cannot be linked to itself.
func (s *Server) findSheet(u *User, name, but string) (id, title, problem string) {
	if d := s.openableDoc(u, name); d != nil && d.Kind == "sheet" {
		if d.ID == but {
			return "", "", "self"
		}
		return d.ID, d.Title, ""
	}
	want := linkName(name)
	rows, err := s.r.Query(`SELECT id, title FROM docs WHERE org_id = ? AND kind = 'sheet' AND trashed = 0`, u.OrgID)
	if err != nil {
		return "", "", "unconnected"
	}
	var named [][2]string
	for rows.Next() {
		var d, t string
		if rows.Scan(&d, &t) == nil && linkName(t) == want {
			named = append(named, [2]string{d, t})
		}
	}
	rows.Close()
	self := false
	n := 0
	for _, d := range named {
		if d[0] == but {
			self = true
		} else if s.openableDoc(u, d[0]) != nil {
			id, title = d[0], d[1]
			n++
		}
	}
	switch {
	case n > 1:
		return "", "", "many"
	case n == 1:
		return id, title, ""
	case self:
		return "", "", "self"
	}
	return "", "", "unconnected"
}

// member is an active member by id, or nil.
func (s *Server) member(id string) *User {
	if u := s.userByID(id); u != nil && u.Status == "active" {
		return u
	}
	return nil
}

func (s *Server) canOpenSheet(u *User, id string) bool {
	return u != nil && s.openableDoc(u, id) != nil
}

// refreshLinks brings what a spreadsheet reads from others up to date and
// says how each link is. u is who asks, or nil when nobody does (another
// spreadsheet changed), and grant what they let through.
func (s *Server) refreshLinks(ctx context.Context, u *User, id string, grant linkGrant) ([]sheetLink, error) {
	if u == nil {
		grant = linkGrant{}
	}
	answer := func(call string, raw json.RawMessage) any {
		var a struct {
			Key, Doc, Title, File string
			Areas                 []string
		}
		switch call {
		case "linkSource":
			json.Unmarshal(raw, &a)
			return s.linkSource(u, id, grant, a.Key, a.Doc, a.Title, a.File, a.Areas)
		case "linkAllow":
			var in struct {
				Key, Doc, Title, File string
				Tab                   int64
				Areas                 []string
			}
			json.Unmarshal(raw, &in)
			refused := []string{}
			for _, area := range in.Areas {
				if !s.linkAllowed(u, id, grant, in.Key, in.Doc, linkName(orElse(in.File, in.Title)), in.Tab, area) {
					refused = append(refused, area)
				}
			}
			return map[string]any{"refused": refused}
		}
		return nil
	}
	by := u
	if by == nil {
		by = &User{} // the change is nobody's: it is not put down to anyone
	}
	for range writeTries {
		st, at, found := s.docState(id)
		if !found {
			return nil, sql.ErrNoRows
		}
		raw, err := s.engine.run(ctx, "sheet.refreshLinks", map[string]any{"state": st}, answer)
		if err != nil {
			return nil, err
		}
		var res struct {
			engineWrite
			Links []sheetLink `json:"links"`
		}
		if err := json.Unmarshal(raw, &res); err != nil {
			return nil, err
		}
		if res.Update == "" || s.writeUpdate(by, id, res.Update, &res.Text, at) {
			s.forgetReads(id, res.Links)
			return res.Links, nil
		}
	}
	return nil, errEngineDown
}

func orElse(a, b string) string {
	if a != "" {
		return a
	}
	return b
}

// linkSource answers the engine's question which spreadsheet a link stands
// for, with its state. Whoever may read none of it is not told its title.
func (s *Server) linkSource(u *User, target string, grant linkGrant, key, doc, title, file string, areas []string) any {
	problem := func(p string) any { return map[string]string{"problem": p} }
	type let struct{ source, want, by string }
	var lets []let
	rows, err := s.r.Query(`SELECT DISTINCT source, want, by_user FROM sheet_links WHERE target = ? AND key = ?`, target, key)
	if err != nil {
		return problem("access")
	}
	for rows.Next() {
		var l let
		rows.Scan(&l.source, &l.want, &l.by)
		lets = append(lets, l)
	}
	rows.Close()

	if doc == "" {
		want := linkName(orElse(file, title))
		var who []*User
		if grant.touches(key) {
			who = append(who, u)
			for _, area := range areas {
				if grant.covers(key, area) {
					s.w.Exec(`INSERT OR REPLACE INTO sheet_links(target, key, area, want, by_user) VALUES(?,?,?,?,?)`, target, key, area, want, u.ID)
				}
			}
		}
		for _, l := range lets {
			if l.source == "" && l.want == want {
				if m := s.member(l.by); m != nil {
					who = append(who, m)
				}
			}
		}
		p := "unconnected"
		for _, m := range who {
			var found string
			if found, _, p = s.findSheet(m, want, target); found != "" {
				doc = found
				break
			}
		}
		if doc == "" {
			if p == "self" {
				p = "unconnected"
			}
			return problem(p)
		}
	} else {
		var trashed int64
		if s.r.QueryRow(`SELECT trashed FROM docs WHERE id = ? AND kind = 'sheet'`, doc).Scan(&trashed) != nil || trashed > 0 {
			return problem("gone")
		}
		may := grant.touches(key) && s.canOpenSheet(u, doc)
		for _, l := range lets {
			may = may || l.source == doc && s.canOpenSheet(s.member(l.by), doc)
		}
		if !may || doc == target {
			return problem("access")
		}
	}
	st, _, found := s.docState(doc)
	if !found {
		return problem("gone")
	}
	var name string
	s.r.QueryRow(`SELECT title FROM docs WHERE id = ?`, doc).Scan(&name)
	return map[string]any{"doc": doc, "title": name, "state": st}
}

// linkAllowed says whether a spreadsheet may read an area of another, and
// keeps what the person asking lets through.
func (s *Server) linkAllowed(u *User, target string, grant linkGrant, key, doc, want string, tab int64, area string) bool {
	keep := func(by string) {
		s.w.Exec(`INSERT OR REPLACE INTO sheet_links(target, key, area, source, tab, by_user) VALUES(?,?,?,?,?,?)`, target, key, area, doc, tab, by)
	}
	if grant.covers(key, area) && s.canOpenSheet(u, doc) {
		keep(u.ID)
		return true
	}
	var source, waits, by string
	var on int64
	if s.r.QueryRow(`SELECT source, want, tab, by_user FROM sheet_links WHERE target = ? AND key = ? AND area = ?`, target, key, area).Scan(&source, &waits, &on, &by) != nil {
		return false
	}
	if !s.canOpenSheet(s.member(by), doc) {
		return false
	}
	if source == "" && waits == want {
		keep(by)
		return true
	}
	return source == doc && on == tab
}

// forgetReads drops what no formula reads any more, so that only what
// someone adds again themselves is read again.
func (s *Server) forgetReads(target string, links []sheetLink) {
	used := map[[2]string]bool{}
	for _, l := range links {
		for _, a := range l.Areas {
			used[[2]string{l.Key, a}] = true
		}
	}
	rows, err := s.r.Query(`SELECT key, area FROM sheet_links WHERE target = ?`, target)
	if err != nil {
		return
	}
	var gone [][2]string
	for rows.Next() {
		var k [2]string
		if rows.Scan(&k[0], &k[1]) == nil && !used[k] {
			gone = append(gone, k)
		}
	}
	rows.Close()
	for _, k := range gone {
		s.w.Exec(`DELETE FROM sheet_links WHERE target = ? AND key = ? AND area = ?`, target, k[0], k[1])
	}
}

// keepReads lets a copy read what the spreadsheet it was made from may, as
// far as the person copying can open it themselves.
func (s *Server) keepReads(u *User, from, to string) {
	if from == to {
		return
	}
	for _, doc := range append(s.column(`SELECT DISTINCT source FROM sheet_links WHERE target = ?`, from), "") {
		if doc == "" || s.canOpenSheet(u, doc) {
			s.w.Exec(`INSERT OR IGNORE INTO sheet_links(target, key, area, source, tab, want, by_user)
				SELECT ?, key, area, source, tab, want, ? FROM sheet_links WHERE target = ? AND source = ?`, to, u.ID, from, doc)
		}
	}
}

// withLinks finishes a write through the API: when it made the spreadsheet
// read others, their values are brought before the answer, which lists the
// links that could not be read. letIn is what the write itself lets through.
func (s *Server) withLinks(r *http.Request, u *User, id string, reads, letIn map[string][]string, out map[string]any) map[string]any {
	if len(reads) == 0 {
		return out
	}
	links, err := s.refreshLinks(r.Context(), u, id, linkGrant{Areas: letIn})
	if err != nil {
		log.Printf("links of %s: %v", id, err)
		return out
	}
	bad := []sheetLink{}
	for _, l := range links {
		if l.Problem != "" {
			bad = append(bad, l)
		}
	}
	if len(bad) > 0 {
		out["links"] = bad
	}
	return out
}

// handleLinksRefresh serves the app (which says what the person has just
// added: areas, or a copy's original) and the API.
func (s *Server) handleLinksRefresh(w http.ResponseWriter, r *http.Request, u *User) {
	var in struct {
		All   bool
		Areas map[string][]string
		From  string
	}
	if readJSON(r, &in) != nil {
		fail(w, 400, "bad request")
		return
	}
	if _, allowed := s.contentDoc(w, r, u, "sheet", "edit"); !allowed {
		return
	}
	if !s.lim.allow("links:"+u.ID, 120, time.Minute) {
		fail(w, 429, "Too many at once. Try again in a minute.")
		return
	}
	id := r.PathValue("id")
	if in.From != "" && s.openableDoc(u, in.From) != nil {
		s.keepReads(u, in.From, id)
	}
	links, err := s.refreshLinks(r.Context(), u, id, linkGrant{All: in.All, Areas: in.Areas})
	if err != nil {
		fail(w, 503, "Linked spreadsheets can't be read right now. Try again shortly.")
		return
	}
	if links == nil {
		links = []sheetLink{}
	}
	ok(w, map[string]any{"links": links})
}

// --- following ------------------------------------------------------------------

// How long after a change those who read it are refreshed (typing goes on),
// and how many times a change is passed on from one spreadsheet to the next,
// so that two that read each other come to rest.
var linkPause = 1500 * time.Millisecond // shorter in tests

const linkHops = 8

type sheetLinks struct {
	mu   sync.Mutex
	due  map[string]int // changed spreadsheets waiting for linkPause -> hops so far
	hops map[string]int // being refreshed now -> what a change to it counts as
}

// linksChanged: a spreadsheet changed, so those that read it follow.
func (s *Server) linksChanged(id string) {
	l := &s.links
	l.mu.Lock()
	defer l.mu.Unlock()
	hop := l.hops[id]
	if hop >= linkHops {
		return
	}
	if was, waiting := l.due[id]; waiting {
		l.due[id] = min(was, hop)
		return
	}
	if l.due == nil {
		l.due, l.hops = map[string]int{}, map[string]int{}
	}
	l.due[id] = hop
	time.AfterFunc(linkPause, func() {
		l.mu.Lock()
		hop := l.due[id]
		delete(l.due, id)
		l.mu.Unlock()
		for _, target := range s.column(`SELECT DISTINCT target FROM sheet_links WHERE source = ?`, id) {
			s.follow(target, hop+1)
		}
	})
}

// linksWanted: a spreadsheet was made, so links that wait for one of its
// name connect.
func (s *Server) linksWanted(org, title string) {
	time.AfterFunc(linkPause, func() {
		for _, target := range s.column(`SELECT DISTINCT l.target FROM sheet_links l JOIN docs d ON d.id = l.target WHERE l.want = ? AND d.org_id = ?`, linkName(title), org) {
			s.follow(target, 1)
		}
	})
}

// linksRestored: an older version of a spreadsheet is back, with the values
// it had read then.
func (s *Server) linksRestored(id string) {
	time.AfterFunc(linkPause, func() {
		for _, target := range s.column(`SELECT DISTINCT target FROM sheet_links WHERE target = ?`, id) {
			s.follow(target, 1)
		}
	})
}

func (s *Server) follow(target string, hop int) {
	l := &s.links
	l.mu.Lock()
	if l.hops == nil {
		l.due, l.hops = map[string]int{}, map[string]int{}
	}
	l.hops[target] = hop
	l.mu.Unlock()
	defer func() {
		l.mu.Lock()
		delete(l.hops, target)
		l.mu.Unlock()
	}()
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	if _, err := s.refreshLinks(ctx, nil, target, linkGrant{}); err != nil && err != sql.ErrNoRows {
		log.Printf("links of %s: %v", target, err)
	}
}
