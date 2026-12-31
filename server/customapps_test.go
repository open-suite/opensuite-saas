package main

import (
	"fmt"
	"testing"
)

func TestCustomAppsPermissionsAndDeltaSync(t *testing.T) {
	_, ts := newTestServer(t, nil)

	// Org A: owner Alice, member Bob (editor on board tab only), member Carol (viewer on all tabs)
	alice := newClient(t, ts)
	alice.signup("Alpha", "alice")

	var bobRes map[string]any
	if st := alice.do("POST", "/api/admin/users", map[string]any{
		"name": "Bob", "username": "bob", "role": "member",
	}, &bobRes); st != 200 {
		t.Fatalf("create bob: %d %v", st, bobRes)
	}
	bobID := bobRes["id"].(string)
	bob := newClient(t, ts)
	bob.login("bob@office.test", bobRes["password"].(string))
	bob.do("POST", "/api/account/password", map[string]any{"password": "bob-new-password-123"}, nil)

	var carolRes map[string]any
	if st := alice.do("POST", "/api/admin/users", map[string]any{
		"name": "Carol", "username": "carol", "role": "member",
	}, &carolRes); st != 200 {
		t.Fatalf("create carol: %d %v", st, carolRes)
	}
	carolID := carolRes["id"].(string)
	carol := newClient(t, ts)
	carol.login("carol@office.test", carolRes["password"].(string))
	carol.do("POST", "/api/account/password", map[string]any{"password": "carol-new-password-123"}, nil)

	// Org B: owner Dave (for cross-org isolation checks)
	dave := newClient(t, ts)
	dave.signup("Beta", "dave")

	// 1. Disabled by default: even org owner Alice gets 403
	if st := alice.do("GET", "/api/apps/boards/records", nil, nil); st != 403 {
		t.Fatalf("expected 403 when disabled, got %d", st)
	}

	// Non-admin cannot toggle apps
	if st := bob.do("PUT", "/api/admin/apps/boards", map[string]any{"enabled": true}, nil); st != 403 {
		t.Fatalf("expected 403 for non-admin toggle, got %d", st)
	}

	// Enable boards in Org A
	if st := alice.do("PUT", "/api/admin/apps/boards", map[string]any{"enabled": true}, nil); st != 200 {
		t.Fatalf("enable boards: %d", st)
	}

	// Alice sees boards in /api/boot, Bob does not yet
	var bootA, bootB map[string]any
	alice.do("GET", "/api/boot?docs=0", nil, &bootA)
	if apps, _ := bootA["apps"].([]any); len(apps) != 1 {
		t.Fatalf("expected 1 app in alice boot, got %v", bootA["apps"])
	}
	bob.do("GET", "/api/boot?docs=0", nil, &bootB)
	if apps, _ := bootB["apps"].([]any); len(apps) != 0 {
		t.Fatalf("expected 0 apps in bob boot before grant, got %v", bootB["apps"])
	}

	// Grant Bob editor on "board" tab only, Carol viewer on all tabs
	if st := alice.do("PUT", "/api/admin/apps/boards/access", map[string]any{
		"principalType": "user", "principalId": bobID, "role": "editor", "tabs": []string{"board"},
	}, nil); st != 200 {
		t.Fatalf("grant bob: %d", st)
	}
	if st := alice.do("PUT", "/api/admin/apps/boards/access", map[string]any{
		"principalType": "user", "principalId": carolID, "role": "viewer", "tabs": []string{"*"},
	}, nil); st != 200 {
		t.Fatalf("grant carol: %d", st)
	}

	// Cross-org: Alice cannot grant access to Dave
	var daveBoot map[string]any
	dave.do("GET", "/api/boot?docs=0", nil, &daveBoot)
	daveID := daveBoot["user"].(map[string]any)["id"].(string)
	if st := alice.do("PUT", "/api/admin/apps/boards/access", map[string]any{
		"principalType": "user", "principalId": daveID, "role": "editor", "tabs": []string{"*"},
	}, nil); st != 404 {
		t.Fatalf("expected 404 granting cross-org user, got %d", st)
	}

	// Alice creates one record in "board" and one in "backlog"
	var rec1, rec2 map[string]any
	if st := alice.do("POST", "/api/apps/boards/records", map[string]any{
		"id": "card_1", "collection": "cards", "tab": "board", "data": map[string]any{"title": "Ship custom apps"},
	}, &rec1); st != 200 {
		t.Fatalf("create card_1: %d %v", st, rec1)
	}
	if st := alice.do("POST", "/api/apps/boards/records", map[string]any{
		"id": "card_2", "collection": "cards", "tab": "backlog", "data": map[string]any{"title": "Secret roadmap"},
	}, &rec2); st != 200 {
		t.Fatalf("create card_2: %d %v", st, rec2)
	}

	// Bob only sees card_1 ("board"), NOT card_2 ("backlog")
	var bobList map[string]any
	if st := bob.do("GET", "/api/apps/boards/records", nil, &bobList); st != 200 {
		t.Fatalf("bob list: %d", st)
	}
	recs := bobList["records"].([]any)
	if len(recs) != 1 || recs[0].(map[string]any)["id"] != "card_1" {
		t.Fatalf("bob should only see card_1, got %v", recs)
	}

	// Bob cannot query backlog tab or create/update in backlog
	if st := bob.do("GET", "/api/apps/boards/records?tab=backlog", nil, nil); st != 403 {
		t.Fatalf("expected 403 querying forbidden tab, got %d", st)
	}
	if st := bob.do("POST", "/api/apps/boards/records", map[string]any{
		"collection": "cards", "tab": "backlog", "data": map[string]any{"title": "Nope"},
	}, nil); st != 403 {
		t.Fatalf("expected 403 creating in forbidden tab, got %d", st)
	}
	if st := bob.do("PATCH", "/api/apps/boards/records/card_1", map[string]any{
		"tab": "backlog",
	}, nil); st != 403 {
		t.Fatalf("expected 403 moving record to forbidden tab, got %d", st)
	}

	// Bob CAN update card_1 in "board"
	var upd map[string]any
	if st := bob.do("PATCH", "/api/apps/boards/records/card_1", map[string]any{
		"data": map[string]any{"title": "Ship custom apps fast"},
	}, &upd); st != 200 {
		t.Fatalf("bob update card_1: %d %v", st, upd)
	}

	// Carol (viewer) sees both records, but gets 403 on write/delete
	var carolList map[string]any
	if st := carol.do("GET", "/api/apps/boards/records", nil, &carolList); st != 200 || len(carolList["records"].([]any)) != 2 {
		t.Fatalf("carol should see 2 records, got %d %v", st, carolList)
	}
	if st := carol.do("POST", "/api/apps/boards/records", map[string]any{
		"collection": "cards", "tab": "board", "data": map[string]any{"title": "No write"},
	}, nil); st != 403 {
		t.Fatalf("expected 403 for viewer create, got %d", st)
	}
	if st := carol.do("DELETE", "/api/apps/boards/records/card_1", nil, nil); st != 403 {
		t.Fatalf("expected 403 for viewer delete, got %d", st)
	}

	// Delta sync (?since=): caught up returns unchanged: true
	seq := int64(carolList["seq"].(float64))
	var delta0 map[string]any
	if st := carol.do("GET", fmt.Sprintf("/api/apps/boards/records?since=%d", seq), nil, &delta0); st != 200 || delta0["unchanged"] != true {
		t.Fatalf("expected unchanged delta, got %d %v", st, delta0)
	}

	// Delete card_1 -> delta returns gone: ["card_1"]
	if st := alice.do("DELETE", "/api/apps/boards/records/card_1", nil, nil); st != 200 {
		t.Fatalf("delete card_1: %d", st)
	}
	var delta1 map[string]any
	if st := carol.do("GET", fmt.Sprintf("/api/apps/boards/records?since=%d", seq), nil, &delta1); st != 200 {
		t.Fatalf("delta after delete: %d", st)
	}
	gone := delta1["gone"].([]any)
	if len(gone) != 1 || gone[0] != "card_1" {
		t.Fatalf("expected gone=[card_1], got %v", delta1)
	}

	// Org B (Dave) enables boards and sees 0 records from Org A
	dave.do("PUT", "/api/admin/apps/boards", map[string]any{"enabled": true}, nil)
	var daveList map[string]any
	if st := dave.do("GET", "/api/apps/boards/records", nil, &daveList); st != 200 || len(daveList["records"].([]any)) != 0 {
		t.Fatalf("org isolation failed: dave saw %v", daveList)
	}
}
