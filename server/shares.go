package main

// Sharing with groups. A document, file or folder can be shared with one of
// the organisation's groups (groups.go) as it can with a person, with the
// same roles. Access follows the group's membership: nothing is copied to the
// members, so whoever is in the group now has the role, and someone who
// leaves loses it. Every member counts, whatever their role in the group's
// mailbox.
//
// The role a person holds through their groups is folded into their own
// share in the one place each kind of item decides access (docRole and
// nodeRole, and the lists built the same way), so nothing else needs to know
// groups exist.

import "database/sql"

const schemaGroupShares = `
CREATE TABLE IF NOT EXISTS doc_group_shares(
  doc_id TEXT NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
  group_id TEXT NOT NULL REFERENCES mail_groups(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'edit',
  PRIMARY KEY(doc_id, group_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS doc_group_shares_group ON doc_group_shares(group_id);
CREATE TABLE IF NOT EXISTS node_group_shares(
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  group_id TEXT NOT NULL REFERENCES mail_groups(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'edit',
  PRIMARY KEY(node_id, group_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS node_group_shares_group ON node_group_shares(group_id);
`

func init() {
	migrations = append(migrations, func(w *sql.DB) error {
		_, err := w.Exec(schemaGroupShares)
		return err
	})
}

// viaGroups is an SQL expression for the best role the person ?1 holds on one
// item through the groups they are in, or an empty string. table is doc_group_shares or
// node_group_shares, col its item column, ref the item's id in the outer query.
func viaGroups(table, col, ref string) string {
	return `coalesce((SELECT CASE max(CASE gs.role WHEN 'edit' THEN 3 WHEN 'comment' THEN 2 ELSE 1 END)
		WHEN 3 THEN 'edit' WHEN 2 THEN 'comment' WHEN 1 THEN 'view' END
		FROM ` + table + ` gs JOIN mail_group_members m ON m.group_id = gs.group_id AND m.user_id = ?1
		WHERE gs.` + col + ` = ` + ref + `), '')`
}

var (
	docViaGroups  = viaGroups("doc_group_shares", "doc_id", "d.id")
	nodeViaGroups = viaGroups("node_group_shares", "node_id", "n.id")
)

// shareTables names where one kind of item keeps its shares.
type shareTables struct{ people, groups, col string }

var (
	docShareTables  = shareTables{"doc_shares", "doc_group_shares", "doc_id"}
	nodeShareTables = shareTables{"node_shares", "node_group_shares", "node_id"}
)

// writeShares replaces an item's shares with in. Only people and groups of
// the organisation can be added; a role that is not one of roles becomes the
// first of them.
func writeShares(tx *sql.Tx, t shareTables, id, orgID string, in []Share, roles ...string) {
	tx.Exec(`DELETE FROM `+t.people+` WHERE `+t.col+` = ?`, id)
	tx.Exec(`DELETE FROM `+t.groups+` WHERE `+t.col+` = ?`, id)
	for _, sh := range in {
		role := roles[0]
		for _, r := range roles {
			if sh.Role == r {
				role = r
			}
		}
		if sh.Group != "" {
			tx.Exec(`INSERT OR IGNORE INTO `+t.groups+`(`+t.col+`, group_id, role) SELECT ?, id, ? FROM mail_groups WHERE id = ? AND org_id = ?`,
				id, role, sh.Group, orgID)
		} else {
			tx.Exec(`INSERT OR IGNORE INTO `+t.people+`(`+t.col+`, user_id, role) SELECT ?, id, ? FROM users WHERE id = ? AND org_id = ?`,
				id, role, sh.User, orgID)
		}
	}
}

// sharesFor lists the shares of these items, people's and groups', by item
// id. Groups come after people.
func (s *Server) sharesFor(t shareTables, ids []string) map[string][]Share {
	out := map[string][]Share{}
	if len(ids) == 0 {
		return out
	}
	rows, err := s.r.Query(`SELECT `+t.col+`, user_id, '', role FROM `+t.people+` WHERE `+t.col+` IN (SELECT value FROM json_each(?1))
		UNION ALL SELECT `+t.col+`, '', group_id, role FROM `+t.groups+` WHERE `+t.col+` IN (SELECT value FROM json_each(?1))`, jsonList(ids))
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		var sh Share
		if rows.Scan(&id, &sh.User, &sh.Group, &sh.Role) == nil {
			out[id] = append(out[id], sh)
		}
	}
	return out
}

// itemShares lists one item's shares.
func (s *Server) itemShares(t shareTables, id string) []Share {
	out := []Share{}
	rows, err := s.r.Query(`SELECT user_id, '', role FROM `+t.people+` WHERE `+t.col+` = ?1
		UNION ALL SELECT '', group_id, role FROM `+t.groups+` WHERE `+t.col+` = ?1`, id)
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var sh Share
		if rows.Scan(&sh.User, &sh.Group, &sh.Role) == nil {
			out = append(out, sh)
		}
	}
	return out
}

// groupDocs lists the documents shared with a group, directly or through a
// folder.
func (s *Server) groupDocs(groupID string) []string {
	var ids []string
	rows, err := s.r.Query(`WITH RECURSIVE under(id) AS (
			SELECT node_id FROM node_group_shares WHERE group_id = ?1
			UNION SELECT n.id FROM nodes n JOIN under ON n.parent_id = under.id)
		SELECT doc_id FROM doc_group_shares WHERE group_id = ?1
		UNION SELECT d.id FROM docs d WHERE d.folder_id IN under`, groupID)
	if err != nil {
		return nil
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		if rows.Scan(&id) == nil {
			ids = append(ids, id)
		}
	}
	return ids
}

// groupShares names what is shared with a group itself, as changes to the
// drive: read before a group is deleted, recorded once its shares are gone.
func (s *Server) groupShares(groupID string) []driveChange {
	var out []driveChange
	rows, err := s.r.Query(`SELECT 'n', node_id FROM node_group_shares WHERE group_id = ?1
		UNION ALL SELECT 'd', doc_id FROM doc_group_shares WHERE group_id = ?1`, groupID)
	if err != nil {
		return nil
	}
	for rows.Next() {
		var c driveChange
		if rows.Scan(&c.kind, &c.id) == nil {
			c.deep = c.kind == "n"
			out = append(out, c)
		}
	}
	rows.Close()
	// Its members may lose each: who could open it, while the group is there.
	for i, c := range out {
		out[i].lost = s.seenBy(c.kind, c.id)
	}
	return out
}

// groupAccessChanged is called once a group's membership has changed or the
// group is gone: open editors of its documents (listed by groupDocs before
// the change, for a group that is deleted) reconnect and learn their role
// again.
func (s *Server) groupAccessChanged(docs []string) {
	for _, id := range docs {
		s.hub.rejoin(id, "")
	}
}
