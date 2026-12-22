package main

import (
	"testing"
)

// Removing a person: the files they uploaded stay with the organisation,
// reachable by whoever removed them, and the quota counts them once.
func TestRemovedPersonsFiles(t *testing.T) {
	s, ts := newTestServer(t, nil)
	alice := newClient(t, ts)
	alice.signup("Alpha", "alice")
	carol := alice.addColleague("carol")
	var f Node
	if code := carol.upload("contract.pdf", "", "application/pdf", []byte("%PDF-1.4 contract"), &f); code != 200 {
		t.Fatalf("upload: %d", code)
	}
	carolID, aliceID := carol.me(), alice.me()
	org := s.userByID(aliceID).OrgID
	before := s.orgFileBytes(org)
	if code := alice.do("DELETE", "/api/admin/users/"+carolID, nil, nil); code != 200 {
		t.Fatalf("remove: %d", code)
	}
	got, listed := alice.files()[f.ID]
	if !listed || got.Owner != aliceID || got.Role != "owner" {
		t.Errorf("the removed person's file as the remover lists it: %+v (listed %v)", got, listed)
	}
	res := alice.get("/api/files/" + f.ID + "/content")
	res.Body.Close()
	if res.StatusCode != 200 {
		t.Errorf("its content: %d, want 200", res.StatusCode)
	}
	if after := s.orgFileBytes(org); after != before {
		t.Errorf("bytes counted: %d before, %d after", before, after)
	}
}
