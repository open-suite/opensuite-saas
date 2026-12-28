package main

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func dialDocWS(t *testing.T, c *client, base, docID string) *websocket.Conn {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	wsURL := "ws" + strings.TrimPrefix(base, "http") + "/api/docs/" + docID + "/sync"
	conn, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{HTTPClient: c.http})
	if err != nil {
		t.Fatalf("dial %s: %v", wsURL, err)
	}
	// Drain initial hello/synced messages
	for i := 0; i < 2; i++ {
		if _, _, err := conn.Read(ctx); err != nil {
			t.Fatalf("read initial frame %d: %v", i, err)
		}
	}
	return conn
}

func expectClosed(t *testing.T, conn *websocket.Conn, label string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	for {
		_, _, err := conn.Read(ctx)
		if err != nil {
			return
		}
	}
}

// TestWSRevocation verifies that active document WebSockets are closed
// immediately when a user is suspended, a document is deleted, or a parent
// folder is unshared (#91).
func TestWSRevocation(t *testing.T) {
	_, ts := newTestServer(t, nil)
	alice := newClient(t, ts)
	alice.signup("Alpha", "alice")

	var bobMade struct{ ID, Password string }
	if code := alice.do("POST", "/api/admin/users", map[string]string{"name": "Bob", "username": "bob"}, &bobMade); code != 200 {
		t.Fatalf("create bob: %d", code)
	}
	bob := newClient(t, ts)
	if code := bob.do("POST", "/api/login", map[string]string{"email": "bob", "password": bobMade.Password}, nil); code != 200 {
		t.Fatalf("bob login: %d", code)
	}

	// 1. Org-wide doc: suspending Bob closes his live WebSocket.
	var doc1 struct{ ID string }
	if code := alice.do("POST", "/api/docs", map[string]any{"title": "Org Doc", "kind": "doc"}, &doc1); code != 200 {
		t.Fatalf("create doc1: %d", code)
	}
	if code := alice.do("PATCH", "/api/docs/"+doc1.ID, map[string]any{"access": "org"}, nil); code != 200 {
		t.Fatalf("share doc1: %d", code)
	}
	conn1 := dialDocWS(t, bob, ts.URL, doc1.ID)
	defer conn1.CloseNow()

	if code := alice.do("PATCH", "/api/admin/users/"+bobMade.ID, map[string]any{"status": "suspended"}, nil); code != 200 {
		t.Fatalf("suspend bob: %d", code)
	}
	expectClosed(t, conn1, "suspend bob")

	// Reactivate Bob for remaining checks.
	if code := alice.do("PATCH", "/api/admin/users/"+bobMade.ID, map[string]any{"status": "active"}, nil); code != 200 {
		t.Fatalf("reactivate bob: %d", code)
	}
	if code := bob.do("POST", "/api/login", map[string]string{"email": "bob", "password": bobMade.Password}, nil); code != 200 {
		t.Fatalf("bob relogin: %d", code)
	}

	// 2. Deleting a doc closes active WebSockets.
	conn2 := dialDocWS(t, bob, ts.URL, doc1.ID)
	defer conn2.CloseNow()
	if code := alice.do("DELETE", "/api/docs/"+doc1.ID, nil, nil); code != 200 {
		t.Fatalf("delete doc1: %d", code)
	}
	expectClosed(t, conn2, "delete doc")

	// 3. Unsharing a parent folder closes Bob's WebSocket to a doc inside it.
	var folder struct{ ID string }
	if code := alice.do("POST", "/api/files/folders", map[string]any{"name": "Shared"}, &folder); code != 200 {
		t.Fatalf("create folder: %d", code)
	}
	if code := alice.do("PATCH", "/api/files/"+folder.ID, map[string]any{"access": "org"}, nil); code != 200 {
		t.Fatalf("share folder: %d", code)
	}
	var doc2 struct{ ID string }
	if code := alice.do("POST", "/api/docs", map[string]any{"title": "Inside", "kind": "doc", "folder": folder.ID}, &doc2); code != 200 {
		t.Fatalf("create doc2: %d", code)
	}
	conn3 := dialDocWS(t, bob, ts.URL, doc2.ID)
	defer conn3.CloseNow()
	if code := alice.do("PATCH", "/api/files/"+folder.ID, map[string]any{"access": "private"}, nil); code != 200 {
		t.Fatalf("unshare folder: %d", code)
	}
	expectClosed(t, conn3, "unshare folder")
}
