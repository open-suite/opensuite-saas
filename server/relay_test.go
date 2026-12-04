package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestParseRelay(t *testing.T) {
	if l, err := parseRelay(""); err != nil || len(l) != 0 {
		t.Fatalf("empty: %v %v", l, err)
	}
	one, err := parseRelay("smtp.example.com:587:user:pa:ss")
	if err != nil || len(one) != 1 || one[0] != (relayLogin{"smtp.example.com", 587, "user", "pa:ss"}) {
		t.Fatalf("one line: %+v %v", one, err)
	}
	path := filepath.Join(t.TempDir(), "relay")
	os.WriteFile(path, []byte("# MXroute\nmx.example:587:website@a.test:x\n\nmx.example:465:Gareth@a.test:y\n"), 0o600)
	many, err := parseRelay("file:" + path)
	if err != nil || len(many) != 2 || many[1].Port != 465 {
		t.Fatalf("file: %+v %v", many, err)
	}
	s := relayStrategy(many)
	m := s["match"].(map[string]any)
	if s["else"] != "'smarthost'" || len(m) != 2 ||
		m["1"].(map[string]string)["if"] != "sender == 'gareth@a.test'" || m["1"].(map[string]string)["then"] != "'smarthost-1'" {
		t.Fatalf("strategy: %+v", s)
	}
	for _, bad := range []string{"host:587:user", "host:port:user:pw", "host:587:it's:pw"} {
		if _, err := parseRelay(bad); err == nil {
			t.Errorf("parseRelay(%q) accepted", bad)
		}
	}
}
