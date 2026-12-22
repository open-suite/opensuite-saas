package main

import (
	"testing"
	"time"
)

// A device holds an unconfirmed spreadsheet edit: the server stored it, but
// the acknowledgement never reached the page. Someone else folds the log past
// it and the room empties. The device opens the sheet again and resends the
// frame with its id. It must be recognised, not stored a second time (#52).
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
