package main

import (
	"archive/zip"
	"bytes"
	"encoding/binary"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"unicode/utf16"
)

var pdfBytes = []byte("%PDF-1.4\n%\xe2\xe3\xcf\xd3\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n")

// zipWith builds an archive whose first entries have these names; an entry
// named "mimetype" is stored uncompressed, as OpenDocument requires.
func zipWith(t *testing.T, entries map[string]string, order ...string) []byte {
	var b bytes.Buffer
	z := zip.NewWriter(&b)
	for _, name := range order {
		h := &zip.FileHeader{Name: name, Method: zip.Deflate}
		if name == "mimetype" {
			h.Method = zip.Store
		}
		w, err := z.CreateHeader(h)
		if err != nil {
			t.Fatal(err)
		}
		io.WriteString(w, entries[name])
	}
	z.Close()
	return b.Bytes()
}

// oleWith builds a compound file whose root directory, in sector dirSector,
// lists one stream.
func oleWith(stream string, dirSector int) []byte {
	out := make([]byte, 512*(dirSector+2))
	copy(out, []byte{0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1})
	binary.LittleEndian.PutUint16(out[0x1E:], 9)
	binary.LittleEndian.PutUint32(out[0x30:], uint32(dirSector))
	dir := out[(dirSector+1)*512:]
	for i, name := range []string{"Root Entry", stream} {
		e := dir[i*128:]
		u := utf16.Encode([]rune(name))
		for k, c := range u {
			binary.LittleEndian.PutUint16(e[2*k:], c)
		}
		binary.LittleEndian.PutUint16(e[64:], uint16(2*len(u)+2))
	}
	return out
}

func sniffBytes(b []byte) string { return newPeeker(bytes.NewReader(b)).sniff() }

func TestSniffType(t *testing.T) {
	ooxml := func(dir string) []byte {
		return zipWith(t, map[string]string{"[Content_Types].xml": "<Types/>", "_rels/.rels": "<Relationships/>", dir + "x.xml": "<x/>"}, "[Content_Types].xml", "_rels/.rels", dir+"x.xml")
	}
	cases := []struct {
		name string
		in   []byte
		want string
	}{
		{"pdf", pdfBytes, "application/pdf"},
		{"pdf after junk", append([]byte("\r\n\r\n"), pdfBytes...), "application/pdf"},
		{"png", []byte("\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR"), "image/png"},
		{"jpeg", []byte{0xFF, 0xD8, 0xFF, 0xE0, 0, 0x10, 'J', 'F', 'I', 'F'}, "image/jpeg"},
		{"gif", []byte("GIF89a\x01\x00\x01\x00"), "image/gif"},
		{"webp", []byte("RIFF\x24\x00\x00\x00WEBPVP8 "), "image/webp"},
		{"docx", ooxml("word/"), "application/vnd.openxmlformats-officedocument.wordprocessingml.document"},
		{"xlsx", ooxml("xl/"), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"},
		{"pptx", ooxml("ppt/"), "application/vnd.openxmlformats-officedocument.presentationml.presentation"},
		{"odt", zipWith(t, map[string]string{"mimetype": "application/vnd.oasis.opendocument.text", "content.xml": "<x/>"}, "mimetype", "content.xml"), "application/vnd.oasis.opendocument.text"},
		{"zip", zipWith(t, map[string]string{"a.txt": "hello"}, "a.txt"), "application/zip"},
		{"doc", oleWith("WordDocument", 0), "application/msword"},
		{"xls", oleWith("Workbook", 3), "application/vnd.ms-excel"},
		{"xls (BIFF5)", oleWith("Book", 0), "application/vnd.ms-excel"},
		{"ppt", oleWith("PowerPoint Document", 1), "application/vnd.ms-powerpoint"},
		{"doc, directory far in", oleWith("WordDocument", 400), "application/msword"},
		{"other OLE", oleWith("Contents", 0), ""},
		{"text", []byte("hello there\nsecond line"), "text/plain"},
		{"text, accents", []byte("Bäckerei Müller, Dezember\n"), "text/plain"},
		{"csv", []byte("Site,Date,Covers,Net\nCentral,2026-12-04,212,18420.50\nWaterfront,2026-12-04,148,12980.00"), "text/csv"},
		{"csv, quoted commas", []byte("Name,Note\r\n\"Marsh, Anna\",ok\r\nBen,\"a, b\"\r\n"), "text/csv"},
		{"csv, semicolons", []byte("Artikel;Menge\nMehl;20\nZucker;5\n"), "text/csv"},
		{"tsv", []byte("a\tb\n1\t2\n"), "text/tab-separated-values"},
		{"prose with commas", []byte("Dear Eve, thanks.\nSee you soon\n"), "text/plain"},
		{"binary", []byte{0x00, 0x01, 0x02, 'a', 'b'}, ""},
		{"latin-1", []byte("caf\xe9\n"), ""},
		{"empty", nil, ""},
	}
	for _, c := range cases {
		if got := sniffBytes(c.in); got != c.want {
			t.Errorf("%s: sniffed %q, want %q", c.name, got, c.want)
		}
	}
}

func TestFileIdentity(t *testing.T) {
	pdf := func() string { return "application/pdf" }
	cases := []struct {
		name, declared string
		sniff          func() string
		wantName       string
		wantType       string
	}{
		// The report that started this: a PDF declared as one, no extension.
		{"Department Performance_20261204", "application/pdf", nil, "Department Performance_20261204.pdf", "application/pdf"},
		{"Department Performance_20261204", "application/pdf; name=\"x\"", nil, "Department Performance_20261204.pdf", "application/pdf"},
		// Declared generic: the bytes decide.
		{"Department Performance_20261204", "application/octet-stream", pdf, "Department Performance_20261204.pdf", "application/pdf"},
		{"scan", "", func() string { return "image/jpeg" }, "scan.jpg", "image/jpeg"},
		{"blob", "application/octet-stream", func() string { return "" }, "blob", "application/octet-stream"},
		{"blob", "application/octet-stream", nil, "blob", "application/octet-stream"},
		// A recognised extension is kept and, when the type is generic, trusted.
		{"invoice.pdf", "application/octet-stream", func() string { t.Error("sniffed a named file"); return "" }, "invoice.pdf", "application/pdf"},
		{"Invoice.PDF", "application/pdf", nil, "Invoice.PDF", "application/pdf"},
		{"data.csv", "text/csv", nil, "data.csv", "text/csv"},
		{"photo.jpeg", "image/jpg", nil, "photo.jpeg", "image/jpeg"},
		{"report.docx", "application/octet-stream", nil, "report.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"},
		// Something that only looks like an extension is not one.
		{"Report v1.2", "application/pdf", nil, "Report v1.2.pdf", "application/pdf"},
		{"Q3. Results", "application/vnd.ms-excel", nil, "Q3. Results.xls", "application/vnd.ms-excel"},
		{"Budget 2027", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", nil, "Budget 2027.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"},
		{"letter", "application/x-pdf", nil, "letter.pdf", "application/pdf"},
		{"archive", "application/x-zip-compressed", nil, "archive.zip", "application/zip"},
		{"invite", "text/calendar; method=REQUEST", nil, "invite.ics", "text/calendar"},
		// No name at all.
		{"", "application/pdf", nil, "attachment.pdf", "application/pdf"},
		{"", "", pdf, "attachment.pdf", "application/pdf"},
		// A type without a known extension leaves the name alone.
		{"drawing", "application/x-something", nil, "drawing", "application/x-something"},
	}
	for _, c := range cases {
		name, typ := fileIdentity(c.name, c.declared, c.sniff)
		if name != c.wantName || typ != c.wantType {
			t.Errorf("fileIdentity(%q, %q) = %q, %q; want %q, %q", c.name, c.declared, name, typ, c.wantName, c.wantType)
		}
	}
}

func TestPeekerKeepsEveryByte(t *testing.T) {
	big := append(oleWith("WordDocument", 400), bytes.Repeat([]byte("x"), 100000)...)
	p := newPeeker(bytes.NewReader(big))
	if p.sniff() != "application/msword" {
		t.Fatal("not sniffed")
	}
	got, _ := io.ReadAll(p.Reader())
	if !bytes.Equal(got, big) {
		t.Errorf("read back %d bytes, want %d", len(got), len(big))
	}
}

func TestFixEmailResponses(t *testing.T) {
	in := `{"methodResponses":[["Email/get",{"accountId":"a","list":[{"id":"m1","size":1234567,"bodyValues":{"1":{"value":"<p>Hi & bye</p>"}},"attachments":[` +
		`{"partId":"2","blobId":"b-report","name":"Department Performance_20261204","type":"application/pdf","size":1048576},` +
		`{"partId":"3","blobId":"b-blob","name":null,"type":"application/octet-stream","size":20},` +
		`{"partId":"4","blobId":"b-ok","name":"ok.png","type":"image/png","size":3}]}],"notFound":[]},"g"]],"sessionState":"s1"}`
	asked := []string{}
	out := fixEmailResponses([]byte(in), func(blob string) string {
		asked = append(asked, blob)
		return "application/pdf"
	})
	var got struct {
		MethodResponses [][]json.RawMessage
		SessionState    string
	}
	if err := json.Unmarshal(out, &got); err != nil {
		t.Fatal(err)
	}
	var g struct {
		AccountID string
		List      []struct {
			Size        int64
			Attachments []map[string]any
		}
	}
	json.Unmarshal(got.MethodResponses[0][1], &g)
	a := g.List[0].Attachments
	if a[0]["name"] != "Department Performance_20261204.pdf" || a[0]["type"] != "application/pdf" || a[0]["size"] != float64(1048576) {
		t.Errorf("report: %v", a[0])
	}
	if a[1]["name"] != "attachment.pdf" || a[1]["type"] != "application/pdf" {
		t.Errorf("unnamed blob: %v", a[1])
	}
	if a[2]["name"] != "ok.png" || a[2]["type"] != "image/png" {
		t.Errorf("good part changed: %v", a[2])
	}
	if strings.Join(asked, ",") != "b-blob" {
		t.Errorf("sniffed %v, want only the generic unnamed part", asked)
	}
	if got.SessionState != "s1" || g.AccountID != "a" || g.List[0].Size != 1234567 || !bytes.Contains(out, []byte("<p>Hi & bye</p>")) {
		t.Errorf("the rest of the answer changed: %s", out)
	}
	// Nothing to fix: the bytes pass through untouched.
	plain := `{"methodResponses":[["Email/get",{"list":[{"id":"m","attachments":[{"name":"a.pdf","type":"application/pdf"}]}]},"0"]]}`
	if string(fixEmailResponses([]byte(plain), nil)) != plain {
		t.Error("a correct answer was rewritten")
	}
}

// fakeEngine answers JMAP with one message whose attachment has no
// extension, and serves its blob.
func fakeEngine(t *testing.T, declared string, content []byte) *httptest.Server {
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/jmap/download/mine/b-report/") {
			w.Header().Set("Content-Type", "application/octet-stream")
			w.Write(content)
			return
		}
		if r.URL.Path == "/jmap/" {
			w.Header().Set("Content-Type", "application/json")
			io.WriteString(w, `{"methodResponses":[["Email/get",{"accountId":"mine","list":[{"id":"m1","attachments":[{"partId":"2","blobId":"b-report","name":"Department Performance_20261204","type":"`+declared+`","size":`+itoa(len(content))+`}]}],"notFound":[]},"0"]],"sessionState":"x"}`)
			return
		}
		http.NotFound(w, r)
	}))
}

func TestMailAttachmentsGetExtensions(t *testing.T) {
	for _, declared := range []string{"application/pdf", "application/octet-stream"} {
		engine := fakeEngine(t, declared, pdfBytes)
		s, ts := newTestServer(t, nil)
		a := newClient(t, ts)
		a.signup("Alpha", "alice")
		s.cfg.MailURL = engine.URL
		s.w.Exec(`UPDATE users SET mail_ready = 1, mail_id = 'mine'`)

		// Shown: the app's Email/get answer carries the fixed name and type.
		var out struct{ MethodResponses [][]json.RawMessage }
		if code := a.do("POST", "/api/mail/jmap", map[string]any{"methodCalls": [][]any{{"Email/get", map[string]any{"ids": []string{"m1"}}, "0"}}}, &out); code != 200 {
			t.Fatalf("%s: jmap %d", declared, code)
		}
		var g struct{ List []struct{ Attachments []jmapPart } }
		json.Unmarshal(out.MethodResponses[0][1], &g)
		if p := g.List[0].Attachments[0]; p.Name != "Department Performance_20261204.pdf" || p.Type != "application/pdf" {
			t.Errorf("%s: shown as %q %q", declared, p.Name, p.Type)
		}

		// Downloaded: right type, a filename with the extension, every byte.
		res := a.get("/api/mail/blob/b-report/" + url.PathEscape("Department Performance_20261204") + "?type=" + url.QueryEscape(declared) + "&dl=1")
		body, _ := io.ReadAll(res.Body)
		res.Body.Close()
		if ct := res.Header.Get("Content-Type"); ct != "application/pdf" {
			t.Errorf("%s: download served as %q", declared, ct)
		}
		if cd := res.Header.Get("Content-Disposition"); cd != "attachment; filename*=UTF-8''Department%20Performance_20261204.pdf" {
			t.Errorf("%s: disposition %q", declared, cd)
		}
		if !bytes.Equal(body, pdfBytes) || res.Header.Get("X-Content-Type-Options") != "nosniff" {
			t.Errorf("%s: body or headers wrong", declared)
		}

		// Saved to Files: stored with the extension and the real type.
		var n Node
		if code := a.do("POST", "/api/files/from-mail", map[string]any{"blobId": "b-report", "name": "Department Performance_20261204", "type": declared}, &n); code != 200 {
			t.Fatalf("%s: save %d", declared, code)
		}
		if n.Name != "Department Performance_20261204.pdf" || n.Mime != "application/pdf" || n.Size != int64(len(pdfBytes)) {
			t.Errorf("%s: saved as %q %q %d", declared, n.Name, n.Mime, n.Size)
		}
		// Saved again: told apart from the first copy by a number.
		for _, want := range []string{"Department Performance_20261204 (2).pdf", "Department Performance_20261204 (3).pdf"} {
			var again Node
			if code := a.do("POST", "/api/files/from-mail", map[string]any{"blobId": "b-report", "name": "Department Performance_20261204", "type": declared}, &again); code != 200 || again.Name != want {
				t.Errorf("%s: saved again as %q (%d), want %q", declared, again.Name, code, want)
			}
		}
		engine.Close()
	}
}

func TestFilesWithoutExtension(t *testing.T) {
	s, ts := newTestServer(t, nil)
	a := newClient(t, ts)
	a.signup("Alpha", "alice")
	var n Node
	if code := a.upload("Department Performance_20261204", "", "", pdfBytes, &n); code != 200 {
		t.Fatalf("upload %d", code)
	}
	if n.Name != "Department Performance_20261204.pdf" || n.Mime != "application/pdf" {
		t.Errorf("uploaded as %q %q", n.Name, n.Mime)
	}
	res := a.get("/api/files/" + n.ID + "/content?dl=1")
	res.Body.Close()
	if res.Header.Get("Content-Type") != "application/pdf" || !strings.HasSuffix(res.Header.Get("Content-Disposition"), ".pdf") {
		t.Errorf("download: %q %q", res.Header.Get("Content-Type"), res.Header.Get("Content-Disposition"))
	}
	// A file stored before names were fixed still downloads with one.
	s.w.Exec(`UPDATE nodes SET name = 'old-report', mime = 'application/octet-stream' WHERE id = ?`, n.ID)
	res = a.get("/api/files/" + n.ID + "/content?dl=1")
	res.Body.Close()
	if res.Header.Get("Content-Type") != "application/pdf" || res.Header.Get("Content-Disposition") != "attachment; filename*=UTF-8''old-report.pdf" {
		t.Errorf("old file: %q %q", res.Header.Get("Content-Type"), res.Header.Get("Content-Disposition"))
	}
	// A CSV export without an extension is one, and previews as text.
	a.upload("SalesSummary_20261204", "", "", []byte("Site,Covers\nCentral,212\nWaterfront,148\n"), &n)
	if n.Name != "SalesSummary_20261204.csv" || n.Mime != "text/csv" {
		t.Errorf("csv uploaded as %q %q", n.Name, n.Mime)
	}
	res = a.get("/api/files/" + n.ID + "/content")
	res.Body.Close()
	if res.Header.Get("Content-Type") != "text/plain; charset=utf-8" {
		t.Errorf("csv served as %q", res.Header.Get("Content-Type"))
	}
	// Content nobody can tell keeps its name.
	a.upload("notes", "", "", []byte{0x00, 0x9f, 0x42, 0x13}, &n)
	res = a.get("/api/files/" + n.ID + "/content?dl=1")
	res.Body.Close()
	if !strings.HasSuffix(res.Header.Get("Content-Disposition"), "''notes") {
		t.Errorf("unknown content renamed: %q", res.Header.Get("Content-Disposition"))
	}
}
