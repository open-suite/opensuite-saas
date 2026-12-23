package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// edit frames an ordered update: the sequence it was built on, then id+data.
func edit(base uint64, payload string) []byte {
	return append(varint([]byte{msgEdit}, base), payload...)
}

// answer reads the server's reply to an update: an acknowledgement or a
// refusal, whichever comes.
func answer(t *testing.T, conn *websocket.Conn) (typ byte, body []byte) {
	t.Helper()
	for {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		_, msg, err := conn.Read(ctx)
		cancel()
		if err != nil {
			t.Fatalf("waiting for an answer: %v", err)
		}
		if msg[0] == msgAck || msg[0] == msgStale {
			return msg[0], msg[1:]
		}
	}
}

// hangUp closes connections and waits for their rooms to be let go.
func hangUp(conns ...*websocket.Conn) {
	for _, c := range conns {
		c.CloseNow()
	}
	time.Sleep(300 * time.Millisecond)
}

func head(t *testing.T, s *Server, doc string) (seq, snap, floor int64) {
	t.Helper()
	if err := s.r.QueryRow(`SELECT seq, coalesce((SELECT seq FROM doc_snaps WHERE doc_id = docs.id), 0), op_floor FROM docs WHERE id = ?`, doc).Scan(&seq, &snap, &floor); err != nil {
		t.Fatal(err)
	}
	return
}

// restart starts a second server on the first one's data, as a deploy or a
// crash would, and points the client at it.
func restart(t *testing.T, s *Server, old *httptest.Server, c *client) *Server {
	t.Helper()
	w, r, err := openDB(s.cfg.DataDir)
	if err != nil {
		t.Fatal(err)
	}
	s2 := &Server{cfg: s.cfg, w: w, r: r, lim: newLimiter(), http: &http.Client{Timeout: 5 * time.Second}}
	s2.hub = newHub(s2)
	s2.tls = newCertManager(s2)
	s2.engine = newContentEngine(s.cfg)
	ts := httptest.NewServer(s2.routes())
	t.Cleanup(func() { ts.Close(); w.Close(); r.Close() })
	from, _ := url.Parse(old.URL)
	to, _ := url.Parse(ts.URL)
	c.http.Jar.SetCookies(to, c.http.Jar.Cookies(from))
	c.base = ts.URL
	return s2
}

// A device holds an unconfirmed spreadsheet edit: the server stored it, but
// the acknowledgement never reached the page. Someone else folds the log past
// it and the room empties. The device opens the sheet again and resends the
// frame with its id. It must be recognised, not stored a second time (#52).
// The frames here are the ones an app from before msgEdit sends.
func TestSheetResendAfterCompaction(t *testing.T) {
	_, ts := newTestServer(t, nil)
	a := newClient(t, ts)
	a.signup("Alpha", "alice")
	var doc Doc
	a.do("POST", "/api/docs", map[string]string{"kind": "sheet"}, &doc)
	path := "/api/docs/" + doc.ID + "/sync"

	c1 := dial(t, a, path)
	next(t, c1, msgSynced)
	op := []byte("opid-001insert-row-5")
	send(t, c1, append([]byte{msgUpdate}, op...))
	if ack := next(t, c1, msgAck); ack[0] != 1 {
		t.Fatalf("first store at %d", ack[0])
	}
	c1.CloseNow()

	c2 := dial(t, a, path)
	if synced := next(t, c2, msgSynced); synced[0] != 1 {
		t.Fatalf("second device synced at %d", synced[0])
	}
	send(t, c2, append([]byte{msgSnapshot, 1}, []byte("STATE-WITH-ROW")...))
	time.Sleep(200 * time.Millisecond)
	c2.CloseNow()
	time.Sleep(300 * time.Millisecond) // the room is released

	c3 := dial(t, a, path+"?since=0")
	if base := next(t, c3, msgBase); base[0] != 1 || string(base[1:]) != "STATE-WITH-ROW" {
		t.Fatalf("reopen: base = %q", base)
	}
	next(t, c3, msgSynced)
	send(t, c3, append([]byte{msgUpdate}, op...))
	if ack := next(t, c3, msgAck); ack[0] != 1 {
		t.Errorf("the same edit is stored twice: inside the snapshot at 1, and again at %d", ack[0])
	}
}

// Ordered updates: each says what it was built on. A resend is recognised
// after the room emptied, after compaction and after a restart; ids are
// forgotten only beyond opKeep updates under the snapshot, and an update
// built further back than that is refused rather than guessed at.
func TestSheetEdits(t *testing.T) {
	defer func(n int64) { opKeep = n }(opKeep)
	opKeep = 2
	s, ts := newTestServer(t, nil)
	a := newClient(t, ts)
	a.signup("Alpha", "alice")
	var doc Doc
	a.do("POST", "/api/docs", map[string]string{"kind": "sheet"}, &doc)
	path := "/api/docs/" + doc.ID + "/sync"

	c1, c2 := dial(t, a, path), dial(t, a, path)
	next(t, c1, msgSynced)
	next(t, c2, msgSynced)
	send(t, c1, edit(0, "opid-001one"))
	if typ, ack := answer(t, c1); typ != msgAck || ack[0] != 1 || string(ack[1:]) != "opid-001" {
		t.Fatalf("first edit: type %d %q", typ, ack)
	}
	// Everyone else gets it as an ordinary update, without the base.
	if got := next(t, c2, msgUpdate); got[0] != 1 || string(got[1:]) != "opid-001one" {
		t.Errorf("fan-out = %q", got)
	}
	// Built on 0 while the head is 1 (the two crossed on the wire): it goes
	// at the head, as before.
	send(t, c2, edit(0, "opid-002two"))
	if typ, ack := answer(t, c2); typ != msgAck || ack[0] != 2 {
		t.Fatalf("crossing edit: type %d at %d", typ, ack[0])
	}
	// Built on a sequence the server has never had.
	send(t, c2, edit(9, "opid-bad?"))
	if typ, _ := answer(t, c2); typ != msgStale {
		t.Errorf("an edit built past the head: type %d, want a refusal", typ)
	}
	hangUp(c1, c2)

	// The room has emptied and the server restarts: the id is still known.
	s = restart(t, s, ts, a)
	c3 := dial(t, a, path+"?since=2")
	next(t, c3, msgSynced)
	send(t, c3, edit(0, "opid-001one"))
	if typ, ack := answer(t, c3); typ != msgAck || ack[0] != 1 {
		t.Errorf("resend after a restart: type %d at %d, want the acknowledgement of 1", typ, ack[0])
	}
	if seq, _, _ := head(t, s, doc.ID); seq != 2 {
		t.Fatalf("head at %d after a resend, want 2", seq)
	}

	// Four more edits and a snapshot at 6. With opKeep 2 the ids of 5 and 6
	// stay under it; 1 to 4 are forgotten and the floor is 4.
	for i, p := range []string{"opid-003c", "opid-004d", "opid-005e", "opid-006f"} {
		send(t, c3, edit(uint64(2+i), p))
		answer(t, c3)
	}
	send(t, c3, append([]byte{msgSnapshot, 6}, "STATE-AT-6"...))
	send(t, c3, edit(6, "opid-007g")) // answered once the snapshot is in
	answer(t, c3)
	if seq, snap, floor := head(t, s, doc.ID); seq != 7 || snap != 6 || floor != 4 {
		t.Fatalf("seq %d, snapshot %d, floor %d; want 7, 6, 4", seq, snap, floor)
	}
	hangUp(c3)

	c4 := dial(t, a, path+"?since=7")
	next(t, c4, msgSynced)
	for _, x := range []struct {
		frame []byte
		typ   byte
		seq   byte
		why   string
	}{
		{edit(4, "opid-005e"), msgAck, 5, "an id folded into the snapshot is still recognised"},
		{edit(4, "opidnewA."), msgAck, 8, "built on the floor and unknown: never stored, so it is stored now"},
		{edit(3, "opidnewB."), msgStale, 0, "built below the floor and unknown: it may have been stored once"},
		{edit(0, "opid-001one"), msgStale, 0, "a forgotten id built below the floor is not stored again"},
		{edit(8, "opidnewB."), msgStale, 0, "an update refused once stays refused, whatever base it claims later"},
		{edit(8, "opidnewC."), msgAck, 9, "edits go on"},
	} {
		send(t, c4, x.frame)
		typ, body := answer(t, c4)
		if typ != x.typ || (typ == msgAck && body[0] != x.seq) {
			t.Errorf("%s: type %d, body %q", x.why, typ, body)
		}
	}
	hangUp(c4)

	// An app from before msgEdit sends msgUpdate. Its base is what its
	// connection resumed from.
	old := dial(t, a, path+"?since=3")
	next(t, old, msgSynced)
	send(t, old, append([]byte{msgUpdate}, "opidoldAheld-for-weeks"...))
	if typ, _ := answer(t, old); typ != msgStale {
		t.Errorf("an old app resuming below the floor: type %d, want a refusal", typ)
	}
	send(t, old, append([]byte{msgUpdate}, "opid-005e"...))
	if typ, ack := answer(t, old); typ != msgAck || ack[0] != 5 {
		t.Errorf("an old app's resend of a known id: type %d at %d", typ, ack[0])
	}
	hangUp(old)
	// It ignores the refusal and sends the same frame on its next connection.
	old = dial(t, a, path+"?since=9")
	next(t, old, msgSynced)
	send(t, old, append([]byte{msgUpdate}, "opidoldAheld-for-weeks"...))
	if typ, _ := answer(t, old); typ != msgStale {
		t.Errorf("an old app's refused edit, sent again from a newer connection: type %d, want a refusal", typ)
	}
	send(t, old, append([]byte{msgUpdate}, "opidoldBtyped-now"...))
	if typ, ack := answer(t, old); typ != msgAck || ack[0] != 10 {
		t.Errorf("an old app's new edit: type %d at %d, want stored at 10", typ, ack[0])
	}
	var ids int
	s.r.QueryRow(`SELECT count(*) FROM doc_ops WHERE doc_id = ?`, doc.ID).Scan(&ids)
	if ids != 9 { // 5 to 10, and the three refusals since the snapshot
		t.Errorf("%d ids remembered, want 9", ids)
	}

	// Deleting the document takes its ids along.
	a.do("DELETE", "/api/docs/"+doc.ID, nil, nil)
	s.r.QueryRow(`SELECT count(*) FROM doc_ops WHERE doc_id = ?`, doc.ID).Scan(&ids)
	if ids != 0 {
		t.Errorf("%d ids left behind by a deleted document", ids)
	}
}

// A version restore replaces the state. An edit a device made before it and
// never got stored must not land on the restored sheet; one that had been
// stored is acknowledged.
func TestSheetEditsAcrossRestore(t *testing.T) {
	_, ts := newTestServer(t, nil)
	a := newClient(t, ts)
	a.signup("Alpha", "alice")
	var doc Doc
	a.do("POST", "/api/docs", map[string]string{"kind": "sheet"}, &doc)
	base := "/api/docs/" + doc.ID
	c1 := dial(t, a, base+"/sync")
	next(t, c1, msgSynced)
	send(t, c1, edit(0, "opid-001one"))
	answer(t, c1)
	var v struct{ ID string }
	a.do("POST", base+"/versions", map[string]string{"name": "Good"}, &v)
	send(t, c1, edit(1, "opid-002two"))
	answer(t, c1)
	if code := a.do("POST", base+"/versions/"+v.ID+"/restore", nil, nil); code != 200 {
		t.Fatalf("restore: %d", code)
	}
	// The restore: base at 3, the version's one update at 4.
	if got := next(t, c1, msgBase); got[0] != 3 {
		t.Fatalf("restore base at %d", got[0])
	}
	next(t, c1, msgUpdate)
	for _, x := range []struct {
		frame []byte
		typ   byte
		seq   byte
		why   string
	}{
		{edit(2, "opid-lost"), msgStale, 0, "an unstored edit built on the replaced state"},
		{edit(1, "opid-002two"), msgAck, 2, "an edit stored before the restore"},
		{edit(0, "opid-001one"), msgAck, 4, "an edit that is part of the restored version, at its new sequence"},
		{edit(4, "opid-next"), msgAck, 5, "an edit built on the restored state"},
	} {
		send(t, c1, x.frame)
		typ, body := answer(t, c1)
		if typ != x.typ || (typ == msgAck && body[0] != x.seq) {
			t.Errorf("%s: type %d, body %q", x.why, typ, body)
		}
	}
}

// Text documents and slides are Yjs: no base, never refused, and a resend
// is still recognised once the room has emptied.
func TestTextDocUpdatesHaveNoFloor(t *testing.T) {
	defer func(n int64) { opKeep = n }(opKeep)
	opKeep = 1
	s, ts := newTestServer(t, nil)
	a := newClient(t, ts)
	a.signup("Alpha", "alice")
	for _, kind := range []string{"doc", "slides"} {
		var doc Doc
		a.do("POST", "/api/docs", map[string]string{"kind": kind}, &doc)
		path := "/api/docs/" + doc.ID + "/sync"
		c1 := dial(t, a, path)
		next(t, c1, msgSynced)
		for _, p := range []string{"opid-001a", "opid-002b", "opid-003c"} {
			send(t, c1, append([]byte{msgUpdate}, p...))
			answer(t, c1)
		}
		send(t, c1, append([]byte{msgSnapshot, 3}, "MERGED"...))
		time.Sleep(100 * time.Millisecond)
		hangUp(c1)
		if _, snap, floor := head(t, s, doc.ID); snap != 3 || floor != 2 {
			t.Fatalf("%s: snapshot %d, floor %d", kind, snap, floor)
		}
		// A device far behind: its update merges wherever it lands.
		c2 := dial(t, a, path+"?since=0")
		next(t, c2, msgSynced)
		send(t, c2, append([]byte{msgUpdate}, "opid-004typed-offline"...))
		if typ, ack := answer(t, c2); typ != msgAck || ack[0] != 4 {
			t.Errorf("%s: an update from a device behind the floor: type %d at %d, want stored at 4", kind, typ, ack[0])
		}
		send(t, c2, append([]byte{msgUpdate}, "opid-003c"...))
		if typ, ack := answer(t, c2); typ != msgAck || ack[0] != 3 {
			t.Errorf("%s: resend: type %d at %d, want the acknowledgement of 3", kind, typ, ack[0])
		}
		hangUp(c2)
	}
}

// A database from before doc_ops: the ids in the logs are remembered and
// each document's floor is where its log begins.
func TestDocOpsMigration(t *testing.T) {
	dir := t.TempDir()
	w, r, err := openDB(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, q := range []string{
		`DROP TABLE doc_ops`,
		`ALTER TABLE docs DROP COLUMN op_floor`,
		`INSERT INTO orgs(id, name, created) VALUES('o', 'Org', 1)`,
		// A sheet compacted at 5 with two updates since, one never edited
		// since its import, a new empty one, and a log whose document is gone.
		`INSERT INTO docs(id, org_id, owner_id, kind, created, updated, seq) VALUES('folded', 'o', 'u', 'sheet', 1, 1, 7)`,
		`INSERT INTO docs(id, org_id, owner_id, kind, created, updated, seq) VALUES('import', 'o', 'u', 'sheet', 1, 1, 1)`,
		`INSERT INTO docs(id, org_id, owner_id, kind, created, updated) VALUES('empty', 'o', 'u', 'sheet', 1, 1)`,
		`INSERT INTO doc_updates(doc_id, seq, data) VALUES('folded', 6, CAST('opid-006x' AS BLOB)), ('folded', 7, CAST('opid-007y' AS BLOB)), ('gone', 1, CAST('opid-001z' AS BLOB))`,
	} {
		if _, err := w.Exec(q); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
	w.Close()
	r.Close()
	w, r, err = openDB(dir)
	if err != nil {
		t.Fatal(err)
	}
	for doc, want := range map[string]int64{"folded": 5, "import": 1, "empty": 0} {
		var floor int64
		r.QueryRow(`SELECT op_floor FROM docs WHERE id = ?`, doc).Scan(&floor)
		if floor != want {
			t.Errorf("%s: floor %d, want %d", doc, floor, want)
		}
	}
	var seq int64
	if r.QueryRow(`SELECT seq FROM doc_ops WHERE doc_id = 'folded' AND op = ?`, []byte("opid-007")).Scan(&seq) != nil || seq != 7 {
		t.Errorf("the id of a logged update was not remembered (seq %d)", seq)
	}
	var n int
	r.QueryRow(`SELECT count(*) FROM doc_ops`).Scan(&n)
	if n != 2 {
		t.Errorf("%d ids after the migration, want 2", n)
	}
	// Opening it again changes nothing.
	w.Close()
	r.Close()
	if w, r, err = openDB(dir); err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	defer r.Close()
	r.QueryRow(`SELECT count(*) FROM doc_ops`).Scan(&n)
	if n != 2 {
		t.Errorf("%d ids after a second start, want 2", n)
	}
}

// An API write to a spreadsheet is stored only on the state the engine made
// it from; a text document takes it whatever came in between.
func TestWriteUpdateComparesSequence(t *testing.T) {
	s, ts := newTestServer(t, nil)
	a := newClient(t, ts)
	a.signup("Alpha", "alice")
	u := s.userByID(a.me())
	var sheet, text Doc
	a.do("POST", "/api/docs", map[string]string{"kind": "sheet"}, &sheet)
	a.do("POST", "/api/docs", map[string]string{"kind": "doc"}, &text)
	const update = "ZGlmZg==" // "diff"

	_, at, found := s.docState(sheet.ID)
	if !found || at != 0 {
		t.Fatalf("state of a new sheet: found %v at %d", found, at)
	}
	// A browser's edit lands while the engine is working on that state.
	conn := dial(t, a, "/api/docs/"+sheet.ID+"/sync")
	next(t, conn, msgSynced)
	send(t, conn, edit(0, "opid-001typed"))
	answer(t, conn)
	if s.writeUpdate(u, sheet.ID, update, nil, at) {
		t.Fatal("a write made from sequence 0 was stored on a sheet at sequence 1")
	}
	if seq, _, _ := head(t, s, sheet.ID); seq != 1 {
		t.Fatalf("head at %d", seq)
	}
	_, at, _ = s.docState(sheet.ID)
	if !s.writeUpdate(u, sheet.ID, update, nil, at) {
		t.Fatal("a write made from the current state was refused")
	}
	if got := next(t, conn, msgUpdate); got[0] != 2 || string(got[9:]) != "diff" {
		t.Errorf("the open browser got %q", got)
	}

	_, at, _ = s.docState(text.ID)
	s.writeUpdate(u, text.ID, update, nil, at)
	if !s.writeUpdate(u, text.ID, update, nil, at) {
		t.Error("a text document refused a write made from an older state")
	}
	if seq, _, _ := head(t, s, text.ID); seq != 2 {
		t.Errorf("text document at %d, want 2", seq)
	}
}

// Two API calls on one spreadsheet at once come out as if one had followed
// the other. Made from the same state, the replace would write "coffee" at
// the row the insert has just moved "tea" away from, leaving both.
func TestContentSheetParallelWrites(t *testing.T) {
	ts, _, tok := withEngine(t)
	for round := 0; round < 6; round++ {
		var doc docOut
		bearer(t, ts, tok, "POST", "/api/v1/documents", map[string]any{"kind": "sheet", "title": "Drinks", "content": "Drink\ntea\n"}, &doc)
		ops := func(op map[string]any) int {
			return bearer(t, ts, tok, "POST", "/api/v1/documents/"+doc.ID+"/sheet-ops", map[string]any{"ops": []map[string]any{op}}, nil)
		}
		var wg sync.WaitGroup
		codes := make([]int, 2)
		wg.Add(2)
		go func() { defer wg.Done(); codes[0] = ops(map[string]any{"op": "insertRows", "at": 1, "count": 1}) }()
		go func() { defer wg.Done(); codes[1] = ops(map[string]any{"op": "replace", "find": "tea", "replace": "coffee"}) }()
		wg.Wait()
		if codes[0] != 200 || codes[1] != 200 {
			t.Fatalf("round %d: %v", round, codes)
		}
		var cells struct{ Values [][]string }
		bearer(t, ts, tok, "GET", "/api/v1/documents/"+doc.ID+"/cells?range=A1:A4", nil, &cells)
		got := ""
		for _, row := range cells.Values {
			got += row[0] + "|"
		}
		if got != "|Drink|coffee||" {
			t.Fatalf("round %d: column A = %q, want an empty row, Drink, coffee", round, got)
		}
	}
}
