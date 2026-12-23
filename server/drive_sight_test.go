package main

import (
	"fmt"
	"reflect"
	"testing"
	"time"
)

// told lists every id an answer names.
func (a driveAnswer) told() map[string]bool {
	out := map[string]bool{}
	for _, n := range a.Nodes {
		out[n.ID] = true
	}
	for _, d := range a.Docs {
		out[d.ID] = true
	}
	for _, list := range [][]string{a.Gone, a.GoneDocs, a.Deep} {
		for _, id := range list {
			out[id] = true
		}
	}
	return out
}

// follow syncs a device and fails unless it then holds what a listing gives.
func follow(t *testing.T, step string, d *device) driveAnswer {
	t.Helper()
	a := d.sync()
	fresh := &device{c: d.c}
	fresh.list()
	if !reflect.DeepEqual(d.nodes, fresh.nodes) || !reflect.DeepEqual(d.docs, fresh.docs) {
		t.Fatalf("%s: the device holds\n  %s\nbut a listing gives\n  %s", step, d.names(), fresh.names())
	}
	return a
}

// A change to something a person cannot open tells them nothing, not even
// its id, and leaves what they hold inside it; a change that takes something
// from them tells them, and only them.
func TestDriveUnseenChanges(t *testing.T) {
	o := newGroupOrg(t)
	carol, bob := &device{c: o.carol}, &device{c: o.bob}
	carol.sync()
	bob.sync()
	patch := func(path string, body any) {
		t.Helper()
		if code := o.alice.do("PATCH", path, body, nil); code != 200 {
			t.Fatalf("PATCH %s: %d", path, code)
		}
	}
	shares := func(with ...Share) map[string]any { return map[string]any{"shares": append([]Share{}, with...)} }

	// Alice's private folder holds a file and a folder shared with Carol, and
	// a document open to the organisation: Carol and Bob hold those without
	// the folder above them.
	var priv, apart, sub, inSub Node
	var open Doc
	o.alice.do("POST", "/api/files/folders", map[string]string{"name": "Private"}, &priv)
	o.alice.upload("apart.txt", priv.ID, "text/plain", []byte("x"), &apart)
	o.alice.do("POST", "/api/files/folders", map[string]string{"name": "Sub", "parent": priv.ID}, &sub)
	o.alice.upload("insub.txt", sub.ID, "text/plain", []byte("y"), &inSub)
	o.alice.do("POST", "/api/docs", map[string]string{"kind": "doc", "title": "Open", "folder": priv.ID}, &open)
	patch("/api/files/"+apart.ID, shares(Share{User: o.ids["carol"], Role: "view"}))
	patch("/api/files/"+sub.ID, shares(Share{User: o.ids["carol"], Role: "view"}))
	patch("/api/docs/"+open.ID, map[string]string{"access": "org"})
	follow(t, "set up", carol)
	follow(t, "set up", bob)
	if len(carol.nodes) != 3 || len(carol.docs) != 1 || len(bob.nodes) != 0 || len(bob.docs) != 1 {
		t.Fatalf("set up: carol holds %s, bob holds %s", carol.names(), bob.names())
	}

	// never: ids neither of them could ever open; bobNever: nor could Bob these.
	never := map[string]bool{priv.ID: true}
	bobNever := map[string]bool{apart.ID: true, sub.ID: true, inSub.ID: true}
	quiet := func(step string, d *device, gone ...string) {
		t.Helper()
		a := follow(t, step, d)
		for id := range a.told() {
			if never[id] || (d == bob && bobNever[id]) {
				t.Errorf("%s: the answer names %s, which this person never could open", step, id)
			}
		}
		named := append(append(append([]string{}, a.Gone...), a.GoneDocs...), a.Deep...)
		want := map[string]bool{}
		for _, id := range gone {
			want[id] = true
		}
		for _, id := range named {
			if !want[id] {
				t.Errorf("%s: told that %s is gone or changed all the way down; want only %v", step, id, gone)
			}
			delete(want, id)
		}
		for id := range want {
			t.Errorf("%s: not told that %s is gone", step, id)
		}
	}

	// The folder they cannot see is renamed and gets a public link.
	patch("/api/files/"+priv.ID, map[string]string{"name": "Private, renamed"})
	patch("/api/files/"+priv.ID, map[string]bool{"link": true})
	quiet("the unseen folder renamed: carol", carol)
	quiet("the unseen folder renamed: bob", bob)
	if len(carol.nodes) != 3 || len(carol.docs) != 1 {
		t.Fatalf("after the rename carol holds %s", carol.names())
	}

	// Alice's private things come, change, go to the trash and are deleted.
	var hidden, inHidden Node
	var secret Doc
	o.alice.do("POST", "/api/files/folders", map[string]string{"name": "Hidden"}, &hidden)
	o.alice.upload("hidden.txt", hidden.ID, "text/plain", []byte("z"), &inHidden)
	o.alice.do("POST", "/api/docs", map[string]string{"kind": "doc", "title": "Secret", "folder": hidden.ID}, &secret)
	never[hidden.ID], never[inHidden.ID], never[secret.ID] = true, true, true
	patch("/api/files/"+hidden.ID, map[string]bool{"trashed": true})
	patch("/api/files/"+hidden.ID, map[string]bool{"trashed": false})
	patch("/api/docs/"+secret.ID, map[string]bool{"trashed": true})
	patch("/api/files/"+inHidden.ID, map[string]string{"parent": ""})
	quiet("alice's private things changed: carol", carol)
	if code := o.alice.do("DELETE", "/api/docs/"+secret.ID, nil, nil); code != 200 {
		t.Fatalf("delete: %d", code)
	}
	o.alice.do("DELETE", "/api/files/"+hidden.ID, nil, nil)
	o.alice.do("DELETE", "/api/files/"+inHidden.ID, nil, nil)
	quiet("alice's private things deleted: carol", carol)
	quiet("alice's private things: bob", bob)

	// A share taken away is told to the one who had it.
	patch("/api/files/"+apart.ID, shares())
	quiet("share removed: carol", carol, apart.ID)
	quiet("share removed: bob", bob)

	// The private folder goes to the trash: what is inside is out of sight
	// for everyone but Alice, and each is told of what they held.
	patch("/api/files/"+priv.ID, map[string]bool{"trashed": true})
	quiet("the unseen folder trashed: carol", carol, sub.ID, open.ID)
	quiet("the unseen folder trashed: bob", bob, open.ID)
	patch("/api/files/"+priv.ID, map[string]bool{"trashed": false})
	quiet("the unseen folder restored: carol", carol)
	quiet("the unseen folder restored: bob", bob)
	if len(carol.nodes) != 2 || len(carol.docs) != 1 || len(bob.docs) != 1 {
		t.Fatalf("after the restore carol holds %s, bob holds %s", carol.names(), bob.names())
	}

	// And is deleted for good.
	o.alice.do("DELETE", "/api/files/"+priv.ID, nil, nil)
	quiet("the unseen folder deleted: bob", bob, open.ID)
	quiet("the unseen folder deleted: carol", carol, sub.ID, open.ID)
	if len(carol.nodes)+len(carol.docs)+len(bob.nodes)+len(bob.docs) != 0 {
		t.Fatalf("after the delete carol holds %s, bob holds %s", carol.names(), bob.names())
	}
}

// Someone's own document stays theirs while the folder it is filed in is out
// of sight in another person's trash: changes to that folder do not take it.
func TestDriveOwnDocumentInHiddenFolder(t *testing.T) {
	o := newGroupOrg(t)
	carol := &device{c: o.carol}
	carol.sync()
	var outer, team Node
	var mine Doc
	o.alice.do("POST", "/api/files/folders", map[string]string{"name": "Outer"}, &outer)
	o.alice.do("POST", "/api/files/folders", map[string]string{"name": "Team", "parent": outer.ID}, &team)
	o.alice.do("PATCH", "/api/files/"+team.ID, map[string]any{"shares": []Share{{User: o.ids["carol"], Role: "edit"}}}, nil)
	if code := o.carol.do("POST", "/api/docs", map[string]string{"kind": "doc", "title": "Mine", "folder": team.ID}, &mine); code != 200 {
		t.Fatalf("filing a document: %d", code)
	}
	follow(t, "set up", carol)
	for _, step := range []struct {
		name string
		body any
		of   string
	}{
		{"the folder above goes to the trash", map[string]bool{"trashed": true}, outer.ID},
		{"the hidden folder is renamed", map[string]string{"name": "Team, renamed"}, team.ID},
		{"the hidden folder is shared differently", map[string]any{"shares": []Share{{User: o.ids["carol"], Role: "view"}}}, team.ID},
		{"the hidden folder is no longer shared", map[string]any{"shares": []Share{}}, team.ID},
	} {
		if code := o.alice.do("PATCH", "/api/files/"+step.of, step.body, nil); code != 200 {
			t.Fatalf("%s: %d", step.name, code)
		}
		a := follow(t, step.name, carol)
		if a.told()[outer.ID] {
			t.Errorf("%s: carol was told of the folder above, which she never could open", step.name)
		}
		if _, has := carol.docs[mine.ID]; !has {
			t.Fatalf("%s: carol lost her own document", step.name)
		}
	}
}

// The boot object's recent documents are found from the person's side: a
// member who can open three of an organisation's 5,000 documents does not
// pay for the rest.
func TestRecentDocsOfFew(t *testing.T) {
	s, ts := newTestServer(t, nil)
	alice := newClient(t, ts)
	alice.signup("Alpha", "alice")
	bob := alice.addColleague("bob")
	var org string
	s.r.QueryRow(`SELECT org_id FROM users WHERE id = ?`, alice.me()).Scan(&org)
	tx, _ := s.w.Begin()
	at := now()
	for i := 0; i < 5000; i++ {
		if _, err := tx.Exec(`INSERT INTO docs(id, org_id, owner_id, kind, title, folder_id, created, updated, seq) VALUES(?,?,?,?,?,?,?,?,1)`,
			newID(14), org, alice.me(), "doc", fmt.Sprintf("Document %05d", i), "", at, at-int64(i)-10); err != nil {
			t.Fatal(err)
		}
	}
	tx.Commit()
	// Bob's: one of his own, one of Alice's shared with him, one filed in a
	// folder inside a folder Alice shares with him.
	var own, shared, filed Doc
	var top, inner Node
	bob.do("POST", "/api/docs", map[string]string{"kind": "doc", "title": "Bob's"}, &own)
	alice.do("POST", "/api/docs", map[string]string{"kind": "doc", "title": "Shared"}, &shared)
	alice.do("PATCH", "/api/docs/"+shared.ID, map[string]any{"shares": []Share{{User: bob.me(), Role: "view"}}}, nil)
	alice.do("POST", "/api/files/folders", map[string]string{"name": "Top"}, &top)
	alice.do("POST", "/api/files/folders", map[string]string{"name": "Inner", "parent": top.ID}, &inner)
	alice.do("PATCH", "/api/files/"+top.ID, map[string]any{"shares": []Share{{User: bob.me(), Role: "view"}}}, nil)
	alice.do("POST", "/api/docs", map[string]string{"kind": "doc", "title": "Filed", "folder": inner.ID}, &filed)

	u := s.userByID(bob.me())
	best := time.Hour
	var got []Doc
	for run := 0; run < 5; run++ {
		t0 := time.Now()
		got = s.recentDocs(u, bootDocs)
		if took := time.Since(t0); took < best {
			best = took
		}
	}
	titles := map[string]bool{}
	for _, d := range got {
		titles[d.Title] = true
	}
	if len(got) != 3 || !titles["Bob's"] || !titles["Shared"] || !titles["Filed"] {
		t.Errorf("bob's recent documents: %v", titles)
	}
	if best > 10*time.Millisecond {
		t.Errorf("bob's three recent documents took %v", best)
	}
	// The same list as the full listing gives, newest first, for someone with many.
	a := s.userByID(alice.me())
	t0 := time.Now()
	recent := s.recentDocs(a, bootDocs)
	took := time.Since(t0)
	all := s.docList(a)
	if len(recent) != bootDocs || len(all) != 5002 {
		t.Fatalf("alice: %d recent of %d", len(recent), len(all))
	}
	for i, d := range recent {
		if d.Updated != all[i].Updated { // several share a second: the same times in the same order
			t.Fatalf("alice's recent document %d is %q, the listing has %q", i, d.Title, all[i].Title)
		}
	}
	if took > 50*time.Millisecond {
		t.Errorf("alice's recent documents took %v", took)
	}
}

// A change whose record cannot be written is not left out silently: the
// organisation's devices list the drive again once the record can be written.
func TestDriveChangeNotRecorded(t *testing.T) {
	s, ts := newTestServer(t, nil)
	alice := newClient(t, ts)
	alice.signup("Alpha", "alice")
	var org string
	s.r.QueryRow(`SELECT org_id FROM users WHERE id = ?`, alice.me()).Scan(&org)
	d := &device{c: alice}
	d.sync()

	if _, err := s.w.Exec(`ALTER TABLE drive_changes RENAME TO drive_changes_away`); err != nil {
		t.Fatal(err)
	}
	var first, second Node
	if code := alice.do("POST", "/api/files/folders", map[string]string{"name": "First"}, &first); code != 200 {
		t.Fatalf("create: %d", code)
	}
	if !s.drive.owes(org) {
		t.Fatal("a change that was not recorded left nothing owed")
	}
	if _, err := s.w.Exec(`ALTER TABLE drive_changes_away RENAME TO drive_changes`); err != nil {
		t.Fatal(err)
	}
	s.drivePrune() // the hourly run makes good what is owed
	if s.drive.owes(org) {
		t.Fatal("the reset is still owed")
	}
	if a := d.sync(); !a.Resync || d.nodes[first.ID].Name != "First" {
		t.Fatalf("after the reset: resync=%v, the device holds %s", a.Resync, d.names())
	}
	alice.do("POST", "/api/files/folders", map[string]string{"name": "Second"}, &second)
	if a := d.sync(); a.Resync || d.nodes[second.ID].Name != "Second" {
		t.Fatalf("after the next change: resync=%v, the device holds %s", a.Resync, d.names())
	}
}
