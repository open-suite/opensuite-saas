package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
)

// fakeRoom is as much of the chat engine as sending and reading messages
// takes: uploads get addresses, and what is sent is read back.
type fakeRoom struct {
	sync.Mutex
	uploads int
	sent    []map[string]any
}

func (f *fakeRoom) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.Lock()
	defer f.Unlock()
	w.Header().Set("Content-Type", "application/json")
	switch {
	case strings.HasSuffix(r.URL.Path, "/login"):
		w.Write([]byte(`{"access_token":"tok","user_id":"@x:office.test"}`))
	case strings.HasSuffix(r.URL.Path, "/upload"):
		f.uploads++
		json.NewEncoder(w).Encode(map[string]string{"content_uri": "mxc://office.test/m" + itoa(f.uploads)})
	case strings.Contains(r.URL.Path, "/send/m.room.message/"):
		var c map[string]any
		json.NewDecoder(r.Body).Decode(&c)
		f.sent = append(f.sent, c)
		json.NewEncoder(w).Encode(map[string]string{"event_id": "$e" + itoa(len(f.sent))})
	case strings.HasSuffix(r.URL.Path, "/messages"):
		chunk := []map[string]any{}
		for i := len(f.sent) - 1; i >= 0; i-- {
			chunk = append(chunk, map[string]any{"event_id": "$e" + itoa(i+1), "type": "m.room.message", "sender": "@x:office.test", "content": f.sent[i]})
		}
		json.NewEncoder(w).Encode(map[string]any{"chunk": chunk})
	default:
		w.Write([]byte(`{}`))
	}
}

// A message sent through the API carries a text and any number of files as
// one event, and is read back the same way.
func TestChatMessageWithFiles(t *testing.T) {
	room := &fakeRoom{}
	engine := httptest.NewServer(room)
	defer engine.Close()
	s, ts := newTestServer(t, func(c *Config) { c.MatrixURL, c.MatrixSecret = engine.URL, "chat-secret" })
	a := newClient(t, ts)
	a.signup("Alpha", "alice")
	tok := a.token("script", false)
	var u User
	s.r.QueryRow(`SELECT id, org_id FROM users LIMIT 1`).Scan(&u.ID, &u.OrgID)
	file := func(name, mime string) string {
		id := newID(10)
		if _, err := s.w.Exec(`INSERT INTO nodes (id, org_id, owner_id, kind, name, mime, size, created, updated) VALUES (?, ?, ?, 'file', ?, ?, 4, 1, 1)`, id, u.OrgID, u.ID, name, mime); err != nil {
			t.Fatal(err)
		}
		os.MkdirAll(s.filePath(id)[:strings.LastIndex(s.filePath(id), "/")], 0o755)
		if err := os.WriteFile(s.filePath(id), []byte("data"), 0o600); err != nil {
			t.Fatal(err)
		}
		return id
	}
	one, two := file("a.png", "image/png"), file("plan.pdf", "application/pdf")
	const path = "/api/v1/chat/rooms/!r:office.test/messages"

	if code := bearer(t, ts, tok, "POST", path, map[string]any{"text": "Both", "fileIds": []string{one, two}}, nil); code != 200 {
		t.Fatalf("two files and a text: %d", code)
	}
	if code := bearer(t, ts, tok, "POST", path, map[string]any{"text": "Look", "fileIds": []string{one}}, nil); code != 200 {
		t.Fatalf("one file and a text: %d", code)
	}
	if code := bearer(t, ts, tok, "POST", path, map[string]any{"fileIds": []string{one, two}}, nil); code != 200 {
		t.Fatalf("files without a text: %d", code)
	}
	if code := bearer(t, ts, tok, "POST", "/api/v1/chat/rooms/!r:office.test/files?caption=Here", map[string]any{"fileId": two}, nil); code != 200 {
		t.Fatalf("a file with a caption: %d", code)
	}
	if len(room.sent) != 4 {
		t.Fatalf("%d events for 4 messages", len(room.sent))
	}
	if c := room.sent[0]; c["msgtype"] != chatGallery || c["body"] != "Both" || len(c["itemtypes"].([]any)) != 2 {
		t.Errorf("two files: %v", c)
	}
	if c := room.sent[1]; c["msgtype"] != "m.image" || c["body"] != "Look" || c["filename"] != "a.png" {
		t.Errorf("one file: %v", c)
	}
	if c := room.sent[2]; c["body"] != "a.png, plan.pdf" {
		t.Errorf("no text: %v", c)
	}

	// Nothing is uploaded or sent unless every file can be.
	uploads := room.uploads
	for _, bad := range []map[string]any{{"text": "x", "fileIds": []string{one, "nope"}}, {"text": " "}, {"fileIds": make([]string, chatMaxFiles+1)}} {
		if code := bearer(t, ts, tok, "POST", path, bad, nil); code < 400 {
			t.Errorf("%v was accepted", bad)
		}
	}
	if room.uploads != uploads || len(room.sent) != 4 {
		t.Error("a refused message left something behind")
	}

	var page struct{ Items []chatMessage }
	bearer(t, ts, tok, "GET", path, nil, &page)
	if len(page.Items) != 4 {
		t.Fatalf("read back %d messages", len(page.Items))
	}
	if m := page.Items[3]; m.Text != "Both" || len(m.Files) != 2 || m.Files[1]["name"] != "plan.pdf" || m.File["name"] != "a.png" {
		t.Errorf("two files read back as %+v", m)
	}
	if m := page.Items[1]; m.Text != "" || len(m.Files) != 2 {
		t.Errorf("files without a text read back as %+v", m)
	}
	if m := page.Items[0]; m.Text != "Here" || m.File["name"] != "plan.pdf" {
		t.Errorf("a captioned file read back as %+v", m)
	}
}

// What a notification says of a message.
func TestChatLine(t *testing.T) {
	pic := map[string]any{"itemtype": "m.image", "body": "a.png", "url": "mxc://s/1"}
	pdf := map[string]any{"itemtype": "m.file", "body": "plan.pdf", "url": "mxc://s/2"}
	for _, c := range []struct {
		want    string
		content map[string]any
	}{
		{"Lunch?", map[string]any{"msgtype": "m.text", "body": " Lunch? "}},
		{"Sent a photo", map[string]any{"msgtype": "m.image", "body": "a.png", "url": "mxc://s/1"}},
		{"Sent a photo: Look", map[string]any{"msgtype": "m.image", "body": "Look", "filename": "a.png", "url": "mxc://s/1"}},
		{"Sent a file: plan.pdf", map[string]any{"msgtype": "m.file", "body": "plan.pdf", "url": "mxc://s/1"}},
		{"Sent 2 photos: Both", map[string]any{"msgtype": chatGallery, "body": "Both", "itemtypes": []any{pic, pic}}},
		{"Sent 2 photos", map[string]any{"msgtype": chatGallery, "body": "a.png, a.png", "itemtypes": []any{pic, pic}}},
		{"Sent 2 files", map[string]any{"msgtype": "m.gallery", "body": "a.png, plan.pdf", "itemtypes": []any{pic, pdf}}},
		{"odd", map[string]any{"msgtype": "m.gallery", "body": "odd", "itemtypes": "no"}},
		{"", map[string]any{}},
	} {
		if got := chatLine(c.content); got != c.want {
			t.Errorf("%v: %q, want %q", c.content, got, c.want)
		}
	}
}
