package main

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"io"
	"mime"
	"path"
	"strings"
	"sync"
	"unicode/utf16"
	"unicode/utf8"
)

// Files and attachments reach people with the name and type their sender
// gave them, and senders get both wrong: a daily report arrives as
// "Department Performance_20261204" declared application/pdf, or declared
// application/octet-stream. Without an extension the download cannot be
// opened. fileIdentity is the one place that decides the name and type a
// file is shown, served, stored and sent on with: mail attachments in
// Email/get answers, mail downloads, saving to Files, uploads, Files
// downloads, and attaching or forwarding.

// typeExt is the extension a file of each type is saved with.
var typeExt = map[string]string{
	"application/pdf":               ".pdf",
	"image/png":                     ".png",
	"image/jpeg":                    ".jpg",
	"image/gif":                     ".gif",
	"image/webp":                    ".webp",
	"image/avif":                    ".avif",
	"image/heic":                    ".heic",
	"image/bmp":                     ".bmp",
	"image/tiff":                    ".tif",
	"image/svg+xml":                 ".svg",
	"text/plain":                    ".txt",
	"text/csv":                      ".csv",
	"text/tab-separated-values":     ".tsv",
	"text/html":                     ".html",
	"text/calendar":                 ".ics",
	"text/vcard":                    ".vcf",
	"text/markdown":                 ".md",
	"application/json":              ".json",
	"application/xml":               ".xml",
	"text/xml":                      ".xml",
	"application/rtf":               ".rtf",
	"message/rfc822":                ".eml",
	"application/zip":               ".zip",
	"application/gzip":              ".gz",
	"application/x-7z-compressed":   ".7z",
	"application/vnd.rar":           ".rar",
	"audio/mpeg":                    ".mp3",
	"audio/mp4":                     ".m4a",
	"audio/wav":                     ".wav",
	"audio/ogg":                     ".ogg",
	"video/mp4":                     ".mp4",
	"video/quicktime":               ".mov",
	"video/webm":                    ".webm",
	"application/msword":            ".doc",
	"application/vnd.ms-excel":      ".xls",
	"application/vnd.ms-powerpoint": ".ppt",
	"application/vnd.ms-outlook":    ".msg",
	"application/vnd.openxmlformats-officedocument.wordprocessingml.document":   ".docx",
	"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet":         ".xlsx",
	"application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
	"application/vnd.oasis.opendocument.text":                                   ".odt",
	"application/vnd.oasis.opendocument.spreadsheet":                            ".ods",
	"application/vnd.oasis.opendocument.presentation":                           ".odp",
}

// extType is what a recognised extension says a file is. An extension
// counts as recognised only if it is here: "Report v1.2" has none.
var extType = func() map[string]string {
	m := map[string]string{
		".jpeg": "image/jpeg", ".jpe": "image/jpeg", ".tiff": "image/tiff", ".htm": "text/html",
		".text": "text/plain", ".log": "text/plain", ".markdown": "text/markdown",
		".ical": "text/calendar", ".vcard": "text/vcard", ".tgz": "application/gzip", ".tar": "application/x-tar",
		".bz2": "application/x-bzip2", ".xz": "application/x-xz", ".flac": "audio/flac", ".aac": "audio/aac",
		".oga": "audio/ogg", ".ogv": "video/ogg", ".m4v": "video/mp4", ".avi": "video/x-msvideo", ".mkv": "video/x-matroska",
		".heif": "image/heif", ".ico": "image/vnd.microsoft.icon", ".psd": "image/vnd.adobe.photoshop",
		".ps": "application/postscript", ".eps": "application/postscript", ".ai": "application/postscript",
		".epub": "application/epub+zip", ".odg": "application/vnd.oasis.opendocument.graphics",
		".docm": "application/vnd.ms-word.document.macroEnabled.12", ".xlsm": "application/vnd.ms-excel.sheet.macroEnabled.12",
		".xlsb": "application/vnd.ms-excel.sheet.binary.macroEnabled.12", ".pptm": "application/vnd.ms-powerpoint.presentation.macroEnabled.12",
		".dotx": "application/vnd.openxmlformats-officedocument.wordprocessingml.template", ".dot": "application/msword",
		".xlt": "application/vnd.ms-excel", ".pps": "application/vnd.ms-powerpoint", ".ppsx": "application/vnd.openxmlformats-officedocument.presentationml.slideshow",
		".pages": "application/vnd.apple.pages", ".numbers": "application/vnd.apple.numbers", ".key": "application/vnd.apple.keynote",
		".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".yaml": "application/yaml", ".yml": "application/yaml",
		".sql": "application/sql", ".exe": "application/vnd.microsoft.portable-executable", ".msi": "application/x-msi",
		".dmg": "application/x-apple-diskimage", ".apk": "application/vnd.android.package-archive", ".iso": "application/x-iso9660-image",
		".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".otf": "font/otf", ".p7s": "application/pkcs7-signature",
		".p7m": "application/pkcs7-mime", ".asc": "application/pgp-signature", ".gpg": "application/pgp-encrypted",
		".xps": "application/vnd.ms-xpsdocument", ".dwg": "image/vnd.dwg", ".dxf": "image/vnd.dxf", ".kml": "application/vnd.google-earth.kml+xml",
		".gpx": "application/gpx+xml", ".mpp": "application/vnd.ms-project", ".vsdx": "application/vnd.ms-visio.drawing",
		".one": "application/onenote", ".odf": "application/vnd.oasis.opendocument.formula", ".mov": "video/quicktime",
	}
	for t, e := range typeExt {
		if _, taken := m[e]; !taken {
			m[e] = t
		}
	}
	m[".xml"] = "application/xml"
	return m
}()

// typeAlias folds the names senders use for one type into one.
var typeAlias = map[string]string{
	"application/x-pdf": "application/pdf", "application/acrobat": "application/pdf", "applications/vnd.pdf": "application/pdf",
	"text/pdf": "application/pdf", "text/x-pdf": "application/pdf", "application/vnd.pdf": "application/pdf",
	"image/jpg": "image/jpeg", "image/pjpeg": "image/jpeg", "image/x-png": "image/png",
	"application/x-zip-compressed": "application/zip", "application/x-zip": "application/zip",
	"application/x-gzip": "application/gzip", "text/x-vcard": "text/vcard", "text/directory": "text/vcard",
	"audio/x-wav": "audio/wav", "audio/wave": "audio/wav", "audio/x-m4a": "audio/mp4", "audio/mp3": "audio/mpeg",
	"application/x-msexcel": "application/vnd.ms-excel", "application/x-excel": "application/vnd.ms-excel",
	"application/x-msword": "application/msword", "application/x-rtf": "application/rtf", "text/rtf": "application/rtf",
}

// genericType reports a type that says nothing about the content.
func genericType(t string) bool {
	switch t {
	case "", "application/octet-stream", "binary/octet-stream", "application/binary", "application/unknown",
		"application/x-unknown", "application/download", "application/x-download", "application/force-download",
		"application/x-octet-stream", "unknown/unknown":
		return true
	}
	return false
}

// normType lower-cases a declared type, drops its parameters and folds
// aliases. Only a well-formed type/subtype is a type: what it answers ends up
// in a Content-Type header, and a browser reads a list such as
// "a/b, text/javascript" as its last item. Anything else is no type ("").
func normType(declared string) string {
	t, _, err := mime.ParseMediaType(declared)
	if err != nil {
		t, _, _ = strings.Cut(declared, ";")
	}
	t = strings.ToLower(strings.TrimSpace(t))
	major, minor, found := strings.Cut(t, "/")
	if !found || !isToken(major) || !isToken(minor) {
		return ""
	}
	if a, found := typeAlias[t]; found {
		return a
	}
	return t
}

// isToken reports an HTTP token (RFC 9110): the only characters a type or
// subtype may hold.
func isToken(s string) bool {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || strings.IndexByte("!#$%&'*+-.^_`|~", c) >= 0) {
			return false
		}
	}
	return s != ""
}

// fileIdentity returns the name and type a file goes by. A name keeps a
// recognised extension; one without gets the extension of its type. A
// generic declared type is replaced by what the extension says, else by
// what the content's first bytes say (sniff, called only then; nil when the
// content is out of reach).
func fileIdentity(name, declared string, sniff func() string) (string, string) {
	t := normType(declared)
	ext := strings.ToLower(path.Ext(name))
	if strings.ContainsAny(ext, " ") {
		ext = ""
	}
	known := extType[ext]
	if known == "" && ext != "" {
		// Extensions this table lacks but the system knows (.dwg, .jfif, ...).
		known, _, _ = mime.ParseMediaType(mime.TypeByExtension(ext))
	}
	if genericType(t) {
		switch {
		case known != "":
			t = known
		case sniff != nil:
			t = sniff()
		}
		if genericType(t) {
			t = "application/octet-stream"
		}
	}
	if known == "" {
		if e := typeExt[t]; e != "" {
			if strings.TrimSpace(name) == "" {
				name = "attachment"
			}
			name += e
		}
	}
	return name, t
}

// scriptTypes is every JavaScript MIME type (WHATWG MIME Sniffing, "JavaScript
// MIME type"): what a browser runs when a page of ours names the response as
// a script or a worker. nosniff does not stop these, nor does a sandbox
// policy or an attachment disposition on the response.
var scriptTypes = map[string]bool{
	"application/ecmascript": true, "application/javascript": true, "application/x-ecmascript": true,
	"application/x-javascript": true, "text/ecmascript": true, "text/javascript": true,
	"text/javascript1.0": true, "text/javascript1.1": true, "text/javascript1.2": true, "text/javascript1.3": true,
	"text/javascript1.4": true, "text/javascript1.5": true, "text/jscript": true, "text/livescript": true,
	"text/x-ecmascript": true, "text/x-javascript": true,
}

// activeTypes are the other types a browser would take as a page, a
// stylesheet, an SVG document or code of ours.
var activeTypes = map[string]bool{
	"text/html": true, "application/xhtml+xml": true, "image/svg+xml": true, "text/xml": true, "application/xml": true,
	"text/css": true, "text/xsl": true, "application/vnd.wap.xhtml+xml": true, "application/wasm": true,
}

// inertText are the text types a download keeps: a browser gives none of
// them a meaning as part of a page. Every other text type goes out as opaque
// bytes, since which of them a browser acts on is the browsers' list to grow.
var inertText = map[string]bool{
	"text/plain": true, "text/csv": true, "text/tab-separated-values": true, "text/calendar": true,
	"text/vcard": true, "text/markdown": true,
}

// downloadType is the Content-Type a download is sent with: the file's own
// type, so the person's computer knows what it got, except types a browser
// could run, which are downloaded as opaque bytes.
func downloadType(declared string) string {
	t := normType(declared)
	switch {
	case t == "", scriptTypes[t], activeTypes[t]:
	case strings.HasPrefix(t, "text/") && !inertText[t]:
	case strings.HasPrefix(t, "multipart/"):
	case strings.HasSuffix(t, "+xml") && !strings.HasPrefix(t, "application/vnd."):
	default:
		return t
	}
	return "application/octet-stream"
}

// --- reading the content -----------------------------------------------------

const sniffHead = 64 << 10 // what is read to tell a type
const sniffDeep = 16 << 20 // how far a legacy Office file is followed to its directory

// peeker reads the start of a stream to tell its type, and gives back the
// whole stream afterwards with nothing lost.
type peeker struct {
	r   io.Reader
	buf []byte
	eof bool
}

func newPeeker(r io.Reader) *peeker { return &peeker{r: r} }

// at returns up to n bytes at off, reading forward as needed.
func (p *peeker) at(off, n int) []byte {
	if off < 0 || n <= 0 || off+n > sniffDeep {
		return nil
	}
	for len(p.buf) < off+n && !p.eof {
		grow := max(off+n-len(p.buf), 32<<10)
		chunk := make([]byte, grow)
		got, err := io.ReadFull(p.r, chunk)
		p.buf = append(p.buf, chunk[:got]...)
		if err != nil {
			p.eof = true
		}
	}
	if off >= len(p.buf) {
		return nil
	}
	return p.buf[off:min(off+n, len(p.buf))]
}

// Reader is the whole stream, from its first byte.
func (p *peeker) Reader() io.Reader {
	if p.eof {
		return bytes.NewReader(p.buf)
	}
	return io.MultiReader(bytes.NewReader(p.buf), p.r)
}

func (p *peeker) sniff() string { return sniffType(p.at) }

// sniffType tells a file's type from its bytes, for the kinds people mail
// each other. read(off, n) returns up to n bytes at off. "" when unsure.
func sniffType(read func(off, n int) []byte) string {
	head := read(0, sniffHead)
	switch {
	case len(head) == 0:
		return ""
	case bytes.Contains(head[:min(len(head), 1024)], []byte("%PDF-")):
		return "application/pdf"
	case bytes.HasPrefix(head, []byte("\x89PNG\r\n\x1a\n")):
		return "image/png"
	case bytes.HasPrefix(head, []byte{0xFF, 0xD8, 0xFF}):
		return "image/jpeg"
	case bytes.HasPrefix(head, []byte("GIF87a")), bytes.HasPrefix(head, []byte("GIF89a")):
		return "image/gif"
	case len(head) >= 12 && string(head[:4]) == "RIFF" && string(head[8:12]) == "WEBP":
		return "image/webp"
	case bytes.HasPrefix(head, []byte("PK\x03\x04")):
		return zipType(head)
	case bytes.HasPrefix(head, []byte{0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1}):
		return oleType(read)
	}
	return textType(head, len(head) < sniffHead)
}

// textType tells text from binary content: UTF-8 with no control
// characters but line breaks, tabs and form feeds. Lines that all hold the
// same number of commas or semicolons (two lines at least) are a CSV
// export, tabs a TSV one. whole says head is the entire file; otherwise its
// last line may be cut and is left out. "" when it is not text.
func textType(head []byte, whole bool) string {
	for cut := 0; cut < utf8.UTFMax-1 && !whole && !utf8.Valid(head); cut++ {
		head = head[:len(head)-1] // a character cut at the end of what was read
	}
	if !utf8.Valid(head) {
		return ""
	}
	for _, c := range head {
		if c < 0x20 && c != '\t' && c != '\n' && c != '\r' && c != '\f' || c == 0x7F {
			return ""
		}
	}
	lines := strings.Split(strings.TrimRight(string(head), "\r\n"), "\n")
	if !whole && len(lines) > 1 {
		lines = lines[:len(lines)-1]
	}
	if len(lines) > 50 {
		lines = lines[:50]
	}
	for _, sep := range []struct {
		c   byte
		typ string
	}{{',', "text/csv"}, {';', "text/csv"}, {'\t', "text/tab-separated-values"}} {
		if len(lines) >= 2 && sameFields(lines, sep.c) {
			return sep.typ
		}
	}
	return "text/plain"
}

// sameFields reports whether every line has the same, non-zero number of
// separators outside double quotes.
func sameFields(lines []string, sep byte) bool {
	want := -1
	for _, l := range lines {
		n, quoted := 0, false
		for i := 0; i < len(l); i++ {
			switch {
			case l[i] == '"':
				quoted = !quoted
			case l[i] == sep && !quoted:
				n++
			}
		}
		if n == 0 || want >= 0 && n != want {
			return false
		}
		want = n
	}
	return true
}

// zipType tells the Office and OpenDocument formats from a plain archive by
// the names of the entries at its start.
func zipType(head []byte) string {
	sig := []byte("PK\x03\x04")
	for i := 0; ; {
		j := bytes.Index(head[i:], sig)
		if j < 0 || i+j+30 > len(head) {
			break
		}
		h := head[i+j:]
		method := binary.LittleEndian.Uint16(h[8:])
		size := int(binary.LittleEndian.Uint32(h[18:]))
		nameLen := int(binary.LittleEndian.Uint16(h[26:]))
		extraLen := int(binary.LittleEndian.Uint16(h[28:]))
		i += j + 4
		if 30+nameLen > len(h) {
			break
		}
		name := string(h[30 : 30+nameLen])
		switch {
		case strings.HasPrefix(name, "word/"):
			return "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
		case strings.HasPrefix(name, "xl/"):
			return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
		case strings.HasPrefix(name, "ppt/"):
			return "application/vnd.openxmlformats-officedocument.presentationml.presentation"
		case name == "mimetype" && method == 0:
			start := min(30+nameLen+extraLen, len(h))
			body := h[start:]
			if size == 0 { // sizes deferred to a data descriptor
				if k := bytes.Index(body, []byte("PK")); k >= 0 {
					body = body[:k]
				}
			} else if size <= len(body) {
				body = body[:size]
			}
			if t := string(body); typeExt[t] != "" && strings.HasPrefix(t, "application/vnd.oasis.opendocument.") {
				return t
			}
		}
	}
	return "application/zip"
}

// oleStreams are the streams that mark each legacy Office format.
var oleStreams = []struct{ name, typ string }{
	{"WordDocument", "application/msword"},
	{"Workbook", "application/vnd.ms-excel"},
	{"Book", "application/vnd.ms-excel"},
	{"PowerPoint Document", "application/vnd.ms-powerpoint"},
	{"__properties_version1.0", "application/vnd.ms-outlook"},
}

// oleType reads a compound file's root directory sector for the stream
// names that tell Word, Excel, PowerPoint and Outlook files apart.
func oleType(read func(off, n int) []byte) string {
	h := read(0, 512)
	if len(h) < 512 {
		return ""
	}
	shift := binary.LittleEndian.Uint16(h[0x1E:])
	if shift != 9 && shift != 12 {
		return ""
	}
	size := 1 << shift
	first := int64(binary.LittleEndian.Uint32(h[0x30:]))
	off := (first + 1) * int64(size)
	if first >= 0xFFFFFFFA || off+int64(size) > sniffDeep {
		return ""
	}
	dir := read(int(off), size)
	for e := 0; e+128 <= len(dir); e += 128 {
		n := int(binary.LittleEndian.Uint16(dir[e+64:]))
		if n < 2 || n > 64 {
			continue
		}
		u := make([]uint16, n/2-1)
		for k := range u {
			u[k] = binary.LittleEndian.Uint16(dir[e+2*k:])
		}
		name := string(utf16.Decode(u))
		for _, s := range oleStreams {
			if name == s.name {
				return s.typ
			}
		}
	}
	return ""
}

// --- mail attachments ----------------------------------------------------------

// sniffed remembers what a mail blob turned out to be; blobs never change.
var sniffed = struct {
	sync.Mutex
	m map[string]string
}{m: map[string]string{}}

func rememberSniff(key, t string) {
	sniffed.Lock()
	defer sniffed.Unlock()
	if len(sniffed.m) > 20000 {
		clear(sniffed.m)
	}
	sniffed.m[key] = t
}

func recallSniff(key string) (string, bool) {
	sniffed.Lock()
	defer sniffed.Unlock()
	t, found := sniffed.m[key]
	return t, found
}

// fixEmailList puts every attachment in an Email/get answer under the name
// and type fileIdentity gives it. sniff(blobId) reads a blob's type; it is
// asked only for parts with neither a useful type nor an extension. Parts are
// edited as raw JSON so nothing else in the answer changes.
func fixEmailList(args json.RawMessage, sniff func(blobID string) string) (json.RawMessage, bool) {
	if !bytes.Contains(args, []byte(`"attachments"`)) {
		return args, false
	}
	var g map[string]json.RawMessage
	if json.Unmarshal(args, &g) != nil {
		return args, false
	}
	var list []map[string]json.RawMessage
	if json.Unmarshal(g["list"], &list) != nil {
		return args, false
	}
	changed := false
	for _, e := range list {
		var parts []map[string]json.RawMessage
		if json.Unmarshal(e["attachments"], &parts) != nil || len(parts) == 0 {
			continue
		}
		touched := false
		for _, p := range parts {
			var name, typ, blob string
			json.Unmarshal(p["name"], &name)
			json.Unmarshal(p["type"], &typ)
			json.Unmarshal(p["blobId"], &blob)
			var sn func() string
			if sniff != nil && blob != "" {
				sn = func() string { return sniff(blob) }
			}
			n, t := fileIdentity(name, typ, sn)
			if n != name {
				p["name"], _ = plainJSON(n)
				touched = true
			}
			if t != normType(typ) || typ == "" {
				p["type"], _ = plainJSON(t)
				touched = true
			}
		}
		if touched {
			e["attachments"], _ = plainJSON(parts)
			changed = true
		}
	}
	if !changed {
		return args, false
	}
	g["list"], _ = plainJSON(list)
	out, err := plainJSON(g)
	if err != nil {
		return args, false
	}
	return out, true
}

// plainJSON encodes without escaping <, > and &, so the message bodies passed
// through come out as the engine wrote them.
func plainJSON(v any) (json.RawMessage, error) {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(b.Bytes(), []byte("\n")), nil
}

// fixEmailResponses applies fixEmailList to every Email/get in a JMAP
// response body.
func fixEmailResponses(raw []byte, sniff func(blobID string) string) []byte {
	if !bytes.Contains(raw, []byte(`"attachments"`)) {
		return raw
	}
	var top map[string]json.RawMessage
	if json.Unmarshal(raw, &top) != nil {
		return raw
	}
	var responses [][]json.RawMessage
	if json.Unmarshal(top["methodResponses"], &responses) != nil {
		return raw
	}
	changed := false
	for _, r := range responses {
		var name string
		if len(r) < 2 || json.Unmarshal(r[0], &name) != nil || name != "Email/get" {
			continue
		}
		if fixed, did := fixEmailList(r[1], sniff); did {
			r[1] = fixed
			changed = true
		}
	}
	if !changed {
		return raw
	}
	top["methodResponses"], _ = plainJSON(responses)
	out, err := plainJSON(top)
	if err != nil {
		return raw
	}
	return out
}
