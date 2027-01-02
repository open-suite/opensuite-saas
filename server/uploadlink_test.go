package main

import (
	"bytes"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"strings"
	"sync"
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

// A document is attached to mail by its id, made into a file on the server,
// for someone who can open it and for no one else.
func TestAttachDocument(t *testing.T) {
	if _, err := exec.LookPath("pandoc"); err != nil {
		t.Skip("documents need pandoc")
	}
	s, ts, a, tok := withEngineServer(t)
	bob := a.addColleague("bob")
	jmap, seen := fakeJMAP(t)
	var mu sync.Mutex
	files := map[string][]byte{}
	mail := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/jmap/upload/") {
			b, _ := io.ReadAll(r.Body)
			mu.Lock()
			files[r.Header.Get("Content-Type")] = b
			mu.Unlock()
			json.NewEncoder(w).Encode(map[string]string{"blobId": "up"})
			return
		}
		jmap.Config.Handler.ServeHTTP(w, r)
	}))
	defer mail.Close()
	s.cfg.MailURL = mail.URL
	s.w.Exec(`UPDATE users SET mail_ready = 1, mail_id = 'acc'`)

	doc, _ := tool(t, ts, tok, "create_document", map[string]any{"kind": "doc", "title": "Recipes / 1", "content": "| Dish | Time |\n|---|---|\n| Laksa | 40 |\n"})
	sheet, _ := tool(t, ts, tok, "create_document", map[string]any{"kind": "sheet", "title": "Costs", "content": "Item,Cost\nTea,3\n"})
	out, failed := tool(t, ts, tok, "send_mail", map[string]any{"to": []string{"bob@office.test"}, "subject": "Recipes", "text": "Here.",
		"attachments": []any{map[string]any{"documentId": doc["id"]}, map[string]any{"documentId": sheet["id"]}, map[string]any{"documentId": doc["id"], "format": "md"}}})
	if failed {
		t.Fatalf("send_mail: %v", out)
	}
	if !strings.Contains(zipText(t, files[exportTypes["docx"]], "word/document.xml"), "Laksa") {
		t.Error("the Word file lacks the document's text")
	}
	if len(files[exportTypes["xlsx"]]) == 0 || !strings.Contains(string(files[exportTypes["md"]]), "Laksa") {
		t.Errorf("files made: %d", len(files))
	}
	var names []string
	for _, c := range seen() {
		var args struct {
			Create map[string]struct{ Attachments []struct{ Name, Type string } }
		}
		if string(c[0]) == `"Email/set"` && json.Unmarshal(c[1], &args) == nil {
			for _, x := range args.Create["m"].Attachments {
				names = append(names, x.Name)
			}
		}
	}
	if len(names) != 3 || !strings.HasSuffix(names[0], ".docx") || strings.Contains(names[0], "/") || names[1] != "Costs.xlsx" || !strings.HasSuffix(names[2], ".md") {
		t.Errorf("attached as %q", names)
	}

	before := len(seen())
	send := func(token string, attachment map[string]any) bool {
		_, failed := tool(t, ts, token, "send_mail", map[string]any{"to": []string{"bob@office.test"}, "subject": "x", "attachments": []any{attachment}})
		return failed
	}
	if !send(bob.token("mcp", false), map[string]any{"documentId": doc["id"]}) {
		t.Error("bob mailed a document he can't open")
	}
	if !send(tok, map[string]any{"documentId": doc["id"], "format": "pptx"}) {
		t.Error("a document was mailed as a presentation")
	}
	if !send(tok, map[string]any{"documentId": doc["id"], "fileId": "x"}) || !send(tok, map[string]any{}) {
		t.Error("an attachment with two sources, or none, was accepted")
	}
	for _, c := range seen()[before:] {
		if string(c[0]) == `"EmailSubmission/set"` {
			t.Error("a refused message was sent")
		}
	}
}

// One message takes a limited number of attachments and a limited size, and
// a call over either is refused before any file is made: by sending, replying
// and both ways of saving a draft. What a stored message already has is kept.
func TestAttachmentLimits(t *testing.T) {
	s, ts := newTestServer(t, nil)
	a := newClient(t, ts)
	a.signup("Alpha", "alice")
	tok := a.token("mcp", false)
	var held []map[string]any
	for i := 0; i < maxAttachments+5; i++ {
		held = append(held, map[string]any{"blobId": "b" + itoa(i), "name": "a.txt", "type": "text/plain"})
	}
	jmap, seen := fakeJMAP(t)
	var mu sync.Mutex
	uploads := 0
	mail := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/jmap/upload/") {
			mu.Lock()
			uploads++
			mu.Unlock()
			json.NewEncoder(w).Encode(map[string]string{"blobId": "up"})
			return
		}
		body, _ := io.ReadAll(r.Body)
		if bytes.Contains(body, []byte(`"Email/get"`)) {
			json.NewEncoder(w).Encode(map[string]any{"methodResponses": []any{[]any{"Email/get", map[string]any{"list": []any{map[string]any{
				"id": "D1", "threadId": "T1", "keywords": map[string]bool{"$draft": true}, "subject": "Held", "attachments": held,
				"from": []any{map[string]any{"email": "alice@office.test"}}, "to": []any{map[string]any{"email": "alice@office.test"}},
			}}}, "0"}}})
			return
		}
		r.Body = io.NopCloser(bytes.NewReader(body))
		jmap.Config.Handler.ServeHTTP(w, r)
	}))
	defer mail.Close()
	s.cfg.MailURL = mail.URL
	s.w.Exec(`UPDATE users SET mail_ready = 1, mail_id = 'acc'`)

	var file Node
	if code := a.upload("big.txt", "", "text/plain", []byte("x"), &file); code != 200 {
		t.Fatalf("upload: %d", code)
	}
	if _, err := s.w.Exec(`UPDATE nodes SET size = ? WHERE id = ?`, maxAttachmentBytes/2+1, file.ID); err != nil {
		t.Fatal(err)
	}
	list := func(n int, ref map[string]any) []any {
		out := []any{}
		for i := 0; i < n; i++ {
			out = append(out, ref)
		}
		return out
	}
	// The document doesn't exist: an answer of 404 would mean an export was
	// tried before the limit.
	document := map[string]any{"documentId": "nothing"}
	tooMany := list(maxAttachments+1, document)
	tooLarge := append([]any{document}, list(2, map[string]any{"fileId": file.ID})...)
	for _, c := range []struct{ method, path string }{
		{"POST", "/api/v1/mail/send"}, {"POST", "/api/v1/mail/messages/D1/reply"},
		{"POST", "/api/v1/mail/drafts"}, {"PUT", "/api/v1/mail/drafts/D1"},
	} {
		body := func(attachments []any) map[string]any {
			return map[string]any{"to": []string{"alice@office.test"}, "subject": "x", "text": "x", "attachments": attachments}
		}
		if code := bearer(t, ts, tok, c.method, c.path, body(tooMany), nil); code != 400 {
			t.Errorf("%s %s with too many: %d, want 400", c.method, c.path, code)
		}
		if code := bearer(t, ts, tok, c.method, c.path, body(tooLarge), nil); code != 413 {
			t.Errorf("%s %s too large: %d, want 413", c.method, c.path, code)
		}
		if code := bearer(t, ts, tok, c.method, c.path, body(list(maxAttachments, document)), nil); code != 404 {
			t.Errorf("%s %s at the limit: %d, want 404 for the document", c.method, c.path, code)
		}
	}
	stored := func() int {
		n := 0
		for _, c := range seen() {
			if string(c[0]) == `"Email/set"` && bytes.Contains(c[1], []byte(`"create"`)) {
				n++
			}
		}
		return n
	}
	if uploads != 0 || stored() != 0 {
		t.Errorf("refused messages made %d files and %d messages", uploads, stored())
	}
	if code := bearer(t, ts, tok, "POST", "/api/v1/mail/messages/D1/forward", map[string]any{"to": []string{"alice@office.test"}}, nil); code != 200 {
		t.Errorf("forwarding a message with %d attachments: %d", len(held), code)
	}
	if code := bearer(t, ts, tok, "POST", "/api/v1/mail/drafts/D1/send", nil, nil); code != 200 {
		t.Errorf("sending a draft with %d attachments: %d", len(held), code)
	}
	if stored() != 2 {
		t.Errorf("%d messages stored, want 2", stored())
	}
}

// A connected app acts on a person's own things: an owner's connection is
// neither offered nor allowed the administration and token operations.
func TestConnectedAppLimits(t *testing.T) {
	s, ts := newTestServer(t, nil)
	a := newClient(t, ts)
	a.signup("Alpha", "alice")
	tok := a.token("connection", false)
	offered := func() map[string]bool {
		_, out := mcpPost(t, ts, tok, nil, map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
		names := map[string]bool{}
		for _, x := range out["result"].(map[string]any)["tools"].([]any) {
			names[x.(map[string]any)["name"].(string)] = true
		}
		return names
	}
	if got := offered(); !got["create_token"] || !got["admin_add_person"] {
		t.Error("an API token lost its tools")
	}
	if _, err := s.w.Exec(`UPDATE api_tokens SET client_id = 'osc_test'`); err != nil {
		t.Fatal(err)
	}
	got := offered()
	if !got["send_mail"] || !got["write_document"] {
		t.Error("a connected app lacks the everyday tools")
	}
	for _, op := range s.ops {
		if (op.Admin || op.Keys) && got[op.ID] {
			t.Errorf("a connected app is offered %s", op.ID)
		}
	}
	if out, failed := tool(t, ts, tok, "create_token", map[string]any{"name": "mine"}); !failed {
		t.Errorf("a connected app made a token: %v", out)
	}
	if code := bearer(t, ts, tok, "POST", "/api/v1/admin/people", map[string]any{"name": "Eve", "username": "eve"}, nil); code != 403 {
		t.Errorf("a connected app added a person: %d", code)
	}
	if code := bearer(t, ts, tok, "GET", "/api/v1/tokens", nil, nil); code != 403 {
		t.Errorf("a connected app listed tokens: %d", code)
	}
}
