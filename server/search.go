package main

import (
	"context"
	"database/sql"
	"fmt"
	"hash/fnv"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"
)

// Search over what the server holds: the titles and text of documents and
// spreadsheets. (Mail and chat are searched in their own engines, straight
// from the browser.)
//
// The server never reads a document's content: it is an opaque snapshot and
// log. So a client that may edit a document sends its plain text over the
// sync connection (message type 10), and that text is what gets indexed.
//
// The text is kept in parts of bounded size (textParts), one doc_text row
// each, so that no write to the index is larger than a part and a change
// rewrites only the parts it touched. The row with head = 1 exists for every
// document: it carries the title, the part the text starts with, and the
// document sequence the indexed text reflects. doc_fts is the full-text index
// over the rows. Triggers keep both in step with the docs table, so no other
// code has to remember search exists; only the text itself is written here.
const searchSchema = `
CREATE TABLE IF NOT EXISTS doc_text(
  id INTEGER PRIMARY KEY,
  doc_id TEXT NOT NULL,
  head INTEGER NOT NULL DEFAULT 0,
  org TEXT NOT NULL,
  seq INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX IF NOT EXISTS doc_text_head ON doc_text(doc_id) WHERE head = 1;
CREATE INDEX IF NOT EXISTS doc_text_doc ON doc_text(doc_id);
CREATE VIRTUAL TABLE IF NOT EXISTS doc_fts USING fts5(
  title, body, org,
  content='doc_text', content_rowid='id',
  tokenize='unicode61 remove_diacritics 2', prefix='2 3'
);
CREATE TRIGGER IF NOT EXISTS doc_text_ai AFTER INSERT ON doc_text BEGIN
  INSERT INTO doc_fts(rowid, title, body, org) VALUES (new.id, new.title, new.body, new.org);
END;
CREATE TRIGGER IF NOT EXISTS doc_text_ad AFTER DELETE ON doc_text BEGIN
  INSERT INTO doc_fts(doc_fts, rowid, title, body, org) VALUES ('delete', old.id, old.title, old.body, old.org);
END;
CREATE TRIGGER IF NOT EXISTS doc_text_au AFTER UPDATE OF title, body ON doc_text BEGIN
  INSERT INTO doc_fts(doc_fts, rowid, title, body, org) VALUES ('delete', old.id, old.title, old.body, old.org);
  INSERT INTO doc_fts(rowid, title, body, org) VALUES (new.id, new.title, new.body, new.org);
END;
CREATE TRIGGER IF NOT EXISTS docs_search_ai AFTER INSERT ON docs BEGIN
  INSERT OR IGNORE INTO doc_text(doc_id, head, org, title) VALUES (new.id, 1, new.org_id, new.title);
END;
CREATE TRIGGER IF NOT EXISTS docs_search_au AFTER UPDATE OF title ON docs BEGIN
  UPDATE doc_text SET title = new.title WHERE doc_id = new.id AND head = 1 AND title IS NOT new.title;
END;
CREATE TRIGGER IF NOT EXISTS docs_search_ad AFTER DELETE ON docs BEGIN
  DELETE FROM doc_text WHERE doc_id = old.id;
END;
INSERT OR IGNORE INTO doc_text(doc_id, head, org, title) SELECT id, 1, org_id, title FROM docs;
INSERT INTO doc_fts(doc_fts, rank) VALUES('automerge', 0);
`

func init() { migrations = append(migrations, searchInParts) }

// searchInParts rebuilds an index made when a document's whole text was one
// row: every document's text is cut into parts and indexed again, and the
// sequence it reflects is kept, so nothing has to be sent again. It runs once,
// before the server takes requests.
func searchInParts(db *sql.DB) error {
	var whole, parts int
	db.QueryRow(`SELECT count(*) FROM pragma_table_info('doc_text') WHERE name = 'body'`).Scan(&whole)
	db.QueryRow(`SELECT count(*) FROM pragma_table_info('doc_text') WHERE name = 'head'`).Scan(&parts)
	if whole == 0 || parts > 0 {
		return nil
	}
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, q := range []string{
		`DROP TRIGGER IF EXISTS doc_text_ai`, `DROP TRIGGER IF EXISTS doc_text_ad`, `DROP TRIGGER IF EXISTS doc_text_au`,
		`DROP TRIGGER IF EXISTS docs_search_ai`, `DROP TRIGGER IF EXISTS docs_search_au`, `DROP TRIGGER IF EXISTS docs_search_ad`,
		`DROP TABLE IF EXISTS doc_fts`,
		`ALTER TABLE doc_text RENAME TO doc_text_whole`,
		searchSchema,
	} {
		if _, err := tx.Exec(q); err != nil {
			return err
		}
	}
	rows, err := tx.Query(`SELECT t.id, w.id FROM doc_text_whole w JOIN doc_text t ON t.doc_id = w.doc_id AND t.head = 1 WHERE w.body != '' OR w.seq != 0`)
	if err != nil {
		return err
	}
	var heads, olds []int64
	for rows.Next() {
		var head, old int64
		rows.Scan(&head, &old)
		heads, olds = append(heads, head), append(olds, old)
	}
	rows.Close()
	for i, head := range heads {
		var body string
		var seq int64
		if err := tx.QueryRow(`SELECT body, seq FROM doc_text_whole WHERE id = ?`, olds[i]).Scan(&body, &seq); err != nil {
			return err
		}
		if err := writeParts(tx, head, partOps([]textRow{{id: head, head: true}}, textParts(body)), &seq); err != nil {
			return err
		}
	}
	if _, err := tx.Exec(`DROP TABLE doc_text_whole`); err != nil {
		return err
	}
	return tx.Commit()
}

// msgText is the sync message (client to server) that carries a document's
// plain text. It sits beside the message types in docs.go.
const msgText = 10

// The most text kept per document. Past this a document is still found by
// what comes first in it.
const maxIndexText = 1 << 20

// A part of a document's text is cut at the end of a line, no shorter than
// partMin bytes and on average partCut bytes longer than that, and never
// longer than partMax. Documents shorter than partMin are one row, as they
// were before text was kept in parts.
const (
	partMin = 8 << 10
	partCut = 8 << 10
	partMax = 32 << 10
)

// What bounds how long the indexer holds the only write connection at a
// time. maxIndexWrite is how much text one of its transactions may have the
// full-text index tokenise (a rewritten row counts twice: its old text is
// taken out and its new text put in); a single change larger than that, the
// head row rewritten at full size, is a transaction by itself.
//
// The full-text index is a set of sorted segments that have to be merged as
// they pile up. Left to itself it does that inside whichever write crosses a
// threshold, a megabyte or more at a time, so automerge is off (searchSchema)
// and the indexer merges indexMergePages pages at a time, in transactions of
// their own, after each of its writes.
const (
	maxIndexWrite   = partMax
	indexMergePages = 32
)

// textParts cuts a document's text into the parts it is indexed in. Where a
// part ends depends only on the line that ends it, not on where the part
// began, so text typed or removed in one place changes the part it is in and
// leaves the cuts after it where they were. Joined, the parts are the text.
func textParts(body string) []string {
	var parts []string
	start := 0 // where the part being gathered begins
	for pos := 0; pos < len(body); {
		end := len(body)
		if nl := strings.IndexByte(body[pos:], '\n'); nl >= 0 {
			end = pos + nl + 1
		}
		if end-start > partMax {
			cut := pos // before this line, which starts the next part
			if pos == start {
				// One line longer than a part: cut it after a space, or failing
				// that between two characters.
				cut = start + partMax
				if sp := strings.LastIndexAny(body[start:cut], " \t"); sp > partMax/2 {
					cut = start + sp + 1
				}
				for !utf8.RuneStart(body[cut]) {
					cut--
				}
			}
			parts = append(parts, body[start:cut])
			start, pos = cut, cut
			continue
		}
		line := body[pos:end]
		pos = end
		if pos-start >= partMin && cutAfter(line) {
			parts = append(parts, body[start:pos])
			start = pos
		}
	}
	if start < len(body) {
		parts = append(parts, body[start:])
	}
	return parts
}

// cutAfter decides from a line alone whether a part may end with it. A longer
// line is likelier to, so parts come out about the same size whether the text
// is a spreadsheet's short rows or a document's paragraphs.
func cutAfter(line string) bool {
	h := fnv.New32a()
	h.Write([]byte(line))
	return int(h.Sum32()%partCut) < len(line)
}

// textRow is one stored row of a document's text.
type textRow struct {
	id   int64
	head bool
	body string
}

// textOp is one change to a document's stored rows: a new body for row id,
// a new row (id 0), or a row removed.
type textOp struct {
	id   int64
	body string
	del  bool
	cost int // bytes of text the full-text index tokenises for it
}

// partOps compares the rows a document has with the parts its text is now cut
// into and returns the changes that turn one into the other. The head row
// always holds the first part. The other rows have no order: a part whose
// text is already stored is left alone wherever it now sits in the document.
func partOps(have []textRow, parts []string) []textOp {
	var ops []textOp
	first := ""
	if len(parts) > 0 {
		first, parts = parts[0], parts[1:]
	}
	stored := map[string][]int64{}
	for _, r := range have {
		if !r.head {
			stored[r.body] = append(stored[r.body], r.id)
		} else if r.body != first {
			ops = append(ops, textOp{id: r.id, body: first, cost: len(r.body) + len(first)})
		}
	}
	for _, p := range parts {
		if ids := stored[p]; len(ids) > 0 {
			stored[p] = ids[1:]
		} else {
			ops = append(ops, textOp{body: p, cost: len(p)})
		}
	}
	for _, r := range have {
		if ids := stored[r.body]; !r.head && len(ids) > 0 && ids[0] == r.id {
			stored[r.body] = ids[1:]
			ops = append(ops, textOp{id: r.id, del: true, cost: len(r.body)})
		}
	}
	return ops
}

// writeParts applies changes to the rows of the document whose head row is
// head and, with seq, notes the sequence the text now reflects. A document
// deleted meanwhile has no head row, and then nothing is written.
func writeParts(tx *sql.Tx, head int64, ops []textOp, seq *int64) error {
	for _, op := range ops {
		var err error
		switch {
		case op.del:
			_, err = tx.Exec(`DELETE FROM doc_text WHERE id = ? AND head = 0`, op.id)
		case op.id != 0:
			_, err = tx.Exec(`UPDATE doc_text SET body = ? WHERE id = ?`, op.body, op.id)
		default:
			_, err = tx.Exec(`INSERT INTO doc_text(doc_id, org, body) SELECT doc_id, org, ?1 FROM doc_text WHERE id = ?2`, op.body, head)
		}
		if err != nil {
			return err
		}
	}
	if seq != nil {
		if _, err := tx.Exec(`UPDATE doc_text SET seq = ? WHERE id = ?`, *seq, head); err != nil {
			return err
		}
	}
	return nil
}

// textIndex is the queue between the connections that receive text and the
// one goroutine that writes it. Text for a document that is still waiting is
// replaced by newer text for it, so however often editors send, a document is
// written once per turn of the queue.
type textIndex struct {
	mu      sync.Mutex
	waiting map[string]textJob // by document
	queue   []string           // documents with text waiting, oldest first
	working string             // the document being written, if any
	at      int64              // the sequence its text reflects
	running bool               // the writer goroutine is alive
	done    *sync.Cond         // a document has been written
}

type textJob struct {
	text []byte
	seq  int64
}

// indexText takes the plain text a client extracted from a document, with the
// sequence it reflects, and returns at once: the text is written behind, by
// indexRun.
func (s *Server) indexText(rm *room, text []byte) {
	rm.mu.Lock()
	seq := rm.seq
	rm.mu.Unlock()
	x := &s.index
	x.mu.Lock()
	defer x.mu.Unlock()
	if x.waiting == nil {
		x.waiting = map[string]textJob{}
		x.done = sync.NewCond(&x.mu)
	}
	if _, queued := x.waiting[rm.id]; !queued {
		x.queue = append(x.queue, rm.id)
	}
	x.waiting[rm.id] = textJob{text, seq}
	if !x.running {
		x.running = true
		go s.indexRun()
	}
}

// indexRun writes what is waiting, one document at a time, and ends when
// nothing is.
func (s *Server) indexRun() {
	x := &s.index
	x.mu.Lock()
	defer x.mu.Unlock()
	for len(x.queue) > 0 {
		id := x.queue[0]
		job := x.waiting[id]
		x.queue = x.queue[1:]
		delete(x.waiting, id)
		x.working, x.at = id, job.seq
		x.mu.Unlock()
		s.writeText(id, job)
		x.mu.Lock()
		x.working = ""
		x.done.Broadcast()
	}
	x.running = false
}

// indexed returns once no text for the document is waiting or being written,
// for a caller that searches straight after it writes (the API).
func (s *Server) indexed(id string) {
	x := &s.index
	x.mu.Lock()
	defer x.mu.Unlock()
	for x.working == id || x.has(id) {
		x.done.Wait()
	}
}

func (x *textIndex) has(id string) bool {
	_, waiting := x.waiting[id]
	return waiting
}

// textChanges reads a document's stored rows (on a read connection) and
// returns its head row, the sequence the index reflects, and what has to
// change for the rows to hold text. head is 0 for a document that is gone.
func (s *Server) textChanges(id string, text []byte) (head, at int64, ops []textOp) {
	if len(text) > maxIndexText {
		text = text[:maxIndexText]
	}
	rows, err := s.r.Query(`SELECT id, head, seq, body FROM doc_text WHERE doc_id = ?`, id)
	if err != nil {
		return 0, 0, nil
	}
	defer rows.Close()
	var have []textRow
	for rows.Next() {
		var r textRow
		var seq int64
		rows.Scan(&r.id, &r.head, &seq, &r.body)
		if r.head {
			head, at = r.id, seq
		}
		have = append(have, r)
	}
	return head, at, partOps(have, textParts(strings.ToValidUTF8(string(text), "")))
}

// writeSome writes, in one transaction, as many of the changes as fit in
// maxIndexWrite (always at least one) and returns the rest. The sequence is
// noted with the last of them.
func (s *Server) writeSome(head int64, ops []textOp, seq int64) ([]textOp, error) {
	n, cost := 0, 0
	for n < len(ops) && (n == 0 || cost+ops[n].cost <= maxIndexWrite) {
		cost += ops[n].cost
		n++
	}
	tx, err := s.w.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var last *int64
	if n == len(ops) {
		last = &seq
	}
	if err := writeParts(tx, head, ops[:n], last); err != nil {
		return nil, err
	}
	return ops[n:], tx.Commit()
}

// mergeSome does one bounded step of merging the full-text index's segments
// and reports whether there was anything to merge.
func (s *Server) mergeSome() (bool, error) {
	tx, err := s.w.Begin()
	if err != nil {
		return false, err
	}
	defer tx.Rollback()
	// The index says whether a merge step did anything only through the
	// connection's count of changed rows: 2 or more when it did.
	var before, after int64
	tx.QueryRow(`SELECT total_changes()`).Scan(&before)
	if _, err := tx.Exec(`INSERT INTO doc_fts(doc_fts, rank) VALUES('merge', ` + strconv.Itoa(indexMergePages) + `)`); err != nil {
		return false, err
	}
	tx.QueryRow(`SELECT total_changes()`).Scan(&after)
	return after-before >= 2, tx.Commit()
}

// writeText brings a document's rows up to its text, a transaction of
// bounded size at a time, each followed by the merging it made due. After
// every transaction the indexer stays off the write connection for as long
// as that transaction had it. So an edit, a sign-in or an upload waits behind
// at most one small index write, and the index never has the writer for more
// than half of any stretch.
func (s *Server) writeText(id string, job textJob) {
	head, at, ops := s.textChanges(id, job.text)
	if head == 0 || (len(ops) == 0 && at == job.seq) {
		return // deleted meanwhile, or the same words at the same sequence
	}
	apart := func(step func() error) bool {
		began := time.Now()
		err := step()
		time.Sleep(time.Since(began))
		return err == nil
	}
	for more := true; more; more = len(ops) > 0 {
		if !apart(func() (err error) { ops, err = s.writeSome(head, ops, job.seq); return }) {
			return
		}
		for merging := true; merging; {
			if !apart(func() (err error) { merging, err = s.mergeSome(); return }) {
				return
			}
		}
	}
}

// textFresh reports (as the byte sent in the hello message) whether the index
// already reflects the document at sequence seq, counting text that has
// arrived and is about to be written. When it does not (an editor that went
// away without sending its text, or a document from before search existed)
// the next client that may edit sends the text.
func (s *Server) textFresh(id string, seq int64) byte {
	at := int64(-1)
	x := &s.index
	x.mu.Lock()
	if job, waiting := x.waiting[id]; waiting {
		at = job.seq
	} else if x.working == id {
		at = x.at
	}
	x.mu.Unlock()
	if at < seq {
		s.r.QueryRow(`SELECT seq FROM doc_text WHERE doc_id = ? AND head = 1`, id).Scan(&at)
	}
	if at >= seq {
		return 1
	}
	return 0
}

// ftsQuery turns what someone typed into full-text queries, one per word,
// each matched as a prefix so results follow the typing. Only letters and
// digits survive, so nothing typed can reach the query syntax.
func ftsQuery(q string) []string {
	var terms []string
	for _, f := range strings.FieldsFunc(q, func(r rune) bool { return !unicode.IsLetter(r) && !unicode.IsDigit(r) }) {
		if len(terms) == 8 {
			break
		}
		terms = append(terms, `"`+f+`"*`)
	}
	return terms
}

// DocHit is a document as the document list describes it (so the app can open
// one it had not heard of yet), plus where it matched.
type DocHit struct {
	Doc
	// Snippet is text around the match; the matched words sit between the
	// control characters \x02 and \x03.
	Snippet string `json:"snippet"`
	URL     string `json:"url,omitempty"` // filled in by the API, which names where it opens
}

// searchDocs finds documents the user may open whose title or text has every
// word typed. The organisation is part of the full-text query itself, and the
// usual permission rule (owner, shared with the organisation, shared by name
// or with a group) is applied on top; trashed documents are left out.
//
// A document's text is in parts, and two words may be in two of them, so each
// word is looked up by itself: a document matches when every word is in one
// of its rows, and its score is the sum of each word's best score there. For
// a document in one row that is the score the full-text index gives all the
// words together.
//
// The snippet comes from the row that scored best. When that is the head row
// and it matched by the title alone, text further on that has one of the
// words is shown instead (the best of the other rows); a document found by
// its title only shows where its text starts.
func (s *Server) searchDocs(u *User, q string, limit int) []DocHit {
	out := []DocHit{}
	words := ftsQuery(q)
	if len(words) == 0 || strings.Trim(u.OrgID, idAlphabet) != "" {
		return out
	}
	org := ` AND org : "` + u.OrgID + `"`
	args := []any{u.ID, u.OrgID, limit, len(words)}
	var arms []string
	for i, w := range words {
		arms = append(arms, fmt.Sprintf(`SELECT t.doc_id AS doc, %d AS word, t.id AS part, t.head AS head, rank AS score
			FROM doc_fts JOIN doc_text t ON t.id = doc_fts.rowid
			WHERE doc_fts MATCH ?%d AND rank MATCH 'bm25(10.0, 1.0, 0.0)'`, i, len(args)+1))
		args = append(args, `{title body} : `+w+org)
	}
	tx, err := s.r.BeginTx(context.Background(), &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return out
	}
	defer tx.Rollback()
	rows, err := tx.Query(`WITH hit AS (`+strings.Join(arms, ` UNION ALL `)+`),
			word AS (SELECT doc, min(score) AS score FROM hit GROUP BY doc, word),
			found AS (SELECT doc, sum(score) AS score FROM word GROUP BY doc HAVING count(*) = ?4),
			part AS (SELECT doc, part, head, sum(score) AS score FROM hit GROUP BY doc, part),
			best AS (SELECT doc, part, min(score) FROM part GROUP BY doc),
			further AS (SELECT doc, part, min(score) FROM part WHERE head = 0 GROUP BY doc)
		SELECT d.id, d.kind, d.title, d.access, d.owner_id, d.created, d.updated, coalesce(sh.role, ''), `+docViaGroups+` AS via,
			best.part, coalesce(further.part, 0)
		FROM found
		JOIN best ON best.doc = found.doc
		LEFT JOIN further ON further.doc = found.doc
		JOIN docs d ON d.id = found.doc
		LEFT JOIN doc_shares sh ON sh.doc_id = d.id AND sh.user_id = ?1
		WHERE d.org_id = ?2 AND d.trashed = 0
			AND (d.owner_id = ?1 OR d.access = 'org' OR sh.user_id IS NOT NULL OR via != '')
		ORDER BY found.score, d.updated DESC LIMIT ?3`, args...)
	if err != nil {
		return out
	}
	var from [][2]int64 // per result: the rows its snippet may come from
	var ids []string
	for rows.Next() {
		var h DocHit
		var share, via string
		var best, further int64
		if rows.Scan(&h.ID, &h.Kind, &h.Title, &h.Access, &h.Owner, &h.Created, &h.Updated, &share, &via, &best, &further) == nil {
			h.Role = roleOf(u, h.Owner, h.Access, bestRole(share, via))
			h.Shares = []Share{}
			out = append(out, h)
			from = append(from, [2]int64{best, further})
			ids = append(ids, strconv.FormatInt(best, 10), strconv.FormatInt(further, 10))
		}
	}
	rows.Close()
	if len(out) == 0 {
		return out
	}
	// One pass over the matching rows, keeping the wanted ones ("+rowid": a
	// lookup per row would run the whole match again each time, which for a
	// one-letter prefix is most of the index).
	rows, err = tx.Query(`SELECT rowid, snippet(doc_fts, 1, char(2), char(3), '…', 18) FROM doc_fts
		WHERE doc_fts MATCH ? AND +rowid IN (`+strings.Join(ids, ",")+`)`, `{title body} : (`+strings.Join(words, " OR ")+`)`+org)
	if err != nil {
		return out
	}
	defer rows.Close()
	snippets := map[int64]string{}
	for rows.Next() {
		var part int64
		var snip sql.NullString
		if rows.Scan(&part, &snip) == nil {
			snippets[part] = strings.Join(strings.Fields(snip.String), " ")
		}
	}
	for i, row := range from {
		out[i].Snippet = snippets[row[0]]
		if further := snippets[row[1]]; !strings.Contains(out[i].Snippet, "\x02") && strings.Contains(further, "\x02") {
			out[i].Snippet = further
		}
	}
	return out
}

func (s *Server) handleSearch(w http.ResponseWriter, r *http.Request, u *User) {
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	if len(q) > 200 {
		q = q[:200]
	}
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	if limit < 1 || limit > 50 {
		limit = 20
	}
	w.Header().Set("Cache-Control", "no-store")
	ok(w, map[string]any{"docs": s.searchDocs(u, q, limit)})
}
