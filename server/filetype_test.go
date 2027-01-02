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

// jsTypes is the WHATWG list of JavaScript MIME types, written out again
// here so a type dropped from scriptTypes fails a test.
var jsTypes = []string{
	"application/ecmascript", "application/javascript", "application/x-ecmascript", "application/x-javascript",
	"text/ecmascript", "text/javascript", "text/javascript1.0", "text/javascript1.1", "text/javascript1.2",
	"text/javascript1.3", "text/javascript1.4", "text/javascript1.5", "text/jscript", "text/livescript",
	"text/x-ecmascript", "text/x-javascript",
}

func TestNormType(t *testing.T) {
	for declared, want := range map[string]string{
		"image/png":                       "image/png",
		"IMAGE/PNG":                       "image/png",
		" Image/SVG+xml ":                 "image/svg+xml",
		"text/x-javascript; charset=x":    "text/x-javascript",
		"Text/JavaScript;;":               "text/javascript",
		"text/javascript ; =broken":       "text/javascript",
		"image/jpg":                       "image/jpeg",
		"":                                "",
		"attachment":                      "",
		"/":                               "",
		"image/":                          "",
		"image/png/svg":                   "",
		"a/b, text/javascript":            "",
		"text/javascript, a/b":            "",
		"text/java script":                "",
		"text/javascript\"":               "",
		"text/html\ntext/javascript":      "",
		"image/png\x00":                   "",
		"application/x-something":         "application/x-something",
		"application/vnd.ms-excel; a=b":   "application/vnd.ms-excel",
		"text/calendar; method=\"REQUEST": "text/calendar",
	} {
		if got := normType(declared); got != want {
			t.Errorf("normType(%q) = %q, want %q", declared, got, want)
		}
	}
}

// A download says what it is unless a browser could run it as a script, a
// stylesheet, a page or an SVG document of ours.
func TestDownloadType(t *testing.T) {
	const opaque = "application/octet-stream"
	if len(scriptTypes) != len(jsTypes) {
		t.Errorf("scriptTypes has %d types, the JavaScript MIME type list has %d", len(scriptTypes), len(jsTypes))
	}
	for _, js := range jsTypes {
		for _, declared := range []string{js, strings.ToUpper(js), " " + strings.ToUpper(js[:1]) + js[1:] + " ; charset=utf-8", js + ";", js + ";;"} {
			if got := downloadType(declared); got != opaque {
				t.Errorf("downloadType(%q) = %q", declared, got)
			}
		}
	}
	for declared, want := range map[string]string{
		// What a browser would take as a page, a stylesheet or code.
		"text/html": opaque, "TEXT/HTML; charset=utf-8": opaque, "application/xhtml+xml": opaque,
		"text/css": opaque, "Text/CSS": opaque, "text/xml": opaque, "application/xml": opaque, "text/xsl": opaque,
		"image/svg+xml": opaque, "image/SVG+xml": opaque, "application/rss+xml": opaque, "application/xslt+xml": opaque,
		"application/vnd.wap.xhtml+xml": opaque, "multipart/x-mixed-replace": opaque, "multipart/related": opaque,
		"application/wasm": opaque,
		// Text types nobody listed: opaque, whatever a browser makes of them.
		"text/vbscript": opaque, "text/x-component": opaque, "text/vtt": opaque, "text/cache-manifest": opaque,
		"text/x-python": opaque, "text/javascript2.0": opaque,
		// Not a type at all.
		"": opaque, "a/b, text/javascript": opaque, "text/javascript, text/plain": opaque, "nonsense": opaque,
		// What people send each other keeps its type.
		"text/plain": "text/plain", "Text/Plain; charset=utf-8": "text/plain", "text/csv": "text/csv",
		"text/calendar": "text/calendar", "text/vcard": "text/vcard", "text/markdown": "text/markdown",
		"application/pdf": "application/pdf", "image/png": "image/png", "IMAGE/JPG": "image/jpeg",
		"application/json": "application/json", "application/zip": "application/zip", "message/rfc822": "message/rfc822",
		"video/mp4": "video/mp4", "application/x-msdownload": "application/x-msdownload",
		"application/vnd.google-earth.kml+xml":                                    "application/vnd.google-earth.kml+xml",
		"application/vnd.openxmlformats-officedocument.wordprocessingml.document": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	} {
		if got := downloadType(declared); got != want {
			t.Errorf("downloadType(%q) = %q, want %q", declared, got, want)
		}
	}
	// Whatever is asked, the answer is a bare type/subtype or the opaque one.
	for _, declared := range []string{"x/y; a=\"b, text/javascript\"", "x/y\r\nContent-Type: text/html", "x/y,z/w", "x /y", "x/y z"} {
		got := downloadType(declared)
		if major, minor, found := strings.Cut(got, "/"); !found || !isToken(major) || !isToken(minor) {
			t.Errorf("downloadType(%q) = %q, not a bare type", declared, got)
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

// A zip whose second file can't be read whole must fail as a download. Ended
// like any other answer, it would be saved as a zip that doesn't open.
func TestMailZipCutShortFails(t *testing.T) {
	for _, broken := range []string{"stops", "refuses"} {
		engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case strings.Contains(r.URL.Path, "/b-whole/"):
				w.Write(pdfBytes)
			case strings.Contains(r.URL.Path, "/b-gone/"):
				http.NotFound(w, r)
			case broken == "refuses":
				w.WriteHeader(503)
			default:
				w.Header().Set("Content-Length", "100000")
				w.Write(make([]byte, 50000))
			}
		}))
		s, ts := newTestServer(t, nil)
		a := newClient(t, ts)
		a.signup("Alpha", "alice")
		s.cfg.MailURL = engine.URL
		s.w.Exec(`UPDATE users SET mail_ready = 1, mail_id = 'mine'`)
		ask := func(second string) error {
			// Cut before the first bytes went out, the request itself fails.
			res, err := a.http.Get(ts.URL + "/api/mail/zip/all.zip?b=b-whole&n=a.pdf&t=application/pdf&b=" + second + "&n=b.bin&t=application/octet-stream")
			if err != nil {
				return err
			}
			defer res.Body.Close()
			_, err = io.Copy(io.Discard, res.Body)
			return err
		}
		if err := ask("b-broken"); err == nil {
			t.Errorf("%s: the download looks whole", broken)
		}
		if err := ask("b-gone"); err != nil {
			t.Errorf("%s: a file that no longer exists fails the rest: %v", broken, err)
		}
		engine.Close()
	}
}

// A mail attachment is data, whatever type the address asking for it names:
// only a raster picture is shown in place, and nothing goes out under a type
// a page of ours could load as a script, a stylesheet, a page or an SVG.
func TestMailAttachmentsAreServedInert(t *testing.T) {
	engine := fakeEngine(t, "text/x-javascript", []byte("top.document.title = 'ran'"))
	defer engine.Close()
	s, ts := newTestServer(t, nil)
	a := newClient(t, ts)
	a.signup("Alpha", "alice")
	s.cfg.MailURL = engine.URL
	s.w.Exec(`UPDATE users SET mail_ready = 1, mail_id = 'mine'`)
	ask := func(name, typ, more string) http.Header {
		t.Helper()
		res := a.get("/api/mail/blob/b-report/" + url.PathEscape(name) + "?type=" + url.QueryEscape(typ) + more)
		io.Copy(io.Discard, res.Body)
		res.Body.Close()
		if res.StatusCode != 200 {
			t.Fatalf("%s as %q: status %d", name, typ, res.StatusCode)
		}
		if res.Header.Get("X-Content-Type-Options") != "nosniff" || !strings.HasPrefix(res.Header.Get("Content-Security-Policy"), "sandbox") {
			t.Errorf("%s as %q: headers %v", name, typ, res.Header)
		}
		return res.Header
	}
	active := append([]string{"text/css", "text/html", "image/svg+xml", "image/SVG+xml", "application/xhtml+xml", "text/xml",
		"Text/X-JavaScript; charset=utf-8", "TEXT/JAVASCRIPT;;"}, jsTypes...)
	for _, typ := range active {
		for _, more := range []string{"", "&dl=1"} {
			h := ask("payload", typ, more)
			if h.Get("Content-Type") != "application/octet-stream" || !strings.HasPrefix(h.Get("Content-Disposition"), "attachment") {
				t.Errorf("%q%s: served as %q %q", typ, more, h.Get("Content-Type"), h.Get("Content-Disposition"))
			}
		}
	}
	// A list is no type: the bytes decide, and these are text.
	if h := ask("payload", "a/b, text/javascript", "&dl=1"); h.Get("Content-Type") != "text/plain" || !strings.HasPrefix(h.Get("Content-Disposition"), "attachment") {
		t.Errorf("a list of types: served as %q %q", h.Get("Content-Type"), h.Get("Content-Disposition"))
	}
	// A raster picture shows in place, under the exact type.
	if h := ask("p.png", "IMAGE/PNG; x=y", ""); h.Get("Content-Type") != "image/png" || h.Get("Content-Disposition") != "" {
		t.Errorf("picture: served as %q %q", h.Get("Content-Type"), h.Get("Content-Disposition"))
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
