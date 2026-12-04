package main

import "testing"

func TestFreeZipName(t *testing.T) {
	used := map[string]bool{}
	for _, c := range []struct{ in, want string }{
		{"report.pdf", "report.pdf"},
		{"Report.PDF", "Report (2).PDF"},
		{"report.pdf", "report (3).pdf"},
		{"notes", "notes"},
		{"notes", "notes (2)"},
	} {
		if got := freeZipName(used, c.in); got != c.want {
			t.Errorf("freeZipName(%q) = %q, want %q", c.in, got, c.want)
		}
	}
}
