package main

// Custom apps: per-organisation enablement, per-user/group/tab permissions,
// and a versioned JSON record store with ?since= delta sync so custom apps
// (and site-private internal tools) reuse Open Suite's identity, isolation
// and 100 ms speed without bloating core Open Suite for other organisations.

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

const schemaCustomApps = `
CREATE TABLE IF NOT EXISTS custom_app_orgs(
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  seq INTEGER NOT NULL DEFAULT 0,
  updated INTEGER NOT NULL,
  PRIMARY KEY(org_id, slug)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS custom_app_access(
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  principal_type TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'editor',
  tabs TEXT NOT NULL DEFAULT '["*"]',
  PRIMARY KEY(org_id, slug, principal_type, principal_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS custom_app_access_org ON custom_app_access(org_id, slug);

CREATE TABLE IF NOT EXISTS custom_app_records(
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  id TEXT NOT NULL,
  collection TEXT NOT NULL DEFAULT '',
  tab TEXT NOT NULL DEFAULT '',
  data TEXT NOT NULL DEFAULT '{}',
  seq INTEGER NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  created INTEGER NOT NULL,
  updated INTEGER NOT NULL,
  updated_by TEXT NOT NULL DEFAULT '',
  PRIMARY KEY(org_id, slug, id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS custom_app_records_seq ON custom_app_records(org_id, slug, seq);
`

func init() {
	migrations = append(migrations, func(w *sql.DB) error {
		_, err := w.Exec(schemaCustomApps)
		return err
	})
}

// customAppRoutes lets optional site-specific Go files register extra routes
// from init() without modifying server/main.go.
var customAppRoutes []func(*Server, *http.ServeMux)

// customAppStart lets optional site-specific Go files launch background
// workers (e.g. cache pollers) under the server's lifetime context.
var customAppStart []func(*Server, context.Context)

var (
	appSlugRe  = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,31}$`)
	appRecIDRe = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
	appRoles   = map[string]int{"viewer": 1, "editor": 2, "admin": 3}
)

const maxAppRecordBytes = 256 << 10 // 256 KiB per JSON record

// AppAccess is a user's resolved permissions for one custom app in their org.
type AppAccess struct {
	Slug    string   `json:"slug"`
	Enabled bool     `json:"enabled"`
	Role    string   `json:"role,omitempty"`
	Tabs    []string `json:"tabs"`
	AllTabs bool     `json:"allTabs"`
}

func (a AppAccess) Allowed() bool  { return a.Enabled && a.Role != "" }
func (a AppAccess) CanWrite() bool { return a.Enabled && (a.Role == "editor" || a.Role == "admin") }
func (a AppAccess) CanAdmin() bool { return a.Enabled && a.Role == "admin" }
func (a AppAccess) CanTab(tab string) bool {
	if !a.Allowed() {
		return false
	}
	if a.AllTabs || tab == "" {
		return true
	}
	return slices.Contains(a.Tabs, tab)
}

type AppAccessRule struct {
	PrincipalType string   `json:"principalType"`
	PrincipalID   string   `json:"principalId"`
	Role          string   `json:"role"`
	Tabs          []string `json:"tabs"`
}

type AppOrgAdmin struct {
	Slug    string          `json:"slug"`
	Enabled bool            `json:"enabled"`
	Access  []AppAccessRule `json:"access"`
}

type AppRecord struct {
	ID         string          `json:"id"`
	Collection string          `json:"collection"`
	Tab        string          `json:"tab"`
	Data       json.RawMessage `json:"data"`
	Seq        int64           `json:"seq"`
	Created    int64           `json:"created"`
	Updated    int64           `json:"updated"`
	UpdatedBy  string          `json:"updatedBy"`
}

func parseTabsJSON(raw string) []string {
	var tabs []string
	if json.Unmarshal([]byte(raw), &tabs) != nil {
		return nil
	}
	out := make([]string, 0, len(tabs))
	for _, t := range tabs {
		t = strings.TrimSpace(t)
		if t != "" && !slices.Contains(out, t) {
			out = append(out, t)
		}
	}
	return out
}

// appAccess resolves u's effective role and allowed tabs for slug.
func (s *Server) appAccess(u *User, slug string) AppAccess {
	out := AppAccess{Slug: slug, Tabs: []string{}}
	if u == nil || !appSlugRe.MatchString(slug) {
		return out
	}
	var enabled int
	if s.r.QueryRow(`SELECT enabled FROM custom_app_orgs WHERE org_id = ? AND slug = ?`, u.OrgID, slug).Scan(&enabled) != nil || enabled == 0 {
		return out
	}
	out.Enabled = true
	if u.isAdmin() {
		out.Role = "admin"
		out.AllTabs = true
		out.Tabs = []string{"*"}
		return out
	}
	rows, err := s.r.Query(`
		SELECT role, tabs FROM custom_app_access
		WHERE org_id = ? AND slug = ?
		  AND (
		    (principal_type = 'all' AND principal_id = '*')
		    OR (principal_type = 'user' AND principal_id = ?)
		    OR (principal_type = 'group' AND principal_id IN (
		      SELECT group_id FROM mail_group_members WHERE user_id = ?
		    ))
		  )`, u.OrgID, slug, u.ID, u.ID)
	if err != nil {
		return out
	}
	defer rows.Close()
	bestRank := 0
	for rows.Next() {
		var role, tabsRaw string
		if rows.Scan(&role, &tabsRaw) != nil {
			continue
		}
		if r := appRoles[role]; r > bestRank {
			bestRank = r
			out.Role = role
		}
		for _, t := range parseTabsJSON(tabsRaw) {
			if t == "*" {
				out.AllTabs = true
			} else if !slices.Contains(out.Tabs, t) {
				out.Tabs = append(out.Tabs, t)
			}
		}
	}
	if out.AllTabs {
		out.Tabs = []string{"*"}
	}
	return out
}

// userApps returns all enabled custom apps that u can access, for boot().
func (s *Server) userApps(u *User) []AppAccess {
	out := []AppAccess{}
	if u == nil {
		return out
	}
	rows, err := s.r.Query(`SELECT slug FROM custom_app_orgs WHERE org_id = ? AND enabled = 1 ORDER BY slug`, u.OrgID)
	if err != nil {
		return out
	}
	var slugs []string
	for rows.Next() {
		var slug string
		if rows.Scan(&slug) == nil {
			slugs = append(slugs, slug)
		}
	}
	rows.Close()
	for _, slug := range slugs {
		if a := s.appAccess(u, slug); a.Allowed() {
			out = append(out, a)
		}
	}
	return out
}

// appAuth is middleware for custom Go endpoints that belong to a custom app.
func (s *Server) appAuth(slug, tab string, write bool, h func(http.ResponseWriter, *http.Request, *User, AppAccess)) http.HandlerFunc {
	return s.auth(func(w http.ResponseWriter, r *http.Request, u *User) {
		a := s.appAccess(u, slug)
		if !a.Allowed() {
			fail(w, 403, "You don't have access to this app.")
			return
		}
		if write && !a.CanWrite() {
			fail(w, 403, "You have read-only access to this app.")
			return
		}
		if tab != "" && !a.CanTab(tab) {
			fail(w, 403, "You don't have access to this section.")
			return
		}
		h(w, r, u, a)
	})
}

func (s *Server) routesCustomApps(m *http.ServeMux) {
	// Admin: enable/disable apps and manage per-user/group/tab access
	m.HandleFunc("GET /api/admin/apps", s.admin(s.handleAdminAppsList))
	m.HandleFunc("PUT /api/admin/apps/{slug}", s.admin(s.handleAdminAppToggle))
	m.HandleFunc("PUT /api/admin/apps/{slug}/access", s.admin(s.handleAdminAppAccessSet))
	m.HandleFunc("DELETE /api/admin/apps/{slug}/access/{type}/{id}", s.admin(s.handleAdminAppAccessDel))

	// Runtime: generic versioned record store for custom apps
	m.HandleFunc("GET /api/apps/{slug}/records", s.auth(s.handleAppRecordsList))
	m.HandleFunc("POST /api/apps/{slug}/records", s.auth(s.handleAppRecordCreate))
	m.HandleFunc("PATCH /api/apps/{slug}/records/{id}", s.auth(s.handleAppRecordUpdate))
	m.HandleFunc("DELETE /api/apps/{slug}/records/{id}", s.auth(s.handleAppRecordDelete))

	for _, reg := range customAppRoutes {
		reg(s, m)
	}
}

// --- Admin handlers -------------------------------------------------------

func (s *Server) handleAdminAppsList(w http.ResponseWriter, r *http.Request, u *User) {
	bySlug := map[string]*AppOrgAdmin{}
	var order []string
	rows, err := s.r.Query(`SELECT slug, enabled FROM custom_app_orgs WHERE org_id = ? ORDER BY slug`, u.OrgID)
	if err == nil {
		for rows.Next() {
			var slug string
			var en int
			if rows.Scan(&slug, &en) == nil {
				bySlug[slug] = &AppOrgAdmin{Slug: slug, Enabled: en != 0, Access: []AppAccessRule{}}
				order = append(order, slug)
			}
		}
		rows.Close()
	}
	rows, err = s.r.Query(`SELECT slug, principal_type, principal_id, role, tabs FROM custom_app_access WHERE org_id = ? ORDER BY slug, principal_type, principal_id`, u.OrgID)
	if err == nil {
		for rows.Next() {
			var slug, ptype, pid, role, tabsRaw string
			if rows.Scan(&slug, &ptype, &pid, &role, &tabsRaw) == nil {
				entry, exists := bySlug[slug]
				if !exists {
					entry = &AppOrgAdmin{Slug: slug, Enabled: false, Access: []AppAccessRule{}}
					bySlug[slug] = entry
					order = append(order, slug)
				}
				entry.Access = append(entry.Access, AppAccessRule{
					PrincipalType: ptype,
					PrincipalID:   pid,
					Role:          role,
					Tabs:          parseTabsJSON(tabsRaw),
				})
			}
		}
		rows.Close()
	}
	out := make([]AppOrgAdmin, 0, len(order))
	for _, slug := range order {
		out = append(out, *bySlug[slug])
	}
	ok(w, map[string]any{"apps": out})
}

func (s *Server) handleAdminAppToggle(w http.ResponseWriter, r *http.Request, u *User) {
	slug := strings.ToLower(strings.TrimSpace(r.PathValue("slug")))
	if !appSlugRe.MatchString(slug) {
		fail(w, 400, "Invalid app slug.")
		return
	}
	var in struct {
		Enabled bool `json:"enabled"`
	}
	if readJSON(r, &in) != nil {
		fail(w, 400, "bad request")
		return
	}
	en := 0
	if in.Enabled {
		en = 1
	}
	_, err := s.w.Exec(`
		INSERT INTO custom_app_orgs(org_id, slug, enabled, seq, updated) VALUES(?,?,?,0,?)
		ON CONFLICT(org_id, slug) DO UPDATE SET enabled = excluded.enabled, updated = excluded.updated`,
		u.OrgID, slug, en, now())
	if err != nil {
		fail(w, 500, "storage error")
		return
	}
	ok(w, map[string]any{"slug": slug, "enabled": in.Enabled})
}

func (s *Server) handleAdminAppAccessSet(w http.ResponseWriter, r *http.Request, u *User) {
	slug := strings.ToLower(strings.TrimSpace(r.PathValue("slug")))
	if !appSlugRe.MatchString(slug) {
		fail(w, 400, "Invalid app slug.")
		return
	}
	var in AppAccessRule
	if readJSON(r, &in) != nil {
		fail(w, 400, "bad request")
		return
	}
	if appRoles[in.Role] == 0 {
		fail(w, 400, "Role must be viewer, editor or admin.")
		return
	}
	switch in.PrincipalType {
	case "all":
		in.PrincipalID = "*"
	case "user":
		var count int
		if s.r.QueryRow(`SELECT count(*) FROM users WHERE id = ? AND org_id = ?`, in.PrincipalID, u.OrgID).Scan(&count) != nil || count == 0 {
			fail(w, 404, "No such person in your organisation.")
			return
		}
	case "group":
		var count int
		if s.r.QueryRow(`SELECT count(*) FROM mail_groups WHERE id = ? AND org_id = ?`, in.PrincipalID, u.OrgID).Scan(&count) != nil || count == 0 {
			fail(w, 404, "No such group in your organisation.")
			return
		}
	default:
		fail(w, 400, "Principal type must be all, user or group.")
		return
	}
	tabs := []string{}
	for _, t := range in.Tabs {
		t = strings.TrimSpace(t)
		if t == "*" {
			tabs = []string{"*"}
			break
		}
		if t != "" && !slices.Contains(tabs, t) {
			tabs = append(tabs, t)
		}
	}
	if len(tabs) == 0 {
		tabs = []string{"*"}
	}
	tabsJSON, _ := json.Marshal(tabs)
	_, err := s.w.Exec(`
		INSERT INTO custom_app_access(org_id, slug, principal_type, principal_id, role, tabs)
		VALUES(?,?,?,?,?,?)
		ON CONFLICT(org_id, slug, principal_type, principal_id)
		DO UPDATE SET role = excluded.role, tabs = excluded.tabs`,
		u.OrgID, slug, in.PrincipalType, in.PrincipalID, in.Role, string(tabsJSON))
	if err != nil {
		fail(w, 500, "storage error")
		return
	}
	in.Tabs = tabs
	ok(w, in)
}

func (s *Server) handleAdminAppAccessDel(w http.ResponseWriter, r *http.Request, u *User) {
	slug := strings.ToLower(strings.TrimSpace(r.PathValue("slug")))
	ptype := r.PathValue("type")
	pid := r.PathValue("id")
	if !appSlugRe.MatchString(slug) {
		fail(w, 400, "Invalid app slug.")
		return
	}
	s.w.Exec(`DELETE FROM custom_app_access WHERE org_id = ? AND slug = ? AND principal_type = ? AND principal_id = ?`,
		u.OrgID, slug, ptype, pid)
	ok(w, map[string]bool{"ok": true})
}

// --- Runtime record store handlers ----------------------------------------

func (s *Server) bumpAppSeq(tx *sql.Tx, orgID, slug string) (int64, error) {
	var seq int64
	err := tx.QueryRow(`
		UPDATE custom_app_orgs SET seq = seq + 1, updated = ?
		WHERE org_id = ? AND slug = ? RETURNING seq`, now(), orgID, slug).Scan(&seq)
	return seq, err
}

func (s *Server) handleAppRecordsList(w http.ResponseWriter, r *http.Request, u *User) {
	slug := strings.ToLower(strings.TrimSpace(r.PathValue("slug")))
	access := s.appAccess(u, slug)
	if !access.Allowed() {
		fail(w, 403, "You don't have access to this app.")
		return
	}
	q := r.URL.Query()
	since, _ := strconv.ParseInt(q.Get("since"), 10, 64)
	collection := q.Get("collection")
	tabFilter := q.Get("tab")
	if tabFilter != "" && !access.CanTab(tabFilter) {
		fail(w, 403, "You don't have access to this section.")
		return
	}

	var curSeq int64
	s.r.QueryRow(`SELECT seq FROM custom_app_orgs WHERE org_id = ? AND slug = ?`, u.OrgID, slug).Scan(&curSeq)
	if since > 0 && since >= curSeq {
		ok(w, map[string]any{"seq": curSeq, "unchanged": true, "records": []AppRecord{}, "gone": []string{}})
		return
	}

	query := `SELECT id, collection, tab, data, seq, deleted, created, updated, updated_by
		FROM custom_app_records WHERE org_id = ? AND slug = ?`
	args := []any{u.OrgID, slug}
	if since > 0 {
		query += ` AND seq > ?`
		args = append(args, since)
	} else {
		query += ` AND deleted = 0`
	}
	if collection != "" {
		query += ` AND collection = ?`
		args = append(args, collection)
	}
	if tabFilter != "" {
		query += ` AND tab = ?`
		args = append(args, tabFilter)
	}
	query += ` ORDER BY seq ASC`

	rows, err := s.r.Query(query, args...)
	if err != nil {
		fail(w, 500, "storage error")
		return
	}
	defer rows.Close()

	records := []AppRecord{}
	gone := []string{}
	for rows.Next() {
		var rec AppRecord
		var dataStr string
		var del int
		if rows.Scan(&rec.ID, &rec.Collection, &rec.Tab, &dataStr, &rec.Seq, &del, &rec.Created, &rec.Updated, &rec.UpdatedBy) != nil {
			continue
		}
		if !access.CanTab(rec.Tab) {
			continue
		}
		if del != 0 {
			gone = append(gone, rec.ID)
		} else {
			rec.Data = json.RawMessage(dataStr)
			records = append(records, rec)
		}
	}
	ok(w, map[string]any{"seq": curSeq, "records": records, "gone": gone})
}

func (s *Server) handleAppRecordCreate(w http.ResponseWriter, r *http.Request, u *User) {
	slug := strings.ToLower(strings.TrimSpace(r.PathValue("slug")))
	access := s.appAccess(u, slug)
	if !access.Allowed() {
		fail(w, 403, "You don't have access to this app.")
		return
	}
	if !access.CanWrite() {
		fail(w, 403, "You have read-only access to this app.")
		return
	}
	var in struct {
		ID         string          `json:"id"`
		Collection string          `json:"collection"`
		Tab        string          `json:"tab"`
		Data       json.RawMessage `json:"data"`
	}
	if readJSON(r, &in) != nil {
		fail(w, 400, "bad request")
		return
	}
	in.Collection = strings.TrimSpace(in.Collection)
	in.Tab = strings.TrimSpace(in.Tab)
	if !access.CanTab(in.Tab) {
		fail(w, 403, "You don't have access to this section.")
		return
	}
	if len(in.Data) == 0 {
		in.Data = json.RawMessage("{}")
	}
	if len(in.Data) > maxAppRecordBytes || !json.Valid(in.Data) {
		fail(w, 400, "Record data must be valid JSON under 256 KB.")
		return
	}
	id := strings.TrimSpace(in.ID)
	if id == "" {
		id = newID(16)
	} else if !appRecIDRe.MatchString(id) {
		fail(w, 400, "Invalid record id.")
		return
	}

	tx, err := s.w.Begin()
	if err != nil {
		fail(w, 500, "storage error")
		return
	}
	defer tx.Rollback()
	seq, err := s.bumpAppSeq(tx, u.OrgID, slug)
	if err != nil {
		fail(w, 500, "storage error")
		return
	}
	ts := now()
	_, err = tx.Exec(`
		INSERT INTO custom_app_records(org_id, slug, id, collection, tab, data, seq, deleted, created, updated, updated_by)
		VALUES(?,?,?,?,?,?,?,0,?,?,?)
		ON CONFLICT(org_id, slug, id) DO UPDATE SET
		  collection = excluded.collection, tab = excluded.tab, data = excluded.data,
		  seq = excluded.seq, deleted = 0, updated = excluded.updated, updated_by = excluded.updated_by`,
		u.OrgID, slug, id, in.Collection, in.Tab, string(in.Data), seq, ts, ts, u.ID)
	if err != nil {
		fail(w, 500, "storage error")
		return
	}
	if tx.Commit() != nil {
		fail(w, 500, "storage error")
		return
	}
	rec := AppRecord{
		ID: id, Collection: in.Collection, Tab: in.Tab, Data: in.Data,
		Seq: seq, Created: ts, Updated: ts, UpdatedBy: u.ID,
	}
	ok(w, map[string]any{"seq": seq, "record": rec})
}

func (s *Server) handleAppRecordUpdate(w http.ResponseWriter, r *http.Request, u *User) {
	slug := strings.ToLower(strings.TrimSpace(r.PathValue("slug")))
	id := r.PathValue("id")
	access := s.appAccess(u, slug)
	if !access.Allowed() {
		fail(w, 403, "You don't have access to this app.")
		return
	}
	if !access.CanWrite() {
		fail(w, 403, "You have read-only access to this app.")
		return
	}
	var cur AppRecord
	var dataStr string
	var del int
	err := s.r.QueryRow(`SELECT id, collection, tab, data, seq, deleted, created, updated, updated_by
		FROM custom_app_records WHERE org_id = ? AND slug = ? AND id = ?`, u.OrgID, slug, id).
		Scan(&cur.ID, &cur.Collection, &cur.Tab, &dataStr, &cur.Seq, &del, &cur.Created, &cur.Updated, &cur.UpdatedBy)
	if err != nil || del != 0 {
		fail(w, 404, "Record not found.")
		return
	}
	if !access.CanTab(cur.Tab) {
		fail(w, 403, "You don't have access to this section.")
		return
	}
	var in struct {
		Collection *string         `json:"collection"`
		Tab        *string         `json:"tab"`
		Data       json.RawMessage `json:"data"`
	}
	if readJSON(r, &in) != nil {
		fail(w, 400, "bad request")
		return
	}
	if in.Collection != nil {
		cur.Collection = strings.TrimSpace(*in.Collection)
	}
	if in.Tab != nil {
		nextTab := strings.TrimSpace(*in.Tab)
		if !access.CanTab(nextTab) {
			fail(w, 403, "You don't have access to the destination section.")
			return
		}
		cur.Tab = nextTab
	}
	if len(in.Data) > 0 {
		if len(in.Data) > maxAppRecordBytes || !json.Valid(in.Data) {
			fail(w, 400, "Record data must be valid JSON under 256 KB.")
			return
		}
		cur.Data = in.Data
	} else {
		cur.Data = json.RawMessage(dataStr)
	}

	tx, err := s.w.Begin()
	if err != nil {
		fail(w, 500, "storage error")
		return
	}
	defer tx.Rollback()
	seq, err := s.bumpAppSeq(tx, u.OrgID, slug)
	if err != nil {
		fail(w, 500, "storage error")
		return
	}
	ts := now()
	_, err = tx.Exec(`UPDATE custom_app_records SET collection = ?, tab = ?, data = ?, seq = ?, updated = ?, updated_by = ?
		WHERE org_id = ? AND slug = ? AND id = ?`,
		cur.Collection, cur.Tab, string(cur.Data), seq, ts, u.ID, u.OrgID, slug, id)
	if err != nil {
		fail(w, 500, "storage error")
		return
	}
	if tx.Commit() != nil {
		fail(w, 500, "storage error")
		return
	}
	cur.Seq = seq
	cur.Updated = ts
	cur.UpdatedBy = u.ID
	ok(w, map[string]any{"seq": seq, "record": cur})
}

func (s *Server) handleAppRecordDelete(w http.ResponseWriter, r *http.Request, u *User) {
	slug := strings.ToLower(strings.TrimSpace(r.PathValue("slug")))
	id := r.PathValue("id")
	access := s.appAccess(u, slug)
	if !access.Allowed() {
		fail(w, 403, "You don't have access to this app.")
		return
	}
	if !access.CanWrite() {
		fail(w, 403, "You have read-only access to this app.")
		return
	}
	var tab string
	var del int
	if s.r.QueryRow(`SELECT tab, deleted FROM custom_app_records WHERE org_id = ? AND slug = ? AND id = ?`, u.OrgID, slug, id).Scan(&tab, &del) != nil || del != 0 {
		fail(w, 404, "Record not found.")
		return
	}
	if !access.CanTab(tab) {
		fail(w, 403, "You don't have access to this section.")
		return
	}
	tx, err := s.w.Begin()
	if err != nil {
		fail(w, 500, "storage error")
		return
	}
	defer tx.Rollback()
	seq, err := s.bumpAppSeq(tx, u.OrgID, slug)
	if err != nil {
		fail(w, 500, "storage error")
		return
	}
	ts := now()
	_, err = tx.Exec(`UPDATE custom_app_records SET deleted = 1, data = '{}', seq = ?, updated = ?, updated_by = ?
		WHERE org_id = ? AND slug = ? AND id = ?`, seq, ts, u.ID, u.OrgID, slug, id)
	if err != nil {
		fail(w, 500, "storage error")
		return
	}
	if tx.Commit() != nil {
		fail(w, 500, "storage error")
		return
	}
	ok(w, map[string]any{"seq": seq, "id": id})
}
