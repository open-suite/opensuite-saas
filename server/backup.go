package main

// Backups and restore (deploy/BACKUP.md is the operator's side of this).
//
// "opensuite backup" writes one set: everything the installation would lose
// with its disk, captured so the parts match each other. The database holds
// every mailbox's engine password and every chat token, so a database from
// one day and an engine store from another is not a backup.
//
//   <dir>/<UTC time>/manifest.json   written last; a set without one is not a set
//                    data/           the app's data directory, its database as a snapshot
//                    settings/       /etc/opensuite: the secrets and the operator's files
//                    mail/ chat/     the engines' stores, copied while each engine is stopped
//                    mail-settings/ chat-settings/
//
// How each part is captured:
//   - The database: VACUUM INTO, a transaction-consistent copy of a live WAL
//     database. Its files are never copied.
//   - The engine stores (RocksDB): both engines document one safe way for the
//     versions installed here, which is to stop the engine, copy the store's
//     directory and start it again. So that is what happens, once a night.
//   - Everything else is plain files, copied as they are.
//
// A file that has not changed since the previous set is a hard link to that
// set's copy, so N sets cost one copy plus what changed, and the engines are
// stopped only for as long as their changed files take to copy. That is safe
// because nothing ever writes to a file inside a set: a file that differs is
// removed and written again, never opened for writing, and a restore copies.
//
// The order gives the matching set. The engines are stopped first and the
// database snapshot is taken while they are still down, so every account the
// stores hold has its credentials in the snapshot. Files are copied before the
// snapshot and again after it, so every file the snapshot refers to is there.
//
// A set leaves the server through restic when OS_BACKUP_REMOTE is set: it
// encrypts on this side, sends only what the destination lacks, and speaks
// SFTP, any S3-compatible endpoint and a self-hostable server of its own, so
// no provider is built in. It runs only during the backup.

import (
	"bufio"
	"bytes"
	"database/sql"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net/http"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	backupSettingsFile = "/etc/opensuite/backup.env" // the operator's settings, read by both commands
	backupStatusName   = "backup.json"               // in the data directory: what Admin shows
	setStamp           = "20060102T150405Z"
	// Where install.sh puts things. A part named mail or chat belongs to an
	// engine, which is stopped while its store is copied.
	backupParts = "settings=/etc/opensuite,mail=/var/lib/stalwart,mail-settings=/etc/stalwart,chat=/var/lib/tuwunel,chat-settings=/etc/tuwunel"
	appUnit     = "opensuite"
	videoUnit   = "opensuite-livekit"
)

var (
	setName   = regexp.MustCompile(`^\d{8}T\d{6}Z$`)
	partUnits = map[string]string{"mail": "opensuite-mail", "chat": "tuwunel"}
)

type backupPart struct {
	Name string // its directory inside a set
	Path string // where it lives on this server
	Unit string // the service that owns it and is stopped while it is copied
}

type backupPlan struct {
	Dir        string       // where the sets are kept
	Keep       int          // how many of them
	Data       string       // the app's data directory
	Parts      []backupPart // everything else
	Remote     string       // restic repository off the server; "" keeps sets here only
	RemoteKeep int
	KeyFile    string // the password that encrypts what leaves the server
	units      services
	now        func() time.Time
}

// services stops and starts what owns a store. On a server that is systemd;
// with OS_BACKUP_SERVICES=none (a rehearsal, a development machine) nothing
// is touched and whoever runs the command has stopped what must be stopped.
type services interface {
	Active(unit string) bool
	Stop(unit string) error
	Start(unit string) error
}

type systemd struct{}

func (systemd) Active(unit string) bool {
	return exec.Command("systemctl", "is-active", "--quiet", unit).Run() == nil
}
func (systemd) Stop(unit string) error  { return systemctl("stop", unit) }
func (systemd) Start(unit string) error { return systemctl("start", unit) }

func systemctl(verb, unit string) error {
	if out, err := exec.Command("systemctl", verb, unit).CombinedOutput(); err != nil {
		return fmt.Errorf("systemctl %s %s: %w: %s", verb, unit, err, bytes.TrimSpace(out))
	}
	return nil
}

type noServices struct{}

func (noServices) Active(string) bool { return false }
func (noServices) Stop(string) error  { return nil }
func (noServices) Start(string) error { return nil }

// A failure names the step in words fit for the screen; the journal has the
// rest.
type stageError struct {
	stage string
	err   error
}

func (e *stageError) Error() string { return e.stage + ": " + e.err.Error() }
func (e *stageError) Unwrap() error { return e.err }

func at(stage string, err error) error {
	if err == nil {
		return nil
	}
	return &stageError{stage, err}
}

// backupSetting reads one setting. One that is set but empty means "none",
// which is how a machine without engines says so.
func backupSetting(key, def string) string {
	if v, found := os.LookupEnv(key); found {
		return v
	}
	return def
}

// loadEnvFile reads KEY=VALUE lines (what systemd's EnvironmentFile accepts)
// into the environment, for keys it does not already have, so the commands
// behave the same from the timer and from a shell. Credentials for the
// off-server destination reach restic this way too.
func loadEnvFile(path string) error {
	f, err := os.Open(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		k, v, found := strings.Cut(line, "=")
		if line == "" || line[0] == '#' || !found {
			continue
		}
		k, v = strings.TrimSpace(k), strings.TrimSpace(v)
		if len(v) >= 2 && (v[0] == '"' || v[0] == '\'') && v[len(v)-1] == v[0] {
			v = v[1 : len(v)-1]
		}
		if _, set := os.LookupEnv(k); !set {
			os.Setenv(k, v)
		}
	}
	return sc.Err()
}

func backupSettings() (*backupPlan, error) {
	if err := loadEnvFile(backupSetting("OS_BACKUP_SETTINGS", backupSettingsFile)); err != nil {
		return nil, err
	}
	p := &backupPlan{
		Dir:     backupSetting("OS_BACKUP_DIR", "/var/backups/opensuite"),
		Data:    backupSetting("OS_DATA", "/var/lib/opensuite"),
		Remote:  backupSetting("OS_BACKUP_REMOTE", ""),
		KeyFile: backupSetting("OS_BACKUP_KEY_FILE", "/etc/opensuite/backup.key"),
		now:     time.Now,
	}
	if p.Dir == "" || p.Data == "" {
		return nil, errors.New("OS_BACKUP_DIR and OS_DATA must name directories")
	}
	var err error
	if p.Keep, err = strconv.Atoi(backupSetting("OS_BACKUP_KEEP", "7")); err != nil || p.Keep < 1 {
		return nil, errors.New("OS_BACKUP_KEEP must be a number, at least 1")
	}
	if p.RemoteKeep, err = strconv.Atoi(backupSetting("OS_BACKUP_REMOTE_KEEP", "14")); err != nil || p.RemoteKeep < 1 {
		return nil, errors.New("OS_BACKUP_REMOTE_KEEP must be a number, at least 1")
	}
	if p.Parts, err = parseParts(backupSetting("OS_BACKUP_PARTS", backupParts)); err != nil {
		return nil, err
	}
	switch v := backupSetting("OS_BACKUP_SERVICES", "systemd"); v {
	case "systemd":
		p.units = systemd{}
	case "none":
		p.units = noServices{}
	default:
		return nil, fmt.Errorf("OS_BACKUP_SERVICES is %q; it is systemd or none", v)
	}
	return p, nil
}

func parseParts(list string) ([]backupPart, error) {
	var parts []backupPart
	for _, item := range strings.Split(list, ",") {
		if item = strings.TrimSpace(item); item == "" {
			continue
		}
		name, path, found := strings.Cut(item, "=")
		if !found || name == "" || name == "data" || !filepath.IsAbs(path) || strings.ContainsAny(name, `/\.`) {
			return nil, fmt.Errorf("OS_BACKUP_PARTS: %q is not name=/absolute/path", item)
		}
		parts = append(parts, backupPart{Name: name, Path: filepath.Clean(path), Unit: partUnits[name]})
	}
	return parts, nil
}

// ---------------------------------------------------------------------------
// Copying a tree

// owners remembers the name behind every numeric owner met while copying. A
// restore on another server gives files to the same names, whose numbers
// differ there.
type owners struct {
	Users  map[string]string `json:"users"`
	Groups map[string]string `json:"groups"`
}

func (o *owners) note(uid, gid int) {
	if u := strconv.Itoa(uid); o.Users[u] == "" {
		if found, err := user.LookupId(u); err == nil {
			o.Users[u] = found.Username
		}
	}
	if g := strconv.Itoa(gid); o.Groups[g] == "" {
		if found, err := user.LookupGroupId(g); err == nil {
			o.Groups[g] = found.Name
		}
	}
}

func ownerOf(info fs.FileInfo) (uid, gid int) {
	if st, is := info.Sys().(*syscall.Stat_t); is {
		return int(st.Uid), int(st.Gid)
	}
	return -1, -1
}

// modeOf is the permission bits with setuid, setgid and sticky, which the
// certificate directory relies on.
func modeOf(info fs.FileInfo) fs.FileMode {
	return info.Mode() & (fs.ModePerm | fs.ModeSetuid | fs.ModeSetgid | fs.ModeSticky)
}

type treeCopy struct {
	prev  string                        // the same tree in the previous set; "" when there is none
	skip  func(rel string) bool         // what is left out (paths relative to the tree)
	avoid string                        // a directory never entered: the sets themselves
	owner func(uid, gid int) (int, int) // who gets the copy; a restore maps by name
	chown bool                          // only root can give files away
	seen  *owners                       // a backup records who owned what
}

func newTreeCopy() *treeCopy {
	return &treeCopy{chown: os.Geteuid() == 0, owner: func(uid, gid int) (int, int) { return uid, gid }}
}

// run copies src into dst. It can run again over the same dst: what is
// already there and unchanged is left alone.
func (c *treeCopy) run(src, dst string) error {
	type dir struct {
		path     string
		mode     fs.FileMode
		uid, gid int
	}
	var dirs []dir
	err := filepath.WalkDir(src, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			// A live tree loses files while it is read; its root must exist.
			if errors.Is(err, fs.ErrNotExist) && path != src {
				return nil
			}
			return err
		}
		rel, _ := filepath.Rel(src, path)
		if d.IsDir() && c.avoid != "" && path == c.avoid {
			return filepath.SkipDir
		}
		if rel != "." && c.skip != nil && c.skip(rel) {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		info, err := d.Info()
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		uid, gid := ownerOf(info)
		if c.seen != nil {
			c.seen.note(uid, gid)
		}
		uid, gid = c.owner(uid, gid)
		to := filepath.Join(dst, rel)
		switch {
		case d.IsDir():
			if err := os.MkdirAll(to, 0o700); err != nil {
				return err
			}
			dirs = append(dirs, dir{to, modeOf(info), uid, gid})
		case info.Mode().IsRegular():
			prev := ""
			if c.prev != "" {
				prev = filepath.Join(c.prev, rel)
			}
			return c.file(path, to, prev, info, uid, gid)
		case info.Mode()&fs.ModeSymlink != 0:
			target, err := os.Readlink(path)
			if err != nil {
				return err
			}
			os.Remove(to)
			if err := os.Symlink(target, to); err != nil {
				return err
			}
			if c.chown {
				return os.Lchown(to, uid, gid)
			}
		}
		return nil // sockets and the like are not state
	})
	if err != nil {
		return err
	}
	// A directory gets its own mode last, so one that is read-only can be filled.
	for i := len(dirs) - 1; i >= 0; i-- {
		d := dirs[i]
		if c.chown {
			if err := os.Lchown(d.path, d.uid, d.gid); err != nil {
				return err
			}
		}
		if err := os.Chmod(d.path, d.mode); err != nil {
			return err
		}
	}
	return nil
}

func sameContent(a, b fs.FileInfo) bool {
	return a.Mode().IsRegular() && a.Size() == b.Size() && a.ModTime().Equal(b.ModTime()) && modeOf(a) == modeOf(b)
}

func (c *treeCopy) file(src, dst, prev string, info fs.FileInfo, uid, gid int) error {
	if have, err := os.Lstat(dst); err == nil && sameContent(have, info) {
		return nil // copied by an earlier pass
	}
	// dst may be a link into the previous set: it is replaced, never written to.
	if err := os.Remove(dst); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	if prev != "" {
		if old, err := os.Lstat(prev); err == nil && sameContent(old, info) {
			ouid, ogid := ownerOf(old)
			if (!c.chown || (ouid == uid && ogid == gid)) && os.Link(prev, dst) == nil {
				return nil
			}
		}
	}
	in, err := os.Open(src)
	if errors.Is(err, fs.ErrNotExist) {
		return nil // deleted since it was listed
	}
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	_, err = io.Copy(out, in)
	if err == nil {
		err = out.Sync()
	}
	if e := out.Close(); err == nil {
		err = e
	}
	if err == nil && c.chown {
		err = os.Lchown(dst, uid, gid)
	}
	if err == nil {
		err = os.Chmod(dst, modeOf(info))
	}
	if err == nil {
		// The source's time as it was listed: a file written to while it was
		// copied then differs from its copy, and the next pass takes it again.
		err = os.Chtimes(dst, info.ModTime(), info.ModTime())
	}
	return err
}

func treeSize(dir string) (files int, size int64) {
	filepath.WalkDir(dir, func(_ string, d fs.DirEntry, err error) error {
		if err == nil && d.Type().IsRegular() {
			if info, err := d.Info(); err == nil {
				files++
				size += info.Size()
			}
		}
		return nil
	})
	return files, size
}

// ---------------------------------------------------------------------------
// The database

// snapshotDB writes a consistent copy of a live database to dst and checks
// that the copy reads back whole.
func snapshotDB(src, dst string) error {
	live, err := os.Stat(src)
	if err != nil {
		return err // opening would create an empty one
	}
	db, err := sql.Open("sqlite", "file:"+src+"?_pragma=busy_timeout(30000)")
	if err != nil {
		return err
	}
	db.SetMaxOpenConns(1)
	_, err = db.Exec(`VACUUM INTO ?`, dst)
	db.Close()
	// Opening as root can create the database's -wal and -shm files, which
	// the app could then not open.
	matchDBOwner(src)
	if err != nil {
		return err
	}
	check, err := sql.Open("sqlite", "file:"+dst+"?mode=ro&immutable=1")
	if err != nil {
		return err
	}
	defer check.Close()
	var verdict string
	if err := check.QueryRow(`PRAGMA quick_check`).Scan(&verdict); err != nil {
		return err
	}
	if verdict != "ok" {
		return fmt.Errorf("the snapshot does not read back: %s", verdict)
	}
	// It stands in for the live file in the set, owner and mode included.
	if uid, gid := ownerOf(live); os.Geteuid() == 0 {
		if err := os.Lchown(dst, uid, gid); err != nil {
			return err
		}
	}
	return os.Chmod(dst, modeOf(live))
}

// matchDBOwner gives a database's side files to whoever owns the database.
func matchDBOwner(path string) {
	info, err := os.Stat(path)
	if err != nil || os.Geteuid() != 0 {
		return
	}
	uid, gid := ownerOf(info)
	for _, side := range []string{"-wal", "-shm"} {
		os.Lchown(path+side, uid, gid)
	}
}

// ---------------------------------------------------------------------------
// A set

type manifestPart struct {
	Name  string `json:"name"`
	Path  string `json:"path"` // where it was
	Files int    `json:"files"`
	Bytes int64  `json:"bytes"`
}

type backupManifest struct {
	Version int            `json:"version"`
	Name    string         `json:"name"`
	Created int64          `json:"created"`
	Parts   []manifestPart `json:"parts"`
	owners
}

func readManifest(set string) (*backupManifest, error) {
	b, err := os.ReadFile(filepath.Join(set, "manifest.json"))
	if err != nil {
		return nil, fmt.Errorf("%s is not a complete set: %w", set, err)
	}
	m := &backupManifest{}
	if err := json.Unmarshal(b, m); err != nil || m.Version != 1 {
		return nil, fmt.Errorf("%s: the manifest is not one this version reads", set)
	}
	return m, nil
}

// sets lists the complete sets, oldest first.
func (p *backupPlan) sets() []string {
	var out []string
	entries, _ := os.ReadDir(p.Dir)
	for _, e := range entries {
		if e.IsDir() && setName.MatchString(e.Name()) {
			if _, err := os.Stat(filepath.Join(p.Dir, e.Name(), "manifest.json")); err == nil {
				out = append(out, e.Name())
			}
		}
	}
	slices.Sort(out)
	return out
}

func (p *backupPlan) lock() (func(), error) {
	if err := os.MkdirAll(p.Dir, 0o700); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(filepath.Join(p.Dir, ".lock"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		f.Close()
		return nil, errors.New("another backup or restore is running")
	}
	return func() { f.Close() }, nil
}

// skipData leaves out of the data directory what is not state: the live
// database (its snapshot takes its place), uploads still arriving, and the
// record of the last backup, which is about this server and not its data.
func skipData(rel string) bool {
	switch rel {
	case "opensuite.db", "opensuite.db-wal", "opensuite.db-shm", backupStatusName, filepath.Join("files", "tmp"):
		return true
	}
	return false
}

// backup writes one set and returns its name and size.
func (p *backupPlan) backup() (name string, size int64, err error) {
	unlock, err := p.lock()
	if err != nil {
		return "", 0, err
	}
	defer unlock()
	// What a run that died left behind.
	if old, _ := filepath.Glob(filepath.Join(p.Dir, "*.partial")); len(old) > 0 {
		for _, dir := range old {
			os.RemoveAll(dir)
		}
	}
	prev := ""
	if sets := p.sets(); len(sets) > 0 {
		prev = filepath.Join(p.Dir, sets[len(sets)-1])
	}
	in := func(part string) string {
		if prev == "" {
			return ""
		}
		return filepath.Join(prev, part)
	}
	name = p.now().UTC().Format(setStamp)
	final := filepath.Join(p.Dir, name)
	if _, err := os.Lstat(final); err == nil {
		return "", 0, fmt.Errorf("set %s already exists", name)
	}
	tmp := final + ".partial"
	if err := os.Mkdir(tmp, 0o700); err != nil {
		return "", 0, err
	}
	defer func() {
		if err != nil {
			os.RemoveAll(tmp)
		}
	}()
	seen := &owners{Users: map[string]string{}, Groups: map[string]string{}}
	tree := func(part string) *treeCopy {
		c := newTreeCopy()
		c.prev, c.avoid, c.seen = in(part), filepath.Clean(p.Dir), seen
		return c
	}
	data := tree("data")
	data.skip = skipData

	if err := at("the files", data.run(p.Data, filepath.Join(tmp, "data"))); err != nil {
		return "", 0, err
	}
	if err := p.frozen(tmp, tree); err != nil {
		return "", 0, err
	}
	// What was written while the first pass and the engines' copies ran.
	if err := at("the files", data.run(p.Data, filepath.Join(tmp, "data"))); err != nil {
		return "", 0, err
	}
	for _, part := range p.Parts {
		if part.Unit == "" {
			if err := at("the "+part.Name, tree(part.Name).run(part.Path, filepath.Join(tmp, part.Name))); err != nil {
				return "", 0, err
			}
		}
	}

	m := backupManifest{Version: 1, Name: name, Created: p.now().Unix(), owners: *seen}
	for _, part := range append([]backupPart{{Name: "data", Path: p.Data}}, p.Parts...) {
		files, bytes := treeSize(filepath.Join(tmp, part.Name))
		m.Parts = append(m.Parts, manifestPart{part.Name, part.Path, files, bytes})
		size += bytes
	}
	b, _ := json.MarshalIndent(m, "", "  ")
	if err := writeSynced(filepath.Join(tmp, "manifest.json"), b, 0o600); err != nil {
		return "", 0, err
	}
	if err := os.Rename(tmp, final); err != nil {
		return "", 0, err
	}
	// Older sets go; the files they share with newer ones stay, being links.
	if sets := p.sets(); len(sets) > p.Keep {
		for _, old := range sets[:len(sets)-p.Keep] {
			if err := os.RemoveAll(filepath.Join(p.Dir, old)); err != nil {
				log.Printf("backup: removing set %s: %v", old, err)
			}
		}
	}
	return name, size, nil
}

// frozen copies what must not move while it is copied: each engine's store
// with the engine stopped, and the database snapshot while they are still
// down. The engines are started again whatever happens.
func (p *backupPlan) frozen(tmp string, tree func(part string) *treeCopy) (err error) {
	var stopped []string
	began := time.Now()
	defer func() {
		// Side by side: one engine's slow start must not keep the other down.
		failed := make([]error, len(stopped))
		var wg sync.WaitGroup
		for i, unit := range stopped {
			wg.Add(1)
			go func() {
				defer wg.Done()
				failed[i] = p.units.Start(unit)
			}()
		}
		wg.Wait()
		for i, e := range failed {
			if e != nil {
				log.Printf("backup: %s did not start again: %v", stopped[i], e)
				err = errors.Join(err, at("starting the engines again", e))
			}
		}
		if len(stopped) > 0 {
			log.Printf("backup: %s stopped for %s", strings.Join(stopped, " and "), time.Since(began).Round(time.Millisecond))
		}
	}()
	for _, part := range p.Parts {
		if part.Unit == "" || !p.units.Active(part.Unit) {
			continue
		}
		if err := p.units.Stop(part.Unit); err != nil {
			return at("stopping the "+part.Name+" engine", err)
		}
		stopped = append(stopped, part.Unit)
	}
	for _, part := range p.Parts {
		if part.Unit != "" {
			if err := at("the "+part.Name+" store", tree(part.Name).run(part.Path, filepath.Join(tmp, part.Name))); err != nil {
				return err
			}
		}
	}
	return at("the database snapshot", snapshotDB(filepath.Join(p.Data, "opensuite.db"), filepath.Join(tmp, "data", "opensuite.db")))
}

func writeSynced(path string, b []byte, mode fs.FileMode) error {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, mode)
	if err != nil {
		return err
	}
	_, err = f.Write(b)
	if err == nil {
		err = f.Sync()
	}
	if e := f.Close(); err == nil {
		err = e
	}
	return err
}

// ---------------------------------------------------------------------------
// Off the server

// restic runs one restic command against the destination. Everything it
// stores is encrypted here with the key file before it leaves.
func (p *backupPlan) restic(out io.Writer, args ...string) error {
	if _, err := os.Stat(p.KeyFile); err != nil {
		return fmt.Errorf("the key that encrypts the off-server copy: %w", err)
	}
	cmd := exec.Command("restic", args...)
	cmd.Env = append(os.Environ(), "RESTIC_REPOSITORY="+p.Remote, "RESTIC_PASSWORD_FILE="+p.KeyFile)
	cmd.Stdout, cmd.Stderr = out, out
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("restic %s: %w", args[0], err)
	}
	return nil
}

// ship sends a set to the destination and keeps the newest RemoteKeep there.
func (p *backupPlan) ship(set string) error {
	if p.restic(io.Discard, "cat", "config") != nil {
		// Nothing there yet. If it is there after all (out of reach just now,
		// or opened with the wrong key), init refuses and says which.
		if err := p.restic(os.Stderr, "init"); err != nil {
			return fmt.Errorf("the destination could not be opened or made: %w", err)
		}
	}
	if err := p.restic(os.Stderr, "backup", "--tag", "opensuite", "--host", "opensuite", set); err != nil {
		return err
	}
	return p.restic(os.Stderr, "forget", "--quiet", "--tag", "opensuite", "--host", "opensuite", "--group-by", "tags", "--keep-last", strconv.Itoa(p.RemoteKeep), "--prune")
}

// fetch brings a set back from the destination and returns where it is.
func (p *backupPlan) fetch(snapshot, into string) (string, error) {
	if err := p.restic(os.Stderr, "restore", snapshot, "--tag", "opensuite", "--host", "opensuite", "--target", into); err != nil {
		return "", err
	}
	// It comes back under the path it had on the server that made it: one
	// directory inside another down to the set.
	set := into
	for {
		if _, err := os.Stat(filepath.Join(set, "manifest.json")); err == nil {
			return set, nil
		}
		entries, _ := os.ReadDir(set)
		if len(entries) != 1 || !entries[0].IsDir() {
			return "", errors.New("what came back holds no set")
		}
		set = filepath.Join(set, entries[0].Name())
	}
}

// ---------------------------------------------------------------------------
// The record of the last run, shown to the operator in Admin

type backupStatus struct {
	At     int64  `json:"at"`              // when the last run ended; 0 when none has
	OK     bool   `json:"ok"`              // whether it did all it was set to do
	Error  string `json:"error,omitempty"` // the step that failed, in plain words
	Set    string `json:"set,omitempty"`   // the newest complete set on this server
	Local  int64  `json:"local"`           // when that set was completed
	Bytes  int64  `json:"bytes"`
	Sets   int    `json:"sets"`   // how many sets this server holds
	Remote int64  `json:"remote"` // when a set last left the server
	Away   bool   `json:"away"`   // whether an off-server destination is set
}

func readBackupStatus(data string) (st backupStatus) {
	if b, err := os.ReadFile(filepath.Join(data, backupStatusName)); err == nil {
		json.Unmarshal(b, &st)
	}
	return st
}

func (p *backupPlan) writeStatus(st backupStatus) {
	path := filepath.Join(p.Data, backupStatusName)
	b, _ := json.Marshal(st)
	if err := writeSynced(path+".tmp", b, 0o644); err != nil {
		log.Printf("backup: status: %v", err)
		return
	}
	// The app reads it; it runs as the data directory's owner.
	if info, err := os.Stat(p.Data); err == nil && os.Geteuid() == 0 {
		uid, gid := ownerOf(info)
		os.Lchown(path+".tmp", uid, gid)
	}
	os.Chmod(path+".tmp", 0o644)
	if err := os.Rename(path+".tmp", path); err != nil {
		log.Printf("backup: status: %v", err)
	}
}

// runBackup is the nightly job: a set, its copy off the server when one is
// configured, and the record of how it went.
func (p *backupPlan) runBackup() error {
	began := time.Now()
	st := readBackupStatus(p.Data)
	name, size, err := p.backup()
	if err == nil {
		st.Set, st.Local, st.Bytes = name, p.now().Unix(), size
		log.Printf("backup: set %s complete, %s in %s", name, humanBytes(size), time.Since(began).Round(time.Second))
		if p.Remote != "" {
			if err = at("the copy off the server", p.ship(filepath.Join(p.Dir, name))); err == nil {
				st.Remote = p.now().Unix()
				log.Printf("backup: set %s is off the server", name)
			}
		} else {
			log.Printf("backup: no off-server destination is set (OS_BACKUP_REMOTE): this set is on the same disk as the data")
		}
	}
	st.At, st.OK, st.Error, st.Away, st.Sets = p.now().Unix(), err == nil, "", p.Remote != "", len(p.sets())
	if err != nil {
		st.Error = "the backup"
		var stage *stageError
		if errors.As(err, &stage) {
			st.Error = stage.stage
		}
	}
	p.writeStatus(st)
	return err
}

func (s *Server) handleBackupStatus(w http.ResponseWriter, r *http.Request, u *User) {
	ok(w, readBackupStatus(s.cfg.DataDir))
}

// ---------------------------------------------------------------------------
// Restore

// restore puts a set back as this server's state. What is there now is moved
// aside, never deleted. Every part comes back or none does: a database from
// the set beside an engine store that is not from it is the mismatch backups
// exist to prevent.
func (p *backupPlan) restore(set string) error {
	unlock, err := p.lock()
	if err != nil {
		return err
	}
	defer unlock()
	m, err := readManifest(set)
	if err != nil {
		return err
	}
	targets := append([]backupPart{{Name: "data", Path: p.Data}}, p.Parts...)
	var want, have []string
	for _, t := range targets {
		want = append(want, t.Name)
		// The set must not be inside something that is about to be moved away.
		if strings.HasPrefix(filepath.Clean(set)+string(filepath.Separator), filepath.Clean(t.Path)+string(filepath.Separator)) {
			return fmt.Errorf("the set is inside %s, which the restore replaces; move it elsewhere first", t.Path)
		}
	}
	for _, part := range m.Parts {
		have = append(have, part.Name)
	}
	slices.Sort(want)
	slices.Sort(have)
	if !slices.Equal(want, have) {
		return fmt.Errorf("the set holds %s but this server is set up for %s (OS_BACKUP_PARTS); a restore brings back all of them or nothing", strings.Join(have, ", "), strings.Join(want, ", "))
	}
	tree := newTreeCopy()
	if tree.chown {
		if tree.owner, err = m.localOwners(); err != nil {
			return err
		}
	}

	units := []string{}
	for _, part := range p.Parts {
		if part.Unit != "" {
			units = append(units, part.Unit)
		}
	}
	for _, unit := range append([]string{appUnit}, units...) {
		if err := p.units.Stop(unit); err != nil {
			return err
		}
	}
	stamp := p.now().UTC().Format(setStamp)
	record := readBackupStatus(p.Data) // this server's, not the set's: it is put back below
	for _, t := range targets {
		if err := setAside(t.Path, t.Path+".before-restore-"+stamp); err != nil {
			return fmt.Errorf("%s: %w (the services are stopped; nothing has been replaced after this point)", t.Name, err)
		}
		if err := tree.run(filepath.Join(set, t.Name), t.Path); err != nil {
			return fmt.Errorf("%s: %w (the services are stopped; the previous state is beside each directory as .before-restore-%s)", t.Name, err, stamp)
		}
		log.Printf("restore: %s is back in %s", t.Name, t.Path)
	}
	// The logs now run on from an older point. Device copies made on the
	// timeline that was lost must not be resumed against them (epoch.go).
	if err := newTimeline(filepath.Join(p.Data, "opensuite.db")); err != nil {
		return fmt.Errorf("the log epoch: %w (the services are stopped)", err)
	}
	if record.At != 0 {
		p.writeStatus(record)
	}
	// The video engine's keys are among the settings that came back.
	if err := p.units.Stop(videoUnit); err != nil {
		return err
	}
	for _, unit := range append(units, videoUnit, appUnit) {
		if err := p.units.Start(unit); err != nil {
			return err
		}
	}
	log.Printf("restore: set %s (%s) is in place; what was here before is beside each directory as .before-restore-%s", m.Name, time.Unix(m.Created, 0).UTC().Format(time.RFC3339), stamp)
	return nil
}

// setAside moves what is at path out of the way. An empty directory is
// simply removed.
func setAside(path, aside string) error {
	info, err := os.Lstat(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if entries, err := os.ReadDir(path); info.IsDir() && err == nil && len(entries) == 0 {
		return os.Remove(path)
	}
	return os.Rename(path, aside)
}

// localOwners maps the numeric owners recorded in the set to the same names
// on this server. Every name must exist here: the installer makes them.
func (m *backupManifest) localOwners() (func(uid, gid int) (int, int), error) {
	uids, gids := map[int]int{}, map[int]int{}
	var missing []string
	for id, name := range m.Users {
		from, _ := strconv.Atoi(id)
		if u, err := user.Lookup(name); err == nil {
			uids[from], _ = strconv.Atoi(u.Uid)
		} else {
			missing = append(missing, "user "+name)
		}
	}
	for id, name := range m.Groups {
		from, _ := strconv.Atoi(id)
		if g, err := user.LookupGroup(name); err == nil {
			gids[from], _ = strconv.Atoi(g.Gid)
		} else {
			missing = append(missing, "group "+name)
		}
	}
	if len(missing) > 0 {
		slices.Sort(missing)
		return nil, fmt.Errorf("this server lacks %s, which own files in the set; install Open Suite here first (deploy/deploy.sh), then restore", strings.Join(missing, ", "))
	}
	return func(uid, gid int) (int, int) {
		if to, found := uids[uid]; found {
			uid = to
		}
		if to, found := gids[gid]; found {
			gid = to
		}
		return uid, gid
	}, nil
}

// newTimeline gives a restored database a log epoch no device has seen.
func newTimeline(path string) error {
	if _, err := os.Stat(path); err != nil {
		return err
	}
	db, err := sql.Open("sqlite", "file:"+path+"?_pragma=busy_timeout(5000)")
	if err != nil {
		return err
	}
	_, err = db.Exec(`INSERT OR REPLACE INTO kv(k, v) VALUES('log-epoch', ?)`, newEpoch())
	if e := db.Close(); err == nil {
		err = e
	}
	matchDBOwner(path)
	return err
}

// ---------------------------------------------------------------------------
// The commands

const restoreUsage = `usage:
  opensuite backup                          write a set now (what the nightly timer runs)
  opensuite restore --from <set> [--yes]    a set on this server: a directory, a set's name, or "latest"
  opensuite restore --remote [--snapshot <id>] [--yes]
                                            fetch a set from OS_BACKUP_REMOTE first (default: the newest)
Without --yes, restore only says what it would do. See deploy/BACKUP.md.`

func backupCLI(args []string) int {
	p, err := backupSettings()
	if err != nil {
		log.Printf("%s: %v", args[0], err)
		return 1
	}
	if args[0] == "backup" {
		if len(args) > 1 {
			fmt.Fprintln(os.Stderr, restoreUsage)
			return 2
		}
		if err := p.runBackup(); err != nil {
			log.Printf("backup failed: %v", err)
			return 1
		}
		return 0
	}

	flags := flag.NewFlagSet("restore", flag.ContinueOnError)
	flags.Usage = func() { fmt.Fprintln(os.Stderr, restoreUsage) }
	from := flags.String("from", "", "")
	remote := flags.Bool("remote", false, "")
	snapshot := flags.String("snapshot", "latest", "")
	yes := flags.Bool("yes", false, "")
	if flags.Parse(args[1:]) != nil || flags.NArg() > 0 || (*from == "") == !*remote {
		flags.Usage()
		if sets := p.sets(); len(sets) > 0 {
			fmt.Fprintf(os.Stderr, "\nsets in %s: %s\n", p.Dir, strings.Join(sets, " "))
		}
		return 2
	}
	var replaced []string
	for _, t := range append([]backupPart{{Name: "data", Path: p.Data}}, p.Parts...) {
		replaced = append(replaced, t.Path)
	}
	set, fetched := *from, ""
	if *remote {
		if p.Remote == "" {
			log.Print("restore: OS_BACKUP_REMOTE is not set, so there is nowhere to fetch from")
			return 1
		}
		if !*yes {
			fmt.Printf("Would fetch snapshot %q from %s, stop the services and replace:\n  %s\nWhat is there now is moved aside as <directory>.before-restore-<time>. Add --yes to do it.\n", *snapshot, p.Remote, strings.Join(replaced, "\n  "))
			return 2
		}
		fetched = filepath.Join(p.Dir, "fetched-"+p.now().UTC().Format(setStamp))
		if err := os.MkdirAll(fetched, 0o700); err != nil {
			log.Printf("restore: %v", err)
			return 1
		}
		if set, err = p.fetch(*snapshot, fetched); err != nil {
			log.Printf("restore failed: fetching from %s: %v (what arrived is in %s)", p.Remote, err, fetched)
			return 1
		}
	} else {
		if sets := p.sets(); set == "latest" && len(sets) > 0 {
			set = sets[len(sets)-1]
		}
		if setName.MatchString(set) {
			set = filepath.Join(p.Dir, set)
		}
		m, err := readManifest(set)
		if err != nil {
			log.Printf("restore: %v", err)
			return 1
		}
		if !*yes {
			fmt.Printf("Would restore set %s (made %s), stop the services and replace:\n  %s\nWhat is there now is moved aside as <directory>.before-restore-<time>. Add --yes to do it.\n", m.Name, time.Unix(m.Created, 0).UTC().Format(time.RFC3339), strings.Join(replaced, "\n  "))
			return 2
		}
	}
	if err := p.restore(set); err != nil {
		log.Printf("restore failed: %v", err)
		return 1
	}
	if fetched != "" {
		os.RemoveAll(fetched) // a copy of what the destination still holds
	}
	return 0
}
