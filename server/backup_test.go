package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeUnits stands in for systemd: it records what was stopped and started
// and what the set held at the moment an engine came back.
type fakeUnits struct {
	mu       sync.Mutex // the engines are started side by side
	log      []string
	fail     map[string]bool
	onStart  func(unit string)
	inactive map[string]bool
}

func (f *fakeUnits) Active(unit string) bool { return !f.inactive[unit] }
func (f *fakeUnits) Stop(unit string) error {
	f.log = append(f.log, "stop "+unit)
	return nil
}
func (f *fakeUnits) Start(unit string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.log = append(f.log, "start "+unit)
	if f.onStart != nil {
		f.onStart(unit)
	}
	if f.fail[unit] {
		return errf("unit %s failed", unit)
	}
	return nil
}

// serverOn opens a server on an existing data directory, as a restart does.
func serverOn(t *testing.T, dir string) (*Server, *httptest.Server) {
	t.Helper()
	cfg := Config{
		Domain: "office.test", MailDomain: "office.test", MailHost: "office.test", MatrixName: "office.test",
		DataDir: dir, WebDir: dir, CertDir: dir, Secret: []byte(strings.Repeat("s", 40)), Signup: "open",
		LiveKitKey: "key", LiveKitSecret: "secret",
	}
	w, r, err := openDB(dir)
	if err != nil {
		t.Fatal(err)
	}
	s := &Server{cfg: cfg, w: w, r: r, lim: newLimiter(), http: &http.Client{Timeout: 5 * time.Second}}
	s.hub = newHub(s)
	s.tls = newCertManager(s)
	s.engine = newContentEngine(cfg)
	ts := httptest.NewServer(s.routes())
	t.Cleanup(func() { ts.Close(); w.Close(); r.Close() })
	return s, ts
}

func mustWrite(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o640); err != nil {
		t.Fatal(err)
	}
}

func mustRead(t *testing.T, path string) string {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// write stores n updates over the live connection, waiting for each
// acknowledgement, and returns the hello's epoch and the sequence reached.
func write(t *testing.T, c *client, id, tag string, n int) (epoch, seq uint64) {
	t.Helper()
	conn := dial(t, c, "/api/docs/"+id+"/sync?epoch=")
	hello := next(t, conn, msgHello)
	_, used := readVarint(hello)
	epoch, _ = readVarint(hello[used+3:])
	next(t, conn, msgSynced)
	for i := range n {
		op := (tag + strconv.Itoa(i) + "--------")[:8]
		send(t, conn, append([]byte{msgUpdate}, []byte(op+"cell "+tag+strconv.Itoa(i))...))
		seq, _ = readVarint(next(t, conn, msgAck))
	}
	conn.CloseNow()
	return epoch, seq
}

// replay opens a connection and returns the types of the messages up to
// "synced", and the sequence number it synced at.
func replay(t *testing.T, c *client, path string) (types []byte, seq uint64) {
	t.Helper()
	conn := dial(t, c, path)
	defer conn.CloseNow()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	for {
		_, msg, err := conn.Read(ctx)
		if err != nil {
			t.Fatalf("%s: %v", path, err)
		}
		types = append(types, msg[0])
		if msg[0] == msgSynced {
			seq, _ = readVarint(msg[1:])
			return types, seq
		}
	}
}

func uploadFile(t *testing.T, c *client, name, body string) Node {
	t.Helper()
	res, err := c.http.Post(c.base+"/api/files/upload?name="+name, "text/plain", strings.NewReader(body))
	if err != nil || res.StatusCode != 200 {
		t.Fatalf("upload: %v %v", err, res)
	}
	defer res.Body.Close()
	var n Node
	b, _ := io.ReadAll(res.Body)
	if json.Unmarshal(b, &n) != nil || n.ID == "" {
		t.Fatalf("upload answered %s", b)
	}
	return n
}

func fetchBody(t *testing.T, c *client, path string) (string, http.Header) {
	t.Helper()
	res, err := c.http.Get(c.base + path)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	if res.StatusCode != 200 {
		t.Fatalf("GET %s: %d %s", path, res.StatusCode, b)
	}
	return string(b), res.Header
}

func docSeq(t *testing.T, dbPath, id string) (seq int64) {
	t.Helper()
	db, err := sql.Open("sqlite", "file:"+dbPath+"?mode=ro&immutable=1")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err := db.QueryRow(`SELECT seq FROM docs WHERE id = ?`, id).Scan(&seq); err != nil {
		t.Fatalf("%s: %v", dbPath, err)
	}
	return seq
}

// installation is a server with a document, a file, an engine store and a
// settings directory, and a plan that backs all of it up.
type installation struct {
	s      *Server
	c      *client
	doc    Doc
	file   Node
	store  string // the mail engine's
	etc    string
	units  *fakeUnits
	plan   *backupPlan
	clock  time.Time
	epoch  uint64
	seqNow uint64
}

func newInstallation(t *testing.T) *installation {
	t.Helper()
	in := &installation{units: &fakeUnits{}, clock: time.Date(2026, 12, 1, 2, 30, 0, 0, time.UTC)}
	s, ts := newTestServer(t, nil)
	in.s, in.c = s, newClient(t, ts)
	in.c.signup("Alpha", "alice")
	in.c.do("POST", "/api/docs", map[string]string{"kind": "sheet", "title": "Budget"}, &in.doc)
	in.epoch, in.seqNow = write(t, in.c, in.doc.ID, "a", 2)
	in.file = uploadFile(t, in.c, "notes.txt", "the minutes of the meeting")
	mustWrite(t, filepath.Join(s.cfg.DataDir, "photos", "alice"), "a portrait")

	root := t.TempDir()
	in.store, in.etc = filepath.Join(root, "mailstore"), filepath.Join(root, "etc")
	mustWrite(t, filepath.Join(in.store, "000012.sst"), strings.Repeat("mail that never changes ", 100))
	mustWrite(t, filepath.Join(in.store, "MANIFEST-000005"), "v1")
	mustWrite(t, filepath.Join(in.store, "media", "picture"), "pixels")
	mustWrite(t, filepath.Join(in.etc, "secrets.env"), "OS_SECRET=shh\n")
	in.plan = &backupPlan{
		Dir: filepath.Join(root, "sets"), Keep: 2, Data: s.cfg.DataDir, units: in.units,
		Parts: []backupPart{{"settings", in.etc, ""}, {"mail", in.store, "opensuite-mail"}},
		now:   func() time.Time { return in.clock },
	}
	return in
}

func (in *installation) backup(t *testing.T) string {
	t.Helper()
	in.clock = in.clock.Add(24 * time.Hour)
	if err := in.plan.runBackup(); err != nil {
		t.Fatalf("backup: %v", err)
	}
	sets := in.plan.sets()
	return filepath.Join(in.plan.Dir, sets[len(sets)-1])
}

// A set holds a consistent snapshot of the live database, the files, the
// engine store copied while the engine was stopped, and the settings; the next
// set shares what did not change; old sets go without harming newer ones.
func TestBackupSet(t *testing.T) {
	in := newInstallation(t)
	// What the set held when the engine was started again.
	var atStart []string
	in.units.onStart = func(string) {
		for _, f := range []string{"data/opensuite.db", "mail/000012.sst", "mail/media/picture"} {
			if matches, _ := filepath.Glob(filepath.Join(in.plan.Dir, "*.partial", f)); len(matches) == 1 {
				atStart = append(atStart, f)
			}
		}
	}
	set1 := in.backup(t)

	if want := []string{"stop opensuite-mail", "start opensuite-mail"}; !slices.Equal(in.units.log, want) {
		t.Errorf("services: %v, want %v", in.units.log, want)
	}
	if len(atStart) != 3 {
		t.Errorf("the engine was started before its store and the database snapshot were in the set: %v", atStart)
	}
	m, err := readManifest(set1)
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, p := range m.Parts {
		names = append(names, p.Name)
		if p.Files == 0 || p.Bytes == 0 {
			t.Errorf("part %s is empty in the manifest", p.Name)
		}
	}
	if !slices.Equal(names, []string{"data", "settings", "mail"}) {
		t.Errorf("parts: %v", names)
	}
	me, _ := user.Current()
	if m.Users[me.Uid] != me.Username {
		t.Errorf("owners: %v, want %s for %s", m.Users, me.Username, me.Uid)
	}
	if got := docSeq(t, filepath.Join(set1, "data", "opensuite.db"), in.doc.ID); got != 2 {
		t.Errorf("snapshot has the document at %d, want 2", got)
	}
	for _, gone := range []string{"data/opensuite.db-wal", "data/opensuite.db-shm", "data/" + backupStatusName, "data/files/tmp"} {
		if _, err := os.Lstat(filepath.Join(set1, gone)); err == nil {
			t.Errorf("%s is in the set", gone)
		}
	}
	if got := mustRead(t, filepath.Join(set1, "data", "files", in.file.ID[:2], in.file.ID)); got != "the minutes of the meeting" {
		t.Errorf("file in the set: %q", got)
	}
	if mustRead(t, filepath.Join(set1, "data", "photos", "alice")) != "a portrait" || mustRead(t, filepath.Join(set1, "settings", "secrets.env")) != "OS_SECRET=shh\n" {
		t.Error("the photo or the secrets are not in the set")
	}
	// The live database still works and its side files are untouched.
	if _, seq := write(t, in.c, in.doc.ID, "b", 1); seq != 3 {
		t.Errorf("after the backup the document is at %d, want 3", seq)
	}
	st := readBackupStatus(in.plan.Data)
	if !st.OK || st.Set != filepath.Base(set1) || st.Sets != 1 || st.Away || st.Remote != 0 || st.Bytes == 0 {
		t.Errorf("status: %+v", st)
	}

	// The second set: one engine file changed, one did not.
	mustWrite(t, filepath.Join(in.store, "MANIFEST-000005"), "v2 and longer")
	set2 := in.backup(t)
	a, _ := os.Stat(filepath.Join(set1, "mail", "000012.sst"))
	b, _ := os.Stat(filepath.Join(set2, "mail", "000012.sst"))
	if !os.SameFile(a, b) {
		t.Error("an unchanged file was copied again instead of linked to the previous set")
	}
	a, _ = os.Stat(filepath.Join(set1, "data", "files", in.file.ID[:2], in.file.ID))
	b, _ = os.Stat(filepath.Join(set2, "data", "files", in.file.ID[:2], in.file.ID))
	if !os.SameFile(a, b) {
		t.Error("an unchanged upload was copied again")
	}
	if mustRead(t, filepath.Join(set1, "mail", "MANIFEST-000005")) != "v1" || mustRead(t, filepath.Join(set2, "mail", "MANIFEST-000005")) != "v2 and longer" {
		t.Error("a changed file reached the wrong set")
	}
	if one, two := docSeq(t, filepath.Join(set1, "data", "opensuite.db"), in.doc.ID), docSeq(t, filepath.Join(set2, "data", "opensuite.db"), in.doc.ID); one != 2 || two != 3 {
		t.Errorf("snapshots at %d and %d, want 2 and 3", one, two)
	}

	// A file that changes between the two passes over one set must not be
	// written through its link into the previous set.
	third := filepath.Join(in.plan.Dir, "third.partial")
	c := newTreeCopy()
	c.prev = filepath.Join(set2, "mail")
	if err := c.run(in.store, third); err != nil {
		t.Fatal(err)
	}
	mustWrite(t, filepath.Join(in.store, "000012.sst"), "rewritten")
	if err := c.run(in.store, third); err != nil {
		t.Fatal(err)
	}
	if mustRead(t, filepath.Join(third, "000012.sst")) != "rewritten" || !strings.HasPrefix(mustRead(t, filepath.Join(set2, "mail", "000012.sst")), "mail that never changes") {
		t.Error("the second pass wrote into the previous set")
	}

	// Keep is 2: the third set pushes the first out, and the leftover of the
	// "run that died" above goes too.
	set3 := in.backup(t)
	if _, err := os.Stat(set1); err == nil {
		t.Error("the oldest set was kept")
	}
	if _, err := os.Stat(third); err == nil {
		t.Error("a partial set was left behind")
	}
	if got := in.plan.sets(); len(got) != 2 || got[1] != filepath.Base(set3) {
		t.Errorf("sets: %v", got)
	}
	if mustRead(t, filepath.Join(set2, "mail", "media", "picture")) != "pixels" {
		t.Error("removing a set damaged a newer one")
	}
}

// A run that fails leaves no set, starts the engine again, exits with an
// error and says so in the status, which keeps the last good set.
func TestBackupFailure(t *testing.T) {
	in := newInstallation(t)
	good := filepath.Base(in.backup(t))
	in.units.log = nil

	in.plan.Parts[1].Path = filepath.Join(in.store, "moved-away")
	in.clock = in.clock.Add(24 * time.Hour)
	err := in.plan.runBackup()
	if err == nil {
		t.Fatal("a backup without the mail store succeeded")
	}
	if want := []string{"stop opensuite-mail", "start opensuite-mail"}; !slices.Equal(in.units.log, want) {
		t.Errorf("services after a failed run: %v, want %v", in.units.log, want)
	}
	entries, _ := os.ReadDir(in.plan.Dir)
	for _, e := range entries {
		if e.Name() != good && e.Name() != ".lock" {
			t.Errorf("a failed run left %s", e.Name())
		}
	}
	st := readBackupStatus(in.plan.Data)
	if st.OK || st.Error != "the mail store" || st.Set != good || st.At <= st.Local {
		t.Errorf("status after a failure: %+v", st)
	}

	// An engine that does not come back is a failure too, though the set is whole.
	in.plan.Parts[1].Path = in.store
	in.units.fail = map[string]bool{"opensuite-mail": true}
	in.clock = in.clock.Add(24 * time.Hour)
	if err := in.plan.runBackup(); err == nil {
		t.Error("an engine that did not start again went unreported")
	}
	if st := readBackupStatus(in.plan.Data); st.OK || st.Error != "starting the engines again" {
		t.Errorf("status: %+v", st)
	}

	// The operator sees it.
	in.s.cfg.Operators = []string{"alice@office.test"}
	var shown backupStatus
	if code := in.c.do("GET", "/api/operator/backup", nil, &shown); code != 200 || shown.OK || shown.Set != good {
		t.Errorf("operator status: %d %+v", code, shown)
	}
	in.s.cfg.Operators = nil
	if code := in.c.do("GET", "/api/operator/backup", nil, nil); code != 403 {
		t.Errorf("status for someone who is not an operator: %d", code)
	}
}

// Restore into fresh directories, start a server on them: sign-in, documents
// and files are back as they were at the backup, the previous state is moved
// aside, and a device copy from the lost timeline is not resumed.
func TestRestore(t *testing.T) {
	in := newInstallation(t)
	set := in.backup(t)
	atBackup, _ := fetchBody(t, in.c, "/api/docs/"+in.doc.ID+"/state")

	// The timeline that is about to be lost: three more edits, a changed store.
	_, lost := write(t, in.c, in.doc.ID, "lost", 3)
	if lost != 5 {
		t.Fatalf("lost timeline at %d, want 5", lost)
	}
	mustWrite(t, filepath.Join(in.store, "MANIFEST-000005"), "lost")

	root := t.TempDir()
	there := *in.plan
	there.Data = filepath.Join(root, "data")
	there.Parts = []backupPart{{"settings", filepath.Join(root, "etc"), ""}, {"mail", filepath.Join(root, "mailstore"), "opensuite-mail"}}
	mustWrite(t, filepath.Join(root, "mailstore", "stale"), "another store")
	in.units.log = nil

	// A set that does not hold every part this server has is refused whole.
	short := there
	short.Parts = append(short.Parts, backupPart{"chat", filepath.Join(root, "chatstore"), "tuwunel"})
	if err := short.restore(set); err == nil || len(in.units.log) != 0 {
		t.Errorf("a restore without the chat store went ahead: %v %v", err, in.units.log)
	}
	if _, err := os.Stat(there.Data); err == nil {
		t.Error("a refused restore wrote data")
	}

	// The record of this server's backups is this server's, not the set's.
	mustWrite(t, filepath.Join(there.Data, backupStatusName), `{"at":5,"ok":true,"set":"kept"}`)
	if err := there.restore(set); err != nil {
		t.Fatalf("restore: %v", err)
	}
	if st := readBackupStatus(there.Data); st.Set != "kept" || !st.OK {
		t.Errorf("the record of the backups did not survive the restore: %+v", st)
	}
	if want := []string{"stop opensuite", "stop opensuite-mail", "stop opensuite-livekit", "start opensuite-mail", "start opensuite-livekit", "start opensuite"}; !slices.Equal(in.units.log, want) {
		t.Errorf("services: %v\nwant %v", in.units.log, want)
	}
	if mustRead(t, filepath.Join(root, "mailstore", "MANIFEST-000005")) != "v1" || mustRead(t, filepath.Join(root, "etc", "secrets.env")) != "OS_SECRET=shh\n" {
		t.Error("the store or the secrets did not come back as they were")
	}
	aside, _ := filepath.Glob(filepath.Join(root, "mailstore.before-restore-*", "stale"))
	if len(aside) != 1 {
		t.Error("what was in the store's place was not moved aside")
	}
	if _, err := os.Stat(filepath.Join(root, "mailstore", "stale")); err == nil {
		t.Error("the restored store is mixed with what was there")
	}
	// The set itself is still whole and separate: a restore copies.
	a, _ := os.Stat(filepath.Join(set, "mail", "000012.sst"))
	b, _ := os.Stat(filepath.Join(root, "mailstore", "000012.sst"))
	if os.SameFile(a, b) {
		t.Error("the restored store shares files with the set; the engine would write into the backup")
	}

	s2, ts2 := serverOn(t, there.Data)
	c := newClient(t, ts2)
	if code := c.do("POST", "/api/login", map[string]string{"email": "alice", "password": "a-long-password"}, nil); code != 200 {
		t.Fatalf("sign-in after the restore: %d", code)
	}
	var docs []Doc
	c.do("GET", "/api/docs", nil, &docs)
	if len(docs) != 1 || docs[0].ID != in.doc.ID || docs[0].Title != "Budget" {
		t.Fatalf("documents after the restore: %+v", docs)
	}
	state, head := fetchBody(t, c, "/api/docs/"+in.doc.ID+"/state")
	if state != atBackup {
		t.Errorf("the document is not as it was at the backup:\n%q\n%q", state, atBackup)
	}
	if body, _ := fetchBody(t, c, "/api/files/"+in.file.ID+"/content"); body != "the minutes of the meeting" {
		t.Errorf("file after the restore: %q", body)
	}
	if mustRead(t, filepath.Join(there.Data, "photos", "alice")) != "a portrait" {
		t.Error("the photo did not come back")
	}

	// The epoch is new, in the hello and beside the one-request state.
	epoch := s2.logEpoch()
	if epoch == 0 || epoch == in.epoch {
		t.Fatalf("epoch after the restore is %d, before it %d", epoch, in.epoch)
	}
	if head.Get("X-Log-Epoch") != strconv.FormatUint(epoch, 10) {
		t.Errorf("state names epoch %q, want %d", head.Get("X-Log-Epoch"), epoch)
	}
	was, now := "&epoch="+strconv.FormatUint(in.epoch, 10), "&epoch="+strconv.FormatUint(epoch, 10)
	path := "/api/docs/" + in.doc.ID + "/sync?since="

	// The restored log goes on past where the lost one ended. A device that
	// holds "sequence 5" of the lost timeline would have been resumed here
	// with only update 6, on top of three edits the server never had.
	if helloEpoch, seq := write(t, c, in.doc.ID, "new", 4); seq != 6 || helloEpoch != epoch {
		t.Fatalf("restored timeline at %d (epoch %d), want 6 (%d)", seq, helloEpoch, epoch)
	}
	if types, seq := replay(t, c, path+"5"+was); !slices.Equal(types, []byte{msgHello, msgBase, msgUpdate, msgUpdate, msgUpdate, msgUpdate, msgUpdate, msgUpdate, msgSynced}) || seq != 6 {
		t.Errorf("a copy from the lost timeline got %v (synced at %d); want the base and all six updates", types, seq)
	}
	// A copy made on this timeline is resumed as before.
	if types, _ := replay(t, c, path+"5"+now); !slices.Equal(types, []byte{msgHello, msgUpdate, msgSynced}) {
		t.Errorf("a copy from this timeline got %v, want only update 6", types)
	}
	// So is a page from a build that knows no epochs: it names none.
	if types, _ := replay(t, c, path+"5"); !slices.Equal(types, []byte{msgHello, msgUpdate, msgSynced}) {
		t.Errorf("a page without epochs got %v, want only update 6", types)
	}
	// A copy whose epoch is unknown (made before epochs) gets the base.
	if types, _ := replay(t, c, path+"5&epoch="); types[1] != msgBase {
		t.Errorf("a copy of unknown epoch got %v, want the base first", types)
	}

	// Restoring the same set twice starts two timelines; they must differ.
	again := there
	again.Data = filepath.Join(root, "data2")
	again.Parts = []backupPart{{"settings", filepath.Join(root, "etc2"), ""}, {"mail", filepath.Join(root, "mailstore2"), "opensuite-mail"}}
	if err := again.restore(set); err != nil {
		t.Fatal(err)
	}
	s3, _ := serverOn(t, again.Data)
	if other := s3.logEpoch(); other == epoch || other == in.epoch {
		t.Errorf("two restores of one set share epoch %d", other)
	}
}

func TestRestoreOwners(t *testing.T) {
	me, _ := user.Current()
	group, _ := user.LookupGroupId(me.Gid)
	uid, _ := strconv.Atoi(me.Uid)
	gid, _ := strconv.Atoi(me.Gid)
	m := &backupManifest{owners: owners{Users: map[string]string{"64001": me.Username}, Groups: map[string]string{"64002": group.Name}}}
	to, err := m.localOwners()
	if err != nil {
		t.Fatal(err)
	}
	if u, g := to(64001, 64002); u != uid || g != gid {
		t.Errorf("owners map to %d:%d, want %d:%d", u, g, uid, gid)
	}
	if u, g := to(7, 8); u != 7 || g != 8 {
		t.Errorf("an owner without a name moved to %d:%d", u, g)
	}
	m.Users["64003"] = "no-such-user-here"
	if _, err := m.localOwners(); err == nil || !strings.Contains(err.Error(), "no-such-user-here") {
		t.Errorf("a missing user: %v", err)
	}
}

func TestBackupSettings(t *testing.T) {
	file := filepath.Join(t.TempDir(), "backup.env")
	mustWrite(t, file, "# the operator's settings\nOS_BACKUP_KEEP=3\nOS_BACKUP_REMOTE=\"sftp:backup@backup.example.eu:/srv/office\"\nAWS_ACCESS_KEY_ID=abc\n")
	for _, k := range []string{"OS_BACKUP_KEEP", "OS_BACKUP_REMOTE", "AWS_ACCESS_KEY_ID", "OS_BACKUP_PARTS", "OS_BACKUP_DIR", "OS_DATA", "OS_BACKUP_REMOTE_KEEP"} {
		t.Setenv(k, "")
		os.Unsetenv(k)
	}
	t.Setenv("OS_BACKUP_SETTINGS", file)
	t.Setenv("OS_BACKUP_SERVICES", "none")
	p, err := backupSettings()
	if err != nil {
		t.Fatal(err)
	}
	if p.Keep != 3 || p.RemoteKeep != 14 || p.Remote != "sftp:backup@backup.example.eu:/srv/office" || os.Getenv("AWS_ACCESS_KEY_ID") != "abc" {
		t.Errorf("settings: %+v", p)
	}
	if p.Data != "/var/lib/opensuite" || p.Dir != "/var/backups/opensuite" || len(p.Parts) != 5 {
		t.Errorf("defaults: %+v", p)
	}
	units := map[string]string{}
	for _, part := range p.Parts {
		units[part.Name] = part.Unit
	}
	if units["mail"] != "opensuite-mail" || units["chat"] != "tuwunel" || units["settings"] != "" {
		t.Errorf("units: %v", units)
	}
	if _, isNone := p.units.(noServices); !isNone {
		t.Errorf("services: %T", p.units)
	}
	// What the environment already says wins over the file; an empty list
	// means a machine with no engines.
	t.Setenv("OS_BACKUP_KEEP", "9")
	t.Setenv("OS_BACKUP_PARTS", "")
	if p, err = backupSettings(); err != nil || p.Keep != 9 || len(p.Parts) != 0 {
		t.Errorf("environment over file: %+v %v", p, err)
	}
	for _, bad := range []string{"mail", "data=/x", "mail=relative/path", "a/b=/x"} {
		if _, err := parseParts(bad); err == nil {
			t.Errorf("parts %q accepted", bad)
		}
	}
}

// With restic installed: a set goes to a repository, encrypted, and comes
// back as the same set.
func TestBackupOffServer(t *testing.T) {
	if _, err := exec.LookPath("restic"); err != nil {
		t.Skip("restic is not installed")
	}
	in := newInstallation(t)
	root := t.TempDir()
	in.plan.Remote, in.plan.RemoteKeep, in.plan.KeyFile = filepath.Join(root, "repository"), 2, filepath.Join(root, "backup.key")

	// Without the key nothing leaves, and the run says which step failed.
	in.clock = in.clock.Add(24 * time.Hour)
	if err := in.plan.runBackup(); err == nil {
		t.Fatal("a copy left the server without a key")
	}
	if st := readBackupStatus(in.plan.Data); st.OK || st.Error != "the copy off the server" || st.Set == "" || !st.Away || st.Remote != 0 {
		t.Errorf("status: %+v", st)
	}

	mustWrite(t, in.plan.KeyFile, "a long passphrase kept somewhere else too\n")
	set := in.backup(t)
	if st := readBackupStatus(in.plan.Data); !st.OK || st.Remote == 0 || !st.Away {
		t.Errorf("status: %+v", st)
	}
	// Nothing readable at the destination.
	filepath.WalkDir(in.plan.Remote, func(path string, d os.DirEntry, err error) error {
		if err == nil && d.Type().IsRegular() {
			if b, _ := os.ReadFile(path); strings.Contains(string(b), "the minutes of the meeting") || strings.Contains(string(b), "OS_SECRET") {
				t.Errorf("%s holds plain text", path)
			}
		}
		return nil
	})
	in.backup(t)
	in.backup(t) // three sent, two kept

	got, err := in.plan.fetch("latest", filepath.Join(root, "fetched"))
	if err != nil {
		t.Fatal(err)
	}
	m, err := readManifest(got)
	if err != nil || m.Name != in.plan.sets()[1] || m.Name == filepath.Base(set) {
		t.Fatalf("fetched %v %v, want the newest set", m, err)
	}
	if mustRead(t, filepath.Join(got, "data", "files", in.file.ID[:2], in.file.ID)) != "the minutes of the meeting" || docSeq(t, filepath.Join(got, "data", "opensuite.db"), in.doc.ID) != 2 {
		t.Error("the fetched set is not the set that was sent")
	}
	out, err := exec.Command("restic", "-r", in.plan.Remote, "--password-file", in.plan.KeyFile, "snapshots", "--json").Output()
	if err != nil || strings.Count(string(out), `"short_id"`) != 2 {
		t.Errorf("the destination keeps %d sets, want 2 (%v)", strings.Count(string(out), `"short_id"`), err)
	}
}
