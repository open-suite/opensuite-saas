package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log"
	"net/http"
	"net/mail"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

// The mail engine (Stalwart) is headless: it owns SMTP, storage, spam and
// DKIM, and is configured and queried entirely over JMAP on loopback. People
// never authenticate to it; each mailbox has a machine credential that only
// this process holds, and the browser's mail traffic passes through
// /api/mail/* on our own origin and session.

var jmapCore = []string{"urn:ietf:params:jmap:core", "urn:stalwart:jmap"}

type jmapCall struct {
	name string
	args any
}

type jmapResult struct {
	Name string
	Args json.RawMessage
}

// jmapAdmin runs management calls as the engine administrator.
func (s *Server) jmapAdmin(ctx context.Context, base string, calls ...jmapCall) ([]jmapResult, error) {
	return s.jmapAdminUsing(ctx, base, jmapCore, calls...)
}

func (s *Server) jmapAdminUsing(ctx context.Context, base string, using []string, calls ...jmapCall) ([]jmapResult, error) {
	mc := make([][]any, len(calls))
	for i, c := range calls {
		mc[i] = []any{c.name, c.args, itoa(i)}
	}
	body, _ := json.Marshal(map[string]any{"using": using, "methodCalls": mc})
	req, err := http.NewRequestWithContext(ctx, "POST", base+"/jmap/", bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	user, pass, _ := strings.Cut(s.cfg.MailAdmin, ":")
	req.SetBasicAuth(user, pass)
	req.Header.Set("Content-Type", "application/json")
	res, err := s.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(res.Body, 8<<20))
	if res.StatusCode != 200 {
		return nil, errf("mail engine: %d %s", res.StatusCode, raw)
	}
	var out struct {
		MethodResponses [][]json.RawMessage `json:"methodResponses"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, err
	}
	results := make([]jmapResult, len(out.MethodResponses))
	for i, r := range out.MethodResponses {
		if len(r) < 2 {
			return nil, errf("mail engine: malformed response")
		}
		json.Unmarshal(r[0], &results[i].Name)
		results[i].Args = r[1]
		if results[i].Name == "error" {
			return results, errf("mail engine: %s", r[1])
		}
	}
	return results, nil
}

type setResult struct {
	Created map[string]struct {
		ID string `json:"id"`
	} `json:"created"`
	NotCreated map[string]struct {
		Type     string `json:"type"`
		ObjectID struct {
			ID string `json:"id"`
		} `json:"objectId"`
	} `json:"notCreated"`
	Updated      map[string]json.RawMessage `json:"updated"`
	NotUpdated   map[string]json.RawMessage `json:"notUpdated"`
	NotDestroyed map[string]json.RawMessage `json:"notDestroyed"`
}

type queryResult struct {
	IDs []string `json:"ids"`
}

var mailDomains struct {
	mu sync.Mutex
	m  map[string]string
}

// mailDomainID returns the engine's id for a domain, creating it if asked.
func (s *Server) mailDomainID(ctx context.Context, base, domain string, create bool) (string, error) {
	mailDomains.mu.Lock()
	defer mailDomains.mu.Unlock()
	if id := mailDomains.m[domain]; id != "" {
		return id, nil
	}
	res, err := s.jmapAdmin(ctx, base, jmapCall{"x:Domain/query", map[string]any{"filter": map[string]string{"name": domain}}})
	if err != nil {
		return "", err
	}
	var q queryResult
	json.Unmarshal(res[0].Args, &q)
	id := ""
	if len(q.IDs) > 0 {
		id = q.IDs[0]
	} else if create {
		res, err = s.jmapAdmin(ctx, base, jmapCall{"x:Domain/set", map[string]any{"create": map[string]any{"d": map[string]string{"name": domain}}}})
		if err != nil {
			return "", err
		}
		var sr setResult
		json.Unmarshal(res[0].Args, &sr)
		if id = sr.Created["d"].ID; id == "" {
			return "", errf("mail engine refused domain %s: %s", domain, res[0].Args)
		}
	} else {
		return "", errf("mail domain %s is not set up", domain)
	}
	if mailDomains.m == nil {
		mailDomains.m = map[string]string{}
	}
	mailDomains.m[domain] = id
	return id, nil
}

// mailSetup configures a fresh engine: default domain, host name, listeners
// and memory limits. Run once by the installer against the engine's setup
// port; every step is safe to repeat.
func (s *Server) mailSetup(ctx context.Context, base string) error {
	domID, err := s.mailDomainID(ctx, base, s.cfg.MailDomain, true)
	if err != nil {
		return err
	}
	res, err := s.jmapAdmin(ctx, base,
		jmapCall{"x:SystemSettings/set", map[string]any{"update": map[string]any{"singleton": map[string]any{
			"defaultHostname": s.cfg.MailHost, "defaultDomainId": domID}}}},
		// These are ceilings on caches we don't need at this scale.
		jmapCall{"x:Cache/set", map[string]any{"update": map[string]any{"singleton": map[string]any{
			"messagesLarge": 0, "groupwareLarge": 0, "messages": 64 << 20, "events": 8 << 20, "contacts": 8 << 20, "files": 8 << 20}}}},
		// The HTTP listener is loopback-only and its sole client is this
		// process, so per-address rate limits would only throttle ourselves.
		jmapCall{"x:Http/set", map[string]any{"update": map[string]any{"singleton": map[string]any{
			"rateLimitAuthenticated": map[string]int{"count": 1000000, "period": 60000},
			"rateLimitAnonymous":     map[string]int{"count": 1000000, "period": 60000}}}}},
		// The engine allows 4 requests at once per account by default, and
		// answers a fifth with 400 (urn:ietf:params:jmap:error:limit). One
		// person's Mail syncs their own mailbox and every shared inbox they
		// are in at once, all as them, so 4 is reached right after a reload.
		jmapCall{"x:Jmap/set", map[string]any{"update": map[string]any{"singleton": map[string]any{
			"maxConcurrentRequests": 32, "maxConcurrentUploads": 8}}}},
		jmapCall{"x:NetworkListener/query", map[string]any{}},
		// A sent message shows what happened to it from its submission
		// (delivery.go); the engine forgets submissions after 3 days by
		// default, the day its last retry ends.
		jmapCall{"x:DataRetention/set", map[string]any{"update": map[string]any{"singleton": map[string]any{
			"expungeSubmissionsAfter": 30 * 86400 * 1000}}}},
	)
	if err != nil {
		return err
	}
	var q queryResult
	json.Unmarshal(res[4].Args, &q)
	if len(q.IDs) == 0 {
		lis := func(proto, bind string, implicit bool) map[string]any {
			return map[string]any{"name": proto + bind, "protocol": proto, "bind": map[string]bool{bind: true}, "implicitTls": implicit}
		}
		mailURL, _ := url.Parse(s.cfg.MailURL)
		_, err = s.jmapAdmin(ctx, base, jmapCall{"x:NetworkListener/set", map[string]any{"create": map[string]any{
			"smtp":        lis("smtp", "[::]:25", false),
			"submission":  lis("smtp", "[::]:587", false),
			"submissions": lis("smtp", "[::]:465", true),
			"imaps":       lis("imap", "[::]:993", true),
			"http":        lis("http", mailURL.Host, false),
		}}})
		if err != nil {
			return err
		}
	}
	return s.mailRelay(ctx, base)
}

// relayLogin is one account on the outbound relay.
type relayLogin struct {
	Host     string
	Port     int
	User     string
	Password string
}

// parseRelay reads OS_MAIL_RELAY: one host:port:user:password per line, or
// file:/path to read the lines from a file. The first line carries mail from
// any sender. Relays such as MXroute or Gmail only accept mail from their
// login's own address, so a further line whose user is an address carries
// that address's mail with its own login.
func parseRelay(v string) ([]relayLogin, error) {
	if path, ok := strings.CutPrefix(v, "file:"); ok {
		b, err := os.ReadFile(path)
		if err != nil {
			return nil, err
		}
		v = string(b)
	}
	var out []relayLogin
	for _, line := range strings.Split(v, "\n") {
		if line = strings.TrimSpace(line); line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		p := strings.SplitN(line, ":", 4)
		port, err := strconv.Atoi(p[min(1, len(p)-1)])
		if len(p) != 4 || err != nil || strings.ContainsAny(p[2], "'\\") {
			return nil, errf("OS_MAIL_RELAY: each line must be host:port:user:password")
		}
		out = append(out, relayLogin{p[0], port, p[2], p[3]})
	}
	return out, nil
}

// relayStrategy routes local domains locally, each address with a login of
// its own through that login's route, and everything else through the first.
func relayStrategy(logins []relayLogin) map[string]any {
	match := map[string]any{"0": map[string]string{"if": "is_local_domain(rcpt_domain)", "then": "'local'"}}
	for i, l := range logins[1:] {
		match[itoa(i+1)] = map[string]string{"if": "sender == '" + strings.ToLower(l.User) + "'", "then": "'" + relayRouteName(i+1) + "'"}
	}
	return map[string]any{"match": match, "else": "'smarthost'"}
}

func relayRouteName(i int) string {
	if i == 0 {
		return "smarthost"
	}
	return "smarthost-" + itoa(i)
}

// mailRelay routes outbound mail through the relay in OS_MAIL_RELAY;
// without one the engine delivers directly.
func (s *Server) mailRelay(ctx context.Context, base string) error {
	logins, err := parseRelay(env("OS_MAIL_RELAY", ""))
	if err != nil || len(logins) == 0 {
		return err
	}
	logins = s.relayLogins(logins) // and the accounts the app made (relayaccounts.go)
	// The engine has built-in routes ("mx", "local"); ours are named
	// "smarthost" and "smarthost-<n>", kept in step with the setting.
	res, err := s.jmapAdmin(ctx, base, jmapCall{"x:MtaRoute/get", map[string]any{"properties": []string{"name"}}})
	if err != nil {
		return err
	}
	var g struct {
		List []struct{ ID, Name string } `json:"list"`
	}
	json.Unmarshal(res[0].Args, &g)
	existing := map[string]string{}
	for _, r := range g.List {
		existing[r.Name] = r.ID
	}
	create, update, destroy := map[string]any{}, map[string]any{}, []string{}
	for i, l := range logins {
		name := relayRouteName(i)
		route := map[string]any{
			"host": l.Host, "port": l.Port, "protocol": "smtp", "implicitTls": l.Port == 465,
			"authUsername": l.User, "authSecret": map[string]string{"@type": "Value", "secret": l.Password}}
		if id, ok := existing[name]; ok {
			update[id] = route
			delete(existing, name)
		} else {
			route["@type"], route["name"] = "Relay", name
			create["r"+itoa(i)] = route
		}
	}
	for name, id := range existing {
		if strings.HasPrefix(name, "smarthost-") {
			destroy = append(destroy, id)
		}
	}
	// Routes are created before the strategy that names them, and removed after.
	res, err = s.jmapAdmin(ctx, base,
		jmapCall{"x:MtaRoute/set", map[string]any{"create": create, "update": update}},
		jmapCall{"x:MtaOutboundStrategy/set", map[string]any{"update": map[string]any{"singleton": map[string]any{"route": relayStrategy(logins)}}}},
		jmapCall{"x:MtaRoute/set", map[string]any{"destroy": destroy}},
	)
	if err != nil {
		return err
	}
	for _, r := range res {
		var sr setResult
		json.Unmarshal(r.Args, &sr)
		if !strings.HasSuffix(r.Name, "/set") || len(sr.NotCreated) > 0 || len(sr.NotUpdated) > 0 || len(sr.NotDestroyed) > 0 {
			return errf("mail engine refused the relay: %s", r.Args)
		}
	}
	// Outbound routing is read at startup; without a reload the engine keeps
	// delivering directly.
	_, err = s.jmapAdmin(ctx, base, jmapCall{"x:Action/set", map[string]any{"create": map[string]any{"a": map[string]string{"@type": "ReloadSettings"}}}})
	return err
}

// mailSyncCert points the engine at the certificate the app obtained for the
// mail host and makes it pick up renewals.
func (s *Server) mailSyncCert(ctx context.Context) {
	if s.cfg.MailURL == "" {
		return
	}
	crt := filepath.Join(s.cfg.CertDir, s.cfg.MailHost+".crt")
	if _, err := os.Stat(crt); err != nil {
		return
	}
	res, err := s.jmapAdmin(ctx, s.cfg.MailURL, jmapCall{"x:Certificate/query", map[string]any{}})
	if err != nil {
		log.Printf("mail: certificate query: %v", err)
		return
	}
	var q queryResult
	json.Unmarshal(res[0].Args, &q)
	cert := map[string]any{
		"certificate": map[string]string{"@type": "File", "filePath": crt},
		"privateKey":  map[string]string{"@type": "File", "filePath": filepath.Join(s.cfg.CertDir, s.cfg.MailHost+".key")}}
	// One certificate, always the mail host's: pointed again at its files,
	// so changing OS_MAIL_HOST changes what the engine presents.
	set := map[string]any{"create": map[string]any{"c": cert}}
	if len(q.IDs) > 0 {
		set = map[string]any{"update": map[string]any{q.IDs[0]: cert}}
	}
	if _, err = s.jmapAdmin(ctx, s.cfg.MailURL, jmapCall{"x:Certificate/set", set}); err != nil {
		log.Printf("mail: certificate: %v", err)
		return
	}
	s.jmapAdmin(ctx, s.cfg.MailURL, jmapCall{"x:Action/set", map[string]any{"create": map[string]any{"a": map[string]string{"@type": "ReloadTlsCertificates"}}}})
}

// mailAccountMu lets one mailbox be made at a time. A sign-in, the boot
// request and the retry loop can all find the same person without one, and
// two of them at once would each see the other's account as one in the way.
var mailAccountMu sync.Mutex

// mailEnsureAccount creates the person's mailbox: in the engine first, then
// in our row, and if the row cannot take it (the person was removed
// meanwhile) the new mailbox is deleted again.
func (s *Server) mailEnsureAccount(ctx context.Context, u *User) {
	if s.cfg.MailURL == "" {
		return
	}
	mailAccountMu.Lock()
	defer mailAccountMu.Unlock()
	cur := s.userByID(u.ID)
	if cur == nil || cur.Status == "removing" {
		return
	}
	if cur.MailReady { // made while this call waited
		u.MailReady, u.MailID = true, cur.MailID
		return
	}
	id, err := s.mailCreateAccount(ctx, cur)
	if err != nil {
		log.Printf("mail: creating %s: %v", u.Email, err)
		return
	}
	res, err := s.w.Exec(`UPDATE users SET mail_ready = 1, mail_id = ? WHERE id = ? AND status != 'removing'`, id, u.ID)
	if err == nil {
		if n, _ := res.RowsAffected(); n == 0 {
			err = errf("removed while their mailbox was being made")
		}
	}
	if err != nil {
		log.Printf("mail: keeping the mailbox of %s: %v", u.Email, err)
		if id != cur.MailID {
			if err := s.mailDestroyAccount(ctx, id); err != nil {
				log.Printf("mail: deleting the mailbox %s made for %s: %v", id, u.Email, err)
			}
		}
		return
	}
	u.MailReady, u.MailID = true, id
	go s.relayEnsure(u.Email)
}

// mailCreateAccount makes the engine account for u's address and returns its
// id. The engine answers a create for an address it already has with that
// account's id. That account is never handed to u, whose row may be a day
// old while the mailbox holds years of someone else's mail:
//
//   - u's row already carries the id: it is u's own, and is given u's
//     credentials again.
//   - another member or group carries it: refused.
//   - nobody carries it and it holds no mail (a creation whose answer never
//     arrived, or a failed step that could not be undone): deleted, and the
//     account made anew.
//   - nobody carries it and it holds mail: refused. Nothing is shown to
//     anyone and nothing is deleted; u has no mailbox until an operator has
//     looked and run `opensuite drop-mailbox <address>`. Removal keeps the
//     address taken until the engine confirms the mailbox is gone, so this
//     can only be a mailbox left by an earlier version, by a restore of one
//     store without the other, or made by hand, and the mail in it may be
//     wanted.
func (s *Server) mailCreateAccount(ctx context.Context, u *User) (string, error) {
	local, domain, _ := strings.Cut(u.Email, "@")
	// An organisation's own subdomain is ours to add whenever it is missing
	// (orgdomain.go); a custom domain is added only once verified.
	var own int
	s.r.QueryRow(`SELECT count(*) FROM domains WHERE domain = ? AND kind = 'org'`, domain).Scan(&own)
	domID, err := s.mailDomainID(ctx, s.cfg.MailURL, domain, own > 0)
	if err != nil {
		return "", err
	}
	create := func() (id, taken string, err error) {
		res, err := s.jmapAdmin(ctx, s.cfg.MailURL, jmapCall{"x:Account/set", map[string]any{"create": map[string]any{"u": map[string]any{
			"@type": "User", "name": local, "domainId": domID, "description": u.Name,
			"credentials": map[string]any{"0": map[string]string{"@type": "Password", "secret": u.MailSecret}}}}}})
		if err != nil {
			return "", "", err
		}
		var sr setResult
		json.Unmarshal(res[0].Args, &sr)
		if id = sr.Created["u"].ID; id != "" {
			return id, "", nil
		}
		if nc := sr.NotCreated["u"]; nc.Type == "primaryKeyViolation" && nc.ObjectID.ID != "" {
			return "", nc.ObjectID.ID, nil
		}
		return "", "", errf("mail engine refused: %s", res[0].Args)
	}
	id, taken, err := create()
	if err != nil || id != "" {
		return id, err
	}
	if taken == u.MailID {
		res, err := s.jmapAdmin(ctx, s.cfg.MailURL, jmapCall{"x:Account/set", map[string]any{"update": map[string]any{taken: map[string]any{
			"credentials/0/secret": u.MailSecret, "description": u.Name}}}})
		if err != nil {
			return "", err
		}
		var sr setResult
		json.Unmarshal(res[0].Args, &sr)
		if _, done := sr.Updated[taken]; !done {
			return "", errf("mail engine refused the credentials: %s", res[0].Args)
		}
		return taken, nil
	}
	var held int
	s.r.QueryRow(`SELECT (SELECT count(*) FROM users WHERE mail_id = ?1) + (SELECT count(*) FROM mail_groups WHERE mail_id = ?1)`, taken).Scan(&held)
	if held > 0 {
		return "", errf("the mail engine has the address as the mailbox %s, which belongs to another member or group", taken)
	}
	mail, err := s.mailboxSize(ctx, taken)
	if err != nil {
		return "", err
	}
	if mail > 0 {
		return "", errf("a mailbox nobody here holds (%s, %d messages) is at this address; it was not given to them. "+
			"To delete it and its mail: opensuite drop-mailbox %s", taken, mail, u.Email)
	}
	if err := s.mailDestroyAccount(ctx, taken); err != nil {
		return "", errf("an empty mailbox nobody holds (%s) is at this address and could not be deleted: %v", taken, err)
	}
	log.Printf("mail: deleted the empty mailbox %s nobody held at %s", taken, u.Email)
	if id, taken, err = create(); err == nil && id == "" {
		err = errf("the address is still taken, by %s", taken)
	}
	return id, err
}

// mailboxSize counts the messages in an engine account.
func (s *Server) mailboxSize(ctx context.Context, account string) (int, error) {
	res, err := s.groupEngine(ctx, jmapCall{"Mailbox/get", map[string]any{"accountId": account, "properties": []string{"totalEmails"}}})
	if err != nil {
		return 0, err
	}
	var boxes struct {
		List []struct {
			Total int `json:"totalEmails"`
		} `json:"list"`
	}
	if err := json.Unmarshal(res[0].Args, &boxes); err != nil {
		return 0, err
	}
	n := 0
	for _, b := range boxes.List {
		n += b.Total
	}
	return n, nil
}

// mailDestroyAccount deletes an engine account and its mail. It reports
// success only when the engine says the account is gone: deleted now, or not
// found (deleted by an earlier try whose answer was lost). The engine leaves
// an id it cannot read out of both lists, which is a failure too.
func (s *Server) mailDestroyAccount(ctx context.Context, id string) error {
	res, err := s.jmapAdmin(ctx, s.cfg.MailURL, jmapCall{"x:Account/set", map[string]any{"destroy": []string{id}}})
	if err != nil {
		return err
	}
	var sr struct {
		Destroyed    []string `json:"destroyed"`
		NotDestroyed map[string]struct {
			Type string `json:"type"`
		} `json:"notDestroyed"`
	}
	json.Unmarshal(res[0].Args, &sr)
	if slices.Contains(sr.Destroyed, id) || sr.NotDestroyed[id].Type == "notFound" {
		return nil
	}
	return errf("mail engine did not delete the account %s: %s", id, res[0].Args)
}

// dropMailbox deletes the engine account at an address that no member or
// group holds (`opensuite drop-mailbox <address>`): the way out when
// mailCreateAccount finds one with mail in it.
func (s *Server) dropMailbox(ctx context.Context, address string) error {
	address = strings.ToLower(strings.TrimSpace(address))
	local, domain, found := strings.Cut(address, "@")
	if !found || s.cfg.MailURL == "" {
		return errf("give an address, with the mail engine configured")
	}
	var ready int
	s.r.QueryRow(`SELECT (SELECT count(*) FROM users WHERE email = ?1 AND mail_id != '') + (SELECT count(*) FROM mail_groups WHERE email = ?1)`, address).Scan(&ready)
	if ready > 0 {
		return errf("%s is the mailbox of a member or group here; remove them in Admin instead", address)
	}
	domID, err := s.mailDomainID(ctx, s.cfg.MailURL, domain, false)
	if err != nil {
		return err
	}
	res, err := s.jmapAdmin(ctx, s.cfg.MailURL, jmapCall{"x:Account/query", map[string]any{"filter": map[string]string{"name": local, "domainId": domID}}})
	if err != nil {
		return err
	}
	var q queryResult
	json.Unmarshal(res[0].Args, &q)
	var got struct {
		List []struct{ ID, Name string } `json:"list"`
	}
	if len(q.IDs) > 0 {
		if res, err = s.jmapAdmin(ctx, s.cfg.MailURL, jmapCall{"x:Account/get", map[string]any{"ids": q.IDs, "properties": []string{"name"}}}); err != nil {
			return err
		}
		json.Unmarshal(res[0].Args, &got)
	}
	for _, a := range got.List {
		if a.Name != local {
			continue
		}
		var held int
		s.r.QueryRow(`SELECT (SELECT count(*) FROM users WHERE mail_id = ?1) + (SELECT count(*) FROM mail_groups WHERE mail_id = ?1)`, a.ID).Scan(&held)
		if held > 0 {
			return errf("the mailbox at %s (%s) belongs to a member or group here", address, a.ID)
		}
		return s.mailDestroyAccount(ctx, a.ID)
	}
	return errf("the mail engine has no mailbox at %s", address)
}

// moveAddress changes a person's address. The mailbox moves with them (the
// engine keeps its contents and re-derives the sending identity); everything
// else in the app refers to people by id.
func (s *Server) moveAddress(ctx context.Context, from, to string) error {
	from, to = strings.ToLower(strings.TrimSpace(from)), strings.ToLower(strings.TrimSpace(to))
	var id string
	if s.r.QueryRow(`SELECT id FROM users WHERE email = ? AND status != 'removing'`, from).Scan(&id) != nil {
		return errf("no one has the address %s", from)
	}
	u := s.userByID(id)
	local, domain, _ := strings.Cut(to, "@")
	if validUsername(local) != "" || !domainRe.MatchString(domain) {
		return errf("%s is not a valid address", to)
	}
	if s.addressTaken(to) {
		return errf("%s is already taken", to)
	}
	if !slices.Contains(s.mailDomainsFor(u.OrgID), domain) {
		return errf("%s is not a mail domain of this organisation", domain)
	}
	inEngine := s.cfg.MailURL != "" && u.MailID != ""
	if inEngine {
		if err := s.mailRename(ctx, u.MailID, local, domain); err != nil {
			return err
		}
	}
	if _, err := s.w.Exec(`UPDATE users SET email = ? WHERE id = ?`, to, id); err != nil {
		// The engine went first and our row refused: the mailbox goes back, or
		// the person would sign in to the engine under an address it no
		// longer knows.
		if inEngine {
			oldLocal, oldDomain, _ := strings.Cut(from, "@")
			if back := s.mailRename(ctx, u.MailID, oldLocal, oldDomain); back != nil {
				return errf("%v; and the mailbox, now %s, could not be renamed back: %v", err, to, back)
			}
		}
		return err
	}
	s.refreshPolicies(u.OrgID) // restricted groups now hear from the new address
	s.relayEnsure(to)
	return nil
}

// mailRename gives an engine account another address.
func (s *Server) mailRename(ctx context.Context, account, local, domain string) error {
	domID, err := s.mailDomainID(ctx, s.cfg.MailURL, domain, true)
	if err != nil {
		return err
	}
	res, err := s.jmapAdmin(ctx, s.cfg.MailURL, jmapCall{"x:Account/set", map[string]any{"update": map[string]any{
		account: map[string]any{"name": local, "domainId": domID}}}})
	if err != nil {
		return err
	}
	var sr setResult
	json.Unmarshal(res[0].Args, &sr)
	if _, moved := sr.Updated[account]; !moved {
		return errf("mail engine refused the move: %s", res[0].Args)
	}
	return nil
}

// mailEnsureDomain adds a customer domain and returns its DKIM records as
// "name<TAB>value" lines for the admin to publish.
func (s *Server) mailEnsureDomain(domain string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	id, err := s.mailDomainID(ctx, s.cfg.MailURL, domain, true)
	if err != nil {
		return "", err
	}
	// Keys are generated in the background just after the domain appears.
	for i := 0; i < 10; i++ {
		res, err := s.jmapAdmin(ctx, s.cfg.MailURL, jmapCall{"x:Domain/get", map[string]any{"ids": []string{id}, "properties": []string{"dnsZoneFile"}}})
		if err != nil {
			return "", err
		}
		var g struct {
			List []struct {
				Zone string `json:"dnsZoneFile"`
			} `json:"list"`
		}
		json.Unmarshal(res[0].Args, &g)
		if len(g.List) > 0 {
			if recs := dkimFromZone(g.List[0].Zone); recs != "" {
				return recs, nil
			}
		}
		time.Sleep(500 * time.Millisecond)
	}
	return "", errf("DKIM keys for %s are not ready", domain)
}

// dkimFromZone pulls the _domainkey TXT records out of a BIND-format zone,
// joining values that were split across quoted chunks.
func dkimFromZone(zone string) string {
	var out []string
	lines := strings.Split(zone, "\n")
	for i := 0; i < len(lines); i++ {
		name, rest, found := strings.Cut(lines[i], " IN TXT ")
		if !found || !strings.Contains(name, "._domainkey.") {
			continue
		}
		if strings.HasPrefix(strings.TrimSpace(rest), "(") {
			for i++; i < len(lines) && !strings.HasPrefix(strings.TrimSpace(lines[i]), ")"); i++ {
				rest += lines[i]
			}
		}
		value := ""
		for j, part := range strings.Split(rest, `"`) {
			if j%2 == 1 {
				value += part
			}
		}
		out = append(out, strings.TrimSuffix(name, ".")+"\t"+value)
	}
	return strings.Join(out, "\n")
}

func (s *Server) mailDeleteDomain(domain string) {
	if s.cfg.MailURL == "" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	id, err := s.mailDomainID(ctx, s.cfg.MailURL, domain, false)
	if err != nil {
		return
	}
	res, err := s.jmapAdmin(ctx, s.cfg.MailURL, jmapCall{"x:DkimSignature/query", map[string]any{"filter": map[string]string{"domainId": id}}})
	if err == nil {
		var q queryResult
		json.Unmarshal(res[0].Args, &q)
		if len(q.IDs) > 0 {
			s.jmapAdmin(ctx, s.cfg.MailURL, jmapCall{"x:DkimSignature/set", map[string]any{"destroy": q.IDs}})
		}
	}
	s.jmapAdmin(ctx, s.cfg.MailURL, jmapCall{"x:Domain/set", map[string]any{"destroy": []string{id}}})
	mailDomains.mu.Lock()
	delete(mailDomains.m, domain)
	mailDomains.mu.Unlock()
}

// --- the browser's mail traffic ---

var jmapAllowedMethods = append([]string{"Mailbox/", "Email/", "Thread/", "EmailSubmission/", "Identity/", "SearchSnippet/", "VacationResponse/"}, jmapGroupware...)

var jmapUsing = []string{"urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail", "urn:ietf:params:jmap:submission", "urn:ietf:params:jmap:vacationresponse",
	"urn:ietf:params:jmap:calendars", "urn:ietf:params:jmap:calendars:parse", "urn:ietf:params:jmap:contacts", "urn:ietf:params:jmap:contacts:parse"}

// handleJMAP forwards a mail request for the signed-in person. It pins every
// call to one mailbox, their own or with ?group= a group's they belong to,
// and to mail methods only, so the engine's management surface is
// unreachable from a browser.
func (s *Server) handleJMAP(w http.ResponseWriter, r *http.Request, u *User) {
	if !u.MailReady {
		fail(w, 503, "Your mailbox is being set up.")
		return
	}
	acct, code, msg := s.mailAccount(r, u)
	if code != 0 {
		fail(w, code, msg)
		return
	}
	var in struct {
		MethodCalls [][]json.RawMessage `json:"methodCalls"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 12<<20)).Decode(&in); err != nil {
		fail(w, 400, "bad request")
		return
	}
	calls := make([][]any, 0, len(in.MethodCalls))
	for _, c := range in.MethodCalls {
		if len(c) != 3 {
			fail(w, 400, "bad request")
			return
		}
		var name string
		if json.Unmarshal(c[0], &name) != nil {
			fail(w, 400, "bad request")
			return
		}
		args, okObj := jmapExactObject(c[1])
		if !okObj {
			fail(w, 400, "bad request")
			return
		}
		allowed := false
		for _, p := range jmapAllowedMethods {
			allowed = allowed || strings.HasPrefix(name, p)
		}
		if !allowed || !jmapArgsOK(name, args) || !groupwareCallOK(name, args) {
			fail(w, 403, "method not available")
			return
		}
		id, _ := json.Marshal(acct.ID)
		args["accountId"] = id
		delete(args, "fromAccountId")
		calls = append(calls, []any{name, args, c[2]})
	}
	if code, msg := s.callsAllowed(r.Context(), u, acct, in.MethodCalls); code != 0 {
		fail(w, code, msg)
		return
	}
	body, _ := json.Marshal(map[string]any{"using": jmapUsing, "methodCalls": calls})
	gets, subs, sends := false, false, false
	for _, c := range calls {
		gets = gets || c[0] == "Email/get"
		subs = subs || c[0] == "EmailSubmission/get"
		sends = sends || c[0] == "EmailSubmission/set"
	}
	if !gets && !subs && !sends {
		s.mailForward(w, r, u, "POST", "/jmap/", bytes.NewReader(body), "application/json", nil)
		return
	}
	// Attachments are handed out under the names and types fileIdentity
	// gives them, so every screen and every download agrees. Submissions
	// carry their delivery in plain words, and new ones are watched until
	// they arrive or fail (delivery.go). A send that has reached us is
	// finished even if the page goes away meanwhile (a reload, a closed tab):
	// cut off half way, the message would be stored but not sent, or sent
	// with nobody told.
	ctx := r.Context()
	if sends {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(context.WithoutCancel(ctx), 2*time.Minute)
		defer cancel()
	}
	req, err := http.NewRequestWithContext(ctx, "POST", s.cfg.MailURL+"/jmap/", bytes.NewReader(body))
	if err != nil {
		fail(w, 500, "mail error")
		return
	}
	req.SetBasicAuth(u.Email, u.MailSecret)
	req.Header.Set("Content-Type", "application/json")
	res, err := mailClient.Do(req)
	if err != nil {
		fail(w, 502, "The mail service is not responding.")
		return
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(res.Body, 256<<20))
	if err != nil {
		fail(w, 502, "The mail service is not responding.")
		return
	}
	if res.StatusCode == 200 {
		if gets {
			raw = fixEmailResponses(raw, func(blob string) string { return s.blobType(r.Context(), u, acct, blob) })
		}
		if subs {
			raw = s.fixSubmissionResponses(r.Context(), raw)
		}
		if sends {
			s.trackResponses(u, acct.ID, raw)
		}
	}
	w.Header().Set("Content-Type", res.Header.Get("Content-Type"))
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(res.StatusCode)
	w.Write(raw)
}

// mailBlob opens an attachment in the mailbox acct as the caller.
func (s *Server) mailBlob(ctx context.Context, u *User, acct *mailAccount, blobID string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, "GET", s.cfg.MailURL+"/jmap/download/"+url.PathEscape(acct.ID)+"/"+url.PathEscape(blobID)+"/blob?accept=application/octet-stream", nil)
	if err != nil {
		return nil, err
	}
	req.SetBasicAuth(u.Email, u.MailSecret)
	return mailClient.Do(req)
}

// blobType reads the start of an attachment to tell its type, for the rare
// part that declares none and has no extension. Blobs never change, so the
// answer is kept.
func (s *Server) blobType(ctx context.Context, u *User, acct *mailAccount, blobID string) string {
	key := acct.ID + "/" + blobID
	if t, found := recallSniff(key); found {
		return t
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	res, err := s.mailBlob(ctx, u, acct, blobID)
	if err != nil {
		return ""
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return ""
	}
	t := newPeeker(res.Body).sniff()
	rememberSniff(key, t)
	return t
}

// callsAllowed applies the rules every request that reaches a mailbox
// follows, from the app or the API: what the caller's role in a group allows,
// whom the plan lets them mail, and that what they send is from the mailbox
// they send it from.
func (s *Server) callsAllowed(ctx context.Context, u *User, acct *mailAccount, calls [][]json.RawMessage) (int, string) {
	if !groupCallsOK(acct, u.ID, calls) {
		if acct.Role == "viewer" {
			return 403, acct.viewerRefused()
		}
		return 403, "That is not available in a group's mailbox."
	}
	if !s.recipientsAllowed(u, calls) {
		if s.demoOpen(u.OrgID) {
			return 403, "The public demo sends mail only to addresses on Open Suite."
		}
		return 403, "Your organisation's plan sends mail only to addresses on Open Suite."
	}
	if !s.sendersAllowed(ctx, u, acct, calls) {
		return 403, "Mail can only be sent from the address of the mailbox it is sent from."
	}
	return 0, ""
}

type jmapAddr struct {
	Email string `json:"email"`
}

// jmapExactObject parses a JSON object into a map while rejecting duplicate
// keys under case-insensitive comparison. Go's encoding/json matches struct
// fields case-insensitively whereas the mail engine matches exact lowercase
// keys, so mixed-case duplicates could otherwise smuggle fields past checks.
func jmapExactObject(raw json.RawMessage) (map[string]json.RawMessage, bool) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	tok, err := dec.Token()
	if err != nil {
		return nil, false
	}
	if d, ok := tok.(json.Delim); !ok || d != '{' {
		return nil, false
	}
	out := map[string]json.RawMessage{}
	seen := map[string]bool{}
	for dec.More() {
		kt, err := dec.Token()
		if err != nil {
			return nil, false
		}
		k, ok := kt.(string)
		if !ok {
			return nil, false
		}
		lk := strings.ToLower(k)
		if seen[lk] {
			return nil, false
		}
		seen[lk] = true
		var val json.RawMessage
		if err := dec.Decode(&val); err != nil {
			return nil, false
		}
		out[k] = val
	}
	tok, err = dec.Token()
	if err != nil {
		return nil, false
	}
	if d, ok := tok.(json.Delim); !ok || d != '}' {
		return nil, false
	}
	return out, true
}

// jmapArgsOK blocks JMAP result-reference argument keys (#-prefixed) except
// #ids on read-only */get methods and #emailIds on SearchSnippet/get (mail
// search, web/src/lib/search-sources.js), and blocks raw header:* properties that
// could bypass From/To/Cc/Bcc policy checks on Email/set create.
func jmapArgsOK(name string, args map[string]json.RawMessage) bool {
	isGet := strings.HasSuffix(name, "/get")
	for k := range args {
		if strings.HasPrefix(k, "#") {
			if !(isGet && k == "#ids") && !(name == "SearchSnippet/get" && k == "#emailIds") {
				return false
			}
		}
	}
	if name == "Email/set" && args["create"] != nil {
		creates, ok := jmapExactObject(args["create"])
		if !ok {
			return false
		}
		for _, raw := range creates {
			obj, ok := jmapExactObject(raw)
			if !ok {
				return false
			}
			for k := range obj {
				lk := strings.ToLower(k)
				if strings.HasPrefix(lk, "header:from") || strings.HasPrefix(lk, "header:sender") ||
					strings.HasPrefix(lk, "header:to") || strings.HasPrefix(lk, "header:cc") ||
					strings.HasPrefix(lk, "header:bcc") || strings.HasPrefix(lk, "header:resent-") {
					return false
				}
			}
		}
	}
	return true
}

func jmapAddrs(raw json.RawMessage) ([]jmapAddr, bool) {
	if len(raw) == 0 || string(bytes.TrimSpace(raw)) == "null" {
		return nil, true
	}
	var arr []json.RawMessage
	if json.Unmarshal(raw, &arr) != nil {
		return nil, false
	}
	out := make([]jmapAddr, 0, len(arr))
	for _, item := range arr {
		obj, ok := jmapExactObject(item)
		if !ok {
			return nil, false
		}
		var email string
		if obj["email"] != nil && json.Unmarshal(obj["email"], &email) != nil {
			return nil, false
		}
		out = append(out, jmapAddr{Email: email})
	}
	return out, true
}

// recipientsAllowed checks a request that sends mail for an organisation
// whose plan keeps mail inside the installation. Every message sent must be
// created in the same request, so its recipients are all visible here, and
// each of them must be on a domain this installation hosts. A message
// imported whole (a calendar invitation) has its recipients inside the
// uploaded file, so sending one needs an envelope that names them.
func (s *Server) recipientsAllowed(u *User, calls [][]json.RawMessage) bool {
	var plan string
	s.r.QueryRow(`SELECT plan FROM orgs WHERE id = ?`, u.OrgID).Scan(&plan)
	if s.limitsFor(u.OrgID, plan).MailOutside {
		return true
	}
	created := map[string]bool{}  // made with Email/set
	imported := map[string]bool{} // made with Email/import
	var rcpts []jmapAddr
	type submission struct {
		emailID  string
		rcptTo   []jmapAddr
		envelope bool
	}
	var subs []submission
	updates := false
	for _, c := range calls {
		var name string
		if json.Unmarshal(c[0], &name) != nil {
			return false
		}
		args, ok := jmapExactObject(c[1])
		if !ok {
			return false
		}
		switch name {
		case "Email/set":
			// An update could change recipients after the check; the app
			// never combines one with sending.
			if args["update"] != nil && string(bytes.TrimSpace(args["update"])) != "null" {
				upd, ok := jmapExactObject(args["update"])
				if !ok {
					return false
				}
				updates = updates || len(upd) > 0
			}
			if args["create"] != nil && string(bytes.TrimSpace(args["create"])) != "null" {
				creates, ok := jmapExactObject(args["create"])
				if !ok {
					return false
				}
				for id, raw := range creates {
					obj, ok := jmapExactObject(raw)
					if !ok {
						return false
					}
					created[id] = true
					for _, field := range []string{"to", "cc", "bcc"} {
						addrs, ok := jmapAddrs(obj[field])
						if !ok {
							return false
						}
						rcpts = append(rcpts, addrs...)
					}
				}
			}
		case "Email/import":
			if args["emails"] != nil && string(bytes.TrimSpace(args["emails"])) != "null" {
				emails, ok := jmapExactObject(args["emails"])
				if !ok {
					return false
				}
				for id := range emails {
					imported[id] = true
				}
			}
		case "EmailSubmission/set":
			if args["create"] != nil && string(bytes.TrimSpace(args["create"])) != "null" {
				creates, ok := jmapExactObject(args["create"])
				if !ok {
					return false
				}
				for _, raw := range creates {
					obj, ok := jmapExactObject(raw)
					if !ok {
						return false
					}
					var emailID string
					if obj["emailId"] != nil && json.Unmarshal(obj["emailId"], &emailID) != nil {
						return false
					}
					var to []jmapAddr
					hasEnv := false
					if obj["envelope"] != nil && string(bytes.TrimSpace(obj["envelope"])) != "null" {
						env, ok := jmapExactObject(obj["envelope"])
						if !ok {
							return false
						}
						hasEnv = true
						to, ok = jmapAddrs(env["rcptTo"])
						if !ok {
							return false
						}
					}
					subs = append(subs, submission{emailID, to, hasEnv})
				}
			}
		}
	}
	if len(subs) == 0 {
		return true
	}
	// Judged after every call is read, so a later call cannot reuse an id.
	for _, sub := range subs {
		ref, isRef := strings.CutPrefix(sub.emailID, "#")
		switch {
		case isRef && created[ref] && !imported[ref]:
		case isRef && imported[ref] && !created[ref] && sub.envelope && len(sub.rcptTo) > 0:
		default:
			return false
		}
		rcpts = append(rcpts, sub.rcptTo...)
	}
	if updates {
		return false
	}
	local := map[string]bool{s.cfg.MailDomain: true}
	rows, err := s.r.Query(`SELECT domain FROM domains WHERE mail_ok = 1`)
	if err != nil {
		return false
	}
	defer rows.Close()
	for rows.Next() {
		var d string
		rows.Scan(&d)
		local[strings.ToLower(d)] = true
	}
	for _, a := range rcpts {
		at := strings.LastIndexByte(a.Email, '@')
		if at < 0 || !local[strings.ToLower(a.Email[at+1:])] {
			return false
		}
	}
	return true
}

// sendersAllowed checks that every message a request sends is from the
// address of the mailbox it is sent from: a person's own from their own
// mailbox, a group's from the group's. The engine checks only the envelope,
// so without this anyone could put a colleague's or a group's address in
// From. As for recipientsAllowed, a message sent must be made in the same
// request; one imported whole (an invitation) is read back from the engine.
func (s *Server) sendersAllowed(ctx context.Context, u *User, acct *mailAccount, calls [][]json.RawMessage) bool {
	created := map[string][]jmapAddr{} // From of messages made with Email/set
	imported := map[string]string{}    // blob of messages made with Email/import
	var sent []string
	for _, c := range calls {
		var name string
		if json.Unmarshal(c[0], &name) != nil {
			return false
		}
		args, ok := jmapExactObject(c[1])
		if !ok {
			return false
		}
		switch name {
		case "Email/set":
			if args["create"] != nil && string(bytes.TrimSpace(args["create"])) != "null" {
				creates, ok := jmapExactObject(args["create"])
				if !ok {
					return false
				}
				for id, raw := range creates {
					obj, ok := jmapExactObject(raw)
					if !ok {
						return false
					}
					from, ok := jmapAddrs(obj["from"])
					if !ok {
						return false
					}
					created[id] = from
				}
			}
		case "Email/import":
			if args["emails"] != nil && string(bytes.TrimSpace(args["emails"])) != "null" {
				emails, ok := jmapExactObject(args["emails"])
				if !ok {
					return false
				}
				for id, raw := range emails {
					obj, ok := jmapExactObject(raw)
					if !ok {
						return false
					}
					var blobID string
					if obj["blobId"] != nil && json.Unmarshal(obj["blobId"], &blobID) != nil {
						return false
					}
					imported[id] = blobID
				}
			}
		case "EmailSubmission/set":
			if args["create"] != nil && string(bytes.TrimSpace(args["create"])) != "null" {
				creates, ok := jmapExactObject(args["create"])
				if !ok {
					return false
				}
				for _, raw := range creates {
					obj, ok := jmapExactObject(raw)
					if !ok {
						return false
					}
					var emailID string
					if obj["emailId"] != nil && json.Unmarshal(obj["emailId"], &emailID) != nil {
						return false
					}
					sent = append(sent, emailID)
				}
			}
		}
	}
	for _, ref := range sent {
		id, isRef := strings.CutPrefix(ref, "#")
		from, made := created[id]
		blob, wasImported := imported[id]
		switch {
		case !isRef || made == wasImported:
			return false
		case made:
			if len(from) != 1 || !strings.EqualFold(from[0].Email, acct.Email) {
				return false
			}
		case !strings.EqualFold(s.importedFrom(ctx, u, acct, blob), acct.Email):
			return false
		}
	}
	return true
}

// importedFrom reads the From address of a message uploaded for import.
func (s *Server) importedFrom(ctx context.Context, u *User, acct *mailAccount, blob string) string {
	req, err := http.NewRequestWithContext(ctx, "GET", s.cfg.MailURL+"/jmap/download/"+url.PathEscape(acct.ID)+"/"+url.PathEscape(blob)+"/m.eml?accept=message/rfc822", nil)
	if err != nil {
		return ""
	}
	req.SetBasicAuth(u.Email, u.MailSecret)
	res, err := mailClient.Do(req)
	if err != nil {
		return ""
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return ""
	}
	m, err := mail.ReadMessage(io.LimitReader(res.Body, 1<<20))
	if err != nil {
		return ""
	}
	from, err := mail.ParseAddressList(m.Header.Get("From"))
	if err != nil || len(from) != 1 {
		return ""
	}
	return from[0].Address
}

func (s *Server) mailForward(w http.ResponseWriter, r *http.Request, u *User, method, path string, body io.Reader, ctype string, decorate func(http.Header)) {
	req, err := http.NewRequestWithContext(r.Context(), method, s.cfg.MailURL+path, body)
	if err != nil {
		fail(w, 500, "mail error")
		return
	}
	req.SetBasicAuth(u.Email, u.MailSecret)
	if ctype != "" {
		req.Header.Set("Content-Type", ctype)
	}
	res, err := mailClient.Do(req)
	if err != nil {
		fail(w, 502, "The mail service is not responding.")
		return
	}
	defer res.Body.Close()
	w.Header().Set("Content-Type", res.Header.Get("Content-Type"))
	w.Header().Set("Cache-Control", "no-store")
	if decorate != nil {
		decorate(w.Header())
	}
	w.WriteHeader(res.StatusCode)
	io.Copy(w, res.Body)
}

// mailClient has no overall timeout: uploads, downloads and the event stream
// are bounded by the browser's request instead.
var mailClient = &http.Client{Transport: &http.Transport{MaxIdleConnsPerHost: 64, IdleConnTimeout: 90 * time.Second}}

var inlineImage = map[string]bool{"image/png": true, "image/jpeg": true, "image/gif": true, "image/webp": true}

func (s *Server) handleMailBlob(w http.ResponseWriter, r *http.Request, u *User) {
	if !u.MailReady {
		http.NotFound(w, r)
		return
	}
	acct, code, msg := s.mailAccount(r, u)
	if code != 0 {
		fail(w, code, msg)
		return
	}
	res, err := s.mailBlob(r.Context(), u, acct, r.PathValue("blob"))
	if err != nil {
		fail(w, 502, "The mail service is not responding.")
		return
	}
	defer res.Body.Close()
	h := w.Header()
	h.Set("Cache-Control", "no-store")
	if res.StatusCode != 200 {
		h.Set("Content-Type", res.Header.Get("Content-Type"))
		w.WriteHeader(res.StatusCode)
		io.Copy(w, res.Body)
		return
	}
	body := newPeeker(res.Body)
	name, ctype := fileIdentity(cleanName(r.PathValue("name")), r.URL.Query().Get("type"), body.sniff)
	// Attachments are data. Only plain raster images may render inline.
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Content-Security-Policy", "sandbox; default-src 'none'")
	if r.URL.Query().Get("original") != "" {
		// Show original: the message source as text in a tab of its own.
		h.Set("Content-Type", "text/plain; charset=utf-8")
	} else if inlineImage[ctype] && r.URL.Query().Get("dl") == "" {
		h.Set("Content-Type", ctype)
		h.Set("Cache-Control", "private, max-age=86400")
	} else {
		h.Set("Content-Type", downloadType(ctype))
		h.Set("Content-Disposition", "attachment; filename*=UTF-8''"+url.PathEscape(name))
	}
	if res.ContentLength >= 0 {
		h.Set("Content-Length", strconv.FormatInt(res.ContentLength, 10))
	}
	w.WriteHeader(200)
	io.Copy(w, body.Reader())
}

func (s *Server) handleMailUpload(w http.ResponseWriter, r *http.Request, u *User) {
	if !u.MailReady {
		fail(w, 503, "Your mailbox is being set up.")
		return
	}
	acct, code, msg := s.mailAccount(r, u)
	if code != 0 {
		fail(w, code, msg)
		return
	}
	if !acct.maySend() {
		fail(w, 403, acct.viewerRefused())
		return
	}
	ctype := r.Header.Get("Content-Type")
	if ctype == "" {
		ctype = "application/octet-stream"
	}
	s.mailForward(w, r, u, "POST", "/jmap/upload/"+url.PathEscape(acct.ID)+"/", http.MaxBytesReader(w, r.Body, 50<<20), ctype, nil)
}

// handleMailEvents relays the engine's change feed so new mail appears
// without polling. The engine's feed carries the person's own account and
// the groups they are an engine member of (users and group admins); the
// groups they only view come from viewerFeeds, in the same format.
func (s *Server) handleMailEvents(w http.ResponseWriter, r *http.Request, u *User) {
	if !u.MailReady {
		fail(w, 503, "Your mailbox is being set up.")
		return
	}
	ctx, stopStream := trackUserStream(r.Context(), u.ID)
	defer stopStream()
	req, _ := http.NewRequestWithContext(ctx, "GET", s.cfg.MailURL+"/jmap/eventsource/?types=Email,Mailbox,Calendar,CalendarEvent,AddressBook,ContactCard&closeafter=no&ping=30", nil)
	req.SetBasicAuth(u.Email, u.MailSecret)
	req.Header.Set("Accept", "text/event-stream")
	res, err := mailClient.Do(req)
	if err != nil {
		fail(w, 502, "The mail service is not responding.")
		return
	}
	defer res.Body.Close()
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(res.StatusCode)
	fl, _ := w.(http.Flusher)
	if fl != nil {
		fl.Flush()
	}

	// Whole events only, so the two sources never interleave inside one.
	engine := make(chan []byte)
	go func() {
		defer close(engine)
		br := bufio.NewReader(res.Body)
		var ev []byte
		for {
			line, err := br.ReadBytes('\n')
			ev = append(ev, line...)
			if err != nil {
				return
			}
			if len(bytes.TrimRight(line, "\r\n")) == 0 {
				select {
				case engine <- ev:
				case <-ctx.Done():
					return
				}
				ev = nil
			}
		}
	}()
	viewed := make(chan []byte, 8)
	for _, g := range s.orgGroups(u.OrgID, u) {
		if g.Role == "viewer" {
			defer viewerFeeds.watch(s, g.mailID, viewed)()
		}
	}
	// Mailboxes delegated to u are viewed the same way; folders their owners
	// made since are shared now.
	for _, d := range s.delegatedTo(u) {
		defer viewerFeeds.watch(s, d.AccountID, viewed)()
	}
	go s.delegateSync(u)
	for {
		var ev []byte
		select {
		case e, open := <-engine:
			if !open {
				return
			}
			ev = e
		case change := <-viewed:
			ev = append(append([]byte("event: state\ndata: "), change...), '\n', '\n')
		case <-ctx.Done():
			return
		}
		w.Write(ev)
		if fl != nil {
			fl.Flush()
		}
	}
}

// viewerFeeds tells a group's viewers when its mail changes. The engine
// pushes an account's changes only to the account and its members; viewers
// reach a group's folders through sharing, and get nothing (nor does the
// engine administrator). So while at least one viewer of a group is
// listening, the server asks the engine for the group's state once a second
// and sends a change in the engine's own format when it moves. The engine's
// states are opaque; the browser only needs to know that something changed.
var viewerFeeds = &groupFeeds{subs: map[string]map[chan []byte]bool{}}

var viewerFeedEvery = time.Second

type groupFeeds struct {
	mu   sync.Mutex
	subs map[string]map[chan []byte]bool // group account id -> listeners
}

// watch adds a listener for a group account's changes; the returned function
// removes it. The first listener starts the account's poll, the last one
// leaving stops it.
func (f *groupFeeds) watch(s *Server, account string, ch chan []byte) func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.subs[account] == nil {
		f.subs[account] = map[chan []byte]bool{}
		go f.poll(s, account)
	}
	f.subs[account][ch] = true
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		delete(f.subs[account], ch)
	}
}

func (f *groupFeeds) poll(s *Server, account string) {
	last := ""
	for {
		ctx, cancel := context.WithTimeout(s.lifetime(), 10*time.Second)
		res, err := s.groupEngine(ctx,
			jmapCall{"Email/get", map[string]any{"accountId": account, "ids": []string{}}},
			jmapCall{"Mailbox/get", map[string]any{"accountId": account, "ids": []string{}}})
		cancel()
		var change []byte
		if err == nil && len(res) == 2 {
			var e, m struct{ State string }
			json.Unmarshal(res[0].Args, &e)
			json.Unmarshal(res[1].Args, &m)
			if now := e.State + "/" + m.State; now != last {
				if last != "" {
					change, _ = json.Marshal(map[string]any{"@type": "StateChange", "changed": map[string]any{account: map[string]string{"Email": e.State, "Mailbox": m.State}}})
				}
				last = now
			}
		}
		f.mu.Lock()
		if len(f.subs[account]) == 0 {
			delete(f.subs, account)
			f.mu.Unlock()
			return
		}
		for ch := range f.subs[account] {
			if change != nil {
				select {
				case ch <- change:
				default: // a listener that is behind will hear of the next change
				}
			}
		}
		f.mu.Unlock()
		select {
		case <-time.After(viewerFeedEvery):
		case <-s.lifetime().Done():
			return
		}
	}
}
