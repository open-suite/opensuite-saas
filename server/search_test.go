package main

import (
	"database/sql"
	"fmt"
	"math/rand"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

type searchReply struct {
	Docs []DocHit `json:"docs"`
}

func find(c *client, q string) []DocHit {
	c.t.Helper()
	var out searchReply
	if code := c.do("GET", "/api/search?q="+url.QueryEscape(q), nil, &out); code != 200 {
		c.t.Fatalf("search %q: %d", q, code)
	}
	return out.Docs
}

func titles(hits []DocHit) string {
	var t []string
	for _, h := range hits {
		t = append(t, h.Title)
	}
	return strings.Join(t, ",")
}

// writeText plays an editor: it joins the document and offers its plain text.
func writeText(t *testing.T, s *Server, c *client, id, text string) {
	t.Helper()
	conn := dial(t, c, "/api/docs/"+id+"/sync")
	next(t, conn, msgSynced)
	send(t, conn, append([]byte{msgText}, text...))
	// The text is filed by the connection's reader; an update sent after it
	// is acknowledged only once the text before it has been filed.
	send(t, conn, append([]byte{msgUpdate}, []byte("op-"+id[:5]+"x")...))
	next(t, conn, msgAck)
	conn.CloseNow()
	s.indexed(id)
}

// putText files text for a document as its editor's connection would, and
// waits for the index to have it.
func putText(s *Server, id, text string) {
	rm := s.hub.room(id)
	s.indexText(rm, []byte(text))
	s.hub.release(rm)
	s.indexed(id)
}

// stored reads a document's rows, the head row first.
func stored(t *testing.T, s *Server, id string) []string {
	t.Helper()
	rows, err := s.r.Query(`SELECT body FROM doc_text WHERE doc_id = ? ORDER BY head DESC, id`, id)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var body string
		rows.Scan(&body)
		out = append(out, body)
	}
	return out
}

// holds reports whether a document's rows are exactly the parts of text: the
// head row its first part, the other rows the other parts (they have no order).
func holds(t *testing.T, s *Server, id, text string) bool {
	t.Helper()
	have, want := stored(t, s, id), textParts(text)
	if len(want) == 0 {
		want = []string{""}
	}
	if len(have) != len(want) || have[0] != want[0] {
		return false
	}
	sort.Strings(have[1:])
	sort.Strings(want[1:])
	return strings.Join(have, "\x00") == strings.Join(want, "\x00")
}

// Text that looks like a spreadsheet's: a sheet name, then one line per row.
func someWords(r *rand.Rand, n int) []string {
	out := make([]string, n)
	for i := range out {
		b := make([]byte, 3+r.Intn(8))
		for j := range b {
			b[j] = byte('a' + r.Intn(26))
		}
		out[i] = string(b)
	}
	return out
}

func sheetLine(r *rand.Rand, vocab []string, row int) string {
	return fmt.Sprintf("INV-%05d %s %s %s %d %d.%02d %s", row, vocab[r.Intn(len(vocab))], vocab[r.Intn(len(vocab))], vocab[r.Intn(len(vocab))], r.Intn(900), r.Intn(5000), r.Intn(100), vocab[r.Intn(len(vocab))])
}

func sheetLines(r *rand.Rand, vocab []string, chars int) []string {
	lines := []string{"Sheet1"}
	for n := 6; n < chars; {
		l := sheetLine(r, vocab, len(lines))
		lines = append(lines, l)
		n += len(l) + 1
	}
	return lines
}

func TestFtsQuery(t *testing.T) {
	for in, want := range map[string]string{
		"":                  "",
		"  budget ":         `"budget"*`,
		"Q3 budget":         `"Q3"* "budget"*`,
		`"x" OR y* (z) -a`:  `"x"* "OR"* "y"* "z"* "a"*`,
		"café-crème":        `"café"* "crème"*`,
		"a b c d e f g h i": `"a"* "b"* "c"* "d"* "e"* "f"* "g"* "h"*`,
	} {
		if got := strings.Join(ftsQuery(in), " "); got != want {
			t.Errorf("ftsQuery(%q) = %s, want %s", in, got, want)
		}
	}
}

// Parts are the text, each within the limits, and a change in one place
// leaves the parts around it as they were.
func TestTextParts(t *testing.T) {
	r := rand.New(rand.NewSource(3))
	vocab := someWords(r, 5000)
	check := func(name, text string) []string {
		t.Helper()
		parts := textParts(text)
		if strings.Join(parts, "") != text {
			t.Fatalf("%s: the parts do not add up to the text", name)
		}
		for i, p := range parts {
			if len(p) == 0 || len(p) > partMax || !utf8.ValidString(p) {
				t.Errorf("%s: part %d has %d bytes (valid: %v)", name, i, len(p), utf8.ValidString(p))
			}
		}
		return parts
	}
	if got := check("empty", ""); len(got) != 0 {
		t.Errorf("no text should be no parts, got %d", len(got))
	}
	if got := check("short", "one line\nand another"); len(got) != 1 {
		t.Errorf("a short text should be one part, got %d", len(got))
	}
	if got := check("under the minimum", strings.Repeat("a row of cells\n", partMin/15-1)); len(got) != 1 {
		t.Errorf("text under partMin should be one part, got %d", len(got))
	}

	// A spreadsheet's rows and a document's paragraphs both come out in parts
	// of about partMin + partCut.
	lines := sheetLines(r, vocab, 400_000)
	sheet := check("sheet", strings.Join(lines, "\n"))
	var paras []string
	for n := 0; n < 400_000; n += len(paras[len(paras)-1]) {
		var p []string
		for i := 40 + r.Intn(200); i > 0; i-- {
			p = append(p, vocab[r.Intn(len(vocab))])
		}
		paras = append(paras, strings.Join(p, " ")+".\n")
	}
	prose := check("prose", strings.Join(paras, ""))
	for name, parts := range map[string][]string{"sheet": sheet, "prose": prose} {
		if avg := 400_000 / len(parts); avg < partMin || avg > partMin+2*partCut {
			t.Errorf("%s: %d parts, %d bytes on average", name, len(parts), avg)
		}
		for i, p := range parts[:len(parts)-1] {
			if len(p) < partMin || !strings.HasSuffix(p, "\n") {
				t.Errorf("%s: part %d has %d bytes, ends at a line end: %v", name, i, len(p), strings.HasSuffix(p, "\n"))
			}
		}
	}

	// One cell changed, one row added, one row removed: every part but the
	// one it happened in (and at most its neighbour) is the same text.
	same := func(a, b []string) int {
		had := map[string]int{}
		for _, p := range a {
			had[p]++
		}
		n := 0
		for _, p := range b {
			if had[p] > 0 {
				had[p]--
				n++
			}
		}
		return n
	}
	for _, at := range []int{1, len(lines) / 3, len(lines) / 2, len(lines) - 1} {
		edited := append([]string{}, lines...)
		edited[at] = sheetLine(r, vocab, at)
		added := append(append(append([]string{}, lines[:at]...), sheetLine(r, vocab, 99999)), lines[at:]...)
		removed := append(append([]string{}, lines[:at]...), lines[at+1:]...)
		for name, l := range map[string][]string{"edited": edited, "added": added, "removed": removed} {
			now := check(name, strings.Join(l, "\n"))
			if kept := same(sheet, now); kept < len(sheet)-2 || len(now) > len(sheet)+1 {
				t.Errorf("row %d %s: %d of %d parts kept, %d parts now", at, name, kept, len(sheet), len(now))
			}
		}
	}

	// A line longer than a part is cut after a space; with no space to cut
	// at, between two characters, never inside one.
	long := check("one long line", strings.Repeat("word ", 20000))
	for _, p := range long[:len(long)-1] {
		if !strings.HasSuffix(p, " ") {
			t.Fatalf("a long line was cut inside a word: …%q", p[len(p)-12:])
		}
	}
	check("no spaces", strings.Repeat("é", 50000))
	check("long line after short ones", "a\nb\n"+strings.Repeat("x", 3*partMax)+"\nc\n")
}

func TestPartOps(t *testing.T) {
	have := []textRow{{1, true, "A"}, {2, false, "B"}, {3, false, "C"}, {4, false, "B"}}
	show := func(ops []textOp) string {
		var out []string
		for _, op := range ops {
			switch {
			case op.del:
				out = append(out, fmt.Sprintf("-%d/%d", op.id, op.cost))
			case op.id != 0:
				out = append(out, fmt.Sprintf("%d=%s/%d", op.id, op.body, op.cost))
			default:
				out = append(out, fmt.Sprintf("+%s/%d", op.body, op.cost))
			}
		}
		return strings.Join(out, " ")
	}
	for _, c := range []struct {
		name  string
		parts []string
		want  string
	}{
		{"unchanged", []string{"A", "B", "C", "B"}, ""},
		{"the rest in another order", []string{"A", "C", "B", "B"}, ""},
		{"head rewritten", []string{"AA", "B", "C", "B"}, "1=AA/3"},
		{"one of two equal parts gone", []string{"A", "B", "C"}, "-4/1"},
		{"a part replaced", []string{"A", "B", "DD", "B"}, "+DD/2 -3/1"},
		{"a part moved to the front", []string{"C", "A", "B", "B"}, "1=C/2 +A/1 -3/1"},
		{"emptied", nil, "1=/1 -2/1 -3/1 -4/1"},
	} {
		if got := show(partOps(have, c.parts)); got != c.want {
			t.Errorf("%s: %s, want %s", c.name, got, c.want)
		}
	}
	if got := show(partOps([]textRow{{1, true, ""}}, []string{"A", "B"})); got != "1=A/1 +B/1" {
		t.Errorf("first text: %s", got)
	}
}

// Search must respect exactly the rule that decides who may open a document:
// never another organisation's, never someone else's private one, never a
// trashed one, and a person with read-only access cannot feed the index.
func TestSearchPermissions(t *testing.T) {
	s, ts := newTestServer(t, nil)
	alice, bob := newClient(t, ts), newClient(t, ts)
	alice.signup("Alpha", "alice")
	bob.signup("Beta", "bob")

	var carolAcct, daveAcct struct{ ID, Password string }
	alice.do("POST", "/api/admin/users", map[string]string{"name": "Carol", "username": "carol"}, &carolAcct)
	alice.do("POST", "/api/admin/users", map[string]string{"name": "Dave", "username": "dave"}, &daveAcct)
	carol, dave := newClient(t, ts), newClient(t, ts)
	carol.do("POST", "/api/login", map[string]string{"email": "carol", "password": carolAcct.Password}, nil)
	dave.do("POST", "/api/login", map[string]string{"email": "dave", "password": daveAcct.Password}, nil)

	mk := func(c *client, kind, title, text string) Doc {
		var d Doc
		if code := c.do("POST", "/api/docs", map[string]string{"kind": kind, "title": title}, &d); code != 200 {
			t.Fatalf("create %s: %d", title, code)
		}
		if text != "" {
			writeText(t, s, c, d.ID, text)
		}
		return d
	}
	private := mk(alice, "doc", "Private notes", "The zeppelin budget is confidential.")
	shared := mk(alice, "doc", "Company handbook", "Everyone may read about the zeppelin policy.")
	named := mk(alice, "sheet", "Hangar costs", "zeppelin hangar rent 4200")
	viewOnly := mk(alice, "doc", "Board minutes", "zeppelin vote passed")
	mk(bob, "doc", "Beta roadmap", "Our own zeppelin plans.")

	alice.do("PATCH", "/api/docs/"+shared.ID, map[string]string{"access": "org"}, nil)
	alice.do("PATCH", "/api/docs/"+named.ID, map[string]any{"shares": []Share{{User: carolAcct.ID, Role: "edit"}}}, nil)
	alice.do("PATCH", "/api/docs/"+viewOnly.ID, map[string]any{"shares": []Share{{User: carolAcct.ID, Role: "view"}}}, nil)

	want := func(who string, c *client, q string, n int) []DocHit {
		t.Helper()
		hits := find(c, q)
		if len(hits) != n {
			t.Errorf("%s searching %q found %d (%s), want %d", who, q, len(hits), titles(hits), n)
		}
		return hits
	}
	want("owner", alice, "zeppelin", 4)
	want("another organisation", bob, "zeppelin", 1)
	if h := find(bob, "zeppelin"); len(h) == 1 && h[0].Title != "Beta roadmap" {
		t.Errorf("another organisation found %q", h[0].Title)
	}
	want("named colleague", carol, "zeppelin", 3)        // handbook, hangar costs, board minutes
	want("colleague with no share", dave, "zeppelin", 1) // handbook only
	want("another organisation, by title", bob, "handbook", 0)
	want("colleague, private title", dave, "private notes", 0)

	// Prefixes, several words, titles, accents and case.
	want("prefix", alice, "zepp", 4)
	want("two words", alice, "zeppelin hangar", 1)
	want("title", alice, "handb", 1)
	want("title and text", alice, "hangar 4200", 1)
	want("no match", alice, "zeppelin submarine", 0)
	want("syntax characters", alice, `"zeppelin" OR (`, 0) // "OR" is just a word here
	want("empty", alice, "   ", 0)
	accents := mk(alice, "doc", "Menu", "Crème brûlée for the café")
	want("accents folded", alice, "creme brulee", 1)
	alice.do("DELETE", "/api/docs/"+accents.ID, nil, nil)
	want("deleted", alice, "creme", 0)

	// The snippet marks the matched word.
	hits := find(carol, "hangar rent")
	if len(hits) != 1 || !strings.Contains(hits[0].Snippet, "\x02hangar\x03 \x02rent\x03") || hits[0].Kind != "sheet" {
		t.Errorf("snippet = %+v", hits)
	}

	// A reader cannot change what the index says about a document.
	conn := dial(t, carol, "/api/docs/"+viewOnly.ID+"/sync")
	next(t, conn, msgSynced)
	send(t, conn, append([]byte{msgText}, "poisoned by a reader"...))
	time.Sleep(150 * time.Millisecond)
	conn.CloseNow()
	s.indexed(viewOnly.ID)
	want("reader's text ignored", alice, "poisoned", 0)
	want("original text kept", alice, "zeppelin vote", 1)

	// Renaming re-indexes the title; trashing hides the document.
	alice.do("PATCH", "/api/docs/"+shared.ID, map[string]string{"title": "Staff manual"}, nil)
	want("old title", dave, "handbook", 0)
	want("new title", dave, "manual", 1)
	alice.do("PATCH", "/api/docs/"+shared.ID, map[string]bool{"trashed": true}, nil)
	want("trashed", dave, "zeppelin", 0)
	want("trashed, owner", alice, "manual", 0)

	// Unsharing takes effect at once.
	alice.do("PATCH", "/api/docs/"+named.ID, map[string]any{"shares": []Share{}}, nil)
	want("after unsharing", carol, "hangar", 0)
	_ = private
}

// A document from before search existed (or whose editor closed before the
// text was sent) is flagged in the hello message so the next editor sends it.
func TestSearchBackfillFlag(t *testing.T) {
	s, ts := newTestServer(t, nil)
	a := newClient(t, ts)
	a.signup("Alpha", "alice")
	var d Doc
	a.do("POST", "/api/docs", map[string]string{"kind": "doc", "title": "Notes"}, &d)
	path := "/api/docs/" + d.ID + "/sync"

	fresh := func() byte {
		t.Helper()
		conn := dial(t, a, path)
		defer conn.CloseNow()
		hello := next(t, conn, msgHello)
		_, used := readVarint(hello)
		return hello[used+1] // after the peer and "may write"; the role and the epoch follow
	}
	if fresh() != 1 {
		t.Error("an empty document should not be asked for its text")
	}
	conn := dial(t, a, path)
	next(t, conn, msgSynced)
	send(t, conn, append([]byte{msgUpdate}, []byte("opid-001data")...))
	next(t, conn, msgAck)
	if fresh() != 0 {
		t.Error("an edit without text should leave the index stale")
	}
	send(t, conn, append([]byte{msgText}, "hello world"...))
	send(t, conn, append([]byte{msgUpdate}, []byte("opid-002data")...))
	next(t, conn, msgAck)
	if fresh() != 0 {
		t.Error("an edit after the text should leave the index stale again")
	}
	s.indexed(d.ID)
	if fresh() != 0 {
		t.Error("the index should still be stale once the earlier text is written")
	}
	send(t, conn, append([]byte{msgText}, "hello wider world"...))
	send(t, conn, append([]byte{msgSnapshot, 2}, []byte("STATE")...)) // handled after the text
	time.Sleep(150 * time.Millisecond)
	if fresh() != 1 {
		t.Error("text sent after the last edit should make the index fresh")
	}
	s.indexed(d.ID)
	if fresh() != 1 {
		t.Error("the index should still be fresh once that text is written")
	}
	if got := find(a, "wider"); len(got) != 1 {
		t.Errorf("replaced text not searchable: %+v", got)
	}

	// Documents that predate the index are picked up when the server starts.
	s.w.Exec(`DELETE FROM doc_text`)
	if got := find(a, "notes"); len(got) != 0 {
		t.Fatalf("index not emptied: %+v", got)
	}
	if _, err := s.w.Exec(searchSchema); err != nil {
		t.Fatal(err)
	}
	if got := find(a, "notes"); len(got) != 1 {
		t.Errorf("title not backfilled: %+v", got)
	}
	if fresh() != 0 {
		t.Error("a backfilled document should be asked for its text")
	}
}

// A long text is stored in rows of bounded size; a change rewrites the rows
// it touched and no others; words are found wherever in the text they are,
// together or apart.
func TestSearchInParts(t *testing.T) {
	s, ts := newTestServer(t, nil)
	a := newClient(t, ts)
	a.signup("Alpha", "alice")
	var d, small Doc
	a.do("POST", "/api/docs", map[string]string{"kind": "sheet", "title": "Stock ledger"}, &d)
	a.do("POST", "/api/docs", map[string]string{"kind": "doc", "title": "A note"}, &small)

	r := rand.New(rand.NewSource(5))
	vocab := someWords(r, 5000)
	lines := sheetLines(r, vocab, 400_000)
	lines[10] += " quokkafirst"
	lines[len(lines)/2] += " wombatmiddle"
	lines[len(lines)-5] += " narwhallast"
	text := strings.Join(lines, "\n")
	putText(s, d.ID, text)
	putText(s, small.ID, "quokkafirst and narwhallast in one short note")

	if n := len(stored(t, s, d.ID)); !holds(t, s, d.ID, text) || n < 10 {
		t.Fatalf("stored %d rows for %d parts; text kept whole: %v", n, len(textParts(text)), holds(t, s, d.ID, text))
	}
	for _, row := range stored(t, s, d.ID) {
		if len(row) > partMax {
			t.Errorf("a stored row of %d bytes is over the limit of %d", len(row), partMax)
		}
	}
	for q, want := range map[string]int{
		"quokkafirst":                       2,
		"wombatmiddle":                      1,
		"narwhallast":                       2,
		"quokkafirst narwhallast":           2, // one document has them 400,000 characters apart
		"quokkafirst wombatmiddle narwhall": 1,
		"stock wombatmiddle":                1, // the title and a word far into the text
		"ledger narwhallast quokka":         1,
		"wombatmiddle platypus":             0,
		"note wombatmiddle":                 0, // one word in each document is not a match
	} {
		if got := find(a, q); len(got) != want {
			t.Errorf("%q found %d (%s), want %d", q, len(got), titles(got), want)
		}
	}
	// The snippet is from the text around a word that matched.
	if got := find(a, "stock wombatmiddle"); len(got) != 1 || !strings.Contains(got[0].Snippet, "\x02wombatmiddle\x03") {
		t.Errorf("snippet across parts = %+v", got)
	}
	// A match in the title alone shows where the text starts, as it always has.
	if got := find(a, "ledger"); len(got) != 1 || !strings.HasPrefix(got[0].Snippet, "Sheet1 INV-00001") {
		t.Errorf("snippet for a title match = %+v", got)
	}

	// One cell changed: one row rewritten, the others untouched (same ids).
	ids := func() map[int64]string {
		out := map[int64]string{}
		rows, _ := s.r.Query(`SELECT id, body FROM doc_text WHERE doc_id = ?`, d.ID)
		defer rows.Close()
		for rows.Next() {
			var id int64
			var body string
			rows.Scan(&id, &body)
			out[id] = body
		}
		return out
	}
	before := ids()
	lines[len(lines)/2] = "INV-77777 platypuscell 12 9.99"
	text = strings.Join(lines, "\n")
	head, _, ops := s.textChanges(d.ID, []byte(text))
	cost := 0
	for _, op := range ops {
		cost += op.cost
	}
	if head == 0 || len(ops) == 0 || len(ops) > 2 || cost > 2*partMax {
		t.Errorf("one changed cell is %d changes costing %d bytes", len(ops), cost)
	}
	putText(s, d.ID, text)
	kept := 0
	after := ids()
	for id, body := range after {
		if before[id] == body {
			kept++
		}
	}
	if !holds(t, s, d.ID, text) || kept < len(before)-1 || len(after) != len(before) {
		t.Errorf("after one cell: %d of %d rows untouched, %d rows now, text kept whole: %v", kept, len(before), len(after), holds(t, s, d.ID, text))
	}
	if got := find(a, "wombatmiddle"); len(got) != 0 {
		t.Errorf("a removed word is still found: %s", titles(got))
	}
	if got := find(a, "platypuscell quokkafirst"); len(got) != 1 {
		t.Errorf("the new word is not found: %+v", got)
	}

	// Much shorter text: the rows no longer needed go, and so do their words.
	putText(s, d.ID, "Sheet1\nonly this is left")
	if rows := stored(t, s, d.ID); len(rows) != 1 || rows[0] != "Sheet1\nonly this is left" {
		t.Errorf("after shortening: %d rows", len(rows))
	}
	if got := find(a, "narwhallast"); len(got) != 1 || got[0].ID != small.ID {
		t.Errorf("words of removed rows are still found: %s", titles(got))
	}

	// Renaming touches the head row only; deleting removes every row.
	putText(s, d.ID, text)
	a.do("PATCH", "/api/docs/"+d.ID, map[string]string{"title": "Warehouse count"}, nil)
	if got := find(a, "warehouse narwhallast"); len(got) != 1 {
		t.Errorf("renamed document not found by its new title and its text: %+v", got)
	}
	if got := find(a, "ledger"); len(got) != 0 {
		t.Errorf("old title still found: %s", titles(got))
	}
	a.do("DELETE", "/api/docs/"+d.ID, nil, nil)
	if n := len(stored(t, s, d.ID)); n != 0 {
		t.Errorf("%d rows left after the document was deleted", n)
	}
	if got := find(a, "platypuscell"); len(got) != 0 {
		t.Errorf("a deleted document is still found: %s", titles(got))
	}
	var left int
	s.r.QueryRow(`SELECT count(*) FROM doc_fts WHERE doc_fts MATCH 'platypuscell'`).Scan(&left)
	if left != 0 {
		t.Errorf("%d index rows left after the document was deleted", left)
	}

	// Text over the limit is cut, not refused, at a whole character.
	putText(s, small.ID, strings.Repeat("é ", maxIndexText))
	if kept := strings.Join(stored(t, s, small.ID), ""); len(kept) > maxIndexText || len(kept) < maxIndexText-4 || !utf8.ValidString(kept) {
		t.Errorf("over-long text stored as %d bytes (valid: %v)", len(kept), utf8.ValidString(kept))
	}
}

// The queue: text that is still waiting is replaced by newer text for the
// same document, a write is split into transactions of bounded size with the
// writer free in between, and text for a document deleted meanwhile leaves
// nothing behind.
func TestIndexQueue(t *testing.T) {
	s, ts := newTestServer(t, nil)
	a := newClient(t, ts)
	a.signup("Alpha", "alice")
	var d, gone Doc
	a.do("POST", "/api/docs", map[string]string{"kind": "doc", "title": "Minutes"}, &d)
	a.do("POST", "/api/docs", map[string]string{"kind": "doc", "title": "Scrap"}, &gone)
	rm := s.hub.room(d.ID)
	defer s.hub.release(rm)
	away := s.hub.room(gone.ID)
	defer s.hub.release(away)

	// Hold the only write connection, as an interactive write would.
	held, err := s.w.Begin()
	if err != nil {
		t.Fatal(err)
	}
	waiters := func() int64 { return s.w.Stats().WaitCount }
	blocked := func(since int64) {
		t.Helper()
		for i := 0; waiters() == since; i++ {
			if i > 2000 {
				t.Fatal("the indexer never asked for the write connection")
			}
			time.Sleep(time.Millisecond)
		}
	}
	w0 := waiters()
	s.indexText(rm, []byte("first draft alpha"))
	blocked(w0) // the indexer has the first text and waits for the writer
	s.indexText(away, []byte(strings.Repeat("words that must not outlive their document\n", 2000)))
	for i := 0; i < 50; i++ {
		s.indexText(rm, []byte(fmt.Sprintf("draft %d bravo", i)))
	}
	s.indexText(rm, []byte("final text charlie"))
	s.index.mu.Lock()
	queued := strings.Join(s.index.queue, ",")
	s.index.mu.Unlock()
	if queued != gone.ID+","+d.ID {
		t.Errorf("52 texts for one document and 1 for another wait as %q", queued)
	}
	if s.textFresh(d.ID, 0) != 1 {
		t.Error("text that has arrived should count as fresh before it is written")
	}
	// The other document is deleted while its text waits.
	if _, err := held.Exec(`DELETE FROM docs WHERE id = ?`, gone.ID); err != nil {
		t.Fatal(err)
	}
	held.Commit()
	s.indexed(d.ID)
	s.indexed(gone.ID)
	if got := find(a, "charlie"); len(got) != 1 {
		t.Errorf("the newest text is not what was indexed: %+v", got)
	}
	for _, old := range []string{"alpha", "bravo"} {
		if got := find(a, old); len(got) != 0 {
			t.Errorf("replaced text %q is still found", old)
		}
	}
	var orphans int
	s.r.QueryRow(`SELECT count(*) FROM doc_text WHERE doc_id = ?`, gone.ID).Scan(&orphans)
	if orphans != 0 {
		t.Errorf("%d rows written for a deleted document", orphans)
	}

	// A large text is written in transactions of at most maxIndexWrite each.
	r := rand.New(rand.NewSource(9))
	text := strings.Join(sheetLines(r, someWords(r, 5000), 400_000), "\n")
	head, _, ops := s.textChanges(d.ID, []byte(text))
	steps := 0
	for len(ops) > 0 {
		was := len(ops)
		if ops, err = s.writeSome(head, ops, 7); err != nil {
			t.Fatal(err)
		}
		_, _, left := s.textChanges(d.ID, []byte(text))
		if len(left) != len(ops) {
			t.Fatalf("after a transaction %d changes remain to be planned, %d to be written", len(left), len(ops))
		}
		if was-len(ops) < 1 {
			t.Fatal("a transaction wrote nothing")
		}
		steps++
		if fresh := s.textFresh(d.ID, 7); (fresh == 1) != (len(ops) == 0) {
			t.Errorf("the sequence should be noted with the last transaction only (fresh %d, %d changes left)", fresh, len(ops))
		}
	}
	if min := len(text) / maxIndexWrite; steps < min {
		t.Errorf("%d bytes were written in %d transactions; the limit of %d a transaction needs at least %d", len(text), steps, maxIndexWrite, min)
	}
	if !holds(t, s, d.ID, text) {
		t.Error("the text written in steps is not the text")
	}
}

// For documents that fit in one row, search gives what the full-text index
// gives for all the words in one query, as it was asked before text was kept
// in parts: the same documents, in the same order, with the same snippets.
const wholeRowSearch = `SELECT d.id, snippet(doc_fts, 1, char(2), char(3), '…', 18)
	FROM doc_fts JOIN doc_text t ON t.id = doc_fts.rowid JOIN docs d ON d.id = t.doc_id
	WHERE doc_fts MATCH ?1 AND d.org_id = ?2 AND d.trashed = 0
	ORDER BY bm25(doc_fts, 10.0, 1.0, 0.0), d.updated DESC LIMIT ?3`

func wholeRowHits(t testing.TB, s *Server, org, q string, limit int) (ids, snippets []string) {
	t.Helper()
	rows, err := s.r.Query(wholeRowSearch, `{title body} : (`+strings.Join(ftsQuery(q), " ")+`) AND org : "`+org+`"`, org, limit)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		var snip sql.NullString
		rows.Scan(&id, &snip)
		ids, snippets = append(ids, id), append(snippets, strings.Join(strings.Fields(snip.String), " "))
	}
	return ids, snippets
}

func TestSearchAsBefore(t *testing.T) {
	s, ts := newTestServer(t, nil)
	a := newClient(t, ts)
	a.signup("Alpha", "alice")
	r := rand.New(rand.NewSource(11))
	vocab := []string{"budget", "budgets", "zeppelin", "hangar", "invoice", "planning", "review", "quarterly", "launch", "offsite", "hiring",
		"pricing", "security", "onboarding", "roadmap", "minutes", "café", "crème", "plan", "planet", "q3", "2026", "rent", "mast", "mooring"}
	pick := func(n int) string {
		var w []string
		for ; n > 0; n-- {
			w = append(w, vocab[r.Intn(len(vocab))])
		}
		return strings.Join(w, " ")
	}
	var org string
	for i := 0; i < 60; i++ {
		var d Doc
		a.do("POST", "/api/docs", map[string]string{"kind": "doc", "title": pick(1 + r.Intn(3))}, &d)
		if i%7 != 0 { // some documents have a title and no text
			putText(s, d.ID, pick(3+r.Intn(400)))
		}
		// Distinct times, so equal scores have one order.
		s.w.Exec(`UPDATE docs SET updated = ? WHERE id = ?`, 1000+i, d.ID)
		s.r.QueryRow(`SELECT org_id FROM docs WHERE id = ?`, d.ID).Scan(&org)
	}
	var rows, docs int
	s.r.QueryRow(`SELECT count(*), count(DISTINCT doc_id) FROM doc_text`).Scan(&rows, &docs)
	if rows != docs {
		t.Fatalf("%d rows for %d documents: this check is about documents of one row", rows, docs)
	}
	queries := []string{"zeppelin", "bud", "budget", "pl", "plan", "q3", "20", "cafe", "creme cafe", "budget review", "hangar rent mast",
		"plan plan", "zeppelin hangar invoice planning review", "mooring q", "b h i p r z", "nothing", "budget nothing"}
	for i := 0; i < 40; i++ {
		queries = append(queries, pick(1+r.Intn(3)))
	}
	found := 0
	for _, q := range queries {
		for _, limit := range []int{5, 50} {
			wantIDs, wantSnips := wholeRowHits(t, s, org, q, limit)
			var out searchReply
			a.do("GET", "/api/search?limit="+fmt.Sprint(limit)+"&q="+url.QueryEscape(q), nil, &out)
			var ids, snips []string
			for _, h := range out.Docs {
				ids, snips = append(ids, h.ID), append(snips, h.Snippet)
			}
			if strings.Join(ids, ",") != strings.Join(wantIDs, ",") {
				t.Errorf("%q (limit %d): documents %v, the one-row query gives %v", q, limit, ids, wantIDs)
			} else if strings.Join(snips, "|") != strings.Join(wantSnips, "|") {
				t.Errorf("%q (limit %d): snippets %q, the one-row query gives %q", q, limit, snips, wantSnips)
			}
			found += len(ids)
		}
	}
	if found < 500 {
		t.Errorf("only %d results compared; the check needs queries that match", found)
	}
}

// The index as it was before text was kept in parts, for the migration.
const searchSchemaWhole = `
CREATE TABLE doc_text(
  id INTEGER PRIMARY KEY,
  doc_id TEXT NOT NULL UNIQUE,
  org TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  seq INTEGER NOT NULL DEFAULT 0
);
CREATE VIRTUAL TABLE doc_fts USING fts5(
  title, body, org,
  content='doc_text', content_rowid='id',
  tokenize='unicode61 remove_diacritics 2', prefix='2 3'
);
CREATE TRIGGER doc_text_ai AFTER INSERT ON doc_text BEGIN
  INSERT INTO doc_fts(rowid, title, body, org) VALUES (new.id, new.title, new.body, new.org);
END;
CREATE TRIGGER doc_text_ad AFTER DELETE ON doc_text BEGIN
  INSERT INTO doc_fts(doc_fts, rowid, title, body, org) VALUES ('delete', old.id, old.title, old.body, old.org);
END;
CREATE TRIGGER doc_text_au AFTER UPDATE OF title, body ON doc_text BEGIN
  INSERT INTO doc_fts(doc_fts, rowid, title, body, org) VALUES ('delete', old.id, old.title, old.body, old.org);
  INSERT INTO doc_fts(rowid, title, body, org) VALUES (new.id, new.title, new.body, new.org);
END;
CREATE TRIGGER docs_search_ai AFTER INSERT ON docs BEGIN
  INSERT OR IGNORE INTO doc_text(doc_id, org, title) VALUES (new.id, new.org_id, new.title);
END;
CREATE TRIGGER docs_search_au AFTER UPDATE OF title ON docs BEGIN
  UPDATE doc_text SET title = new.title WHERE doc_id = new.id AND title IS NOT new.title;
END;
CREATE TRIGGER docs_search_ad AFTER DELETE ON docs BEGIN
  DELETE FROM doc_text WHERE doc_id = old.id;
END;
`

// An existing database's index is rebuilt in parts when the server starts:
// every document keeps its text and whether the index was fresh, and the
// triggers are the new ones.
func TestSearchMigration(t *testing.T) {
	dir := t.TempDir()
	w, r, err := openDB(dir)
	if err != nil {
		t.Fatal(err)
	}
	// Put the database back to how a server before this change left it.
	for _, q := range []string{
		`DROP TRIGGER doc_text_ai`, `DROP TRIGGER doc_text_ad`, `DROP TRIGGER doc_text_au`,
		`DROP TRIGGER docs_search_ai`, `DROP TRIGGER docs_search_au`, `DROP TRIGGER docs_search_ad`,
		`DROP TABLE doc_fts`, `DROP TABLE doc_text`, searchSchemaWhole,
		`INSERT INTO orgs(id, name, created) VALUES('abcdefgh', 'Alpha', 1), ('mnpqrstu', 'Beta', 1)`,
	} {
		if _, err := w.Exec(q); err != nil {
			t.Fatalf("%s: %v", q[:30], err)
		}
	}
	rnd := rand.New(rand.NewSource(13))
	lines := sheetLines(rnd, someWords(rnd, 5000), 300_000)
	lines[3] += " quokkafirst"
	lines[len(lines)-3] += " narwhallast"
	big := strings.Join(lines, "\n")
	docs := []struct {
		id, org, title, body string
		seq, at              int64 // the document's sequence and the one its text reflects
	}{
		{"bigsheet", "abcdefgh", "Stock ledger", big, 40, 40},
		{"note", "abcdefgh", "Zeppelin plan", "The launch is in spring. Crème brûlée is served.", 9, 7},
		{"untitled", "abcdefgh", "", "", 0, 0},
		{"titleonly", "abcdefgh", "Hangar budget", "", 3, 0},
		{"other", "mnpqrstu", "Beta roadmap", "Our own zeppelin plans and a quokkafirst.", 5, 5},
	}
	for _, d := range docs {
		if _, err := w.Exec(`INSERT INTO docs(id, org_id, owner_id, kind, title, created, updated, seq) VALUES(?, ?, 'u', 'doc', ?, 1, 1, ?)`, d.id, d.org, d.title, d.seq); err != nil {
			t.Fatal(err)
		}
		w.Exec(`UPDATE doc_text SET body = ?, seq = ? WHERE doc_id = ?`, d.body, d.at, d.id)
	}
	w.Close()
	r.Close()

	for round := 1; round <= 2; round++ { // the second start finds nothing to do
		w, r, err = openDB(dir)
		if err != nil {
			t.Fatalf("start %d: %v", round, err)
		}
		s := &Server{w: w, r: r}
		alpha, beta := &User{ID: "u", OrgID: "abcdefgh"}, &User{ID: "u", OrgID: "mnpqrstu"}
		for _, c := range []struct {
			u    *User
			q    string
			want string
		}{
			{alpha, "quokkafirst narwhallast", "bigsheet"},
			{alpha, "ledger narwhal", "bigsheet"},
			{alpha, "zeppelin", "note"},
			{alpha, "creme brulee plan", "note"},
			{alpha, "hangar", "titleonly"},
			{beta, "quokkafirst", "other"},
			{beta, "ledger", ""},
		} {
			var ids []string
			for _, h := range s.searchDocs(c.u, c.q, 20) {
				ids = append(ids, h.ID)
			}
			if got := strings.Join(ids, ","); got != c.want {
				t.Errorf("start %d: %q found %q, want %q", round, c.q, got, c.want)
			}
		}
		for _, d := range docs {
			var text string
			var n int
			rows, _ := r.Query(`SELECT body FROM doc_text WHERE doc_id = ? ORDER BY head DESC, id`, d.id)
			for rows.Next() {
				var body string
				rows.Scan(&body)
				text += body
				n++
			}
			rows.Close()
			if text != d.body || n != max(1, len(textParts(d.body))) {
				t.Errorf("start %d: %s has %d rows, text kept whole: %v", round, d.id, n, text == d.body)
			}
			want := byte(0)
			if d.at >= d.seq {
				want = 1
			}
			if got := s.textFresh(d.id, d.seq); got != want {
				t.Errorf("start %d: %s fresh = %d, want %d", round, d.id, got, want)
			}
		}
		var old, heads int
		r.QueryRow(`SELECT count(*) FROM sqlite_master WHERE name = 'doc_text_whole'`).Scan(&old)
		r.QueryRow(`SELECT count(*) FROM doc_text WHERE head = 1`).Scan(&heads)
		if old != 0 || heads != len(docs) {
			t.Errorf("start %d: %d old tables left, %d head rows for %d documents", round, old, heads, len(docs))
		}
		if round == 2 {
			// The triggers are the new ones: a rename and a delete reach the index.
			w.Exec(`UPDATE docs SET title = 'Warehouse count' WHERE id = 'bigsheet'`)
			if got := s.searchDocs(alpha, "warehouse narwhallast", 20); len(got) != 1 {
				t.Errorf("after the migration a rename is not indexed: %+v", got)
			}
			w.Exec(`DELETE FROM docs WHERE id = 'bigsheet'`)
			var left int
			r.QueryRow(`SELECT count(*) FROM doc_text WHERE doc_id = 'bigsheet'`).Scan(&left)
			if got := s.searchDocs(alpha, "narwhallast", 20); len(got) != 0 || left != 0 {
				t.Errorf("after the migration a delete leaves %d rows and %d results", left, len(got))
			}
			if _, err := w.Exec(`INSERT INTO doc_fts(doc_fts) VALUES('integrity-check')`); err != nil {
				t.Errorf("the rebuilt index does not match its rows: %v", err)
			}
		}
		w.Close()
		r.Close()
	}
}

// What indexing costs the only write connection, on the server's own SQLite
// driver, for people entering data in spreadsheets of 400,000 characters.
// Each person commits a cell every 5 seconds; their editor sends its text
// once in two minutes (lib/sync.js), so one round here is two minutes of one
// spreadsheet: 24 changed rows, then the text. Run with
//
//	go test -run '^$' -bench IndexSheet -benchtime 10x
//
// "random" changes rows anywhere in the sheet, "running" fills rows one
// after another, as data entry does.
func BenchmarkIndexSheet(b *testing.B) {
	for _, people := range []int{1, 10} {
		for _, where := range []string{"random", "running"} {
			b.Run(fmt.Sprintf("%d-typing-%s-rows", people, where), func(b *testing.B) {
				s, _ := newBenchServer(b)
				r := rand.New(rand.NewSource(7))
				vocab := someWords(r, 20000)
				ids := make([]string, people)
				sheets := make([][]string, people)
				for i := range ids {
					ids[i] = fmt.Sprintf("sheet%09d", i)
					if _, err := s.w.Exec(`INSERT INTO docs(id, org_id, owner_id, kind, title, created, updated) VALUES(?, 'bench2', 'u', 'sheet', ?, 1, 1)`, ids[i], "Sheet "+ids[i]); err != nil {
						b.Fatal(err)
					}
					sheets[i] = sheetLines(r, vocab, 400_000)
					putText(s, ids[i], strings.Join(sheets[i], "\n"))
				}
				wal := filepath.Join(s.cfg.DataDir, "opensuite.db-wal")
				s.w.Exec(`PRAGMA wal_autocheckpoint=0`)
				s.w.Exec(`PRAGMA wal_checkpoint(TRUNCATE)`)
				var held []time.Duration
				var total time.Duration
				row := 1
				b.ResetTimer()
				for round := 0; round < b.N; round++ {
					for i, id := range ids {
						for edit := 0; edit < 24; edit++ {
							if where == "random" {
								row = 1 + r.Intn(len(sheets[i])-1)
							} else if row++; row >= len(sheets[i]) {
								row = 1
							}
							sheets[i][row] = sheetLine(r, vocab, row)
						}
						// The transactions writeText makes, each timed.
						timed := func(step func() error) {
							began := time.Now()
							if err := step(); err != nil {
								b.Fatal(err)
							}
							d := time.Since(began)
							held = append(held, d)
							total += d
						}
						head, _, ops := s.textChanges(id, []byte(strings.Join(sheets[i], "\n")))
						for more := true; more; more = len(ops) > 0 {
							timed(func() (err error) { ops, err = s.writeSome(head, ops, int64(round)); return })
							for merging := true; merging; {
								timed(func() (err error) { merging, err = s.mergeSome(); return })
							}
						}
					}
				}
				b.StopTimer()
				grew := int64(0)
				if st, err := os.Stat(wal); err == nil {
					grew = st.Size()
				}
				sort.Slice(held, func(i, j int) bool { return held[i] < held[j] })
				ms := func(d time.Duration) float64 { return float64(d.Microseconds()) / 1000 }
				// One round is two minutes for every person.
				b.ReportMetric(ms(total)/float64(b.N)/2, "writer-ms/minute")
				b.ReportMetric(float64(grew)/float64(b.N)/2/1e6, "WAL-MB/minute")
				b.ReportMetric(float64(len(held))/float64(b.N)/2, "writes/minute")
				b.ReportMetric(ms(held[len(held)/2]), "median-ms/write")
				b.ReportMetric(ms(held[len(held)*99/100]), "p99-ms/write")
				b.ReportMetric(ms(held[len(held)-1]), "max-ms/write")
			})
		}
	}
}

// What a search costs over an organisation of 3,000 documents, 60 of them
// long (15 to 25 rows each): searchDocs, and for comparison the single query
// that was asked when a document was one row (it finds only what has every
// word in one row).
func BenchmarkSearchDocs(b *testing.B) {
	s, _ := newBenchServer(b)
	r := rand.New(rand.NewSource(17))
	vocab := someWords(r, 20000)
	common := []string{"budget", "review", "plan", "invoice", "zeppelin", "hangar", "quarterly", "launch"}
	words := func(n int) string {
		var w []string
		for ; n > 0; n-- {
			if r.Intn(4) == 0 {
				w = append(w, common[r.Intn(len(common))])
			} else {
				w = append(w, vocab[r.Intn(len(vocab))])
			}
		}
		return strings.Join(w, " ")
	}
	for i := 0; i < 3000; i++ {
		id := fmt.Sprintf("d%013d", i)
		if _, err := s.w.Exec(`INSERT INTO docs(id, org_id, owner_id, kind, title, created, updated) VALUES(?, 'bench2', 'u', 'doc', ?, 1, ?)`, id, words(3), i); err != nil {
			b.Fatal(err)
		}
		n := 50 + r.Intn(1500)
		if i%50 == 0 {
			n = 40000
		}
		putText(s, id, words(n))
	}
	u := &User{ID: "u", OrgID: "bench2"}
	for _, q := range []string{"zeppelin", "bu", "budget review", "plan launch hangar", "b"} {
		b.Run("parts/"+strings.ReplaceAll(q, " ", "+"), func(b *testing.B) {
			n := 0
			for i := 0; i < b.N; i++ {
				n = len(s.searchDocs(u, q, 20))
			}
			b.ReportMetric(float64(n), "results")
		})
		b.Run("one-row-query/"+strings.ReplaceAll(q, " ", "+"), func(b *testing.B) {
			n := 0
			for i := 0; i < b.N; i++ {
				ids, _ := wholeRowHits(b, s, "bench2", q, 20)
				n = len(ids)
			}
			b.ReportMetric(float64(n), "results")
		})
	}
}

func newBenchServer(b *testing.B) (*Server, string) {
	b.Helper()
	dir := b.TempDir()
	w, r, err := openDB(dir)
	if err != nil {
		b.Fatal(err)
	}
	s := &Server{cfg: Config{DataDir: dir}, w: w, r: r}
	s.hub = newHub(s)
	b.Cleanup(func() { w.Close(); r.Close() })
	if _, err := w.Exec(`INSERT INTO orgs(id, name, created) VALUES('bench2', 'Bench', 1)`); err != nil {
		b.Fatal(err)
	}
	return s, dir
}
