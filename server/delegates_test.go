package main

import (
	"strings"
	"testing"
)

// A person's mailbox opened to a colleague: shared read-only in the engine,
// reached with ?group=<owner>, refused for anything but reading and marking
// read, managed only by the owner and administrators, and closed again.
func TestMailDelegation(t *testing.T) {
	o := newGroupOrg(t)
	bob, carol := o.ids["bob"], o.ids["carol"]
	path := "/api/v1/people/" + bob + "/mail-readers/" + carol

	// Only bob himself and the organisation's administrators choose.
	if code := o.carol.do("PUT", path, nil, nil); code != 403 {
		t.Errorf("carol opening bob's mail to herself: %d, want 403", code)
	}
	if code := o.jmap(o.carol, bob, "Email/get", map[string]any{"ids": []string{"x"}}); code != 404 {
		t.Errorf("carol reading bob's mail before: %d, want 404", code)
	}
	o.engine.take()
	var out struct{ Readers []string }
	if code := o.alice.do("PUT", path, nil, &out); code != 200 || len(out.Readers) != 1 || out.Readers[0] != carol {
		t.Fatalf("admin opening bob's mail to carol: %d %+v", code, out)
	}
	var shared bool
	for _, c := range o.engine.take() {
		shared = shared || (c.name == "Mailbox/set" && string(c.args["accountId"]) == `"m-bob"` &&
			strings.Contains(string(c.args["update"]), `"shareWith/m-carol":{"mayReadItems":true,"maySetSeen":true}`))
	}
	if !shared {
		t.Error("bob's folders were not shared with carol in the engine")
	}
	if code := o.bob.do("PUT", "/api/v1/people/"+bob+"/mail-readers/"+bob, nil, nil); code != 400 {
		t.Errorf("bob reading his own mail as a delegate: %d, want 400", code)
	}

	// Carol sees it in her boot object and reads it in bob's account.
	var boot struct {
		Delegated []Delegated
	}
	o.carol.do("GET", "/api/boot", nil, &boot)
	if len(boot.Delegated) != 1 || boot.Delegated[0].ID != bob || boot.Delegated[0].AccountID != "m-bob" || !boot.Delegated[0].Person {
		t.Fatalf("carol's delegated mailboxes: %+v", boot.Delegated)
	}
	if code := o.jmap(o.carol, bob, "Email/get", map[string]any{"ids": []string{"x"}}); code != 200 {
		t.Errorf("carol reading bob's mail: %d", code)
	}
	if calls := o.engine.take(); len(calls) != 1 || string(calls[0].args["accountId"]) != `"m-bob"` || calls[0].user != "carol@office.test" {
		t.Errorf("carol's call reached %+v", calls)
	}
	if code := o.jmap(o.carol, "bob@office.test", "Email/set", map[string]any{"update": map[string]any{"x": map[string]any{"keywords/$seen": true}}}); code != 200 {
		t.Errorf("carol marking bob's mail read: %d", code)
	}
	for _, refused := range []struct {
		method string
		args   map[string]any
	}{
		{"Email/set", map[string]any{"destroy": []string{"x"}}},
		{"Email/set", map[string]any{"update": map[string]any{"x": map[string]any{"keywords/$seen": false}}}},
		{"EmailSubmission/set", map[string]any{"create": map[string]any{"s": map[string]any{"emailId": "x"}}}},
	} {
		if code := o.jmap(o.carol, bob, refused.method, refused.args); code != 403 {
			t.Errorf("carol %s in bob's mailbox: %d, want 403", refused.method, code)
		}
	}
	// Nobody else gets in.
	if code := o.jmap(o.alice, bob, "Email/get", map[string]any{"ids": []string{"x"}}); code != 404 {
		t.Errorf("alice reading bob's mail undelegated: %d, want 404", code)
	}

	// Bob sees who reads his mail; carol sees nobody's readers.
	var readers struct{ MailReaders map[string][]string }
	o.bob.do("GET", "/api/boot", nil, &readers)
	if got := readers.MailReaders[bob]; len(got) != 1 || got[0] != carol {
		t.Errorf("bob's readers in his boot: %+v", readers.MailReaders)
	}
	readers.MailReaders = nil
	o.carol.do("GET", "/api/boot", nil, &readers)
	if len(readers.MailReaders) != 0 {
		t.Errorf("carol sees readers: %+v", readers.MailReaders)
	}

	// Bob closes it again.
	o.engine.take()
	if code := o.bob.do("DELETE", path, nil, &out); code != 200 || len(out.Readers) != 0 {
		t.Fatalf("bob closing his mail: %d %+v", code, out)
	}
	var unshared bool
	for _, c := range o.engine.take() {
		unshared = unshared || (c.name == "Mailbox/set" && strings.Contains(string(c.args["update"]), `"shareWith/m-carol":null`))
	}
	if !unshared {
		t.Error("bob's folders are still shared with carol in the engine")
	}
	if code := o.jmap(o.carol, bob, "Email/get", map[string]any{"ids": []string{"x"}}); code != 404 {
		t.Errorf("carol reading bob's mail after: %d, want 404", code)
	}
}
