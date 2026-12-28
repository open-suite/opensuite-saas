package main

import (
	"bytes"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// tool calls an MCP tool and returns its answer and whether it failed.
func tool(t *testing.T, ts *httptest.Server, token, name string, args map[string]any) (map[string]any, bool) {
	t.Helper()
	_, out := mcpPost(t, ts, token, nil, map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": map[string]any{"name": name, "arguments": args}})
	res, _ := out["result"].(map[string]any)
	if res == nil {
		t.Fatalf("%s: %v", name, out)
	}
	got, _ := res["structuredContent"].(map[string]any)
	return got, res["isError"] == true
}

// An upload link takes files without a sign-in, into its folder and as the
// person who made it, until it ends or they are gone.
func TestUploadLink(t *testing.T) {
	s, ts := newTestServer(t, nil)
	a := newClient(t, ts)
	a.signup("Alpha", "alice")
	bob := a.addColleague("bob")
	var folder Node
	if code := a.do("POST", "/api/v1/files/folders", map[string]any{"name": "Reports"}, &folder); code != 200 {
		t.Fatalf("folder: %d", code)
	}
	made, failed := tool(t, ts, a.token("mcp", false), "create_upload_link", map[string]any{"folder": folder.ID})
	if failed {
		t.Fatalf("create_upload_link: %v", made)
	}
	link := made["url"].(string)
	send := func(method, url, ctype string, body io.Reader) (int, string) {
		t.Helper()
		req, _ := http.NewRequest(method, url, body)
		if ctype != "" {
			req.Header.Set("Content-Type", ctype)
		}
		if method == "POST" {
			req.Header.Set("Origin", ts.URL)
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		b, _ := io.ReadAll(res.Body)
		return res.StatusCode, string(b)
	}
	form := func() (string, io.Reader) {
		var b bytes.Buffer
		w := multipart.NewWriter(&b)
		for _, name := range []string{"one.csv", "two <b>.txt"} {
			p, _ := w.CreateFormFile("file", name)
			io.WriteString(p, "a,b\n1,2\n")
		}
		w.Close()
		return w.FormDataContentType(), &b
	}

	if code, page := send("GET", link, "", nil); code != 200 || !strings.Contains(page, "Alice") || !strings.Contains(page, "Alpha") {
		t.Errorf("page: %d %s", code, page)
	}
	ctype, body := form()
	if code, page := send("POST", link, ctype, body); code != 200 || !strings.Contains(page, "one.csv") || strings.Contains(page, "<b>") {
		t.Errorf("form: %d %s", code, page)
	}
	if code, out := send("PUT", link+"/three.csv", "", strings.NewReader("x,y\n3,4\n")); code != 200 || !strings.Contains(out, "three.csv") {
		t.Errorf("program: %d %s", code, out)
	}
	in := map[string]bool{}
	for _, n := range a.files() {
		if n.Parent == folder.ID {
			in[n.Name] = true
		}
	}
	if len(in) != 3 || !in["one.csv"] || !in["three.csv"] {
		t.Errorf("the folder has %v", in)
	}

	// Changed or ended links, folders that are not the maker's, and makers
	// who have been suspended.
	if code, _ := send("PUT", link+"x/x.csv", "", strings.NewReader("x")); code != 410 {
		t.Errorf("changed link: %d", code)
	}
	if _, failed := tool(t, ts, bob.token("mcp", false), "create_upload_link", map[string]any{"folder": folder.ID}); !failed {
		t.Error("bob made a link into alice's folder")
	}
	if _, failed := tool(t, ts, a.token("read", true), "create_upload_link", map[string]any{}); !failed {
		t.Error("a read-only token made an upload link")
	}
	mine, _ := tool(t, ts, bob.token("mcp2", false), "create_upload_link", map[string]any{})
	if _, err := s.w.Exec(`UPDATE users SET status = 'suspended' WHERE id = ?`, bob.me()); err != nil {
		t.Fatal(err)
	}
	if code, _ := send("PUT", mine["url"].(string)+"/x.csv", "", strings.NewReader("x")); code != 410 {
		t.Errorf("suspended maker: %d", code)
	}
	raw, _ := json.Marshal(uploadLink{a.me(), "", now() - 5})
	if code, _ := send("GET", ts.URL+"/api/upload/"+b64(raw)+"."+s.uploadSig(b64(raw)), "", nil); code != 410 {
		t.Errorf("ended link: %d", code)
	}
}

// Files and attachments are imported by id, and documents and sheets copied,
// by someone who may read them and to somewhere they may write.
func TestImportByIDAndCopies(t *testing.T) {
	ts, a, tok := withEngine(t)
	bob := a.addColleague("bob")
	btok := bob.token("mcp", false)
	var file Node
	if code := a.upload("hours.csv", "", "text/csv", []byte("Name,Hours\nAda,7\nBo,8\n"), &file); code != 200 {
		t.Fatalf("upload: %d", code)
	}
	doc, failed := tool(t, ts, tok, "import_document", map[string]any{"fileId": file.ID})
	if failed || doc["title"] != "hours" || doc["kind"] != "sheet" {
		t.Fatalf("import by fileId: %v", doc)
	}
	if out, failed := tool(t, ts, btok, "import_document", map[string]any{"fileId": file.ID}); !failed {
		t.Errorf("bob imported alice's file: %v", out)
	}
	if _, failed := tool(t, ts, tok, "import_document", map[string]any{"fileId": file.ID, "blobId": "b"}); !failed {
		t.Error("two sources were accepted")
	}

	id := doc["id"].(string)
	read := func(token, id, sheet string) string {
		args := map[string]any{"id": id}
		if sheet != "" {
			args["sheet"] = sheet
		}
		out, _ := tool(t, ts, token, "read_cells", args)
		b, _ := json.Marshal(out["values"])
		return string(b)
	}
	whole := `[["Name","Hours"],["Ada","7"],["Bo","8"]]`
	twin, failed := tool(t, ts, tok, "copy_document", map[string]any{"id": id})
	if failed || twin["title"] != "Copy of hours" || twin["id"] == id || read(tok, twin["id"].(string), "") != whole {
		t.Fatalf("copy_document: %v", twin)
	}
	if out, failed := tool(t, ts, btok, "copy_document", map[string]any{"id": id}); !failed {
		t.Errorf("bob copied alice's spreadsheet: %v", out)
	}

	sheets, _ := tool(t, ts, tok, "read_cells", map[string]any{"id": id})
	name := sheets["sheet"].(string)
	if out, failed := tool(t, ts, tok, "copy_sheet", map[string]any{"id": id, "sheet": name, "to": twin["id"], "name": "Hours again"}); failed || out["name"] != "Hours again" {
		t.Fatalf("copy_sheet: %v", out)
	}
	if got := read(tok, twin["id"].(string), "Hours again"); got != whole {
		t.Errorf("the copied sheet = %s", got)
	}
	theirs, _ := tool(t, ts, btok, "create_document", map[string]any{"kind": "sheet", "title": "Bob's"})
	if _, failed := tool(t, ts, btok, "copy_sheet", map[string]any{"id": id, "to": theirs["id"]}); !failed {
		t.Error("bob copied a sheet he can't read")
	}
	if _, failed := tool(t, ts, tok, "copy_sheet", map[string]any{"id": id, "to": theirs["id"]}); !failed {
		t.Error("alice copied a sheet into a spreadsheet she can't edit")
	}
}

// An attachment is imported from the caller's mailbox by its blobId.
func TestImportAttachment(t *testing.T) {
	mail := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/jmap/download/") && strings.Contains(r.URL.Path, "/att1/") {
			io.WriteString(w, "Item,Cost\nTea,3\n")
			return
		}
		w.WriteHeader(404)
	}))
	defer mail.Close()
	s, ts, a, tok := withEngineServer(t)
	s.cfg.MailURL = mail.URL
	if _, err := s.w.Exec(`UPDATE users SET mail_ready = 1, mail_id = 'm1' WHERE id = ?`, a.me()); err != nil {
		t.Fatal(err)
	}
	doc, failed := tool(t, ts, tok, "import_document", map[string]any{"blobId": "att1", "name": "costs.csv"})
	if failed || doc["title"] != "costs" {
		t.Fatalf("import by blobId: %v", doc)
	}
	if _, failed := tool(t, ts, tok, "import_document", map[string]any{"blobId": "gone", "name": "costs.csv"}); !failed {
		t.Error("a missing attachment was imported")
	}
	if _, failed := tool(t, ts, tok, "import_document", map[string]any{"blobId": "att1"}); !failed {
		t.Error("an attachment with no name was imported")
	}
}
