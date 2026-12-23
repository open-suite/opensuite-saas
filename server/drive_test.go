package main

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"reflect"
	"sort"
	"strings"
	"testing"
	"time"
)

// driveAnswer is what GET /api/files answers.
type driveAnswer struct {
	Seq       int64
	Unchanged bool
	Resync    bool
	Nodes     []Node
	Docs      []Doc
	Gone      []string
	GoneDocs  []string
	Deep      []string
	Next      string
	Usage     int64
	Quota     int64
}

// device follows the drive as the app does (web/src/lib/files.js): a listing
// from the start once, then only what changed since the version it holds.
type device struct {
	c       *client
	seq     int64
	nodes   map[string]Node
	docs    map[string]Doc
	listed  int // listings from the start
	changed int // items the last answer carried
}

func (c *client) drive(query string) driveAnswer {
	c.t.Helper()
	var a driveAnswer
	if code := c.do("GET", "/api/files"+query, nil, &a); code != 200 {
		c.t.Fatalf("GET /api/files%s: %d", query, code)
	}
	return a
}

func (d *device) list() {
	d.nodes, d.docs = map[string]Node{}, map[string]Doc{}
	d.listed++
	for cursor, first := "", true; ; first = false {
		a := d.c.drive("?cursor=" + cursor)
		if first {
			d.seq = a.Seq
		}
		for _, n := range a.Nodes {
			d.nodes[n.ID] = n
		}
		for _, doc := range a.Docs {
			d.docs[doc.ID] = doc
		}
		if cursor = a.Next; cursor == "" {
			return
		}
	}
}

// sync asks what changed and applies it, as the app does.
func (d *device) sync() driveAnswer {
	if d.nodes == nil {
		d.list()
	}
	a := d.c.drive(fmt.Sprintf("?since=%d", d.seq))
	d.changed = len(a.Nodes) + len(a.Docs) + len(a.Gone) + len(a.GoneDocs)
	switch {
	case a.Unchanged:
	case a.Resync:
		d.list()
	default:
		kept := map[string]bool{}
		for _, n := range a.Nodes {
			kept[n.ID] = true
		}
		for _, doc := range a.Docs {
			kept[doc.ID] = true
		}
		// What it held inside a folder that changed deeply or went away goes,
		// unless the answer has it.
		deep := map[string]bool{}
		for _, id := range append(append([]string{}, a.Deep...), a.Gone...) {
			deep[id] = true
		}
		inside := func(parent string) bool {
			for depth := 0; parent != "" && depth < 40; depth++ {
				if deep[parent] {
					return true
				}
				parent = d.nodes[parent].Parent
			}
			return false
		}
		var drop, dropDocs []string
		for id, n := range d.nodes {
			if !kept[id] && inside(n.Parent) {
				drop = append(drop, id)
			}
		}
		for id, doc := range d.docs {
			if !kept[id] && inside(doc.Folder) {
				dropDocs = append(dropDocs, id)
			}
		}
		for _, id := range append(drop, a.Gone...) {
			delete(d.nodes, id)
		}
		for _, id := range append(dropDocs, a.GoneDocs...) {
			delete(d.docs, id)
		}
		for _, n := range a.Nodes {
			d.nodes[n.ID] = n
		}
		for _, doc := range a.Docs {
			d.docs[doc.ID] = doc
		}
		d.seq = a.Seq
	}
	return a
}

// names lists what a device holds, for a readable failure.
func (d *device) names() string {
	var out []string
	for _, n := range d.nodes {
		out = append(out, n.Name+":"+n.Role)
	}
	for _, doc := range d.docs {
		out = append(out, doc.Title+":"+doc.Role)
	}
	sort.Strings(out)
	return strings.Join(out, " ")
}

// Every kind of change reaches every device as a delta, and a device that
// applied the deltas holds exactly what a listing from the start gives.
func TestDriveDeltas(t *testing.T) {
	o := newGroupOrg(t)
	people := map[string]*client{"alice": o.alice, "bob": o.bob, "carol": o.carol, "dave": o.dave}
	devices := map[string]*device{}
	for name, c := range people {
		devices[name] = &device{c: c}
		devices[name].sync()
	}
	// check syncs every device and compares it with a fresh listing.
	check := func(step string) {
		t.Helper()
		for name, d := range devices {
			d.sync()
			fresh := &device{c: people[name]}
			fresh.list()
			if !reflect.DeepEqual(d.nodes, fresh.nodes) || !reflect.DeepEqual(d.docs, fresh.docs) {
				t.Fatalf("%s: %s's device holds\n  %s\nbut a listing gives\n  %s", step, name, d.names(), fresh.names())
			}
		}
	}
	has := func(name, id string) bool {
		_, node := devices[name].nodes[id]
		_, doc := devices[name].docs[id]
		return node || doc
	}
	want := func(step, name, id string, there bool) {
		t.Helper()
		if has(name, id) != there {
			t.Errorf("%s: %s has it = %v, want %v", step, name, !there, there)
		}
	}
	patch := func(c *client, path string, body any) {
		t.Helper()
		if code := c.do("PATCH", path, body, nil); code != 200 {
			t.Fatalf("PATCH %s %v: %d", path, body, code)
		}
	}

	var plans, inner, a, b, loose Node
	var filed, top Doc
	o.alice.do("POST", "/api/files/folders", map[string]string{"name": "Plans"}, &plans)
	o.alice.do("POST", "/api/files/folders", map[string]string{"name": "Inner", "parent": plans.ID}, &inner)
	o.alice.upload("a.txt", plans.ID, "text/plain", []byte("a"), &a)
	o.alice.upload("b.txt", inner.ID, "text/plain", []byte("b"), &b)
	o.alice.upload("loose.txt", "", "text/plain", []byte("l"), &loose)
	o.alice.do("POST", "/api/docs", map[string]string{"kind": "doc", "title": "Filed", "folder": inner.ID}, &filed)
	o.alice.do("POST", "/api/docs", map[string]string{"kind": "sheet", "title": "Top"}, &top)
	check("alice's private things")
	if n := len(devices["alice"].nodes) + len(devices["alice"].docs); n != 7 {
		t.Fatalf("alice holds %d items, want 7", n)
	}
	for _, name := range []string{"bob", "carol", "dave"} {
		if n := len(devices[name].nodes) + len(devices[name].docs); n != 0 {
			t.Fatalf("%s holds %d of alice's private items", name, n)
		}
	}

	// Sharing a folder brings what is inside it; the role follows a change.
	patch(o.alice, "/api/files/"+plans.ID, map[string]any{"shares": []Share{{User: o.ids["bob"], Role: "view"}}})
	check("folder shared with bob")
	for _, id := range []string{plans.ID, inner.ID, a.ID, b.ID, filed.ID} {
		want("folder shared with bob", "bob", id, true)
	}
	want("folder shared with bob", "bob", loose.ID, false)
	want("folder shared with bob", "carol", plans.ID, false)
	if r := devices["bob"].nodes[b.ID].Role; r != "view" {
		t.Errorf("bob's role inside the shared folder = %q, want view", r)
	}
	patch(o.alice, "/api/files/"+plans.ID, map[string]any{"shares": []Share{{User: o.ids["bob"], Role: "edit"}}})
	check("bob's role raised")
	if r, dr := devices["bob"].nodes[b.ID].Role, devices["bob"].docs[filed.ID].Role; r != "edit" || dr != "edit" {
		t.Errorf("after the role change bob holds %q and %q, want edit", r, dr)
	}

	// A colleague's own upload and document inside the shared folder.
	var bobs Node
	var bobDoc Doc
	o.bob.upload("bob.txt", inner.ID, "text/plain", []byte("bob"), &bobs)
	o.bob.do("POST", "/api/docs", map[string]string{"kind": "doc", "title": "Bob's", "folder": plans.ID}, &bobDoc)
	check("bob adds to the shared folder")
	want("bob adds to the shared folder", "alice", bobs.ID, true)
	want("bob adds to the shared folder", "alice", bobDoc.ID, true)

	// A group: sharing with it reaches its members, and joining or leaving
	// makes that one person's devices list again.
	var sales Group
	o.alice.do("POST", "/api/v1/groups", map[string]string{"name": "Sales", "username": "sales"}, &sales)
	patch(o.alice, "/api/files/"+plans.ID, map[string]any{"shares": []Share{{User: o.ids["bob"], Role: "edit"}, {Group: sales.ID, Role: "view"}}})
	patch(o.alice, "/api/docs/"+top.ID, map[string]any{"shares": []Share{{Group: sales.ID, Role: "comment"}}})
	check("shared with an empty group")
	want("shared with an empty group", "carol", plans.ID, false)
	lists := map[string]int{}
	for name, d := range devices {
		lists[name] = d.listed
	}
	if code := o.alice.do("PUT", "/api/v1/groups/"+sales.ID+"/members/"+o.ids["carol"], map[string]string{"role": "viewer"}, nil); code != 200 {
		t.Fatalf("adding carol: %d", code)
	}
	check("carol joins the group")
	want("carol joins the group", "carol", b.ID, true)
	want("carol joins the group", "carol", top.ID, true)
	for name, d := range devices {
		if listed := d.listed - lists[name]; (name == "carol") != (listed == 1) {
			t.Errorf("after carol joined a group %s listed the drive %d times", name, listed)
		}
	}
	// A new role in the group's mailbox changes nothing in the drive.
	lists["carol"] = devices["carol"].listed
	o.alice.do("PUT", "/api/v1/groups/"+sales.ID+"/members/"+o.ids["carol"], map[string]string{"role": "user"}, nil)
	check("carol's role in the group")
	if devices["carol"].listed != lists["carol"] {
		t.Error("a new role in a group made the member list the drive again")
	}

	// Moves into and out of the shared folder.
	patch(o.alice, "/api/files/"+b.ID, map[string]string{"parent": ""})
	check("file moved out of the shared folder")
	want("file moved out", "bob", b.ID, false)
	want("file moved out", "carol", b.ID, false)
	patch(o.alice, "/api/files/"+loose.ID, map[string]string{"parent": plans.ID})
	check("file moved into the shared folder")
	want("file moved in", "bob", loose.ID, true)
	patch(o.alice, "/api/docs/"+filed.ID, map[string]string{"folder": ""})
	check("document moved out of the shared folder")
	want("document moved out", "bob", filed.ID, false)
	patch(o.alice, "/api/docs/"+filed.ID, map[string]string{"folder": inner.ID})
	check("document moved back")
	want("document moved back", "carol", filed.ID, true)
	patch(o.alice, "/api/files/"+inner.ID, map[string]string{"parent": ""})
	check("folder moved out of the shared folder")
	want("folder moved out", "bob", inner.ID, false)
	want("folder moved out", "carol", filed.ID, false)
	want("folder moved out", "bob", bobs.ID, true) // his own file stays his
	patch(o.alice, "/api/files/"+inner.ID, map[string]string{"parent": plans.ID})
	check("folder moved back")
	want("folder moved back", "carol", inner.ID, true)

	// Renames, the public link and organisation-wide access.
	patch(o.alice, "/api/files/"+a.ID, map[string]string{"name": "renamed.txt"})
	patch(o.alice, "/api/files/"+plans.ID, map[string]bool{"link": true})
	patch(o.alice, "/api/docs/"+filed.ID, map[string]string{"title": "Filed again"})
	check("renames and a public link")
	if devices["bob"].nodes[a.ID].Name != "renamed.txt" || devices["bob"].docs[filed.ID].Title != "Filed again" {
		t.Error("renames did not reach bob")
	}
	if devices["alice"].nodes[plans.ID].Link == "" || devices["bob"].nodes[plans.ID].Link != "" {
		t.Error("the public link is the owner's to see, and only theirs")
	}
	patch(o.alice, "/api/docs/"+top.ID, map[string]string{"access": "org"})
	check("document open to the organisation")
	want("document open to the organisation", "bob", top.ID, true)
	want("document open to the organisation", "dave", top.ID, false)
	patch(o.alice, "/api/docs/"+top.ID, map[string]string{"access": "private"})
	check("document private again")
	want("document private again", "bob", top.ID, false)

	// Trash and restore: a trashed folder leaves everyone else's devices
	// and its owner keeps what is inside, for the restore.
	patch(o.alice, "/api/files/"+a.ID, map[string]bool{"trashed": true})
	check("file trashed")
	want("file trashed", "bob", a.ID, false)
	want("file trashed", "alice", a.ID, true)
	patch(o.alice, "/api/files/"+a.ID, map[string]bool{"trashed": false})
	check("file restored")
	want("file restored", "bob", a.ID, true)
	patch(o.alice, "/api/files/"+plans.ID, map[string]bool{"trashed": true})
	check("folder trashed")
	for _, id := range []string{plans.ID, inner.ID, a.ID, filed.ID, bobs.ID} {
		want("folder trashed", "bob", id, false)
		want("folder trashed", "carol", id, false)
	}
	want("folder trashed", "bob", bobDoc.ID, true) // his own document, in a folder that is not his
	for _, id := range []string{plans.ID, inner.ID, a.ID, bobs.ID} {
		want("folder trashed", "alice", id, true)
	}
	want("folder trashed", "alice", filed.ID, false)
	for _, n := range o.s.fileList(o.s.userByID(o.ids["alice"])) {
		if n.ID != plans.ID && n.ID != b.ID {
			t.Errorf("the API lists %s, inside a trashed folder", n.Name)
		}
	}
	patch(o.alice, "/api/files/"+plans.ID, map[string]bool{"trashed": false})
	check("folder restored")
	for _, id := range []string{plans.ID, inner.ID, a.ID, filed.ID, bobs.ID} {
		want("folder restored", "bob", id, true)
		want("folder restored", "carol", id, true)
	}
	want("folder restored", "alice", filed.ID, true)

	// Documents: trash, restore, share by name, delete.
	patch(o.alice, "/api/docs/"+filed.ID, map[string]bool{"trashed": true})
	check("document trashed")
	want("document trashed", "bob", filed.ID, false)
	want("document trashed", "alice", filed.ID, true)
	patch(o.alice, "/api/docs/"+filed.ID, map[string]bool{"trashed": false})
	patch(o.alice, "/api/docs/"+top.ID, map[string]any{"shares": []Share{{User: o.ids["bob"], Role: "view"}, {Group: sales.ID, Role: "comment"}}})
	check("document shared by name")
	want("document shared by name", "bob", top.ID, true)
	// Editing after a rest counts as a change, so "recent" follows on other devices.
	o.s.w.Exec(`UPDATE docs SET updated = updated + 3600 WHERE id = ?`, top.ID)
	stamp := devices["bob"].docs[top.ID].Updated
	check("document edited")
	if devices["bob"].docs[top.ID].Updated != stamp+3600 {
		t.Error("an edit after a rest did not reach bob's device")
	}

	// Leaving the group, and the group's deletion.
	lists["carol"], lists["bob"] = devices["carol"].listed, devices["bob"].listed
	if code := o.alice.do("DELETE", "/api/v1/groups/"+sales.ID+"/members/"+o.ids["carol"], nil, nil); code != 200 {
		t.Fatalf("removing carol: %d", code)
	}
	check("carol leaves the group")
	want("carol leaves the group", "carol", plans.ID, false)
	want("carol leaves the group", "carol", top.ID, false)
	if devices["carol"].listed != lists["carol"]+1 || devices["bob"].listed != lists["bob"] {
		t.Error("leaving a group lists again for the one who left, and only for them")
	}
	o.alice.do("PUT", "/api/v1/groups/"+sales.ID+"/members/"+o.ids["carol"], map[string]string{"role": "viewer"}, nil)
	check("carol joins again")
	lists["carol"] = devices["carol"].listed
	if code := o.alice.do("DELETE", "/api/v1/groups/"+sales.ID, nil, nil); code != 200 {
		t.Fatalf("delete group: %d", code)
	}
	check("group deleted")
	want("group deleted", "carol", plans.ID, false)
	want("group deleted", "carol", top.ID, false)
	want("group deleted", "bob", plans.ID, true)
	if len(devices["alice"].nodes[plans.ID].Shares) != 1 || devices["carol"].listed != lists["carol"] {
		t.Error("a deleted group's shares leave every device as a delta")
	}

	// A file and a document shared by name, deep inside folders their reader
	// cannot see: they come and go with the folders all the same.
	var apart Node
	var apartDoc Doc
	o.alice.upload("apart.txt", inner.ID, "text/plain", []byte("x"), &apart)
	o.alice.do("POST", "/api/docs", map[string]string{"kind": "doc", "title": "Apart", "folder": inner.ID}, &apartDoc)
	patch(o.alice, "/api/files/"+apart.ID, map[string]any{"shares": []Share{{User: o.ids["carol"], Role: "view"}}})
	patch(o.alice, "/api/docs/"+apartDoc.ID, map[string]any{"shares": []Share{{User: o.ids["carol"], Role: "view"}}})
	check("shared deep inside a private folder")
	want("shared deep inside", "carol", apart.ID, true)
	want("shared deep inside", "carol", apartDoc.ID, true)
	want("shared deep inside", "carol", inner.ID, false)
	patch(o.alice, "/api/files/"+plans.ID, map[string]bool{"trashed": true})
	check("the folder above them trashed")
	want("the folder above them trashed", "carol", apart.ID, false)
	want("the folder above them trashed", "carol", apartDoc.ID, false)
	patch(o.alice, "/api/files/"+plans.ID, map[string]bool{"trashed": false})
	check("the folder above them restored")
	want("the folder above them restored", "carol", apart.ID, true)
	want("the folder above them restored", "carol", apartDoc.ID, true)

	// Deleting for good: a document, a file, then the folder with the rest.
	o.alice.do("DELETE", "/api/docs/"+top.ID, nil, nil)
	o.alice.do("DELETE", "/api/files/"+a.ID, nil, nil)
	check("document and file deleted")
	want("deleted", "bob", top.ID, false)
	want("deleted", "bob", a.ID, false)
	want("deleted", "alice", a.ID, false)
	o.alice.do("DELETE", "/api/files/"+plans.ID, nil, nil)
	check("folder deleted")
	for name, d := range devices {
		if n := len(d.nodes) + len(d.docs); (name == "alice" && n != 1) || (name != "alice" && n != 0) {
			t.Errorf("after the folder was deleted %s holds %s", name, d.names())
		}
	}
	// Through all of it only carol listed again, for her three membership changes.
	for name, d := range devices {
		if (name == "carol" && d.listed != 4) || (name != "carol" && d.listed != 1) {
			t.Errorf("%s listed the drive from the start %d times", name, d.listed)
		}
	}

	// Removing a person rewrites owners and shares: everyone lists again.
	o.alice.do("DELETE", "/api/admin/users/"+o.ids["bob"], nil, nil)
	lists["alice"] = devices["alice"].listed
	if a := devices["alice"].sync(); !a.Resync || devices["alice"].listed != lists["alice"]+1 {
		t.Errorf("after a person was removed the answer was %+v", a)
	}
}

// A device that is up to date is answered from the version alone, and a
// version the server cannot answer from means listing again.
func TestDriveVersion(t *testing.T) {
	s, ts := newTestServer(t, nil)
	alice, other := newClient(t, ts), newClient(t, ts)
	alice.signup("Alpha", "alice")
	other.signup("Beta", "olga")
	bob := alice.addColleague("bob")
	d := &device{c: bob}
	if a := d.sync(); !a.Unchanged || a.Seq != d.seq || a.Quota == 0 {
		t.Fatalf("a fresh device's first check = %+v", a)
	}
	// Nothing of another organisation moves the version.
	other.upload("theirs.txt", "", "text/plain", []byte("x"), nil)
	if a := d.sync(); !a.Unchanged {
		t.Errorf("another organisation's upload: %+v", a)
	}
	// A colleague's private upload moves it; the answer has nothing to show.
	var mine Node
	alice.upload("mine.txt", "", "text/plain", []byte("12345"), &mine)
	a := d.sync()
	if a.Unchanged || a.Resync || len(a.Nodes) != 0 || a.Seq != d.seq || a.Usage != 5 {
		t.Errorf("a colleague's private upload: %+v", a)
	}
	if a := d.sync(); !a.Unchanged {
		t.Errorf("after the delta: %+v", a)
	}
	// Each change is one version; a delta carries only what changed.
	var folder Node
	alice.do("POST", "/api/files/folders", map[string]string{"name": "Shared"}, &folder)
	alice.do("PATCH", "/api/files/"+folder.ID, map[string]string{"access": "org"}, nil)
	for i := 0; i < 5; i++ {
		alice.upload(fmt.Sprintf("f%d.txt", i), folder.ID, "text/plain", []byte("x"), nil)
	}
	d.sync()
	var last Node
	alice.upload("last.txt", folder.ID, "text/plain", []byte("x"), &last)
	if a := d.sync(); len(a.Nodes) != 1 || a.Nodes[0].ID != last.ID || len(a.Gone)+len(a.Deep)+len(a.Docs) != 0 {
		t.Errorf("one upload after six: %+v", a)
	}
	// A version from the future (a restored database) or below the floor
	// (changes forgotten) lists again; so does nonsense.
	for _, since := range []string{"999999", "-1", "x"} {
		if a := bob.drive("?since=" + since); !a.Resync || len(a.Nodes) != 0 {
			t.Errorf("since=%s: %+v", since, a)
		}
	}
	s.w.Exec(`UPDATE orgs SET drive_seq = drive_seq + ?`, driveLogKeep+10)
	s.drivePrune()
	before := d.listed
	if a := d.sync(); !a.Resync || d.listed != before+1 || len(d.nodes) != 7 {
		t.Errorf("a device far behind: %+v, holds %d", a, len(d.nodes))
	}
	var left int
	s.r.QueryRow(`SELECT count(*) FROM drive_changes`).Scan(&left)
	if left != 0 {
		t.Errorf("%d changes kept below the floor", left)
	}
	// More than one answer should carry: list again instead.
	tx, _ := s.w.Begin()
	for i := 0; i <= driveDeltaMax; i++ {
		tx.Exec(`INSERT INTO nodes(id, org_id, owner_id, parent_id, kind, name, created, updated) SELECT ?, org_id, owner_id, ?, 'file', ?, 1, 1 FROM nodes WHERE id = ?`,
			newID(14), folder.ID, fmt.Sprintf("bulk-%d", i), folder.ID)
	}
	tx.Commit()
	alice.do("PATCH", "/api/files/"+folder.ID, map[string]string{"name": "Still shared"}, nil)
	if a := d.sync(); a.Resync || len(a.Nodes) != 1 {
		t.Errorf("a rename of a large folder: %+v", a)
	}
	alice.do("PATCH", "/api/files/"+folder.ID, map[string]any{"shares": []Share{{User: bob.me(), Role: "view"}}}, nil)
	before = d.listed
	if a := d.sync(); !a.Resync || d.listed != before+1 || len(d.nodes) != driveDeltaMax+8 {
		t.Errorf("a share change on a large folder: resync %v, holds %d", a.Resync, len(d.nodes))
	}
}

// The boot object carries the person's most recent documents only, and none
// for a device that holds the drive.
func TestBootDocuments(t *testing.T) {
	s, ts := newTestServer(t, nil)
	alice := newClient(t, ts)
	alice.signup("Alpha", "alice")
	bob := alice.addColleague("bob")
	var org string
	s.r.QueryRow(`SELECT org_id FROM users WHERE id = ?`, alice.me()).Scan(&org)
	var mine Doc
	bob.do("POST", "/api/docs", map[string]string{"kind": "doc", "title": "Bob's only one"}, &mine)
	// 2,500 private documents of alice's, all changed after bob's.
	tx, _ := s.w.Begin()
	for i := 0; i < 2500; i++ {
		tx.Exec(`INSERT INTO docs(id, org_id, owner_id, kind, title, created, updated) VALUES(?,?,?,?,?,?,?)`, newID(14), org, alice.me(), "doc", fmt.Sprintf("Alice %d", i), now(), now()+10+int64(i))
	}
	tx.Commit()
	var boot struct{ Docs []Doc }
	bob.do("GET", "/api/boot", nil, &boot)
	if len(boot.Docs) != 1 || boot.Docs[0].ID != mine.ID {
		t.Errorf("bob's boot has %d documents, want his own one", len(boot.Docs))
	}
	var listed []Doc
	bob.do("GET", "/api/docs", nil, &listed)
	if len(listed) != 1 || listed[0].ID != mine.ID {
		t.Errorf("bob's document list has %d documents, want his own one", len(listed))
	}
	alice.do("GET", "/api/boot", nil, &boot)
	if len(boot.Docs) != bootDocs || boot.Docs[0].Title != "Alice 2499" {
		t.Errorf("alice's boot has %d documents starting with %q", len(boot.Docs), boot.Docs[0].Title)
	}
	alice.do("GET", "/api/docs", nil, &listed)
	if len(listed) != 2500 || listed[0].Title != "Alice 2499" {
		t.Errorf("alice's document list has %d documents, want all 2,500 newest first", len(listed))
	}
	var raw map[string]json.RawMessage
	alice.do("GET", "/api/boot?docs=0", nil, &raw)
	if _, has := raw["docs"]; has || raw["people"] == nil {
		t.Error("a device that holds the drive was sent documents with the boot object")
	}
}

// Nothing is cut off and nothing of someone else's counts against a limit:
// past 20,000 nodes and 2,000 documents each person still gets all of theirs.
func TestDriveListsEverything(t *testing.T) {
	if testing.Short() {
		t.Skip("large drive")
	}
	s, ts := newTestServer(t, nil)
	alice := newClient(t, ts)
	alice.signup("Alpha", "alice")
	bob := alice.addColleague("bob")
	var org string
	s.r.QueryRow(`SELECT org_id FROM users WHERE id = ?`, alice.me()).Scan(&org)
	seedDrive(t, s, org, alice.me(), 25000, 2500)
	// Bob's few things, with ids all over the organisation's.
	var bobs []string
	for i := 0; i < 8; i++ {
		var n Node
		bob.upload(fmt.Sprintf("bob-%d.txt", i), "", "text/plain", []byte("x"), &n)
		var d Doc
		bob.do("POST", "/api/docs", map[string]string{"kind": "doc", "title": fmt.Sprintf("Bob %d", i)}, &d)
		bobs = append(bobs, n.ID, d.ID)
	}
	s.w.Exec(`UPDATE docs SET updated = 1 WHERE owner_id = ?`, bob.me()) // older than all of alice's

	a := &device{c: alice}
	a.list()
	if len(a.nodes) != 25008-8 || len(a.docs) != 2500 {
		t.Errorf("the owner's listing has %d nodes and %d documents, want 25,000 and 2,500", len(a.nodes), len(a.docs))
	}
	b := &device{c: bob}
	b.list()
	// Bob sees the folders open to the organisation, what is in them, and his own.
	var shared, sharedDocs int
	s.r.QueryRow(`WITH RECURSIVE open(id) AS (SELECT id FROM nodes WHERE access = 'org' UNION SELECT n.id FROM nodes n JOIN open ON n.parent_id = open.id)
		SELECT (SELECT count(*) FROM open), (SELECT count(*) FROM docs WHERE folder_id IN open)`).Scan(&shared, &sharedDocs)
	if len(b.nodes) != shared+8 || len(b.docs) != sharedDocs+8 || shared < 10000 {
		t.Errorf("bob's listing has %d nodes and %d documents, want %d and %d", len(b.nodes), len(b.docs), shared+8, sharedDocs+8)
	}
	for _, id := range bobs {
		if _, node := b.nodes[id]; !node {
			if _, doc := b.docs[id]; !doc {
				t.Fatalf("bob's own %s is missing from his listing", id)
			}
		}
	}
	var docs []Doc
	bob.do("GET", "/api/docs", nil, &docs)
	if len(docs) != sharedDocs+8 {
		t.Errorf("bob's document list has %d, want %d", len(docs), sharedDocs+8)
	}
	if b.listed != 1 || len(bob.drive("").Nodes) >= len(b.nodes) {
		t.Error("a listing of 25,000 nodes came in one page")
	}

	// What an up-to-date device costs, and one colleague's upload.
	size := func(c *client, path string) (int, time.Duration) {
		t0 := time.Now()
		res := c.get(path)
		body, _ := io.ReadAll(res.Body)
		res.Body.Close()
		return len(body), time.Since(t0)
	}
	if n, took := size(bob, fmt.Sprintf("/api/files?since=%d", b.seq)); n > 200 || took > 50*time.Millisecond {
		t.Errorf("an unchanged drive of 25,000 nodes answers with %d bytes in %v", n, took)
	}
	var folder string
	s.r.QueryRow(`SELECT id FROM nodes WHERE access = 'org' LIMIT 1`).Scan(&folder)
	alice.upload("new.pdf", folder, "application/pdf", []byte("%PDF-1.4"), nil)
	if n, took := size(bob, fmt.Sprintf("/api/files?since=%d", b.seq)); n > 1000 || took > 50*time.Millisecond {
		t.Errorf("one upload into a drive of 25,000 nodes answers with %d bytes in %v", n, took)
	}
	if n, took := size(bob, "/api/boot?docs=0"); n > 4000 || took > 50*time.Millisecond {
		t.Errorf("the boot object beside a drive of 25,000 nodes is %d bytes in %v", n, took)
	}
}

// seedDrive fills an organisation's drive: a twentieth of the nodes are
// folders (the first twenty at the top, every other one of those open to the
// organisation), the rest files spread over them; half the documents are
// filed in folders, each with a snapshot and a log; and 300 pictures.
func seedDrive(t testing.TB, s *Server, org, owner string, nodes, docs int) {
	t.Helper()
	tx, err := s.w.Begin()
	if err != nil {
		t.Fatal(err)
	}
	at := now()
	folders := nodes / 20
	ids := make([]string, 0, folders)
	for i := 0; i < folders; i++ {
		id, parent, access := newID(14), "", "private"
		if i >= 20 {
			parent = ids[i%20]
		} else if i%2 == 0 {
			access = "org"
		}
		ids = append(ids, id)
		if _, err := tx.Exec(`INSERT INTO nodes(id, org_id, owner_id, parent_id, kind, name, access, created, updated) VALUES(?,?,?,?,?,?,?,?,?)`,
			id, org, owner, parent, "folder", fmt.Sprintf("Folder %04d", i), access, at, at-int64(i)); err != nil {
			t.Fatal(err)
		}
	}
	for i := 0; i < nodes-folders; i++ {
		if _, err := tx.Exec(`INSERT INTO nodes(id, org_id, owner_id, parent_id, kind, name, mime, size, created, updated) VALUES(?,?,?,?,?,?,?,?,?,?)`,
			newID(14), org, owner, ids[i%folders], "file", fmt.Sprintf("report-%05d.pdf", i), "application/pdf", 120000+i, at, at-int64(i)); err != nil {
			t.Fatal(err)
		}
	}
	snap, data := make([]byte, 2000), make([]byte, 60)
	for i := 0; i < docs; i++ {
		id, folder := newID(14), ""
		if i%2 == 0 {
			folder = ids[i%folders]
		}
		if _, err := tx.Exec(`INSERT INTO docs(id, org_id, owner_id, kind, title, folder_id, created, updated, seq) VALUES(?,?,?,?,?,?,?,?,21)`,
			id, org, owner, "doc", fmt.Sprintf("Document %05d", i), folder, at, at-int64(i)); err != nil {
			t.Fatal(err)
		}
		tx.Exec(setSnap, id, 1, snap)
		for q := 2; q <= 21; q++ {
			tx.Exec(`INSERT INTO doc_updates(doc_id, seq, data) VALUES(?,?,?)`, id, q, data)
		}
	}
	for i := 0; i < 300; i++ {
		tx.Exec(`INSERT INTO blobs(id, org_id, owner_id, name, mime, size, created) VALUES(?,?,?,?,?,?,?)`, newID(20), org, owner, "p.png", "image/png", 50000, at)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
}

func usageFromRows(t *testing.T, db *sql.DB, org string) (usage, files int64) {
	t.Helper()
	if err := db.QueryRow(`SELECT (SELECT coalesce(sum(size), 0) FROM nodes WHERE org_id = ?1), (SELECT coalesce(sum(size), 0) FROM nodes WHERE org_id = ?1)
		+ (SELECT coalesce(sum(size), 0) FROM blobs WHERE org_id = ?1)
		+ (SELECT coalesce(sum(length(p.data)), 0) FROM doc_snaps p JOIN docs d ON d.id = p.doc_id WHERE d.org_id = ?1)
		+ (SELECT coalesce(sum(length(u.data)), 0) FROM doc_updates u JOIN docs d ON d.id = u.doc_id WHERE d.org_id = ?1)`, org).Scan(&files, &usage); err != nil {
		t.Fatal(err)
	}
	return usage, files
}

// The storage counter equals what the rows add up to after every kind of
// write, in whichever order rows are deleted, and other organisations' rows
// never move it.
func TestUsageCounter(t *testing.T) {
	s, ts := newTestServer(t, nil)
	alice, other := newClient(t, ts), newClient(t, ts)
	alice.signup("Alpha", "alice")
	other.signup("Beta", "olga")
	var org string
	s.r.QueryRow(`SELECT org_id FROM users WHERE id = ?`, alice.me()).Scan(&org)
	check := func(step string, wantUsage int64) {
		t.Helper()
		usage, files := usageFromRows(t, s.r, org)
		if got := s.orgUsage(org); got != usage || (wantUsage >= 0 && got != wantUsage) {
			t.Errorf("%s: the counter says %d, the rows add up to %d, want %d", step, got, usage, wantUsage)
		}
		if got := s.orgFileBytes(org); got != files {
			t.Errorf("%s: the files counter says %d, the rows add up to %d", step, got, files)
		}
		if a := alice.drive("?since=0"); a.Usage != usage {
			t.Errorf("%s: the listing reports %d", step, a.Usage)
		}
	}
	check("empty", 0)
	other.upload("theirs.bin", "", "application/octet-stream", make([]byte, 999), nil)
	check("another organisation's upload", 0)

	var folder, f1, f2 Node
	alice.do("POST", "/api/files/folders", map[string]string{"name": "Work"}, &folder)
	alice.upload("one.bin", folder.ID, "application/octet-stream", make([]byte, 1000), &f1)
	alice.upload("two.bin", "", "application/octet-stream", make([]byte, 300), &f2)
	check("two uploads", 1300)

	var blob struct{ ID string }
	os.MkdirAll(s.cfg.DataDir+"/blobs", 0o750)
	if code := alice.do("POST", "/api/blobs?name=p.png", strings.Repeat("p", 48), &blob); code != 200 {
		t.Fatalf("blob: %d", code)
	}
	check("a picture in a document", 1300+50) // 48 bytes and the quotes around the JSON string

	var filed, loose Doc
	alice.do("POST", "/api/docs", map[string]string{"kind": "doc", "title": "Filed", "folder": folder.ID, "snapshot": "AAAAAAAAAAAA"}, &filed) // 9 bytes
	alice.do("POST", "/api/docs", map[string]string{"kind": "sheet", "title": "Loose"}, &loose)
	check("documents", 1350+9)
	for i, id := range []string{filed.ID, loose.ID, loose.ID} {
		s.w.Exec(`INSERT INTO doc_updates(doc_id, seq, data) VALUES(?,?,?)`, id, 10+i, make([]byte, 40))
	}
	check("edits", 1359+120)
	// A snapshot folds the log into the document.
	tx, _ := s.w.Begin()
	tx.Exec(setSnap, loose.ID, 12, make([]byte, 500))
	tx.Exec(`DELETE FROM doc_updates WHERE doc_id = ? AND seq <= 12`, loose.ID)
	tx.Commit()
	check("a snapshot", 1359+40+500)
	s.w.Exec(setSnap, loose.ID, 13, make([]byte, 300))
	check("a snapshot replaced", 1359+40+300)
	s.w.Exec(`DELETE FROM doc_snaps WHERE doc_id = ?`, loose.ID)
	check("a snapshot removed", 1359+40)
	s.w.Exec(setSnap, loose.ID, 14, make([]byte, 25))
	check("a snapshot again", 1359+40+25)
	s.w.Exec(`INSERT INTO doc_updates(doc_id, seq, data) VALUES(?,?,?)`, loose.ID, 20, make([]byte, 70))
	check("another edit", 1359+40+25+70)

	// A document deleted before its log (the app's order), then the log. Its
	// snapshot goes with it.
	if code := alice.do("DELETE", "/api/docs/"+loose.ID, nil, nil); code != 200 {
		t.Fatalf("delete document: %d", code)
	}
	check("a document deleted", 1359+40)
	s.w.Exec(`DELETE FROM doc_snaps WHERE doc_id NOT IN (SELECT id FROM docs)`)
	s.w.Exec(`INSERT INTO doc_updates(doc_id, seq, data) VALUES(?,?,?)`, loose.ID, 21, make([]byte, 70)) // an orphan: counts for no one
	s.w.Exec(`DELETE FROM doc_updates WHERE doc_id NOT IN (SELECT id FROM docs)`)
	check("orphaned log rows cleared", 1359+40)

	// A folder deleted for good takes its file and its document's log first.
	if code := alice.do("DELETE", "/api/files/"+folder.ID, nil, nil); code != 200 {
		t.Fatalf("delete folder: %d", code)
	}
	check("a folder deleted", 300+50)
	alice.do("DELETE", "/api/files/"+f2.ID, nil, nil)
	s.w.Exec(`DELETE FROM blobs WHERE org_id = ?`, org)
	check("everything deleted", 0)
}

// A database from before the counters gets them filled in from its rows,
// and starting again changes nothing.
func TestDriveMigration(t *testing.T) {
	dir := t.TempDir()
	w, r, err := openDB(dir)
	if err != nil {
		t.Fatal(err)
	}
	w.Exec(`INSERT INTO orgs(id, name, created) VALUES('orga', 'A', 1), ('orgb', 'B', 1)`)
	w.Exec(`INSERT INTO users(id, org_id, email, name, pw_hash, created) VALUES('ua', 'orga', 'a@x.test', 'A', '', 1)`)
	w.Exec(`INSERT INTO nodes(id, org_id, owner_id, kind, name, size, created, updated) VALUES('n1', 'orga', 'ua', 'file', 'f', 700, 1, 1), ('n2', 'orgb', 'ub', 'file', 'g', 11, 1, 1)`)
	w.Exec(`INSERT INTO blobs(id, org_id, owner_id, name, mime, size, created) VALUES('b1', 'orga', 'ua', 'p', 'image/png', 50, 1)`)
	w.Exec(`INSERT INTO docs(id, org_id, owner_id, kind, created, updated) VALUES('d1', 'orga', 'ua', 'doc', 1, 1), ('d2', 'orga', 'ua', 'doc', 1, 1)`)
	w.Exec(setSnap, "d1", 1, []byte{1, 2, 3, 4, 5})
	w.Exec(`INSERT INTO doc_updates(doc_id, seq, data) VALUES('d1', 1, x'010203'), ('gone', 1, x'01')`)
	// Back to how an earlier version left it: no counters, triggers, table or
	// indexes, and one snapshot still in its document's row.
	for _, name := range []string{"usage_nodes_ai", "usage_nodes_au", "usage_nodes_ad", "usage_blobs_ai", "usage_blobs_au", "usage_blobs_ad",
		"usage_snap_ai", "usage_snap_au", "usage_snap_ad", "usage_docs_bd", "usage_log_ai", "usage_log_ad", "drive_doc_edited"} {
		if _, err := w.Exec(`DROP TRIGGER ` + name); err != nil {
			t.Fatal(err)
		}
	}
	for _, q := range []string{`DROP TABLE drive_changes`, `DROP INDEX nodes_org_id`, `DROP INDEX docs_org_id`, `DROP INDEX docs_folder`, `DROP INDEX blobs_org`, `DROP INDEX meetings_owner`,
		`ALTER TABLE orgs DROP COLUMN usage`, `ALTER TABLE orgs DROP COLUMN file_bytes`, `ALTER TABLE orgs DROP COLUMN drive_seq`, `ALTER TABLE orgs DROP COLUMN drive_floor`, `ALTER TABLE users DROP COLUMN drive_floor`,
		`ALTER TABLE docs ADD COLUMN snap BLOB`, `ALTER TABLE docs ADD COLUMN snap_seq INTEGER NOT NULL DEFAULT 0`, `UPDATE docs SET snap = x'01020304050607', snap_seq = 1 WHERE id = 'd2'`} {
		if _, err := w.Exec(q); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
	w.Close()
	r.Close()
	for start := 1; start <= 2; start++ {
		w, r, err = openDB(dir)
		if err != nil {
			t.Fatalf("start %d: %v", start, err)
		}
		// The server moves that snapshot to its table next, and it counts from then.
		if err := moveDocSnaps(w, snapBatch, nil); err != nil {
			t.Fatalf("start %d: %v", start, err)
		}
		var usageA, filesA, usageB, seq, floor int64
		r.QueryRow(`SELECT usage, file_bytes, drive_seq FROM orgs WHERE id = 'orga'`).Scan(&usageA, &filesA, &seq)
		r.QueryRow(`SELECT usage FROM orgs WHERE id = 'orgb'`).Scan(&usageB)
		if err := r.QueryRow(`SELECT drive_floor FROM users WHERE id = 'ua'`).Scan(&floor); err != nil {
			t.Fatal(err)
		}
		if usageA != 700+50+5+7+3 || filesA != 700 || usageB != 11 || seq != 0 {
			t.Errorf("start %d: usage %d (files %d) and %d, version %d", start, usageA, filesA, usageB, seq)
		}
		// And the triggers are in place.
		w.Exec(`INSERT INTO nodes(id, org_id, owner_id, kind, name, size, created, updated) VALUES(?, 'orgb', 'ub', 'file', 'h', 9, 1, 1)`, fmt.Sprint("n", start+2))
		w.Exec(`DELETE FROM nodes WHERE id = ?`, fmt.Sprint("n", start+2))
		w.Exec(`UPDATE nodes SET size = size WHERE id = 'n2'`)
		r.QueryRow(`SELECT usage FROM orgs WHERE id = 'orgb'`).Scan(&usageB)
		if usageB != 11 {
			t.Errorf("start %d: after an insert and a delete usage is %d", start, usageB)
		}
		w.Close()
		r.Close()
	}
}

// The queries a listing, a delta and the boot object run use an index: none
// of them reads a whole table.
func TestDriveQueryPlans(t *testing.T) {
	s, _ := newTestServer(t, nil)
	list := `["a","b"]`
	for name, q := range map[string]struct {
		sql  string
		args []any
	}{
		"version":            {`SELECT o.drive_seq, max(o.drive_floor, p.drive_floor), o.usage, o.plan FROM orgs o JOIN users p ON p.org_id = o.id WHERE p.id = ?`, []any{"u"}},
		"changes": {`SELECT kind, id, max(deep), max(CASE lost WHEN '' THEN 0 WHEN '*' THEN 1 ELSE EXISTS(SELECT 1 FROM json_each(lost) WHERE value = ?1) END)
			FROM drive_changes WHERE org_id = ?2 AND seq > ?3 AND seq <= ?4 GROUP BY kind, id LIMIT ?5`, []any{"u", "o", 1, 9, 10}},
		"page of nodes":      {nodeSelect + `n.id > ?3 ORDER BY n.id LIMIT ?4`, []any{"u", "o", "", 10}},
		"nodes by id":        {nodeSelect + `n.id IN (SELECT value FROM json_each(?3))`, []any{"u", "o", list}},
		"nodes in folders":   {nodeSelect + `n.parent_id IN (SELECT value FROM json_each(?3))`, []any{"u", "o", list}},
		"page of documents":  {docSelect + `d.id > ?3 ORDER BY d.id LIMIT ?4`, []any{"u", "o", "", 10}},
		"documents by id":    {docSelect + `d.id IN (SELECT value FROM json_each(?3))`, []any{"u", "o", list}},
		"recent documents":   {docSelect + docsWithin + ` ORDER BY +d.updated DESC LIMIT ?3`, []any{"u", "o", 10}},
		"documents filed in": {`SELECT id FROM docs WHERE folder_id IN (SELECT value FROM json_each(?))`, []any{list}},
		"folder's nodes":     {`SELECT id FROM nodes WHERE org_id = ? AND parent_id = ?`, []any{"o", "f"}},
		"meetings":           {`SELECT code FROM meetings WHERE org_id = ? AND owner_id = ? ORDER BY max(created, last_used) DESC LIMIT 50`, []any{"o", "u"}},
		"pictures":           {`SELECT id FROM blobs WHERE org_id = ?`, []any{"o"}},
		"shares":             {`SELECT node_id, user_id, '', role FROM node_shares WHERE node_id IN (SELECT value FROM json_each(?1)) UNION ALL SELECT node_id, '', group_id, role FROM node_group_shares WHERE node_id IN (SELECT value FROM json_each(?1))`, []any{list}},
	} {
		rows, err := s.r.Query(`EXPLAIN QUERY PLAN `+q.sql, q.args...)
		if err != nil {
			t.Errorf("%s: %v", name, err)
			continue
		}
		var plan []string
		for rows.Next() {
			var id, parent, unused int
			var detail string
			rows.Scan(&id, &parent, &unused, &detail)
			plan = append(plan, detail)
		}
		rows.Close()
		t.Logf("%s:\n  %s", name, strings.Join(plan, "\n  "))
		if name == "recent documents" && !strings.Contains(strings.Join(plan, "\n"), "nodes_folders (org_id=? AND parent_id=?)") {
			t.Errorf("%s does not walk down the folders by their parent:\n  %s", name, strings.Join(plan, "\n  "))
		}
		for _, step := range plan {
			// json_each is the list of ids itself, and the recent documents'
			// subqueries are the person's own few (the folders they reach, the
			// newest of theirs); anything else scanned is a table read whole.
			own := strings.Contains(step, "json_each") || (name == "recent documents" && (step == "SCAN r" || step == "SCAN reach" || strings.HasPrefix(step, "SCAN (subquery-")))
			if strings.HasPrefix(step, "SCAN") && !own {
				t.Errorf("%s reads a whole table:\n  %s", name, strings.Join(plan, "\n  "))
			}
			if strings.Contains(step, "TEMP B-TREE FOR ORDER BY") && name != "meetings" && name != "recent documents" {
				t.Errorf("%s sorts instead of reading in order:\n  %s", name, strings.Join(plan, "\n  "))
			}
		}
	}
}

// Server time and bytes for a page load and for a colleague's upload as
// another open Files screen sees it, at 2,000 and 20,000 nodes:
//
//	OS_MEASURE=1 go test -run TestDriveMeasure -v .
func TestDriveMeasure(t *testing.T) {
	if os.Getenv("OS_MEASURE") == "" {
		t.Skip("set OS_MEASURE=1 to print the measurements")
	}
	median := func(c *client, path func() string) (time.Duration, int) {
		var took []time.Duration
		size := 0
		for i := 0; i < 7; i++ {
			t0 := time.Now()
			res := c.get(path())
			body, _ := io.ReadAll(res.Body)
			res.Body.Close()
			took = append(took, time.Since(t0))
			size = len(body)
		}
		sort.Slice(took, func(i, j int) bool { return took[i] < took[j] })
		return took[len(took)/2], size
	}
	ms := func(d time.Duration) float64 { return float64(d.Microseconds()) / 1000 }
	for _, n := range []int{2000, 20000} {
		s, ts := newTestServer(t, nil)
		alice := newClient(t, ts)
		alice.signup("Alpha", "alice")
		bob := alice.addColleague("bob")
		var org, folder string
		s.r.QueryRow(`SELECT org_id FROM users WHERE id = ?`, alice.me()).Scan(&org)
		seedDrive(t, s, org, alice.me(), n, n/10)
		s.r.QueryRow(`SELECT id FROM nodes WHERE access = 'org' LIMIT 1`).Scan(&folder)
		for _, who := range []struct {
			name string
			c    *client
		}{{"owner (sees everything)", alice}, {"colleague (sees the shared half)", bob}} {
			d := &device{c: who.c}
			t0 := time.Now()
			d.list()
			first := time.Since(t0)
			since := func() string { return fmt.Sprintf("/api/files?since=%d", d.seq) }
			ft, fb := median(who.c, since)
			bt, bb := median(who.c, func() string { return "/api/boot?docs=0" })
			ct, cb := median(who.c, func() string { return "/api/boot" })
			// One colleague's upload, then what this screen asks for.
			alice.upload("new.pdf", folder, "application/pdf", []byte("%PDF-1.4"), nil)
			ut, ub := median(who.c, since)
			d.sync()
			t.Logf("%5d nodes, %s: page load = GET /api/files?since %5.2f ms %4d bytes + GET /api/boot?docs=0 %5.2f ms %5d bytes = %5.2f ms %5d bytes; one colleague's upload = %5.2f ms %4d bytes; the boot object a cold visit gets, with its recent documents: %5.2f ms %5d bytes; a new device's listing from the start, all pages: %.0f ms",
				n, who.name, ms(ft), fb, ms(bt), bb, ms(ft+bt), fb+bb, ms(ut), ub, ms(ct), cb, ms(first))
		}
	}
}
