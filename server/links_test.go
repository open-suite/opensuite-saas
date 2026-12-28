package main

import (
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func init() { linkPause = 100 * time.Millisecond }

type linkBench struct {
	t  *testing.T
	ts *httptest.Server
}

func (b linkBench) must(token, name string, args map[string]any) map[string]any {
	b.t.Helper()
	out, failed := tool(b.t, b.ts, token, name, args)
	if failed {
		b.t.Fatalf("%s %v: %v", name, args, out)
	}
	return out
}

func (b linkBench) sheet(token, title, csv string) string {
	b.t.Helper()
	id := b.must(token, "create_document", map[string]any{"kind": "sheet", "title": title})["id"].(string)
	b.must(token, "write_cells", map[string]any{"id": id, "csv": csv})
	return id
}

func (b linkBench) write(token, id, cell string, v any) map[string]any {
	b.t.Helper()
	return b.must(token, "write_cells", map[string]any{"id": id, "start": cell, "values": [][]any{{v}}})
}

func (b linkBench) cell(token, id, cell, what string) string {
	b.t.Helper()
	out := b.must(token, "read_cells", map[string]any{"id": id, "range": cell})
	return out[what].([]any)[0].([]any)[0].(string)
}

func (b linkBench) wait(token, id, cell, want string) {
	b.t.Helper()
	got := ""
	for range 60 {
		if got = b.cell(token, id, cell, "values"); got == want {
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
	b.t.Fatalf("%s is %q, not %q", cell, got, want)
}

func problems(out map[string]any) string {
	var all []string
	links, _ := out["links"].([]any)
	for _, l := range links {
		all = append(all, fmt.Sprint(l.(map[string]any)["problem"]))
	}
	return strings.Join(all, ",")
}

// A formula reads another spreadsheet, follows it, and reads only what
// someone who can open that spreadsheet let through.
func TestLinkedSpreadsheets(t *testing.T) {
	ts, a, atok := withEngine(t)
	b := linkBench{t, ts}
	bob := a.addColleague("bob")
	btok := bob.token("mcp", false)
	rates := b.sheet(atok, "Staff rates", "Name,Rate\nAda,50\nBo,60\n")
	hours := b.sheet(atok, "Hours", "Name,Hours\nAda,3\n")

	if out := b.write(atok, hours, "C2", "=B2*'[Staff rates]Sheet1'!B2"); problems(out) != "" {
		t.Fatalf("write: %v", out)
	}
	if got := b.cell(atok, hours, "C2", "values"); got != "150" {
		t.Fatalf("C2 = %s", got)
	}
	if got := b.cell(atok, hours, "C2", "formulas"); got != "=B2*'[Staff rates]Sheet1'!B2" {
		t.Errorf("formula = %s", got)
	}
	if out, failed := tool(t, ts, atok, "write_cells", map[string]any{"id": hours, "values": [][]any{{"='[Nothing]Sheet1'!A1"}}}); !failed {
		t.Errorf("a spreadsheet that isn't there was linked: %v", out)
	}
	if out := b.write(atok, hours, "E1", "='[Staff rates]Nope'!A1"); problems(out) != "sheet" {
		t.Errorf("a sheet that isn't there: %v", out)
	}
	b.must(atok, "write_cells", map[string]any{"id": hours, "clear": "E1"})

	// It follows by itself, through a second spreadsheet too.
	total := b.sheet(atok, "Total", "Pay\n")
	b.write(atok, total, "A2", "='[Hours]Sheet1'!C2+1")
	b.write(atok, rates, "B2", 70)
	b.wait(atok, hours, "C2", "210")
	b.wait(atok, total, "A2", "211")

	// Bob may edit Hours but not open Staff rates: he sees what Alice let
	// through and gets no more, whoever opens it afterwards.
	if code := a.do("PATCH", "/api/docs/"+hours, map[string]any{"shares": []Share{{User: bob.me(), Role: "edit"}}}, nil); code != 200 {
		t.Fatalf("share: %d", code)
	}
	if got := b.cell(btok, hours, "C2", "values"); got != "210" {
		t.Errorf("bob sees %s", got)
	}
	if out := b.write(btok, hours, "D2", "='[Staff rates]Sheet1'!B3"); problems(out) != "access" {
		t.Errorf("bob read more of it: %v", out)
	}
	b.must(atok, "refresh_links", map[string]any{"id": hours})
	b.write(atok, rates, "B2", 80)
	b.wait(atok, hours, "C2", "240")
	if got := b.cell(atok, hours, "D2", "values"); got != "#N/A" {
		t.Errorf("D2 = %s", got)
	}
	if out := b.must(btok, "refresh_links", map[string]any{"id": hours, "all": true}); problems(out) != "access" {
		t.Errorf("bob let it through: %v", out)
	}
	if _, failed := tool(t, ts, btok, "write_cells", map[string]any{"id": b.sheet(btok, "Mine", "x\n"), "values": [][]any{{"='[Staff rates]Sheet1'!B3"}}}); !failed {
		t.Error("bob linked a spreadsheet he can't open")
	}
	b.must(atok, "write_cells", map[string]any{"id": hours, "clear": "D2"})

	// Its title is told only to those who may read it, and a deleted one
	// leaves its values.
	setup := b.must(atok, "get_sheet_setup", map[string]any{"id": hours})
	if l := setup["linkedSpreadsheets"].([]any); len(l) != 1 || l[0].(map[string]any)["doc"] != rates {
		t.Errorf("setup: %v", l)
	}
	if code := a.do("DELETE", "/api/docs/"+rates, nil, nil); code != 200 {
		t.Fatalf("delete: %d", code)
	}
	if out := b.must(atok, "refresh_links", map[string]any{"id": hours}); problems(out) != "gone" {
		t.Errorf("deleted: %v", out)
	}
	if got := b.cell(atok, hours, "C2", "values"); got != "240" {
		t.Errorf("after deleting: %s", got)
	}
	out := b.must(atok, "edit_sheet", map[string]any{"id": hours, "ops": []any{map[string]any{"op": "breakLink", "link": "Staff rates"}}})
	if got := b.cell(atok, hours, "C2", "formulas"); got != "240" {
		t.Errorf("unlinked: %s (%v)", got, out)
	}
}

// Whoever let a spreadsheet be read must still be able to open it.
func TestLinksEndWithAccess(t *testing.T) {
	s, ts, a, atok := withEngineServer(t)
	b := linkBench{t, ts}
	bob := a.addColleague("bob")
	btok := bob.token("mcp", false)
	rates := b.sheet(atok, "Rates", "50\n")
	a.do("PATCH", "/api/docs/"+rates, map[string]any{"shares": []Share{{User: bob.me(), Role: "view"}}}, nil)
	mine := b.sheet(btok, "Mine", "x\n")
	b.write(btok, mine, "A1", "='[Rates]Sheet1'!A1")
	if got := b.cell(btok, mine, "A1", "values"); got != "50" {
		t.Fatalf("A1 = %s", got)
	}
	a.do("PATCH", "/api/docs/"+rates, map[string]any{"shares": []Share{}}, nil)
	b.write(atok, rates, "A1", 99)
	if out := b.must(btok, "refresh_links", map[string]any{"id": mine}); problems(out) != "access" {
		t.Errorf("after losing access: %v", out)
	}
	if got := b.cell(btok, mine, "A1", "values"); got != "50" {
		t.Errorf("read after losing access: %s", got)
	}
	// Nor by someone who has left.
	a.do("PATCH", "/api/docs/"+rates, map[string]any{"access": "org"}, nil)
	s.w.Exec(`UPDATE users SET status = 'suspended' WHERE id = ?`, bob.me())
	if s.linkAllowed(nil, mine, linkGrant{}, s.column(`SELECT key FROM sheet_links WHERE target = ?`, mine)[0], rates, "", 1, "A1:A1") {
		t.Error("a suspended member's link still reads")
	}
}

// Two spreadsheets that read each other come to rest.
func TestLinksInACircle(t *testing.T) {
	s, ts, _, tok := withEngineServer(t)
	b := linkBench{t, ts}
	one := b.sheet(tok, "One", "1\n")
	two := b.sheet(tok, "Two", "1\n")
	b.write(tok, two, "A1", "='[One]Sheet1'!A1+1")
	b.write(tok, one, "A1", "='[Two]Sheet1'!A1+1")
	last, still := "", 0
	for range 200 {
		if got := b.cell(tok, one, "A1", "values"); got == last {
			still++
		} else {
			last, still = got, 0
		}
		s.links.mu.Lock()
		busy := len(s.links.due) + len(s.links.hops)
		s.links.mu.Unlock()
		if still > 3 && busy == 0 {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Errorf("still going at %s", last)
}

// An Excel file whose cells read another file connects to the spreadsheet
// made from that file, whichever comes first; so do copies.
func TestLinkedFiles(t *testing.T) {
	ts, a, tok := withEngine(t)
	b := linkBench{t, ts}
	rates := b.sheet(tok, "Pay rates", "50\n")
	hours := b.sheet(tok, "Hours", "3\n")
	b.write(tok, hours, "B1", "=A1*'[Pay rates]Sheet1'!A1")
	export := func(id string) []byte {
		req, _ := http.NewRequest("GET", ts.URL+"/api/v1/documents/"+id+"/export?format=xlsx", nil)
		req.Header.Set("Authorization", "Bearer "+tok)
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		data, _ := io.ReadAll(res.Body)
		if res.StatusCode != 200 || len(data) == 0 {
			t.Fatalf("export: %d", res.StatusCode)
		}
		return data
	}
	hoursFile, ratesFile := export(hours), export(rates)
	bring := func(name string, data []byte) map[string]any {
		t.Helper()
		var file Node
		if code := a.upload(name, "", "application/octet-stream", data, &file); code != 200 {
			t.Fatalf("upload: %d", code)
		}
		return b.must(tok, "import_document", map[string]any{"fileId": file.ID})
	}

	again := bring("Hours again.xlsx", hoursFile)
	if problems(again) != "" || b.cell(tok, again["id"].(string), "B1", "formulas") != "=A1*'[Pay rates]Sheet1'!A1" {
		t.Errorf("import: %v", again)
	}
	twin := b.must(tok, "copy_document", map[string]any{"id": hours})["id"].(string)
	b.write(tok, rates, "A1", 60)
	for _, id := range []string{hours, again["id"].(string), twin} {
		b.wait(tok, id, "B1", "180")
	}

	// The other file is not there yet.
	a.do("DELETE", "/api/docs/"+rates, nil, nil)
	early := bring("Hours early.xlsx", hoursFile)
	if problems(early) != "unconnected" || b.cell(tok, early["id"].(string), "B1", "values") != "150" {
		t.Errorf("import before the other file: %v", early)
	}
	bring("Pay-rates.xlsx", ratesFile)
	b.wait(tok, early["id"].(string), "B1", "150")
	for range 60 {
		if out := b.must(tok, "refresh_links", map[string]any{"id": early["id"]}); problems(out) == "" {
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Error("the link did not connect when the other file came")
}
