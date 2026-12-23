package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"testing"
)

// An attachment opened in an editor becomes one document, kept across
// devices: the second open finds it. In a group's mailbox the whole group
// shares it. New documents go in one "From mail" folder.
func TestMailDocs(t *testing.T) {
	o := newGroupOrg(t)
	var sales Group
	if code := o.alice.do("POST", "/api/v1/groups", map[string]string{"name": "Sales", "username": "sales"}, &sales); code != 200 {
		t.Fatalf("create group: %d", code)
	}
	for _, name := range []string{"alice", "bob"} {
		if code := o.alice.do("PUT", "/api/v1/groups/"+sales.ID+"/members/"+o.ids[name], map[string]string{"role": "user"}, nil); code != 200 {
			t.Fatalf("add %s: %d", name, code)
		}
	}
	type made struct {
		Doc    Doc
		Folder *Node
	}
	snap := base64.StdEncoding.EncodeToString([]byte{1, 2, 3})
	open := func(c *client, group, email, blob, id string) (made, int) {
		var m made
		q := ""
		if group != "" {
			q = "?group=" + group
		}
		code := c.do("POST", "/api/mail/docs"+q, map[string]string{"email": email, "blob": blob, "id": id, "kind": "sheet", "title": "Figures", "snapshot": snap}, &m)
		return m, code
	}
	known := func(c *client, group, email string) map[string]Doc {
		out := map[string]Doc{}
		q := ""
		if group != "" {
			q = "&group=" + group
		}
		if res := c.get("/api/mail/docs?email=" + email + q); res.StatusCode != 200 {
			b, _ := io.ReadAll(res.Body)
			t.Fatalf("lookup: %d %s", res.StatusCode, b)
		} else {
			json.NewDecoder(res.Body).Decode(&out)
			res.Body.Close()
		}
		return out
	}

	// First open: the document is made with the browser's id and snapshot,
	// in a new "From mail" folder.
	first, code := open(o.alice, "", "e1", "b1", "abcdefghjkmnpq")
	if code != 200 || first.Doc.ID != "abcdefghjkmnpq" || first.Folder == nil || first.Folder.Name != "From mail" || first.Doc.Folder != first.Folder.ID {
		t.Fatalf("first open: %d %+v", code, first)
	}
	var stored []byte
	o.s.r.QueryRow(`SELECT data FROM doc_snaps WHERE doc_id = ?`, first.Doc.ID).Scan(&stored)
	if len(stored) != 3 {
		t.Errorf("snapshot not stored: %v", stored)
	}
	// Another device asks: the same document. Opening again makes nothing.
	if k := known(o.alice, "", "e1"); k["b1"].ID != first.Doc.ID {
		t.Errorf("lookup = %+v", k)
	}
	again, _ := open(o.alice, "", "e1", "b1", "zzzzzzzzzzzzzz")
	if again.Doc.ID != first.Doc.ID || again.Folder != nil {
		t.Errorf("second open made %+v", again)
	}
	// Another attachment of the same message goes in the same folder.
	other, _ := open(o.alice, "", "e1", "b2", "")
	if other.Doc.ID == first.Doc.ID || other.Folder != nil || other.Doc.Folder != first.Folder.ID {
		t.Errorf("other attachment: %+v", other)
	}
	var folders int
	o.s.r.QueryRow(`SELECT count(*) FROM nodes WHERE name = 'From mail'`).Scan(&folders)
	if folders != 1 {
		t.Errorf("%d From mail folders", folders)
	}
	// Someone else's mailbox is not the same key: bob's own e1/b1 is his.
	if k := known(o.bob, "", "e1"); len(k) != 0 {
		t.Errorf("bob sees alice's: %+v", k)
	}

	// Trashed: the next open makes a new document.
	o.alice.do("PATCH", "/api/docs/"+first.Doc.ID, map[string]any{"trashed": true}, nil)
	if k := known(o.alice, "", "e1"); k["b1"].ID != "" {
		t.Errorf("a trashed document is still offered: %+v", k)
	}
	fresh, _ := open(o.alice, "", "e1", "b1", "")
	if fresh.Doc.ID == first.Doc.ID || fresh.Doc.ID == "" {
		t.Errorf("after trash: %+v", fresh)
	}
	// Deleted: the record goes with it.
	o.alice.do("DELETE", "/api/docs/"+fresh.Doc.ID, nil, nil)
	var rows int
	o.s.r.QueryRow(`SELECT count(*) FROM mail_docs WHERE doc_id = ?`, fresh.Doc.ID).Scan(&rows)
	if rows != 0 {
		t.Errorf("record outlived its document")
	}

	// A group's mailbox: bob opens it, the group can edit it, and alice's
	// open of the same attachment is bob's document.
	g, code := open(o.bob, sales.ID, "g1", "b1", "")
	if code != 200 || len(g.Doc.Shares) != 1 || g.Doc.Shares[0].Group != sales.ID || g.Doc.Shares[0].Role != "edit" {
		t.Fatalf("group open: %d %+v", code, g)
	}
	if k := known(o.alice, sales.ID, "g1"); k["b1"].ID != g.Doc.ID || k["b1"].Role != "edit" {
		t.Errorf("alice in the group sees %+v", k)
	}
	if a, _ := open(o.alice, sales.ID, "g1", "b1", ""); a.Doc.ID != g.Doc.ID {
		t.Errorf("alice's open made another: %+v", a)
	}
	// Not a member: refused.
	if _, code := open(o.carol, sales.ID, "g1", "b1", ""); code != 404 {
		t.Errorf("non-member: %d", code)
	}
	if code := o.dave.do("GET", "/api/mail/docs?email=g1&group="+sales.ID, nil, nil); code != 404 {
		t.Errorf("other organisation: %d", code)
	}
}

// The app may name a picture before uploading it (a presentation read from
// a file names its pictures ahead); a name taken is refused.
func TestBlobClientID(t *testing.T) {
	s, ts := newTestServer(t, nil)
	os.MkdirAll(filepath.Join(s.cfg.DataDir, "blobs"), 0o750)
	a := newClient(t, ts)
	a.signup("Alpha", "alice")
	var out struct{ ID, URL string }
	if code := a.postBytes("/api/blobs?id=abcdefghjkmnpqrstuvw&name=p.png", "image/png", []byte("png"), &out); code != 200 || out.ID != "abcdefghjkmnpqrstuvw" {
		t.Fatalf("minted id: %d %+v", code, out)
	}
	if code := a.postBytes("/api/blobs?id=abcdefghjkmnpqrstuvw&name=p.png", "image/png", []byte("png"), nil); code != 409 {
		t.Errorf("same id again: %d", code)
	}
	if code := a.postBytes("/api/blobs?id=../../etc&name=p.png", "image/png", []byte("png"), &out); code != 200 || len(out.ID) != 20 || out.ID == "../../etc" {
		t.Errorf("bad id: %d %+v", code, out)
	}
}

func (c *client) postBytes(path, ctype string, body []byte, out any) int {
	c.t.Helper()
	req, _ := http.NewRequest("POST", c.base+path, bytes.NewReader(body))
	req.Header.Set("Content-Type", ctype)
	res, err := c.http.Do(req)
	if err != nil {
		c.t.Fatal(err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	if out != nil {
		json.Unmarshal(b, out)
	}
	return res.StatusCode
}
