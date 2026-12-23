package main

import (
	"bufio"
	"bytes"
	"database/sql"
	"fmt"
	"math/rand"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// docsBefore is the docs table as builds before doc_snaps made it: the
// snapshot inside the row. openDB then adds folder_id behind it, as it did
// for those builds.
const docsBefore = `
CREATE TABLE docs(
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  access TEXT NOT NULL DEFAULT 'private',
  created INTEGER NOT NULL,
  updated INTEGER NOT NULL,
  trashed INTEGER NOT NULL DEFAULT 0,
  snap BLOB,
  snap_seq INTEGER NOT NULL DEFAULT 0,
  seq INTEGER NOT NULL DEFAULT 0
);
`

// oldDocs starts a database in dir with that table, for openDB to build the
// rest around.
func oldDocs(t testing.TB, dir string) {
	t.Helper()
	db, err := sql.Open("sqlite", "file:"+filepath.Join(dir, "opensuite.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(docsBefore); err != nil {
		t.Fatal(err)
	}
}

// oldDB is a database in the old layout holding one organisation ('o1') and
// one person ('u1').
func oldDB(t testing.TB, dir string) (w, r *sql.DB) {
	t.Helper()
	oldDocs(t, dir)
	w, r, err := openDB(dir)
	if err != nil {
		t.Fatal(err)
	}
	mustExec(t, w, `INSERT INTO orgs(id, name, created) VALUES('o1', 'Alpha', 1)`)
	mustExec(t, w, `INSERT INTO users(id, org_id, email, name, pw_hash, created) VALUES('u1', 'o1', 'alice@office.test', 'Alice', '', 1)`)
	return w, r
}

func mustExec(t testing.TB, db *sql.DB, q string, args ...any) {
	t.Helper()
	if _, err := db.Exec(q, args...); err != nil {
		t.Fatalf("%s: %v", q, err)
	}
}

// rowsText is a query's result as text, a line per row.
func rowsText(t testing.TB, db *sql.DB, q string, args ...any) string {
	t.Helper()
	rows, err := db.Query(q, args...)
	if err != nil {
		t.Fatalf("%s: %v", q, err)
	}
	defer rows.Close()
	cols, _ := rows.Columns()
	var out strings.Builder
	for rows.Next() {
		vals := make([]any, len(cols))
		for i := range vals {
			vals[i] = new(any)
		}
		if err := rows.Scan(vals...); err != nil {
			t.Fatal(err)
		}
		for _, v := range vals {
			fmt.Fprintf(&out, "%v|", *(v.(*any)))
		}
		out.WriteString("\n")
	}
	return out.String()
}

// snapBytes is a snapshot's worth of bytes that can be made again from seed.
func snapBytes(seed, n int) []byte {
	b := make([]byte, n)
	rand.New(rand.NewSource(int64(seed))).Read(b)
	return b
}

const (
	docsOtherColumns = `SELECT id, org_id, owner_id, kind, title, access, created, updated, trashed, seq, folder_id FROM docs ORDER BY id`
	docsColumns      = `SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info('docs') ORDER BY cid`
	docsObjects      = `SELECT type, name, sql FROM sqlite_master WHERE tbl_name = 'docs' AND type != 'table' ORDER BY name`
	docsPointedAt    = `SELECT m.name, f."from", f."to", f.on_delete FROM sqlite_master m, pragma_foreign_key_list(m.name) f WHERE m.type = 'table' AND f."table" = 'docs' ORDER BY m.name`
)

func fileSize(t testing.TB, path string) int64 {
	t.Helper()
	st, err := os.Stat(path)
	if err != nil {
		return 0
	}
	return st.Size()
}

// A database from before doc_snaps, with every shape of row there was, is
// brought to the new layout: the snapshots are in the new table byte for
// byte, the rest of each row is as it was, the docs table is exactly a new
// installation's, and what hangs off it (indexes, the search triggers, the
// foreign keys of the sharing tables) still works.
func TestSnapMove(t *testing.T) {
	dir := t.TempDir()
	w, r := oldDB(t, dir)
	defer w.Close()
	defer r.Close()

	type snap struct {
		seq  int64
		data []byte
	}
	want := map[string]snap{}
	add := func(id string, data []byte, snapSeq, seq int64, folder string) {
		mustExec(t, w, `INSERT INTO docs(id, org_id, owner_id, kind, title, created, updated, snap, snap_seq, seq, folder_id) VALUES(?, 'o1', 'u1', 'sheet', ?, 10, 20, ?, ?, ?, ?)`,
			id, "Title of "+id, data, snapSeq, seq, folder)
		if snapSeq > 0 {
			want[id] = snap{snapSeq, data}
		}
	}
	for i := 0; i < 10; i++ {
		add(fmt.Sprintf("large%d", i), snapBytes(i, 300<<10), 7, 9, "folder1")
	}
	add("logonly", nil, 0, 3, "") // never compacted: no snapshot
	add("fresh", nil, 0, 0, "folder1")
	// A spreadsheet restored to a version from before its first snapshot has
	// an empty snapshot that still counts.
	add("restored", nil, 4, 5, "")
	mustExec(t, w, `INSERT INTO docs(id, org_id, owner_id, kind, created, updated, snap, snap_seq, seq) VALUES('restored2', 'o1', 'u1', 'sheet', 10, 20, x'', 6, 6)`)
	want["restored2"] = snap{6, nil}
	// More rows than one pass over the table reads.
	for i := 0; i < 1200; i++ {
		add(fmt.Sprintf("small%04d", i), snapBytes(100+i, 50+i%100), 1, int64(1+i%3), "")
	}
	mustExec(t, w, `INSERT INTO doc_updates(doc_id, seq, data) VALUES('large0', 8, 'opid-008eight'), ('large0', 9, 'opid-009nine'), ('logonly', 1, 'opid-001one')`)
	mustExec(t, w, `INSERT INTO doc_shares(doc_id, user_id, role) VALUES('large0', 'u1', 'view')`)
	mustExec(t, w, `PRAGMA wal_checkpoint(TRUNCATE)`)

	rest := rowsText(t, w, docsOtherColumns)
	objects := rowsText(t, w, docsObjects)
	pointedAt := rowsText(t, w, docsPointedAt)
	updates := rowsText(t, w, `SELECT doc_id, seq, data FROM doc_updates ORDER BY 1, 2`)
	sizeBefore := fileSize(t, filepath.Join(dir, "opensuite.db"))
	var pagesBefore int64
	w.QueryRow(`SELECT sum(pgsize) FROM dbstat WHERE name = 'docs'`).Scan(&pagesBefore)

	const batch = 64 << 10
	var batches int
	var moved, total, wal int64
	if err := moveDocSnaps(w, batch, func(m, of int64) {
		batches++
		moved, total = m, of
		wal = max(wal, fileSize(t, filepath.Join(dir, "opensuite.db-wal")))
	}); err != nil {
		t.Fatal(err)
	}
	if batches < 10 || moved != total || total < 3000<<10 {
		t.Errorf("moved %d of %d bytes in %d batches", moved, total, batches)
	}

	// The snapshots, exactly.
	rows, err := w.Query(`SELECT doc_id, seq, data FROM doc_snaps`)
	if err != nil {
		t.Fatal(err)
	}
	got := 0
	for rows.Next() {
		var id string
		var seq int64
		var data []byte
		rows.Scan(&id, &seq, &data)
		got++
		if x, known := want[id]; !known || x.seq != seq || !bytes.Equal(x.data, data) {
			t.Errorf("snapshot of %s: sequence %d, %d bytes; want %d, %d bytes (known %v)", id, seq, len(data), x.seq, len(x.data), known)
		}
	}
	rows.Close()
	if got != len(want) {
		t.Errorf("%d snapshots in the new table, want %d", got, len(want))
	}

	// The rest of every row, and the logs, untouched.
	if now := rowsText(t, w, docsOtherColumns); now != rest {
		t.Error("the other columns of docs changed")
	}
	if now := rowsText(t, w, `SELECT doc_id, seq, data FROM doc_updates ORDER BY 1, 2`); now != updates {
		t.Error("the update log changed")
	}

	// The table is a new installation's, column for column, with the same
	// indexes and triggers on it and the same tables pointing at it.
	fw, fr, err := openDB(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer fw.Close()
	defer fr.Close()
	if now, fresh := rowsText(t, w, docsColumns), rowsText(t, fw, docsColumns); now != fresh {
		t.Errorf("docs columns after the move:\n%s\na new database's:\n%s", now, fresh)
	}
	if now := rowsText(t, w, docsObjects); now != objects || now != rowsText(t, fw, docsObjects) {
		t.Errorf("indexes and triggers on docs after the move:\n%s\nbefore:\n%s", now, objects)
	}
	if now := rowsText(t, w, docsPointedAt); now != pointedAt || now != rowsText(t, fw, docsPointedAt) || !strings.Contains(now, "doc_snaps|doc_id|id|CASCADE") {
		t.Errorf("foreign keys to docs after the move:\n%s\nbefore:\n%s", now, pointedAt)
	}
	if check := rowsText(t, w, `PRAGMA integrity_check`); check != "ok|\n" {
		t.Errorf("integrity_check: %s", check)
	}
	if broken := rowsText(t, w, `PRAGMA foreign_key_check`); broken != "" {
		t.Errorf("foreign_key_check: %s", broken)
	}

	// The rows really shrank, and the file did not grow by more than a batch
	// and the largest snapshot.
	var pagesAfter int64
	w.QueryRow(`SELECT sum(pgsize) FROM dbstat WHERE name = 'docs'`).Scan(&pagesAfter)
	sizeAfter := fileSize(t, filepath.Join(dir, "opensuite.db"))
	t.Logf("docs table %d KB -> %d KB; file %d KB -> %d KB; log at most %d KB", pagesBefore>>10, pagesAfter>>10, sizeBefore>>10, sizeAfter>>10, wal>>10)
	if pagesBefore < 3000<<10 || pagesAfter > 400<<10 {
		t.Errorf("docs table: %d bytes before, %d after", pagesBefore, pagesAfter)
	}
	if sizeAfter > sizeBefore+1<<20 {
		t.Errorf("file grew from %d to %d bytes", sizeBefore, sizeAfter)
	}

	// The search triggers: a new title reaches the index.
	mustExec(t, w, `UPDATE docs SET title = 'Quarterly forecast' WHERE id = 'large1'`)
	if found := rowsText(t, w, `SELECT t.doc_id FROM doc_fts JOIN doc_text t ON t.id = doc_fts.rowid WHERE doc_fts MATCH 'forecast'`); found != "large1|\n" {
		t.Errorf("search after a rename finds %q", found)
	}
	// Deleting a document takes its snapshot, its shares and its index entry.
	mustExec(t, w, `DELETE FROM docs WHERE id IN ('large0', 'large1')`)
	if left := rowsText(t, w, `SELECT (SELECT count(*) FROM doc_snaps WHERE doc_id IN ('large0', 'large1')), (SELECT count(*) FROM doc_shares), (SELECT count(*) FROM doc_text WHERE doc_id IN ('large0', 'large1')), (SELECT count(*) FROM doc_snaps)`); left != fmt.Sprintf("0|0|0|%d|\n", len(want)-2) {
		t.Errorf("after deleting two documents: %s", left)
	}
	// So does deleting its organisation.
	mustExec(t, w, `DELETE FROM orgs WHERE id = 'o1'`)
	if left := rowsText(t, w, `SELECT (SELECT count(*) FROM docs), (SELECT count(*) FROM doc_snaps)`); left != "0|0|\n" {
		t.Errorf("after deleting the organisation: %s", left)
	}
}

// Moving twice, or on a database that never had the columns, changes nothing.
func TestSnapMoveAgain(t *testing.T) {
	dir := t.TempDir()
	w, r := oldDB(t, dir)
	for i := 0; i < 20; i++ {
		mustExec(t, w, `INSERT INTO docs(id, org_id, owner_id, kind, created, updated, snap, snap_seq, seq) VALUES(?, 'o1', 'u1', 'doc', 1, 1, ?, 3, 3)`, fmt.Sprint("doc", i), snapBytes(i, 20<<10))
	}
	everything := `SELECT (SELECT group_concat(id || ':' || seq || ':' || title || ':' || folder_id) FROM docs), (SELECT group_concat(doc_id || ':' || seq || ':' || hex(data)) FROM doc_snaps), (SELECT group_concat(sql) FROM sqlite_master)`
	if err := moveDocSnaps(w, 64<<10, nil); err != nil {
		t.Fatal(err)
	}
	first := rowsText(t, w, everything)
	calls := 0
	if err := moveDocSnaps(w, 64<<10, func(int64, int64) { calls++ }); err != nil {
		t.Fatal(err)
	}
	if calls != 0 || rowsText(t, w, everything) != first {
		t.Errorf("a second move did something (%d batches)", calls)
	}
	// The next start of the server: the schema again, then the move again.
	w.Close()
	r.Close()
	w, r, err := openDB(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	defer r.Close()
	if err := moveDocSnaps(w, 64<<10, nil); err != nil {
		t.Fatal(err)
	}
	if rowsText(t, w, everything) != first {
		t.Error("a restart changed the database")
	}

	fw, fr, err := openDB(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer fw.Close()
	defer fr.Close()
	before := rowsText(t, fw, `SELECT group_concat(sql) FROM sqlite_master`)
	if err := moveDocSnaps(fw, 64<<10, func(int64, int64) { calls++ }); err != nil {
		t.Fatal(err)
	}
	if calls != 0 || rowsText(t, fw, `SELECT group_concat(sql) FROM sqlite_master`) != before {
		t.Error("the move did something to a new database")
	}
}

// A server killed while it moves snapshots leaves every one of them in
// exactly one of the two places, and the next start finishes the job.
func TestSnapMoveInterrupted(t *testing.T) {
	if dir := os.Getenv("OS_TEST_SNAP_MOVE"); dir != "" {
		// The server that gets killed (a child of the test below).
		w, _, err := openDB(dir)
		if err != nil {
			t.Fatal(err)
		}
		err = moveDocSnaps(w, 64<<10, func(int64, int64) {
			fmt.Println("batch")
			time.Sleep(2 * time.Millisecond)
		})
		fmt.Println("finished", err)
		return
	}

	const docs, size = 300, 32 << 10
	dir := t.TempDir()
	w, r := oldDB(t, dir)
	for i := 0; i < docs; i++ {
		mustExec(t, w, `INSERT INTO docs(id, org_id, owner_id, kind, created, updated, snap, snap_seq, seq) VALUES(?, 'o1', 'u1', 'doc', 1, 1, ?, ?, ?)`, fmt.Sprint("doc", i), snapBytes(i, size), i+1, i+2)
	}
	w.Close()
	r.Close()

	child := exec.Command(os.Args[0], "-test.run=^TestSnapMoveInterrupted$")
	child.Env = append(os.Environ(), "OS_TEST_SNAP_MOVE="+dir)
	out, err := child.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := child.Start(); err != nil {
		t.Fatal(err)
	}
	lines := bufio.NewScanner(out)
	for n := 0; n < 5 && lines.Scan(); {
		if lines.Text() == "batch" {
			n++
		}
	}
	// Between two batches or inside the next one, as it falls.
	time.Sleep(time.Duration(rand.Intn(2500)) * time.Microsecond)
	child.Process.Kill()
	child.Wait()

	w, r, err = openDB(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	defer r.Close()
	if old, _ := hasColumn(w, "docs", "snap"); !old {
		t.Fatal("the move finished before it was killed")
	}
	// Midway: each snapshot is whole, in one place only.
	rows, err := w.Query(`SELECT d.id, d.snap, d.snap_seq, s.data, s.seq FROM docs d LEFT JOIN doc_snaps s ON s.doc_id = d.id`)
	if err != nil {
		t.Fatal(err)
	}
	here, there := 0, 0
	for rows.Next() {
		var id string
		var inRow, inTable []byte
		var rowSeq int64
		var tableSeq sql.NullInt64
		rows.Scan(&id, &inRow, &rowSeq, &inTable, &tableSeq)
		var i int
		fmt.Sscanf(id, "doc%d", &i)
		switch {
		case !tableSeq.Valid && rowSeq == int64(i+1) && bytes.Equal(inRow, snapBytes(i, size)):
			here++
		case tableSeq.Int64 == int64(i+1) && rowSeq == 0 && inRow == nil && bytes.Equal(inTable, snapBytes(i, size)):
			there++
		default:
			t.Errorf("%s midway: %d bytes at %d in its row, %d bytes at %d in the table", id, len(inRow), rowSeq, len(inTable), tableSeq.Int64)
		}
	}
	rows.Close()
	if here == 0 || there == 0 || here+there != docs {
		t.Fatalf("killed with %d snapshots still in their rows and %d moved", here, there)
	}
	t.Logf("killed with %d of %d snapshots moved", there, docs)

	if err := moveDocSnaps(w, 64<<10, nil); err != nil {
		t.Fatal(err)
	}
	if old, _ := hasColumn(w, "docs", "snap"); old {
		t.Error("the columns are still there after the second run")
	}
	rows, err = w.Query(`SELECT d.id, d.seq, s.data, s.seq FROM docs d LEFT JOIN doc_snaps s ON s.doc_id = d.id`)
	if err != nil {
		t.Fatal(err)
	}
	n := 0
	for rows.Next() {
		var id string
		var data []byte
		var seq, snapSeq int64
		rows.Scan(&id, &seq, &data, &snapSeq)
		var i int
		fmt.Sscanf(id, "doc%d", &i)
		if n++; snapSeq != int64(i+1) || seq != int64(i+2) || !bytes.Equal(data, snapBytes(i, size)) {
			t.Errorf("%s after the second run: %d bytes at %d", id, len(data), snapSeq)
		}
	}
	rows.Close()
	if n != docs {
		t.Errorf("%d documents after the second run, want %d", n, docs)
	}
	if check := rowsText(t, w, `PRAGMA integrity_check`); check != "ok|\n" {
		t.Errorf("integrity_check: %s", check)
	}
}

// A document stored by an earlier build is served from the new table as it
// was, and carries on: compaction, versions, restore, deletion.
func TestSnapMoveServed(t *testing.T) {
	s, ts := newTestServer(t, func(c *Config) { oldDocs(t, c.DataDir) })
	a := newClient(t, ts)
	a.signup("Alpha", "alice")
	var boot struct {
		User struct{ ID string } `json:"user"`
		Org  struct{ ID string } `json:"org"`
	}
	a.do("GET", "/api/boot", nil, &boot)
	const id = "sheet000000001"
	mustExec(t, s.w, `INSERT INTO docs(id, org_id, owner_id, kind, title, created, updated, snap, snap_seq, seq) VALUES(?, ?, ?, 'sheet', 'Budget', 1, 1, ?, 2, 4)`, id, boot.Org.ID, boot.User.ID, []byte("STATE"))
	mustExec(t, s.w, `INSERT INTO doc_updates(doc_id, seq, data) VALUES(?, 3, 'opid-003three'), (?, 4, 'opid-004four')`, id, id)
	if err := moveDocSnaps(s.w, snapBatch, nil); err != nil {
		t.Fatal(err)
	}

	base := "/api/docs/" + id
	if code, state := a.getBody(base + "/state"); code != 200 || !bytes.Contains(state, []byte("STATE")) || !bytes.Contains(state, []byte("three")) || !bytes.Contains(state, []byte("four")) {
		t.Errorf("state: %d %q", code, state)
	}
	c1 := dial(t, a, base+"/sync")
	if got := next(t, c1, msgBase); got[0] != 2 || string(got[1:]) != "STATE" {
		t.Errorf("base = %q", got)
	}
	if got := next(t, c1, msgUpdate); got[0] != 3 || string(got[1:]) != "opid-003three" {
		t.Errorf("first update = %q", got)
	}
	if synced := next(t, c1, msgSynced); synced[0] != 4 {
		t.Errorf("synced at %d, want 4", synced[0])
	}
	// A client that has everything since the snapshot is not sent it again.
	c2 := dial(t, a, base+"/sync?since=3")
	if got := next(t, c2, msgUpdate); got[0] != 4 {
		t.Errorf("resume = %q", got)
	}

	// A version of what was moved, an edit, a compaction over the moved
	// snapshot, and a restore that swaps it back.
	var ver struct{ ID string }
	if code := a.do("POST", base+"/versions", map[string]string{"name": "As moved"}, &ver); code != 200 {
		t.Fatalf("version: %d", code)
	}
	send(t, c1, append([]byte{msgUpdate}, []byte("opid-005five")...))
	next(t, c1, msgAck)
	send(t, c1, append([]byte{msgSnapshot, 5}, []byte("FOLDED")...))
	time.Sleep(100 * time.Millisecond)
	if _, state := a.getBody(base + "/state"); !bytes.Contains(state, []byte("FOLDED")) || bytes.Contains(state, []byte("STATE")) || bytes.Contains(state, []byte("five")) {
		t.Errorf("state after compaction = %q", state)
	}
	if code := a.do("POST", base+"/versions/"+ver.ID+"/restore", nil, nil); code != 200 {
		t.Fatalf("restore: %d", code)
	}
	if _, state := a.getBody(base + "/state"); !bytes.Contains(state, []byte("STATE")) || !bytes.Contains(state, []byte("four")) || bytes.Contains(state, []byte("FOLDED")) {
		t.Errorf("state after restore = %q", state)
	}

	var listed []Doc
	a.do("GET", "/api/docs", nil, &listed)
	if len(listed) != 1 || listed[0].ID != id {
		t.Errorf("listed %+v", listed)
	}
	if code := a.do("DELETE", base, nil, nil); code != 200 {
		t.Errorf("delete: %d", code)
	}
	if left := rowsText(t, s.w, `SELECT count(*) FROM doc_snaps`); left != "0|\n" {
		t.Errorf("snapshots left after deleting the document: %s", left)
	}
}

// What the snapshot's place costs the queries that never read it, on the
// server's own driver: the document list, the transaction of one edit and a
// rename, with the snapshot inside the docs row (as it was) and in its own
// table.
//
//	go test -run '^$' -bench SnapLayout
func BenchmarkSnapLayout(b *testing.B) {
	const (
		filed    = 500       // documents in a folder
		each     = 200 << 10 // bytes of snapshot each
		workbook = 5 << 20   // one large spreadsheet's snapshot
	)
	for _, layout := range []string{"inline", "table"} {
		dir := b.TempDir()
		if layout == "inline" {
			oldDocs(b, dir)
		}
		w, r, err := openDB(dir)
		if err != nil {
			b.Fatal(err)
		}
		s := &Server{w: w, r: r}
		u := &User{ID: "u1", OrgID: "o1", Role: "owner"}
		mustExec(b, w, `INSERT INTO orgs(id, name, created) VALUES('o1', 'Alpha', 1)`)
		mustExec(b, w, `INSERT INTO users(id, org_id, email, name, pw_hash, created) VALUES('u1', 'o1', 'alice@office.test', 'Alice', '', 1)`)
		mustExec(b, w, `INSERT INTO nodes(id, org_id, owner_id, kind, name, created, updated) VALUES('folder1', 'o1', 'u1', 'folder', 'Work', 1, 1)`)
		add := func(id, folder string, snap []byte) {
			if layout == "inline" {
				mustExec(b, w, `INSERT INTO docs(id, org_id, owner_id, kind, title, created, updated, snap, snap_seq, seq, folder_id) VALUES(?, 'o1', 'u1', 'sheet', ?, 1, 1, ?, 1, 1, ?)`, id, "Title of "+id, snap, folder)
				return
			}
			mustExec(b, w, `INSERT INTO docs(id, org_id, owner_id, kind, title, created, updated, seq, folder_id) VALUES(?, 'o1', 'u1', 'sheet', ?, 1, 1, 1, ?)`, id, "Title of "+id, folder)
			mustExec(b, w, setSnap, id, 1, snap)
		}
		for i := 0; i < filed; i++ {
			add(fmt.Sprint("doc", i), "folder1", snapBytes(i, each))
		}
		add("workbook", "", snapBytes(-1, workbook))
		mustExec(b, w, `PRAGMA wal_checkpoint(TRUNCATE)`)

		// logged reports how much one op writes to the log, measured over a
		// few of them with checkpoints held back.
		logged := func(b *testing.B, op func(i int)) {
			b.StopTimer()
			mustExec(b, w, `PRAGMA wal_checkpoint(TRUNCATE)`)
			mustExec(b, w, `PRAGMA wal_autocheckpoint = 0`)
			const n = 20
			for i := 0; i < n; i++ {
				op(b.N + i)
			}
			b.ReportMetric(float64(fileSize(b, filepath.Join(dir, "opensuite.db-wal")))/n/1024, "log-KB/op")
			mustExec(b, w, `PRAGMA wal_autocheckpoint = 1000`)
			mustExec(b, w, `PRAGMA wal_checkpoint(TRUNCATE)`)
		}

		b.Run(layout+"/docList", func(b *testing.B) {
			for i := 0; i < b.N; i++ {
				if n := len(s.docList(u)); n != filed+1 {
					b.Fatalf("listed %d documents", n)
				}
			}
		})
		// The two statements applyUpdate runs for every edit.
		seq := int64(1)
		edit := func(int) {
			seq++
			tx, err := w.Begin()
			if err != nil {
				b.Fatal(err)
			}
			_, e1 := tx.Exec(`INSERT INTO doc_updates(doc_id, seq, data) VALUES(?,?,?)`, "workbook", seq, []byte("opid-000a small spreadsheet diff, about sixty bytes long....."))
			_, e2 := tx.Exec(`UPDATE docs SET seq = ?, updated = ? WHERE id = ?`, seq, 1_797_000_000+seq, "workbook")
			if e1 != nil || e2 != nil || tx.Commit() != nil {
				b.Fatal(e1, e2)
			}
		}
		b.Run(layout+"/edit", func(b *testing.B) {
			for i := 0; i < b.N; i++ {
				edit(i)
			}
			logged(b, edit)
		})
		// The statement handleDocUpdate runs for a new title, which is rarely
		// as long as the one before.
		rename := func(i int) {
			mustExec(b, w, `UPDATE docs SET title = ?, updated = ? WHERE id = ?`, "Workbook"+strings.Repeat(", revised", i%4), 1_797_000_000+i, "workbook")
		}
		b.Run(layout+"/rename", func(b *testing.B) {
			for i := 0; i < b.N; i++ {
				rename(i)
			}
			logged(b, rename)
		})
		w.Close()
		r.Close()
	}
}

// How long the move takes and what it needs on disk, for OS_BENCH_SNAP_MB
// megabytes of snapshots (default 256) of 200 KB each with one of 48 MB.
//
//	OS_BENCH_SNAP_MB=1024 go test -run '^$' -bench SnapMove -benchtime 1x
func BenchmarkSnapMove(b *testing.B) {
	mb := 256
	fmt.Sscan(os.Getenv("OS_BENCH_SNAP_MB"), &mb)
	const each = 200 << 10
	for i := 0; i < b.N; i++ {
		b.StopTimer()
		dir := b.TempDir()
		w, r := oldDB(b, dir)
		mustExec(b, w, `INSERT INTO docs(id, org_id, owner_id, kind, created, updated, snap, snap_seq, seq, folder_id) VALUES('largest', 'o1', 'u1', 'sheet', 1, 1, ?, 1, 1, 'folder1')`, snapBytes(-1, 48<<20))
		total := int64(48 << 20)
		for n := 0; total < int64(mb)<<20; n++ {
			mustExec(b, w, `INSERT INTO docs(id, org_id, owner_id, kind, created, updated, snap, snap_seq, seq, folder_id) VALUES(?, 'o1', 'u1', 'doc', 1, 1, ?, 1, 1, 'folder1')`, fmt.Sprint("doc", n), snapBytes(n, each))
			total += each
		}
		mustExec(b, w, `PRAGMA wal_checkpoint(TRUNCATE)`)
		path := filepath.Join(dir, "opensuite.db")
		before := fileSize(b, path)
		var wal int64
		b.StartTimer()
		start := time.Now()
		if err := moveDocSnaps(w, snapBatch, func(int64, int64) { wal = max(wal, fileSize(b, path+"-wal")) }); err != nil {
			b.Fatal(err)
		}
		took := time.Since(start)
		b.StopTimer()
		b.ReportMetric(float64(total>>20)/took.Seconds(), "MB/s")
		b.ReportMetric(float64(before>>20), "file-MB-before")
		b.ReportMetric(float64(fileSize(b, path)>>20), "file-MB-after")
		b.ReportMetric(float64(wal>>20), "log-MB-peak")
		w.Close()
		r.Close()
	}
}
