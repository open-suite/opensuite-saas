package main

import "testing"

// A document, file or folder shared with a group is open to whoever is in
// the group now, with the role it was given, and to no one else.
func TestShareWithGroup(t *testing.T) {
	o := newGroupOrg(t)
	var sales, ops Group
	if code := o.alice.do("POST", "/api/v1/groups", map[string]string{"name": "Sales", "username": "sales"}, &sales); code != 200 {
		t.Fatalf("create group: %d", code)
	}
	// Another organisation's group, which alice must not be able to share with.
	if code := o.dave.do("POST", "/api/v1/groups", map[string]string{"name": "Ops", "username": "ops"}, &ops); code != 200 {
		t.Fatalf("create other group: %d", code)
	}
	for name, role := range map[string]string{"bob": "user", "carol": "viewer"} {
		if code := o.alice.do("PUT", "/api/v1/groups/"+sales.ID+"/members/"+o.ids[name], map[string]string{"role": role}, nil); code != 200 {
			t.Fatalf("adding %s: %d", name, code)
		}
	}

	docRoleOf := func(c *client, id string) string {
		var list []Doc
		c.do("GET", "/api/docs", nil, &list)
		for _, d := range list {
			if d.ID == id {
				return d.Role
			}
		}
		return ""
	}
	var doc, filed Doc
	o.alice.do("POST", "/api/docs", map[string]string{"kind": "doc", "title": "Pricing"}, &doc)
	var folder, file Node
	o.alice.do("POST", "/api/files/folders", map[string]string{"name": "Leads"}, &folder)
	o.alice.upload("list.txt", folder.ID, "text/plain", []byte("names"), &file)
	o.alice.do("POST", "/api/docs", map[string]string{"kind": "sheet", "title": "Pipeline", "folder": folder.ID}, &filed)
	for _, c := range []*client{o.bob, o.carol} {
		if r := docRoleOf(c, doc.ID); r != "" {
			t.Fatalf("a private document is open to a colleague: %q", r)
		}
	}

	// Shared with the group to comment, and with the other organisation's
	// group, which is dropped.
	shares := []Share{{Group: sales.ID, Role: "comment"}, {Group: ops.ID, Role: "edit"}}
	if code := o.alice.do("PATCH", "/api/docs/"+doc.ID, map[string]any{"shares": shares}, nil); code != 200 {
		t.Fatalf("share with group: %d", code)
	}
	for _, c := range []*client{o.bob, o.carol} {
		if r := docRoleOf(c, doc.ID); r != "comment" {
			t.Errorf("group member's role = %q, want comment", r)
		}
	}
	if r := docRoleOf(o.dave, doc.ID); r != "" {
		t.Errorf("another organisation reached the document: %q", r)
	}
	var got Doc
	for _, d := range func() []Doc { var l []Doc; o.alice.do("GET", "/api/docs", nil, &l); return l }() {
		if d.ID == doc.ID {
			got = d
		}
	}
	if len(got.Shares) != 1 || got.Shares[0].Group != sales.ID || got.Shares[0].User != "" || got.Shares[0].Role != "comment" {
		t.Errorf("shares = %+v, want only the group", got.Shares)
	}
	// The best of a person's own share and their groups' wins.
	o.alice.do("PATCH", "/api/docs/"+doc.ID, map[string]any{"shares": []Share{{Group: sales.ID, Role: "comment"}, {User: o.ids["carol"], Role: "edit"}}}, nil)
	if r := docRoleOf(o.carol, doc.ID); r != "edit" {
		t.Errorf("own edit share with a group's comment = %q, want edit", r)
	}
	if r := docRoleOf(o.bob, doc.ID); r != "comment" {
		t.Errorf("bob = %q, want comment", r)
	}
	// A commenter may not rename; the server's one check says so.
	if code := o.bob.do("PATCH", "/api/docs/"+doc.ID, map[string]string{"title": "Mine"}, nil); code != 403 {
		t.Errorf("group commenter renaming: %d, want 403", code)
	}

	// A folder shared with the group to view: its file and the document
	// filed in it come with it.
	if code := o.alice.do("PATCH", "/api/files/"+folder.ID, map[string]any{"shares": []Share{{Group: sales.ID, Role: "view"}}}, nil); code != 200 {
		t.Fatalf("share folder with group: %d", code)
	}
	seen := o.bob.files()
	if seen[folder.ID].Role != "view" || seen[file.ID].Role != "view" {
		t.Errorf("bob's folder and file roles = %q %q, want view", seen[folder.ID].Role, seen[file.ID].Role)
	}
	if r := docRoleOf(o.bob, filed.ID); r != "view" {
		t.Errorf("document in the shared folder = %q, want view", r)
	}
	if code := o.bob.upload("more.txt", folder.ID, "text/plain", []byte("x"), nil); code != 403 {
		t.Errorf("a viewer through a group added a file: %d", code)
	}
	if res := o.bob.get("/api/files/" + file.ID + "/content"); res.StatusCode != 200 {
		t.Errorf("group member downloading: %d", res.StatusCode)
	}
	if sh := o.alice.files()[folder.ID].Shares; len(sh) != 1 || sh[0].Group != sales.ID {
		t.Errorf("folder shares = %+v", sh)
	}
	// Files keep only view and edit.
	o.alice.do("PATCH", "/api/files/"+file.ID, map[string]any{"shares": []Share{{Group: sales.ID, Role: "comment"}}}, nil)
	if sh := o.alice.files()[file.ID].Shares; len(sh) != 1 || sh[0].Role != "edit" {
		t.Errorf("a file shared to comment = %+v, want edit", sh)
	}
	o.alice.do("PATCH", "/api/files/"+file.ID, map[string]any{"shares": []Share{}}, nil)

	// Access follows membership: carol leaves the group and loses what came
	// through it, keeping her own share.
	if code := o.alice.do("DELETE", "/api/v1/groups/"+sales.ID+"/members/"+o.ids["carol"], nil, nil); code != 200 {
		t.Fatalf("removing carol: %d", code)
	}
	if _, has := o.carol.files()[folder.ID]; has {
		t.Error("a former member still sees the group's folder")
	}
	if r := docRoleOf(o.carol, filed.ID); r != "" {
		t.Errorf("a former member still opens the document in the folder: %q", r)
	}
	if r := docRoleOf(o.carol, doc.ID); r != "edit" {
		t.Errorf("carol's own share = %q, want edit", r)
	}
	// And someone who joins gets it at once.
	o.alice.do("PUT", "/api/v1/groups/"+sales.ID+"/members/"+o.ids["carol"], map[string]string{"role": "viewer"}, nil)
	if _, has := o.carol.files()[folder.ID]; !has {
		t.Error("a new member does not see the group's folder")
	}

	// A deleted group takes its shares with it.
	if code := o.alice.do("DELETE", "/api/v1/groups/"+sales.ID, nil, nil); code != 200 {
		t.Fatalf("delete group: %d", code)
	}
	if r := docRoleOf(o.bob, doc.ID); r != "" {
		t.Errorf("after the group was deleted bob = %q", r)
	}
	var left int
	o.s.r.QueryRow(`SELECT (SELECT count(*) FROM doc_group_shares) + (SELECT count(*) FROM node_group_shares)`).Scan(&left)
	if left != 0 {
		t.Errorf("%d group shares left after the group was deleted", left)
	}
}
