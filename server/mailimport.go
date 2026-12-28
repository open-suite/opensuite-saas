package main

// Mail import: copies a mailbox from another provider's IMAP server into a
// mailbox here, folders, flags and dates included. It is how a company moves
// its existing mail over before pointing its MX records here, and it can be
// run again just before the switch to bring over only what arrived since.
//
// The source is read over IMAP (implicit TLS on 993, or STARTTLS on 143),
// folder by folder in UID order, in small batches; every message is streamed
// from the source connection straight into an upload to the mail engine, so
// memory use does not depend on message or mailbox size. Messages are then
// filed with Email/import as the engine administrator, pinned to the
// destination's account (a person's or a group's).
//
// Two things make a run idempotent and resumable:
//   - per (import, folder) the source's UIDVALIDITY and the highest UID dealt
//     with are stored after every batch; a run starts after it. A new
//     UIDVALIDITY starts the folder again from the beginning.
//   - a message whose Message-ID is already in the destination folder is
//     skipped, which covers a batch imported just before an interruption and
//     a folder whose UIDs were reset.
//
// Who may import into what: anyone into their own mailbox; an organisation's
// owners and administrators into any mailbox of the organisation, groups
// included. Operators on the server use `opensuite mail-import` (the same
// code, run in the foreground, with no restrictions on the source host).
//
// The source password exists in memory for the run; for a run started from
// the app it is also kept sealed (AES-GCM, key derived from OS_SECRET) in the
// database so the run can resume after a restart, and erased when the run
// ends. The command line never stores it.

import (
	"bufio"
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/tls"
	"database/sql"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"
)

const schemaMailImport = `
CREATE TABLE IF NOT EXISTS mail_imports(
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  created_by TEXT NOT NULL DEFAULT '',
  target TEXT NOT NULL,
  account TEXT NOT NULL,
  host TEXT NOT NULL,
  port INTEGER NOT NULL,
  security TEXT NOT NULL,
  username TEXT NOT NULL,
  folders TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  runner TEXT NOT NULL DEFAULT 'app',
  secret BLOB,
  error TEXT NOT NULL DEFAULT '',
  folder TEXT NOT NULL DEFAULT '',
  imported INTEGER NOT NULL DEFAULT 0,
  skipped INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  bytes INTEGER NOT NULL DEFAULT 0,
  created INTEGER NOT NULL,
  started INTEGER NOT NULL DEFAULT 0,
  finished INTEGER NOT NULL DEFAULT 0,
  heartbeat INTEGER NOT NULL DEFAULT 0,
  UNIQUE(account, host, username)
);
CREATE INDEX IF NOT EXISTS mail_imports_org ON mail_imports(org_id);
CREATE TABLE IF NOT EXISTS mail_import_folders(
  import_id TEXT NOT NULL REFERENCES mail_imports(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  target TEXT NOT NULL DEFAULT '',
  uidvalidity INTEGER NOT NULL DEFAULT 0,
  last_uid INTEGER NOT NULL DEFAULT 0,
  total INTEGER NOT NULL DEFAULT 0,
  done INTEGER NOT NULL DEFAULT 0,
  imported INTEGER NOT NULL DEFAULT 0,
  skipped INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  bytes INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(import_id, name)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS mail_import_errors(
  import_id TEXT NOT NULL REFERENCES mail_imports(id) ON DELETE CASCADE,
  folder TEXT NOT NULL,
  uidvalidity INTEGER NOT NULL,
  uid INTEGER NOT NULL,
  permanent INTEGER NOT NULL DEFAULT 0,
  error TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY(import_id, folder, uidvalidity, uid)
) WITHOUT ROWID;
`

func init() {
	migrations = append(migrations, func(w *sql.DB) error {
		if _, err := w.Exec(schemaMailImport); err != nil {
			return err
		}
		// since: only mail received from this Unix time on (0: all of it).
		// follow: once done, keep bringing new mail every few minutes.
		if err := ensureColumn(w, "mail_imports", "since", "INTEGER NOT NULL DEFAULT 0"); err != nil {
			return err
		}
		return ensureColumn(w, "mail_imports", "follow", "INTEGER NOT NULL DEFAULT 0")
	})
	components["MailImport"] = object(js{
		"id":       str("Import id. Starting an import again with the same mailbox, host and login continues this one."),
		"mailbox":  str("Address of the mailbox mail is imported into."),
		"host":     str("The other provider's IMAP server."),
		"port":     integer(""),
		"security": enum("", "tls", "starttls"),
		"username": str("Login at the other provider."),
		"since":    str("Only mail received on or after this day (YYYY-MM-DD); empty for all of it."),
		"follow":   boolean("Once the import is done, new mail at the other provider keeps coming over every few minutes until the import is stopped."),
		"status": enum("queued and running are in progress; following is done and checking for new mail (follow); interrupted stopped with the server or the command and resumes when started again.",
			"queued", "running", "following", "done", "failed", "stopped", "interrupted"),
		"error":    str("Why it failed."),
		"folder":   str("The folder being imported."),
		"total":    integer("Messages in the source folders."),
		"done":     integer("Messages dealt with, in this run and earlier ones."),
		"imported": integer("Imported in the latest run."),
		"skipped":  integer("Skipped in the latest run: already there, or marked deleted at the source."),
		"failed":   integer("Could not be imported in the latest run; see errors."),
		"bytes":    integer("Bytes imported in the latest run."),
		"started":  integer("Unix seconds."),
		"finished": integer("Unix seconds; 0 while running."),
		"folders": array(object(js{"name": str("Folder at the source."), "target": str("Folder here."), "total": integer(""), "done": integer(""),
			"imported": integer(""), "skipped": integer(""), "failed": integer("")}), "Only from get_mail_import."),
		"errors": array(object(js{"folder": str(""), "uid": integer("The message's UID at the source."), "error": str("")}), "Only from get_mail_import; at most 200."),
	}, "id", "mailbox", "host", "username", "status")
}

// --- folders and flags ------------------------------------------------------------

// importRole is where a source folder goes when it is one of the standard
// ones; "" for any other folder, which keeps its name and place.
var roleByName = map[string]string{
	"inbox": "inbox",
	"sent": "sent", "sent items": "sent", "sent messages": "sent", "sent mail": "sent", "sent-mail": "sent",
	"drafts": "drafts", "draft": "drafts",
	"junk": "junk", "spam": "junk", "junk e-mail": "junk", "junk email": "junk", "junk mail": "junk", "bulk mail": "junk",
	"trash": "trash", "deleted": "trash", "deleted items": "trash", "deleted messages": "trash", "bin": "trash",
	"archive": "archive", "archives": "archive",
}

var roleByAttr = map[imap.MailboxAttr]string{
	imap.MailboxAttrSent: "sent", imap.MailboxAttrDrafts: "drafts", imap.MailboxAttrJunk: "junk",
	imap.MailboxAttrTrash: "trash", imap.MailboxAttrArchive: "archive",
}

// importFolder is one source folder and where it goes.
type importFolder struct {
	Name string   // at the source
	Role string   // the destination's standard folder, or ""
	Path []string // the destination path; for a standard folder its usual name
	Skip string   // why it is not imported, or ""
	All  bool     // the source's view of every message (\All; Gmail's All Mail)
}

func (f importFolder) target() string {
	if f.Role != "" {
		return roleLabel(f.Role)
	}
	return strings.Join(f.Path, "/")
}

func roleLabel(role string) string {
	if role == "inbox" {
		return "Inbox"
	}
	return roleNames[role]
}

// planFolder maps a source folder. Children of INBOX (Dovecot's "INBOX.Sent"
// layout, as on most shared hosts) become top-level folders; a standard
// folder is recognised by its special-use attribute or, at the top level, by
// its usual names; any other keeps its name and hierarchy.
func planFolder(name string, delim rune, attrs []imap.MailboxAttr) importFolder {
	f := importFolder{Name: name}
	for _, a := range attrs {
		switch {
		case strings.EqualFold(string(a), string(imap.MailboxAttrNoSelect)), strings.EqualFold(string(a), string(imap.MailboxAttrNonExistent)):
			f.Skip = "not a folder of messages"
		case strings.EqualFold(string(a), string(imap.MailboxAttrAll)):
			f.Skip, f.All = "a view of messages kept in other folders", true
		case strings.EqualFold(string(a), string(imap.MailboxAttrFlagged)), strings.EqualFold(string(a), string(imap.MailboxAttrImportant)):
			f.Skip = "a view of messages kept in other folders"
		}
	}
	parts := []string{name}
	if delim != 0 {
		parts = strings.Split(name, string(delim))
	}
	parts = slices.DeleteFunc(parts, func(p string) bool { return strings.TrimSpace(p) == "" })
	if len(parts) == 0 {
		f.Skip = "no name"
		return f
	}
	if strings.EqualFold(parts[0], "INBOX") {
		if len(parts) == 1 {
			f.Role, f.Path = "inbox", []string{"Inbox"}
			return f
		}
		parts = parts[1:]
	}
	f.Path = parts
	for _, a := range attrs {
		for attr, role := range roleByAttr {
			if strings.EqualFold(string(a), string(attr)) {
				f.Role = role
			}
		}
	}
	if f.Role == "" && len(parts) == 1 {
		f.Role = roleByName[strings.ToLower(parts[0])]
	}
	if f.Role != "" {
		f.Path = []string{roleLabel(f.Role)}
	}
	return f
}

// importKeywords turns IMAP flags into JMAP keywords. System flags map to
// their JMAP names; other keywords are kept as they are, lowercased, when
// JMAP allows them. deleted reports a message marked for deletion.
func importKeywords(flags []imap.Flag) (kw map[string]bool, deleted bool) {
	kw = map[string]bool{}
	for _, f := range flags {
		switch strings.ToLower(string(f)) {
		case `\seen`:
			kw["$seen"] = true
		case `\flagged`:
			kw["$flagged"] = true
		case `\answered`:
			kw["$answered"] = true
		case `\draft`:
			kw["$draft"] = true
		case `\deleted`:
			deleted = true
		default:
			k := strings.ToLower(string(f))
			if validKeyword(k) && len(kw) < 50 {
				kw[k] = true
			}
		}
	}
	return kw, deleted
}

func validKeyword(k string) bool {
	if k == "" || len(k) > 128 || strings.HasPrefix(k, `\`) {
		return false
	}
	for i := 0; i < len(k); i++ {
		c := k[i]
		if c < 0x21 || c > 0x7e || strings.IndexByte(`(){]%*"\`, c) >= 0 {
			return false
		}
	}
	return true
}

// messageID reads the Message-ID out of a fetched header block.
func messageID(header []byte) string {
	sc := bufio.NewScanner(bytes.NewReader(header))
	sc.Buffer(make([]byte, 4096), 64<<10)
	value, in := "", false
	for sc.Scan() {
		line := sc.Text()
		if in && (strings.HasPrefix(line, " ") || strings.HasPrefix(line, "\t")) {
			value += strings.TrimSpace(line)
			continue
		}
		if in {
			break
		}
		if k, v, found := strings.Cut(line, ":"); found && strings.EqualFold(strings.TrimSpace(k), "Message-ID") {
			value, in = strings.TrimSpace(v), true
		}
	}
	value = strings.TrimSpace(value)
	if i := strings.IndexByte(value, '<'); i >= 0 {
		if j := strings.IndexByte(value[i:], '>'); j > 0 {
			value = value[i+1 : i+j]
		}
	}
	return strings.TrimSpace(value)
}

// --- where mail goes --------------------------------------------------------------

// mailSink is the destination mailbox. The engine's is jmapSink; tests use
// their own.
type mailSink interface {
	mailboxes(ctx context.Context) ([]sinkBox, error)
	createMailbox(ctx context.Context, name, parentID, role string) (string, error)
	// messageIDs maps the Message-IDs in a folder (in the whole mailbox for
	// "") to their emails' ids.
	messageIDs(ctx context.Context, mailboxID string) (map[string]string, error)
	upload(ctx context.Context, r io.Reader, size int64) (string, error)
	// importEmails files messages; created maps keys to the new emails' ids,
	// refused keys to why.
	importEmails(ctx context.Context, emails map[string]sinkEmail) (created, refused map[string]string, err error)
	// addToMailbox puts emails already here into one more folder too.
	addToMailbox(ctx context.Context, emailIDs []string, mailboxID string) error
}

type sinkBox struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	ParentID string `json:"parentId"`
	Role     string `json:"role"`
}

type sinkEmail struct {
	BlobID     string          `json:"blobId"`
	MailboxIDs map[string]bool `json:"mailboxIds"`
	Keywords   map[string]bool `json:"keywords"`
	ReceivedAt string          `json:"receivedAt,omitempty"`
}

// The engine accepts uploads up to this size (x:Jmap maxUploadSize); bigger
// messages are reported, not imported.
const importMaxMessage = 50_000_000

var jmapImportUsing = []string{"urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"}

// jmapSink writes as the engine administrator, pinned to one account. The
// administrator's uploads are not held to the per-account upload quota (50 MB
// or 1,000 files per hour, which a person's own credentials would hit after
// a few messages with attachments).
type jmapSink struct {
	s       *Server
	account string
}

func (j *jmapSink) call(ctx context.Context, calls ...jmapCall) ([]jmapResult, error) {
	return j.s.jmapAdminUsing(ctx, j.s.cfg.MailURL, jmapImportUsing, calls...)
}

func (j *jmapSink) mailboxes(ctx context.Context) ([]sinkBox, error) {
	res, err := j.call(ctx, jmapCall{"Mailbox/get", map[string]any{"accountId": j.account, "properties": []string{"name", "parentId", "role"}}})
	if err != nil {
		return nil, err
	}
	var g struct {
		List []sinkBox `json:"list"`
	}
	if err := json.Unmarshal(res[0].Args, &g); err != nil {
		return nil, err
	}
	return g.List, nil
}

func (j *jmapSink) createMailbox(ctx context.Context, name, parentID, role string) (string, error) {
	box := map[string]any{"name": name, "isSubscribed": true}
	if parentID != "" {
		box["parentId"] = parentID
	}
	if role != "" {
		box["role"] = role
	}
	res, err := j.call(ctx, jmapCall{"Mailbox/set", map[string]any{"accountId": j.account, "create": map[string]any{"b": box}}})
	if err != nil {
		return "", err
	}
	var sr setResult
	json.Unmarshal(res[0].Args, &sr)
	if id := sr.Created["b"].ID; id != "" {
		return id, nil
	}
	return "", errf("the folder %q could not be created: %s", name, res[0].Args)
}

func (j *jmapSink) messageIDs(ctx context.Context, mailboxID string) (map[string]string, error) {
	out := map[string]string{}
	const page = 500
	var filter any
	if mailboxID != "" {
		filter = map[string]string{"inMailbox": mailboxID}
	}
	for pos := 0; ; pos += page {
		res, err := j.call(ctx,
			jmapCall{"Email/query", map[string]any{"accountId": j.account, "filter": filter, "position": pos, "limit": page}},
			jmapCall{"Email/get", map[string]any{"accountId": j.account, "#ids": map[string]string{"resultOf": "0", "name": "Email/query", "path": "/ids"}, "properties": []string{"id", "messageId"}}},
		)
		if err != nil {
			return nil, err
		}
		var q queryResult
		json.Unmarshal(res[0].Args, &q)
		var g struct {
			List []struct {
				ID        string   `json:"id"`
				MessageID []string `json:"messageId"`
			} `json:"list"`
		}
		json.Unmarshal(res[1].Args, &g)
		for _, m := range g.List {
			for _, id := range m.MessageID {
				out[id] = m.ID
			}
		}
		if len(q.IDs) < page {
			return out, nil
		}
	}
}

func (j *jmapSink) upload(ctx context.Context, r io.Reader, size int64) (string, error) {
	// The transport may go on reading the body after Do returns (an early
	// answer); the source connection must not be read past this message
	// until it has stopped, so wait for it to close the body.
	body := &closeSignal{r: r, done: make(chan struct{})}
	req, err := http.NewRequestWithContext(ctx, "POST", j.s.cfg.MailURL+"/jmap/upload/"+url.PathEscape(j.account)+"/", body)
	if err != nil {
		return "", err
	}
	req.ContentLength = size
	user, pass, _ := strings.Cut(j.s.cfg.MailAdmin, ":")
	req.SetBasicAuth(user, pass)
	req.Header.Set("Content-Type", "message/rfc822")
	res, err := mailClient.Do(req)
	select {
	case <-body.done:
	case <-time.After(30 * time.Second):
	}
	if err != nil {
		return "", err
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(res.Body, 64<<10))
	var up struct {
		BlobID string `json:"blobId"`
	}
	if res.StatusCode == 200 && json.Unmarshal(raw, &up) == nil && up.BlobID != "" {
		return up.BlobID, nil
	}
	err = errf("the mail service refused the message (%d %s)", res.StatusCode, strings.TrimSpace(string(raw)))
	if res.StatusCode >= 400 && res.StatusCode < 500 && res.StatusCode != 429 {
		return "", refusedError{err}
	}
	return "", err
}

// refusedError is the engine turning down one message; anything else from
// it (unreachable, overloaded) ends the batch and the run tries again.
type refusedError struct{ error }

type closeSignal struct {
	r    io.Reader
	once sync.Once
	done chan struct{}
}

func (c *closeSignal) Read(p []byte) (int, error) { return c.r.Read(p) }
func (c *closeSignal) Close() error {
	c.once.Do(func() { close(c.done) })
	return nil
}

func (j *jmapSink) importEmails(ctx context.Context, emails map[string]sinkEmail) (map[string]string, map[string]string, error) {
	res, err := j.call(ctx, jmapCall{"Email/import", map[string]any{"accountId": j.account, "emails": emails}})
	if err != nil {
		return nil, nil, err
	}
	var r struct {
		Created map[string]struct {
			ID string `json:"id"`
		} `json:"created"`
		NotCreated map[string]struct {
			Type        string `json:"type"`
			Description string `json:"description"`
		} `json:"notCreated"`
	}
	json.Unmarshal(res[0].Args, &r)
	created, refused := map[string]string{}, map[string]string{}
	for k := range emails {
		if c, made := r.Created[k]; made {
			created[k] = c.ID
			continue
		}
		e := r.NotCreated[k]
		refused[k] = strings.TrimSpace("the mail service refused it: " + e.Type + " " + e.Description)
	}
	return created, refused, nil
}

func (j *jmapSink) addToMailbox(ctx context.Context, emailIDs []string, mailboxID string) error {
	update := map[string]any{}
	for _, id := range emailIDs {
		update[id] = map[string]any{"mailboxIds/" + mailboxID: true}
	}
	res, err := j.call(ctx, jmapCall{"Email/set", map[string]any{"accountId": j.account, "update": update}})
	if err != nil {
		return err
	}
	var sr setResult
	if json.Unmarshal(res[0].Args, &sr); len(sr.NotUpdated) > 0 {
		return errf("the mail service did not file %d messages in the folder: %s", len(sr.NotUpdated), res[0].Args)
	}
	return nil
}

// boxes resolves destination folders, creating the missing ones.
type boxes struct {
	sink mailSink
	list []sinkBox
}

func (b *boxes) role(ctx context.Context, role string) (string, error) {
	for _, x := range b.list {
		if x.Role == role {
			return x.ID, nil
		}
	}
	id, err := b.sink.createMailbox(ctx, roleLabel(role), "", role)
	if err != nil {
		return "", err
	}
	b.list = append(b.list, sinkBox{ID: id, Name: roleLabel(role), Role: role})
	return id, nil
}

func (b *boxes) child(ctx context.Context, parent, name string) (string, error) {
	for _, x := range b.list {
		if x.ParentID == parent && strings.EqualFold(x.Name, name) {
			return x.ID, nil
		}
	}
	id, err := b.sink.createMailbox(ctx, name, parent, "")
	if err != nil {
		return "", err
	}
	b.list = append(b.list, sinkBox{ID: id, Name: name, ParentID: parent})
	return id, nil
}

// find returns the folder's destination id, or "" when it does not exist yet.
func (b *boxes) find(f importFolder) string {
	if f.Role != "" {
		for _, x := range b.list {
			if x.Role == f.Role {
				return x.ID
			}
		}
		return ""
	}
	parent := ""
	for i, seg := range f.Path {
		if i == 0 && len(f.Path) > 1 {
			if r := roleByName[strings.ToLower(seg)]; r != "" && r != "inbox" {
				parent = b.find(importFolder{Role: r})
				if parent == "" {
					return ""
				}
				continue
			}
		}
		found := ""
		for _, x := range b.list {
			if x.ParentID == parent && strings.EqualFold(x.Name, seg) {
				found = x.ID
			}
		}
		if found == "" {
			return ""
		}
		parent = found
	}
	return parent
}

func (b *boxes) resolve(ctx context.Context, f importFolder) (string, error) {
	if f.Role != "" {
		return b.role(ctx, f.Role)
	}
	parent := ""
	for i, seg := range f.Path {
		var err error
		// A folder inside a standard one ("Sent/2019") goes inside ours.
		if r := roleByName[strings.ToLower(seg)]; i == 0 && len(f.Path) > 1 && r != "" && r != "inbox" {
			parent, err = b.role(ctx, r)
		} else {
			parent, err = b.child(ctx, parent, seg)
		}
		if err != nil {
			return "", err
		}
	}
	return parent, nil
}

// --- the source -------------------------------------------------------------------

// idleConn fails a connection that goes quiet for too long, so a source that
// stops answering cannot hold a run forever.
type idleConn struct {
	net.Conn
	idle time.Duration
}

func (c *idleConn) Read(p []byte) (int, error) {
	c.Conn.SetReadDeadline(time.Now().Add(c.idle))
	return c.Conn.Read(p)
}

func (c *idleConn) Write(p []byte) (int, error) {
	c.Conn.SetWriteDeadline(time.Now().Add(c.idle))
	return c.Conn.Write(p)
}

type importSource struct {
	Host     string
	Port     int
	Security string // tls, starttls, or none (loopback only)
	Username string
}

var errImportAuth = errors.New("the other provider refused the login: check the username and password")

// permanentError ends a run without retrying.
type permanentError struct{ error }

func isLoopback(ip net.IP) bool { return ip.IsLoopback() }

// publicAddress reports whether an address may be connected to on a
// person's behalf: not this machine, not a private or reserved network.
func publicAddress(ip net.IP) bool {
	return isPublicIP(ip)
}

// dialSource connects and signs in. With anyHost false (a person's import)
// only public addresses are reached, at the address checked.
func dialSource(ctx context.Context, src importSource, password string, anyHost bool) (*imapclient.Client, error) {
	ctx, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()
	ips, err := net.DefaultResolver.LookupIP(ctx, "ip", src.Host)
	if err != nil || len(ips) == 0 {
		return nil, errf("%s could not be found", src.Host)
	}
	ip := ips[0]
	if !anyHost && !publicAddress(ip) {
		return nil, permanentError{errf("%s is not a public address", src.Host)}
	}
	if src.Security == "none" && !isLoopback(ip) {
		return nil, permanentError{errf("an unencrypted connection is only allowed to this machine")}
	}
	d := &net.Dialer{Timeout: 30 * time.Second}
	raw, err := d.DialContext(ctx, "tcp", net.JoinHostPort(ip.String(), strconv.Itoa(src.Port)))
	if err != nil {
		return nil, err
	}
	conn := &idleConn{Conn: raw, idle: 5 * time.Minute}
	tlsConf := &tls.Config{ServerName: src.Host, MinVersion: tls.VersionTLS12}
	opts := &imapclient.Options{TLSConfig: tlsConf}
	var c *imapclient.Client
	switch src.Security {
	case "tls":
		tc := tls.Client(conn, tlsConf)
		if err := tc.HandshakeContext(ctx); err != nil {
			raw.Close()
			return nil, err
		}
		c = imapclient.New(tc, opts)
	case "starttls":
		if c, err = imapclient.NewStartTLS(conn, opts); err != nil {
			raw.Close()
			return nil, err
		}
	case "none":
		c = imapclient.New(conn, opts)
	default:
		raw.Close()
		return nil, permanentError{errf("unknown connection security %q", src.Security)}
	}
	stop := context.AfterFunc(ctx, func() { c.Close() })
	defer stop()
	if err := c.WaitGreeting(); err != nil {
		c.Close()
		return nil, err
	}
	if err := c.Login(src.Username, password).Wait(); err != nil {
		c.Close()
		var ie *imap.Error
		if errors.As(err, &ie) {
			switch ie.Code {
			case imap.ResponseCodeUnavailable, imap.ResponseCodeServerBug, imap.ResponseCodeLimit, imap.ResponseCodeInUse:
				return nil, err
			}
			return nil, permanentError{errImportAuth}
		}
		return nil, err
	}
	return c, nil
}

// gmailSystemFolder plans Gmail's own folders ("[Gmail]/Sent Mail", "[Google
// Mail]/All Mail" in some countries) by their names without the prefix, for
// when the server does not mark them; the marks, when there, still decide.
func gmailSystemFolder(f importFolder, delim rune, attrs []imap.MailboxAttr) importFolder {
	for _, prefix := range []string{"[Gmail]", "[Google Mail]"} {
		rest, ok := strings.CutPrefix(f.Name, prefix+string(delim))
		if !ok || delim == 0 {
			continue
		}
		g := planFolder(rest, delim, attrs)
		g.Name, g.All = f.Name, g.All || f.All
		switch strings.ToLower(rest) {
		case "all mail":
			g.All, g.Skip = true, "a view of messages kept in other folders"
		case "starred", "important":
			g.Skip = "a view of messages kept in other folders"
		case "sent mail":
			g.Role, g.Path = "sent", []string{roleLabel("sent")}
		}
		if g.All {
			g.Skip = "a view of messages kept in other folders"
		}
		return g
	}
	return f
}

// listFolders lists the source's folders with where each goes, INBOX first,
// then the standard ones, then the rest by name.
func listFolders(c *imapclient.Client, labels bool) ([]importFolder, error) {
	// Dovecot and most others list special-use attributes anyway; asking
	// for them needs LIST-EXTENDED (or IMAP4rev2).
	var opts *imap.ListOptions
	if caps := c.Caps(); caps.Has(imap.CapSpecialUse) && (caps.Has(imap.CapListExtended) || caps.Has(imap.CapIMAP4rev2)) {
		opts = &imap.ListOptions{ReturnSpecialUse: true}
	}
	list, err := c.List("", "*", opts).Collect()
	if err != nil {
		return nil, err
	}
	var out []importFolder
	for _, l := range list {
		f := planFolder(l.Mailbox, l.Delim, l.Attrs)
		if labels {
			f = gmailSystemFolder(f, l.Delim, l.Attrs)
		}
		if labels && f.All {
			f.Skip, f.Role, f.Path = "", "archive", []string{roleLabel("archive")}
		}
		out = append(out, f)
	}
	rank := func(f importFolder) int {
		switch {
		case f.All:
			return 3 // last: it brings only what no other folder had
		case f.Role == "inbox":
			return 0
		case f.Role == "":
			return 2
		}
		return 1
	}
	sort.SliceStable(out, func(i, j int) bool {
		if rank(out[i]) != rank(out[j]) {
			return rank(out[i]) < rank(out[j])
		}
		return out[i].Name < out[j].Name
	})
	return out, nil
}

// --- a run ------------------------------------------------------------------------

type importJob struct {
	ID, OrgID, Target, Account string
	Source                     importSource
	Folders                    []string // only these, by source name or destination path; all when empty
	Since                      int64    // only mail received from this Unix time on; 0 for all
	Follow                     bool     // keep bringing new mail once done
}

type importRun struct {
	s        *Server
	job      *importJob
	password string
	sink     mailSink
	anyHost  bool
	dryRun   bool
	report   func(string) // progress lines, for the command line
	// batch is how many messages are fetched and filed at once.
	batch int
	said  time.Time // when progress was last reported
	// labels is set for a source whose folders are labels on one store of
	// messages (Gmail): a message under several labels is one message in
	// several folders here, and the All Mail folder, last, brings only what
	// had no label (archived mail) into Archive. seen is then every
	// Message-ID in the destination, with its email's id.
	labels bool
	seen   map[string]string

	imported, skipped, failed, bytes int64
}

// capGmail is Gmail's IMAP extension; its servers keep labels, not folders.
const capGmail = imap.Cap("X-GM-EXT-1")

// sourceHasLabels tells a Gmail source; tests stand in for one (the test
// server cannot announce Gmail's extension).
var sourceHasLabels = func(c *imapclient.Client) bool { return c.Caps().Has(capGmail) }

func (r *importRun) say(format string, a ...any) {
	if r.report != nil {
		r.report(fmt.Sprintf(format, a...))
	}
}

func (r *importRun) wanted(f importFolder) bool {
	if len(r.job.Folders) == 0 {
		return true
	}
	for _, w := range r.job.Folders {
		if strings.EqualFold(w, f.Name) || strings.EqualFold(w, f.target()) {
			return true
		}
	}
	return false
}

// run imports until done, reconnecting after a lost connection with growing
// pauses. A refused login is not retried: shared hosts block an address
// after a few.
func (r *importRun) run(ctx context.Context) error {
	if r.batch == 0 {
		r.batch = 50
	}
	backoff := []time.Duration{5 * time.Second, 15 * time.Second, 30 * time.Second, time.Minute, 2 * time.Minute}
	for attempt := 0; ; attempt++ {
		before := r.imported + r.skipped + r.failed
		err := r.once(ctx)
		if err == nil {
			return nil
		}
		var perm permanentError
		if ctx.Err() != nil || errors.As(err, &perm) {
			return err
		}
		if r.imported+r.skipped+r.failed > before {
			attempt = 0
		}
		if attempt >= len(backoff) {
			return err
		}
		r.say("connection lost (%v); trying again in %s", err, backoff[attempt])
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(backoff[attempt]):
		}
	}
}

func (r *importRun) once(ctx context.Context) error {
	c, err := dialSource(ctx, r.job.Source, r.password, r.anyHost)
	if err != nil {
		return err
	}
	defer c.Close()
	stop := context.AfterFunc(ctx, func() { c.Close() })
	defer stop()
	r.labels = sourceHasLabels(c)
	folders, err := listFolders(c, r.labels)
	if err != nil {
		return err
	}
	var bx *boxes
	if r.sink != nil {
		list, err := r.sink.mailboxes(ctx)
		if err != nil {
			return errf("the mail service: %w", err)
		}
		bx = &boxes{sink: r.sink, list: list}
		if r.labels {
			if r.seen, err = r.sink.messageIDs(ctx, ""); err != nil {
				return errf("the mail service: %w", err)
			}
		}
	}
	var todo []importFolder
	for _, f := range folders {
		switch {
		case f.Skip != "":
			r.say("%-30s skipped: %s", f.Name, f.Skip)
		case !r.wanted(f):
		default:
			todo = append(todo, f)
		}
	}
	if len(todo) == 0 {
		return permanentError{errf("no folders to import")}
	}
	if !r.dryRun {
		// Totals first, so progress has a denominator from the start.
		for _, f := range todo {
			st, err := c.Status(f.Name, &imap.StatusOptions{NumMessages: true}).Wait()
			if err != nil {
				return err
			}
			r.s.w.Exec(`INSERT INTO mail_import_folders(import_id, name, target, total) VALUES(?,?,?,?)
				ON CONFLICT(import_id, name) DO UPDATE SET target = excluded.target, total = excluded.total`, r.job.ID, f.Name, f.target(), *st.NumMessages)
		}
	}
	for _, f := range todo {
		if err := r.folder(ctx, c, bx, f); err != nil {
			return err
		}
	}
	return nil
}

type importMeta struct {
	uid   imap.UID
	size  int64
	flags []imap.Flag
	date  time.Time
	msgID string
}

func (r *importRun) folder(ctx context.Context, c *imapclient.Client, bx *boxes, f importFolder) error {
	sel, err := c.Select(f.Name, &imap.SelectOptions{ReadOnly: true}).Wait()
	if err != nil {
		return err
	}
	var validity, last uint32
	r.s.r.QueryRow(`SELECT uidvalidity, last_uid FROM mail_import_folders WHERE import_id = ? AND name = ?`, r.job.ID, f.Name).Scan(&validity, &last)
	if validity != sel.UIDValidity {
		// New UIDs at the source: start the folder again. Message-IDs keep
		// what is already here from being imported twice.
		last = 0
		if !r.dryRun {
			r.s.w.Exec(`DELETE FROM mail_import_errors WHERE import_id = ? AND folder = ?`, r.job.ID, f.Name)
			r.s.w.Exec(`UPDATE mail_import_folders SET uidvalidity = ?, last_uid = 0 WHERE import_id = ? AND name = ?`, sel.UIDValidity, r.job.ID, f.Name)
		}
	}
	// What failed last time for a reason that may pass is tried again.
	var pending []imap.UID
	if rows, err := r.s.r.Query(`SELECT uid FROM mail_import_errors WHERE import_id = ? AND folder = ? AND uidvalidity = ? AND permanent = 0 ORDER BY uid`,
		r.job.ID, f.Name, sel.UIDValidity); err == nil {
		for rows.Next() {
			var u uint32
			rows.Scan(&u)
			pending = append(pending, imap.UID(u))
		}
		rows.Close()
	}
	total := int64(sel.NumMessages)
	if sel.NumMessages > 0 {
		// With a start day, the folder is what arrived since: all of it is
		// searched (for the total), and what is past last is to do.
		crit := &imap.SearchCriteria{UID: []imap.UIDSet{{{Start: imap.UID(last + 1), Stop: 0}}}}
		if r.job.Since > 0 {
			crit = &imap.SearchCriteria{Since: time.Unix(r.job.Since, 0).UTC()}
		}
		data, err := c.UIDSearch(crit, nil).Wait()
		if err != nil {
			return err
		}
		all := data.AllUIDs()
		if r.job.Since > 0 {
			total = int64(len(all))
		}
		for _, u := range all {
			if uint32(u) > last { // "n:*" always matches the last message
				pending = append(pending, u)
			}
		}
	}
	slices.Sort(pending)
	pending = slices.Compact(pending)
	done := max(0, total-int64(len(pending)))

	if r.dryRun {
		var size int64
		for i := 0; i < len(pending); i += 500 {
			msgs, err := c.Fetch(imap.UIDSetNum(pending[i:min(i+500, len(pending))]...), &imap.FetchOptions{UID: true, RFC822Size: true}).Collect()
			if err != nil {
				return err
			}
			for _, m := range msgs {
				size += m.RFC822Size
			}
		}
		where := "new folder"
		if bx != nil && bx.find(f) != "" {
			where = "existing folder"
		}
		r.say("%-30s -> %-24s %6d messages, %6d to import (%s), %s", f.Name, f.target(), total, len(pending), humanBytes(size), where)
		r.imported += int64(len(pending))
		r.bytes += size
		return nil
	}

	r.s.w.Exec(`UPDATE mail_import_folders SET total = ?, done = ? WHERE import_id = ? AND name = ?`, total, done, r.job.ID, f.Name)
	r.s.w.Exec(`UPDATE mail_imports SET folder = ?, heartbeat = ? WHERE id = ?`, f.Name, now(), r.job.ID)
	if len(pending) == 0 {
		r.say("%-30s -> %-24s nothing new (%d messages)", f.Name, f.target(), total)
		return nil
	}
	boxID, err := bx.resolve(ctx, f)
	if err != nil {
		return errf("%s: %w", f.target(), err)
	}
	// What is already here is not imported again: in this folder, or with
	// labels anywhere in the mailbox (a label's message already here is put
	// in this folder too; All Mail's is left where it is).
	have := r.seen
	link := r.labels && !f.All
	if !r.labels {
		if have, err = r.sink.messageIDs(ctx, boxID); err != nil {
			return errf("the mail service: %w", err)
		}
	}
	r.say("%-30s -> %-24s %d to import", f.Name, f.target(), len(pending))
	var sum folderStats
	for i := 0; i < len(pending); i += r.batch {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		chunk := pending[i:min(i+r.batch, len(pending))]
		var fs folderStats
		errs, err := r.chunk(ctx, c, boxID, have, link, chunk, &fs)
		if err != nil {
			return err
		}
		done += int64(len(chunk))
		r.save(f.Name, sel.UIDValidity, chunk, done, &fs, errs)
		sum.imported, sum.skipped, sum.failed, sum.bytes = sum.imported+fs.imported, sum.skipped+fs.skipped, sum.failed+fs.failed, sum.bytes+fs.bytes
		if i+r.batch < len(pending) && time.Since(r.said) < 5*time.Second {
			continue
		}
		r.said = time.Now()
		r.say("%-30s %d/%d  imported %d, skipped %d, failed %d, %s", f.Name, done, total, sum.imported, sum.skipped, sum.failed, humanBytes(sum.bytes))
	}
	return nil
}

type folderStats struct{ imported, skipped, failed, bytes int64 }

type importErr struct {
	uid       imap.UID
	permanent bool
	text      string
}

// chunk imports one batch: their sizes, flags and Message-IDs first, then the
// messages to import, each streamed into an upload, then one Email/import.
// With link, a message already here is put in this folder too.
func (r *importRun) chunk(ctx context.Context, c *imapclient.Client, boxID string, have map[string]string, link bool, uids []imap.UID, fs *folderStats) ([]importErr, error) {
	header := &imap.FetchItemBodySection{Specifier: imap.PartSpecifierHeader, HeaderFields: []string{"Message-ID"}, Peek: true}
	msgs, err := c.Fetch(imap.UIDSetNum(uids...), &imap.FetchOptions{UID: true, Flags: true, InternalDate: true, RFC822Size: true,
		BodySection: []*imap.FetchItemBodySection{header}}).Collect()
	if err != nil {
		return nil, err
	}
	meta := map[imap.UID]*importMeta{}
	var want []imap.UID
	var errs []importErr
	var also []string // emails already here that go in this folder too
	for _, m := range msgs {
		im := &importMeta{uid: m.UID, size: m.RFC822Size, flags: m.Flags, date: m.InternalDate, msgID: messageID(m.FindBodySection(header))}
		meta[m.UID] = im
		_, deleted := importKeywords(m.Flags)
		switch {
		case deleted:
			fs.skipped++
		case im.msgID != "" && have[im.msgID] != "":
			fs.skipped++
			if link {
				also = append(also, have[im.msgID])
			}
		case im.size > importMaxMessage:
			fs.failed++
			errs = append(errs, importErr{m.UID, true, fmt.Sprintf("larger than the %d MB limit (%s)", importMaxMessage/1_000_000, humanBytes(im.size))})
		default:
			want = append(want, m.UID)
		}
	}
	// Messages gone from the source since the search are counted as skipped.
	fs.skipped += int64(len(uids) - len(msgs))
	if len(also) > 0 {
		if err := r.sink.addToMailbox(ctx, also, boxID); err != nil {
			return nil, errf("the mail service: %w", err)
		}
	}
	if len(want) == 0 {
		return errs, nil
	}
	blobs := map[imap.UID]string{}
	cmd := c.Fetch(imap.UIDSetNum(want...), &imap.FetchOptions{UID: true, BodySection: []*imap.FetchItemBodySection{{Peek: true}}})
	for msg := cmd.Next(); msg != nil; msg = cmd.Next() {
		var uid imap.UID
		for item := msg.Next(); item != nil; item = msg.Next() {
			switch it := item.(type) {
			case imapclient.FetchItemDataUID:
				uid = it.UID
			case imapclient.FetchItemDataBodySection:
				// The client hands over a UID FETCH answer only once it has
				// seen the UID, so it is known before the message's bytes.
				if meta[uid] == nil || it.Literal == nil {
					continue
				}
				blob, err := r.sink.upload(ctx, it.Literal, it.Literal.Size())
				var refused refusedError
				switch {
				case err == nil:
					blobs[uid] = blob
				case errors.As(err, &refused):
					errs = append(errs, importErr{uid, false, err.Error()})
					fs.failed++
					meta[uid] = nil
				default:
					// The engine or the source went away mid-batch; the
					// connection is dropped and the batch done again. The
					// client's reader waits for each literal to be read, so
					// close the connection first and then drain what is left.
					go c.Close()
					cmd.Close()
					return nil, err
				}
			}
		}
	}
	if err := cmd.Close(); err != nil {
		return nil, err
	}
	for _, uid := range want {
		if meta[uid] != nil && blobs[uid] == "" {
			errs = append(errs, importErr{uid, false, "the other provider did not send this message"})
			fs.failed++
		}
	}
	if len(blobs) == 0 {
		return errs, nil
	}
	emails := map[string]sinkEmail{}
	for uid, blob := range blobs {
		m := meta[uid]
		kw, _ := importKeywords(m.flags)
		e := sinkEmail{BlobID: blob, MailboxIDs: map[string]bool{boxID: true}, Keywords: kw}
		if !m.date.IsZero() {
			e.ReceivedAt = m.date.UTC().Format(time.RFC3339)
		}
		emails[strconv.FormatUint(uint64(uid), 10)] = e
	}
	created, refused, err := r.sink.importEmails(ctx, emails)
	if err != nil {
		return nil, errf("the mail service: %w", err)
	}
	for key := range emails {
		n, _ := strconv.ParseUint(key, 10, 32)
		m := meta[imap.UID(n)]
		if why, bad := refused[key]; bad {
			errs = append(errs, importErr{m.uid, false, why})
			fs.failed++
			continue
		}
		fs.imported++
		fs.bytes += m.size
		if m.msgID != "" {
			have[m.msgID] = created[key]
		}
	}
	return errs, nil
}

// save records a batch: how far the folder has got, its errors, and the run's
// counts, in one transaction. An earlier error for a message in the batch is
// replaced by this attempt's outcome.
func (r *importRun) save(folder string, validity uint32, uids []imap.UID, done int64, fs *folderStats, errs []importErr) {
	tx, err := r.s.w.Begin()
	if err != nil {
		log.Printf("mail import %s: %v", r.job.ID, err)
		return
	}
	defer tx.Rollback()
	tx.Exec(`UPDATE mail_import_folders SET uidvalidity = ?, last_uid = max(last_uid, ?), done = ?,
		imported = imported + ?, skipped = skipped + ?, failed = failed + ?, bytes = bytes + ?
		WHERE import_id = ? AND name = ?`, validity, uint32(uids[len(uids)-1]), done, fs.imported, fs.skipped, fs.failed, fs.bytes, r.job.ID, folder)
	for _, u := range uids {
		tx.Exec(`DELETE FROM mail_import_errors WHERE import_id = ? AND folder = ? AND uidvalidity = ? AND uid = ?`, r.job.ID, folder, validity, uint32(u))
	}
	for _, e := range errs {
		perm := 0
		if e.permanent {
			perm = 1
		}
		tx.Exec(`INSERT OR REPLACE INTO mail_import_errors(import_id, folder, uidvalidity, uid, permanent, error, at) VALUES(?,?,?,?,?,?,?)`,
			r.job.ID, folder, validity, uint32(e.uid), perm, e.text, now())
	}
	tx.QueryRow(`SELECT coalesce(sum(imported),0), coalesce(sum(skipped),0), coalesce(sum(failed),0), coalesce(sum(bytes),0) FROM mail_import_folders WHERE import_id = ?`, r.job.ID).
		Scan(&r.imported, &r.skipped, &r.failed, &r.bytes)
	tx.Exec(`UPDATE mail_imports SET status = 'running', imported = ?, skipped = ?, failed = ?, bytes = ?, heartbeat = ? WHERE id = ?`,
		r.imported, r.skipped, r.failed, r.bytes, now(), r.job.ID)
	if err := tx.Commit(); err != nil {
		log.Printf("mail import %s: %v", r.job.ID, err)
	}
}

func humanBytes(n int64) string {
	switch {
	case n >= 1<<30:
		return fmt.Sprintf("%.1f GB", float64(n)/(1<<30))
	case n >= 1<<20:
		return fmt.Sprintf("%.1f MB", float64(n)/(1<<20))
	case n >= 1<<10:
		return fmt.Sprintf("%.0f KB", float64(n)/(1<<10))
	}
	return fmt.Sprintf("%d bytes", n)
}

// --- jobs: claiming, running, resuming ---------------------------------------------

// A run proves it is alive by its heartbeat; another process may not take
// over an import whose heartbeat is this recent.
const importStale = 2 * 60

type importManager struct {
	mu      sync.Mutex
	running map[string]context.CancelCauseFunc
	slots   chan struct{}
	wg      sync.WaitGroup
}

var importJobs = &importManager{running: map[string]context.CancelCauseFunc{}, slots: make(chan struct{}, 2)}

var errImportStopped = errors.New("stopped")

func (s *Server) sealSecret(id, plain string) []byte {
	block, _ := aes.NewCipher(s.derive("mail-import"))
	gcm, _ := cipher.NewGCM(block)
	nonce := make([]byte, gcm.NonceSize())
	rand.Read(nonce)
	return gcm.Seal(nonce, nonce, []byte(plain), []byte(id))
}

func (s *Server) openSecret(id string, sealed []byte) (string, error) {
	block, _ := aes.NewCipher(s.derive("mail-import"))
	gcm, _ := cipher.NewGCM(block)
	if len(sealed) < gcm.NonceSize() {
		return "", errf("no password")
	}
	plain, err := gcm.Open(nil, sealed[:gcm.NonceSize()], sealed[gcm.NonceSize():], []byte(id))
	return string(plain), err
}

// claim marks an import as running in this process, unless another is. The
// server's own queue holds an import as "queued" with a fresh heartbeat, which
// keeps the command line off it; the server itself may then take it.
func (s *Server) claimImport(id, runner string) bool {
	busy := `('queued', 'running', 'following')`
	if runner == "app" {
		busy = `('running', 'following')`
	}
	res, err := s.w.Exec(`UPDATE mail_imports SET status = 'running', runner = ?, heartbeat = ?, error = '', folder = '',
		imported = 0, skipped = 0, failed = 0, bytes = 0, started = ?, finished = 0
		WHERE id = ? AND NOT (status IN `+busy+` AND heartbeat > ?)`, runner, now(), now(), id, now()-importStale)
	if err != nil {
		return false
	}
	if n, _ := res.RowsAffected(); n != 1 {
		return false
	}
	s.w.Exec(`UPDATE mail_import_folders SET imported = 0, skipped = 0, failed = 0, bytes = 0 WHERE import_id = ?`, id)
	return true
}

// finishImport records how a run ended. A run cut short by shutdown stays
// resumable: its password is kept (sealed) only when it was started from the
// app.
func (s *Server) finishImport(id string, err error, cause error) string {
	status, msg := "done", ""
	switch {
	case err == nil:
	case errors.Is(cause, errImportStopped):
		status = "stopped"
	case errors.Is(err, context.Canceled) || errors.Is(cause, context.Canceled):
		status = "interrupted"
	default:
		status, msg = "failed", err.Error()
	}
	if status == "interrupted" {
		s.w.Exec(`UPDATE mail_imports SET status = CASE WHEN secret IS NULL THEN 'interrupted' ELSE 'queued' END, heartbeat = 0 WHERE id = ?`, id)
		return status
	}
	if status == "stopped" {
		s.w.Exec(`UPDATE mail_imports SET status = ?, error = ?, secret = NULL, folder = '', finished = ?, heartbeat = 0 WHERE id = ?`, status, msg, now(), id)
		return status
	}
	// One-shot imports erase their sealed password once finished or failed;
	// following syncs keep it sealed until explicitly stopped so a provider
	// hiccup never permanently destroys the stored credential.
	s.w.Exec(`UPDATE mail_imports SET status = ?, error = ?, secret = CASE WHEN follow = 1 THEN secret ELSE NULL END, folder = '', finished = ?, heartbeat = 0 WHERE id = ?`, status, msg, now(), id)
	return status
}

func (s *Server) importSink(account string) mailSink {
	if s.testSink != nil {
		return s.testSink(account)
	}
	return &jmapSink{s: s, account: account}
}

// startImport runs an import in the background of the server.
func (s *Server) startImport(ctx context.Context, job *importJob, password string) bool {
	m := importJobs
	m.mu.Lock()
	if m.running[job.ID] != nil {
		m.mu.Unlock()
		return false
	}
	ctx, cancel := context.WithCancelCause(ctx)
	m.running[job.ID] = cancel
	m.wg.Add(1)
	m.mu.Unlock()
	s.w.Exec(`UPDATE mail_imports SET status = 'queued', heartbeat = ? WHERE id = ?`, now(), job.ID)
	go func() {
		defer m.wg.Done()
		defer func() {
			m.mu.Lock()
			delete(m.running, job.ID)
			m.mu.Unlock()
			cancel(nil)
		}()
		select {
		case m.slots <- struct{}{}:
		case <-ctx.Done():
			s.finishImport(job.ID, ctx.Err(), context.Cause(ctx))
			return
		}
		// The slot is held while messages move, not between follow checks.
		holding := true
		defer func() {
			if holding {
				<-m.slots
			}
		}()
		if !s.claimImport(job.ID, "app") {
			return
		}
		beat := time.NewTicker(30 * time.Second)
		defer beat.Stop()
		go func() {
			for {
				select {
				case <-ctx.Done():
					return
				case <-beat.C:
					s.w.Exec(`UPDATE mail_imports SET heartbeat = ? WHERE id = ? AND status IN ('running', 'following')`, now(), job.ID)
				}
			}
		}()
		run := &importRun{s: s, job: job, password: password, sink: s.importSink(job.Account), anyHost: s.importAnyHost}
		err := run.run(ctx)
		// Following: done, then new mail every few minutes until stopped. A
		// lost connection or a busy engine is tried again at the next check;
		// a refused login ends it.
		var perm permanentError
		for job.Follow && ctx.Err() == nil && (err == nil || !errors.As(err, &perm)) {
			msg := ""
			if err != nil {
				msg = "The last check for new mail failed (" + err.Error() + "); trying again."
				log.Printf("mail import %s: %v", job.ID, err)
			}
			s.w.Exec(`UPDATE mail_imports SET status = 'following', error = ?, folder = '', finished = ?, heartbeat = ? WHERE id = ?`, msg, now(), now(), job.ID)
			<-m.slots
			holding = false
			select {
			case <-ctx.Done():
			case <-time.After(s.importFollowEvery()):
			}
			if ctx.Err() != nil {
				break
			}
			select {
			case m.slots <- struct{}{}:
				holding = true
			case <-ctx.Done():
			}
			if ctx.Err() != nil {
				break
			}
			s.w.Exec(`UPDATE mail_imports SET status = 'running', heartbeat = ? WHERE id = ?`, now(), job.ID)
			err = run.run(ctx)
		}
		if ctx.Err() != nil {
			err = ctx.Err()
		}
		status := s.finishImport(job.ID, err, context.Cause(ctx))
		log.Printf("mail import %s into %s from %s@%s: %s (imported %d, skipped %d, failed %d)", job.ID, job.Target, job.Source.Username, job.Source.Host, status, run.imported, run.skipped, run.failed)
	}()
	return true
}

// importFollowEvery is how often a following import checks for new mail.
func (s *Server) importFollowEvery() time.Duration {
	if s.importFollowGap > 0 {
		return s.importFollowGap
	}
	return 2 * time.Minute
}

func (s *Server) stopImport(id string) bool {
	importJobs.mu.Lock()
	defer importJobs.mu.Unlock()
	if cancel := importJobs.running[id]; cancel != nil {
		cancel(errImportStopped)
		return true
	}
	return false
}

// mailImportResume picks up, after a restart, the imports that were started
// from the app and had not finished. Others the command line was running and
// that have gone quiet are marked interrupted.
func (s *Server) mailImportResume(ctx context.Context) {
	if s.cfg.MailURL == "" {
		return
	}
	s.w.Exec(`UPDATE mail_imports SET status = 'interrupted' WHERE status IN ('queued', 'running', 'following') AND secret IS NULL AND heartbeat < ?`, now()-importStale)
	rows, err := s.r.Query(`SELECT id, secret FROM mail_imports WHERE status IN ('queued', 'running', 'following') AND secret IS NOT NULL`)
	if err != nil {
		return
	}
	type pending struct {
		id     string
		secret []byte
	}
	var list []pending
	for rows.Next() {
		var p pending
		rows.Scan(&p.id, &p.secret)
		list = append(list, p)
	}
	rows.Close()
	for _, p := range list {
		job := s.importJob(p.id)
		pw, err := s.openSecret(p.id, p.secret)
		if job == nil || err != nil {
			s.w.Exec(`UPDATE mail_imports SET status = 'failed', error = 'The password could not be read; start it again.', secret = NULL WHERE id = ?`, p.id)
			continue
		}
		// The previous process's heartbeat is still fresh after a quick restart.
		s.w.Exec(`UPDATE mail_imports SET heartbeat = 0 WHERE id = ?`, p.id)
		log.Printf("mail import %s: resuming", p.id)
		s.startImport(ctx, job, pw)
	}
}

func (s *Server) importJob(id string) *importJob {
	j := &importJob{ID: id}
	var folders string
	err := s.r.QueryRow(`SELECT org_id, target, account, host, port, security, username, folders, since, follow FROM mail_imports WHERE id = ?`, id).
		Scan(&j.OrgID, &j.Target, &j.Account, &j.Source.Host, &j.Source.Port, &j.Source.Security, &j.Source.Username, &folders, &j.Since, &j.Follow)
	if err != nil {
		return nil
	}
	json.Unmarshal([]byte(folders), &j.Folders)
	return j
}

// upsertImport finds the import of this source into this mailbox, or makes
// it. Running the same import again continues it.
func (s *Server) upsertImport(orgID, createdBy string, t *importTarget, src importSource, folders []string, since int64, follow bool) (string, error) {
	fj := ""
	if len(folders) > 0 {
		b, _ := json.Marshal(folders)
		fj = string(b)
	}
	var id string
	err := s.r.QueryRow(`SELECT id FROM mail_imports WHERE account = ? AND host = ? AND username = ?`, t.Account, src.Host, src.Username).Scan(&id)
	if err == nil {
		_, err = s.w.Exec(`UPDATE mail_imports SET port = ?, security = ?, folders = ?, target = ?, since = ?, follow = ? WHERE id = ?`,
			src.Port, src.Security, fj, t.Email, since, follow, id)
		return id, err
	}
	id = newID(12)
	_, err = s.w.Exec(`INSERT INTO mail_imports(id, org_id, created_by, target, account, host, port, security, username, folders, since, follow, status, created)
		VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'queued',?)`, id, orgID, createdBy, t.Email, t.Account, src.Host, src.Port, src.Security, src.Username, fj, since, follow, now())
	return id, err
}

// --- who may import into what ---------------------------------------------------------

type importTarget struct {
	Email, Account, OrgID string
	Group                 bool
}

// importTargetFor is the mailbox a person may import into: their own, or as
// an administrator any person's or group's in their organisation.
func (s *Server) importTargetFor(u *User, key string) (*importTarget, int, string) {
	key = strings.ToLower(strings.TrimSpace(key))
	if key == "" || key == u.ID || key == strings.ToLower(u.Email) {
		if !u.MailReady || u.MailID == "" {
			return nil, 409, "Your mailbox is still being set up. Try again in a minute."
		}
		return &importTarget{Email: u.Email, Account: u.MailID, OrgID: u.OrgID}, 0, ""
	}
	if p := s.personIn(u.OrgID, key); p != nil {
		if !u.isAdmin() {
			return nil, 403, "Only administrators can import mail into someone else's mailbox."
		}
		t := s.userByID(p.ID)
		if t == nil || !t.MailReady || t.MailID == "" {
			return nil, 409, "That mailbox is still being set up. Try again in a minute."
		}
		return &importTarget{Email: t.Email, Account: t.MailID, OrgID: u.OrgID}, 0, ""
	}
	if g := s.groupIn(u.OrgID, key, u); g != nil {
		if !u.isAdmin() {
			return nil, 403, "Only administrators can import mail into a group."
		}
		return &importTarget{Email: g.Email, Account: g.mailID, OrgID: u.OrgID, Group: true}, 0, ""
	}
	return nil, 404, "No such mailbox in your organisation."
}

// mayImportView: the person whose mailbox it is, and the organisation's
// administrators.
func (s *Server) mayImportView(u *User, orgID, account string) bool {
	return orgID == u.OrgID && (u.isAdmin() || account == u.MailID)
}

// --- the operations ------------------------------------------------------------------

func (s *Server) mailImportOps() []*apiOp {
	id := pathParam("id", "Import id.")
	return []*apiOp{
		{Method: "GET", Path: "/api/v1/mail/imports", ID: "list_mail_imports", Tag: "Mail", Summary: "List mail imports",
			Desc:   "Imports into your own mailbox; administrators see every import in the organisation.",
			Result: object(js{"items": array(ref("MailImport"), "")}, "items"), H: s.handleImportList},
		{Method: "POST", Path: "/api/v1/mail/imports", ID: "start_mail_import", Tag: "Mail", Summary: "Import mail from another provider", Write: true,
			Desc: "Copies a mailbox from another provider's IMAP server, folders, read and starred marks and dates included, in the background. " +
				"Starting it again with the same mailbox, host and login brings over only what is new, so run it once early and again just before moving the domain's mail here. " +
				"Anyone can import into their own mailbox; administrators into any person's or group's in the organisation. The password is used for this import only and erased when it ends. " +
				"From Gmail (imap.gmail.com, with an app password) labels become folders, a message under several labels is one message in each, and archived mail goes to Archive. " +
				"With follow, new mail keeps coming over every few minutes until the import is stopped, so a shared Gmail address can go on receiving while its people work here; the password is then kept, encrypted, until it is stopped.",
			Body: object(js{
				"host":     str("IMAP server, e.g. imap.example.com."),
				"port":     integer("993 (default) or 143."),
				"security": enum("tls (default, port 993) or starttls (port 143).", "tls", "starttls"),
				"username": str("Login at the other provider, usually the full address."),
				"password": str(""),
				"mailbox":  str("Address or id of the mailbox to import into; default your own."),
				"folders":  array(str(""), "Only these folders (source names, or names here such as Inbox); default all."),
				"since":    str("Only mail received on or after this day, YYYY-MM-DD; default all of it."),
				"follow":   boolean("Keep bringing new mail every few minutes once done, until stopped."),
			}, "host", "username", "password"),
			Result: ref("MailImport"), H: s.handleImportStart},
		{Method: "GET", Path: "/api/v1/mail/imports/{id}", ID: "get_mail_import", Tag: "Mail", Summary: "Get a mail import's progress",
			Params: []apiParam{id}, Result: ref("MailImport"), H: s.handleImportGet},
		{Method: "POST", Path: "/api/v1/mail/imports/{id}/stop", ID: "stop_mail_import", Tag: "Mail", Summary: "Stop a mail import", Write: true,
			Desc: "What is already imported stays. Start it again to continue.", Params: []apiParam{id}, Result: ref("MailImport"), H: s.handleImportStop},
		{Method: "DELETE", Path: "/api/v1/mail/imports/{id}", ID: "delete_mail_import", Tag: "Mail", Summary: "Forget a mail import", Write: true,
			Desc: "Removes the record and where it had got to (the imported mail stays). A later import of the same mailbox then checks every message again.",
			Params: []apiParam{id}, Result: okResult, H: s.handleImportDelete},
	}
}

type importView struct {
	ID       string `json:"id"`
	Mailbox  string `json:"mailbox"`
	Host     string `json:"host"`
	Port     int    `json:"port"`
	Security string `json:"security"`
	Username string `json:"username"`
	Status   string `json:"status"`
	Error    string `json:"error"`
	Folder   string `json:"folder"`
	Total    int64  `json:"total"`
	Done     int64  `json:"done"`
	Imported int64  `json:"imported"`
	Skipped  int64  `json:"skipped"`
	Failed   int64  `json:"failed"`
	Bytes    int64  `json:"bytes"`
	Started  int64  `json:"started"`
	Finished int64  `json:"finished"`
	Since    string `json:"since"`
	Follow   bool   `json:"follow"`
	Folders  []importFolderView `json:"folders,omitempty"`
	Errors   []importErrorView  `json:"errors,omitempty"`

	orgID, account string
}

type importFolderView struct {
	Name     string `json:"name"`
	Target   string `json:"target"`
	Total    int64  `json:"total"`
	Done     int64  `json:"done"`
	Imported int64  `json:"imported"`
	Skipped  int64  `json:"skipped"`
	Failed   int64  `json:"failed"`
}

type importErrorView struct {
	Folder string `json:"folder"`
	UID    uint32 `json:"uid"`
	Error  string `json:"error"`
}

const importCols = `i.id, i.org_id, i.account, i.target, i.host, i.port, i.security, i.username, i.status, i.error, i.folder, i.imported, i.skipped, i.failed, i.bytes, i.started, i.finished, i.since, i.follow,
	(SELECT coalesce(sum(total),0) FROM mail_import_folders f WHERE f.import_id = i.id), (SELECT coalesce(sum(done),0) FROM mail_import_folders f WHERE f.import_id = i.id)`

func scanImport(row interface{ Scan(...any) error }) (*importView, error) {
	v := &importView{}
	var since int64
	err := row.Scan(&v.ID, &v.orgID, &v.account, &v.Mailbox, &v.Host, &v.Port, &v.Security, &v.Username, &v.Status, &v.Error, &v.Folder,
		&v.Imported, &v.Skipped, &v.Failed, &v.Bytes, &v.Started, &v.Finished, &since, &v.Follow, &v.Total, &v.Done)
	if since > 0 {
		v.Since = time.Unix(since, 0).UTC().Format("2006-01-02")
	}
	return v, err
}

func (s *Server) importView(id string, full bool) *importView {
	v, err := scanImport(s.r.QueryRow(`SELECT `+importCols+` FROM mail_imports i WHERE i.id = ?`, id))
	if err != nil {
		return nil
	}
	if !full {
		return v
	}
	v.Folders = []importFolderView{}
	if rows, err := s.r.Query(`SELECT name, target, total, done, imported, skipped, failed FROM mail_import_folders WHERE import_id = ?`, id); err == nil {
		for rows.Next() {
			var f importFolderView
			rows.Scan(&f.Name, &f.Target, &f.Total, &f.Done, &f.Imported, &f.Skipped, &f.Failed)
			v.Folders = append(v.Folders, f)
		}
		rows.Close()
	}
	v.Errors = []importErrorView{}
	if rows, err := s.r.Query(`SELECT folder, uid, error FROM mail_import_errors WHERE import_id = ? ORDER BY folder, uid LIMIT 200`, id); err == nil {
		for rows.Next() {
			var e importErrorView
			rows.Scan(&e.Folder, &e.UID, &e.Error)
			v.Errors = append(v.Errors, e)
		}
		rows.Close()
	}
	return v
}

func (s *Server) handleImportList(w http.ResponseWriter, r *http.Request, u *User) {
	out := []*importView{}
	rows, err := s.r.Query(`SELECT `+importCols+` FROM mail_imports i WHERE i.org_id = ? ORDER BY i.created DESC`, u.OrgID)
	if err != nil {
		fail(w, 500, "database error")
		return
	}
	defer rows.Close()
	for rows.Next() {
		if v, err := scanImport(rows); err == nil && s.mayImportView(u, v.orgID, v.account) {
			out = append(out, v)
		}
	}
	ok(w, map[string]any{"items": out})
}

// viewedImport finds the import a request names, if the caller may see it.
func (s *Server) viewedImport(w http.ResponseWriter, r *http.Request, u *User, full bool) *importView {
	v := s.importView(r.PathValue("id"), full)
	if v == nil || !s.mayImportView(u, v.orgID, v.account) {
		fail(w, 404, "No such import.")
		return nil
	}
	return v
}

func (s *Server) handleImportGet(w http.ResponseWriter, r *http.Request, u *User) {
	if v := s.viewedImport(w, r, u, true); v != nil {
		ok(w, v)
	}
}

func (s *Server) handleImportStop(w http.ResponseWriter, r *http.Request, u *User) {
	v := s.viewedImport(w, r, u, false)
	if v == nil {
		return
	}
	if !s.stopImport(v.ID) {
		fail(w, 409, "That import is not running here.")
		return
	}
	for i := 0; i < 50 && s.importRunning(v.ID); i++ {
		time.Sleep(100 * time.Millisecond)
	}
	ok(w, s.importView(v.ID, false))
}

func (s *Server) importRunning(id string) bool {
	importJobs.mu.Lock()
	defer importJobs.mu.Unlock()
	return importJobs.running[id] != nil
}

func (s *Server) handleImportDelete(w http.ResponseWriter, r *http.Request, u *User) {
	v := s.viewedImport(w, r, u, false)
	if v == nil {
		return
	}
	if v.Status == "running" || v.Status == "queued" || v.Status == "following" {
		fail(w, 409, "Stop the import first.")
		return
	}
	s.w.Exec(`DELETE FROM mail_imports WHERE id = ?`, v.ID)
	ok(w, map[string]bool{"ok": true})
}

func (s *Server) handleImportStart(w http.ResponseWriter, r *http.Request, u *User) {
	var in struct {
		Host, Security, Username, Password, Mailbox, Since string
		Port                                               int
		Folders                                            []string
		Follow                                             bool
	}
	if readJSON(r, &in) != nil {
		fail(w, 400, "bad request")
		return
	}
	since, msg := parseSince(in.Since)
	if msg != "" {
		fail(w, 400, msg)
		return
	}
	if s.cfg.MailURL == "" {
		fail(w, 503, "Mail is not set up on this server.")
		return
	}
	t, code, msg := s.importTargetFor(u, in.Mailbox)
	if code != 0 {
		fail(w, code, msg)
		return
	}
	src, msg := importSourceFrom(in.Host, in.Port, in.Security, in.Username)
	if msg != "" {
		fail(w, 400, msg)
		return
	}
	if in.Password == "" {
		fail(w, 400, "Enter the password.")
		return
	}
	if !s.importAnyHost && src.Port != 993 && src.Port != 143 {
		fail(w, 400, "The port is 993, or 143 with STARTTLS.")
		return
	}
	if !s.lim.allow("import:"+u.ID, 10, 10*time.Minute) {
		fail(w, 429, "Too many attempts. Wait a few minutes.")
		return
	}
	var id, status string
	var beat int64
	if s.r.QueryRow(`SELECT id, status, heartbeat FROM mail_imports WHERE account = ? AND host = ? AND username = ?`, t.Account, src.Host, src.Username).Scan(&id, &status, &beat) == nil &&
		(s.importRunning(id) || (status == "running" || status == "queued" || status == "following") && beat > now()-importStale) {
		fail(w, 409, "That import is already running.")
		return
	}
	// Sign in once now, so a wrong password is said at once.
	ctx, cancel := context.WithTimeout(r.Context(), 45*time.Second)
	defer cancel()
	c, err := dialSource(ctx, src, in.Password, s.importAnyHost)
	if err != nil {
		var perm permanentError
		if errors.As(err, &perm) {
			fail(w, 400, upperFirst(perm.Error())+".")
		} else {
			fail(w, 502, "Could not connect to "+src.Host+": "+err.Error())
		}
		return
	}
	c.Logout().Wait()
	c.Close()
	id, err = s.upsertImport(t.OrgID, u.ID, t, src, in.Folders, since, in.Follow)
	if err != nil {
		fail(w, 500, "database error")
		return
	}
	s.w.Exec(`UPDATE mail_imports SET secret = ?, status = 'queued', error = '', heartbeat = 0 WHERE id = ?`, s.sealSecret(id, in.Password), id)
	job := s.importJob(id)
	if !s.startImport(s.lifetime(), job, in.Password) {
		fail(w, 409, "That import is already running.")
		return
	}
	ok(w, s.importView(id, false))
}

// lifetime is the context background work runs under (imports, feeds): the server's own,
// so shutting down interrupts them (and they resume on start).
func (s *Server) lifetime() context.Context {
	if s.baseCtx != nil {
		return s.baseCtx
	}
	return context.Background()
}

// parseSince reads a start day, YYYY-MM-DD ("" for none), as Unix time.
func parseSince(v string) (int64, string) {
	if v = strings.TrimSpace(v); v == "" {
		return 0, ""
	}
	t, err := time.Parse("2006-01-02", v)
	if err != nil {
		return 0, "The start day is YYYY-MM-DD, e.g. 2026-06-01."
	}
	return t.Unix(), ""
}

func upperFirst(s string) string {
	if s == "" {
		return s
	}
	return strings.ToUpper(s[:1]) + s[1:]
}

func importSourceFrom(host string, port int, security, username string) (importSource, string) {
	src := importSource{Host: strings.ToLower(strings.TrimSpace(host)), Port: port, Security: security, Username: strings.TrimSpace(username)}
	if src.Host == "" || strings.ContainsAny(src.Host, " /:@") {
		return src, "Enter the IMAP server's name, e.g. imap.example.com."
	}
	if src.Username == "" {
		return src, "Enter the username."
	}
	if src.Security == "" {
		src.Security = "tls"
		if src.Port == 143 {
			src.Security = "starttls"
		}
	}
	if src.Security != "tls" && src.Security != "starttls" {
		return src, "security is tls or starttls."
	}
	if src.Port == 0 {
		src.Port = 993
		if src.Security == "starttls" {
			src.Port = 143
		}
	}
	if src.Port < 1 || src.Port > 65535 {
		return src, "That port is not valid."
	}
	return src, ""
}

// --- the command line ------------------------------------------------------------------

// mailImportCLI is "opensuite mail-import": an operator's import on the
// server, in the foreground, printing progress. Interrupt it at any point;
// running it again continues where it stopped.
func (s *Server) mailImportCLI(args []string) int {
	fl := flag.NewFlagSet("mail-import", flag.ContinueOnError)
	to := fl.String("to", "", "address of the mailbox to import into (a person's or a group's)")
	host := fl.String("host", "", "IMAP server of the other provider")
	port := fl.Int("port", 0, "port (default 993, or 143 with -starttls)")
	starttls := fl.Bool("starttls", false, "connect in plain text and upgrade with STARTTLS")
	plain := fl.Bool("insecure-plain", false, "no encryption at all (only to this machine, for testing)")
	user := fl.String("user", "", "login at the other provider")
	pwFile := fl.String("password-file", "", "file holding the password (- for standard input)")
	folders := fl.String("folders", "", "comma-separated folders to import (source names or names here); default all")
	dry := fl.Bool("dry-run", false, "list what would be imported, change nothing")
	sinceDay := fl.String("since", "", "only mail received on or after this day (YYYY-MM-DD)")
	if err := fl.Parse(args); err != nil {
		return 2
	}
	since, msg := parseSince(*sinceDay)
	if msg != "" {
		fmt.Fprintln(os.Stderr, "mail-import:", msg)
		return 2
	}
	if *to == "" || *host == "" || *user == "" || *pwFile == "" {
		fmt.Fprintln(os.Stderr, "usage: opensuite mail-import --to <address> --host <imap host> [--port 993] [--starttls] --user <login> --password-file <path> [--folders a,b] [--since YYYY-MM-DD] [--dry-run]")
		return 2
	}
	if s.cfg.MailURL == "" || s.cfg.MailAdmin == "" {
		fmt.Fprintln(os.Stderr, "mail-import: OS_MAIL_URL and OS_MAIL_ADMIN must be set (source /etc/opensuite/opensuite.env and secrets.env)")
		return 2
	}
	password, err := readPassword(*pwFile)
	if err != nil {
		fmt.Fprintln(os.Stderr, "mail-import:", err)
		return 1
	}
	security := "tls"
	if *starttls {
		security = "starttls"
	}
	src, msg := importSourceFrom(*host, *port, security, *user)
	if msg != "" {
		fmt.Fprintln(os.Stderr, "mail-import:", msg)
		return 2
	}
	if *plain {
		src.Security = "none"
		if *port == 0 {
			src.Port = 143
		}
	}
	t, err := s.importTargetByAddress(*to)
	if err != nil {
		fmt.Fprintln(os.Stderr, "mail-import:", err)
		return 1
	}
	var only []string
	for _, f := range strings.Split(*folders, ",") {
		if f = strings.TrimSpace(f); f != "" {
			only = append(only, f)
		}
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	say := func(line string) { fmt.Printf("%s %s\n", time.Now().Format("15:04:05"), line) }
	job := &importJob{OrgID: t.OrgID, Target: t.Email, Account: t.Account, Source: src, Folders: only, Since: since}
	run := &importRun{s: s, job: job, password: password, anyHost: true, dryRun: *dry, report: say, sink: s.importSink(t.Account)}
	if *dry {
		// Read-only: find an earlier import to report against, write nothing.
		s.r.QueryRow(`SELECT id FROM mail_imports WHERE account = ? AND host = ? AND username = ?`, t.Account, src.Host, src.Username).Scan(&job.ID)
		if err := run.run(ctx); err != nil {
			fmt.Fprintln(os.Stderr, "mail-import:", err)
			return 1
		}
		say(fmt.Sprintf("dry run: %d messages (%s) would be imported into %s", run.imported, humanBytes(run.bytes), t.Email))
		return 0
	}
	job.ID, err = s.upsertImport(t.OrgID, "", t, src, only, since, false)
	if err != nil {
		fmt.Fprintln(os.Stderr, "mail-import:", err)
		return 1
	}
	defer s.fixDataOwner()
	if !s.claimImport(job.ID, "cli") {
		fmt.Fprintln(os.Stderr, "mail-import: this import is already running (in the app or another command); stop it there first")
		return 1
	}
	// The command line never stores the password; an app-started run's sealed
	// copy is dropped so the server does not resume it alongside.
	s.w.Exec(`UPDATE mail_imports SET secret = NULL WHERE id = ?`, job.ID)
	beat := time.NewTicker(30 * time.Second)
	defer beat.Stop()
	go func() {
		for range beat.C {
			s.w.Exec(`UPDATE mail_imports SET heartbeat = ? WHERE id = ? AND status = 'running'`, now(), job.ID)
		}
	}()
	say(fmt.Sprintf("importing %s@%s into %s (import %s)", src.Username, src.Host, t.Email, job.ID))
	started := time.Now()
	err = run.run(ctx)
	var cause error
	if ctx.Err() != nil {
		cause = context.Cause(ctx)
	}
	status := s.finishImport(job.ID, err, cause)
	v := s.importView(job.ID, true)
	say(fmt.Sprintf("%s in %s: imported %d (%s), skipped %d, failed %d; %d of %d messages dealt with",
		status, time.Since(started).Round(time.Second), v.Imported, humanBytes(v.Bytes), v.Skipped, v.Failed, v.Done, v.Total))
	for _, e := range v.Errors {
		say(fmt.Sprintf("  %s UID %d: %s", e.Folder, e.UID, e.Error))
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "mail-import:", err)
		if status == "interrupted" {
			fmt.Fprintln(os.Stderr, "mail-import: run the same command again to continue")
		}
		return 1
	}
	return 0
}

// fixDataOwner gives the database files back to the service's user when the
// command ran as root: SQLite may have made its -wal and -shm files, and the
// server could then no longer open the database.
func (s *Server) fixDataOwner() {
	if os.Getuid() != 0 {
		return
	}
	st, err := os.Stat(s.cfg.DataDir)
	if err != nil {
		return
	}
	sys, isUnix := st.Sys().(*syscall.Stat_t)
	if !isUnix {
		return
	}
	for _, suffix := range []string{"", "-wal", "-shm"} {
		os.Chown(s.cfg.DataDir+"/opensuite.db"+suffix, int(sys.Uid), int(sys.Gid))
	}
}

func readPassword(path string) (string, error) {
	var b []byte
	var err error
	if path == "-" {
		b, err = io.ReadAll(io.LimitReader(os.Stdin, 4096))
	} else {
		b, err = os.ReadFile(path)
	}
	if err != nil {
		return "", err
	}
	pw := strings.TrimRight(string(b), "\r\n")
	if pw == "" {
		return "", errf("the password file is empty")
	}
	return pw, nil
}

// importTargetByAddress finds a person's or group's mailbox by address, in
// any organisation, for the operator's command.
func (s *Server) importTargetByAddress(addr string) (*importTarget, error) {
	addr = strings.ToLower(strings.TrimSpace(addr))
	t := &importTarget{Email: addr}
	var ready bool
	if s.r.QueryRow(`SELECT org_id, mail_id, mail_ready FROM users WHERE email = ?`, addr).Scan(&t.OrgID, &t.Account, &ready) == nil {
		if !ready || t.Account == "" {
			return nil, errf("%s has no mailbox yet (they need to sign in once)", addr)
		}
		return t, nil
	}
	if s.r.QueryRow(`SELECT org_id, mail_id FROM mail_groups WHERE email = ?`, addr).Scan(&t.OrgID, &t.Account) == nil {
		t.Group = true
		return t, nil
	}
	return nil, errf("no person or group has the address %s", addr)
}
