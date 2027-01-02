package main

import (
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/hex"
	"log"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"time"
)

type User struct {
	ID, OrgID, Email, Name, Role, Status string
	MxLocal, MxToken, MailSecret, MailID string
	MustChange, MailReady                bool
	// Kind is "person" or "agent". An agent is a member like any other, with a
	// mailbox, calendar and files, but no password: it acts only through API
	// tokens (tokens.go).
	Kind string
}

func (u *User) isAdmin() bool { return u.Role == "owner" || u.Role == "admin" }

func (u *User) isAgent() bool { return u.Kind == "agent" }

type Plan struct {
	Label     string `json:"label"`
	MaxUsers  int    `json:"maxUsers"`
	StorageGB int    `json:"storageGB"`
	Domains   int    `json:"domains"`
	// MaxGroups bounds the shared mailboxes (groups.go). They hold mail like
	// a person's mailbox, so they get the same allowance as people.
	MaxGroups int `json:"maxGroups"`
	// MailOutside lets people send to addresses not hosted here. Without it a
	// throwaway sign-up cannot use the suite, or its sending reputation, for spam.
	MailOutside bool `json:"mailOutside"`
}

var plans = map[string]Plan{
	"free": {"Free", 5, 5, 1, 5, false},
	"team": {"Team", 250, 250, 10, 250, true},
}

func planFor(name string) Plan {
	if p, found := plans[name]; found {
		return p
	}
	return plans["free"]
}

const sessionCookie = "os_s"
const sessionTTL = 30 * 86400 // from its last use, see keepSession

var usernameRe = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,30}[a-z0-9]$`)

var reservedNames = []string{"admin", "administrator", "postmaster", "abuse", "root", "support", "noreply", "no-reply",
	"hostmaster", "webmaster", "mailer-daemon", "security", "opensuite", "billing", "help", "info", "system"}

const userCols = `u.id, u.org_id, u.email, u.name, u.role, u.status, u.mx_local, u.mx_token, u.mail_secret, u.must_change, u.mail_ready, u.mail_id, u.kind`

// scanUser reads userCols, then any extra columns selected after them.
func scanUser(row interface{ Scan(...any) error }, extra ...any) (*User, error) {
	u := &User{}
	err := row.Scan(append([]any{&u.ID, &u.OrgID, &u.Email, &u.Name, &u.Role, &u.Status, &u.MxLocal, &u.MxToken, &u.MailSecret, &u.MustChange, &u.MailReady, &u.MailID, &u.Kind}, extra...)...)
	if err != nil {
		return nil, err
	}
	return u, nil
}

func hashToken(t string) string {
	h := sha256.Sum256([]byte(t))
	return hex.EncodeToString(h[:])
}

func (s *Server) sessionUser(r *http.Request) *User {
	c, err := r.Cookie(sessionCookie)
	if err != nil || c.Value == "" {
		return nil
	}
	u, err := scanUser(s.r.QueryRow(`SELECT `+userCols+` FROM sessions s JOIN users u ON u.id = s.user_id
		WHERE s.id = ? AND s.expires > ? AND u.status = 'active'`, hashToken(c.Value), now()))
	if err != nil {
		return nil
	}
	return u
}

func (s *Server) startSession(w http.ResponseWriter, r *http.Request, userID string) {
	tok := newToken()
	s.w.Exec(`INSERT INTO sessions(id, user_id, created, expires) VALUES(?,?,?,?)`, hashToken(tok), userID, now(), now()+sessionTTL)
	s.w.Exec(`UPDATE users SET last_seen = ? WHERE id = ?`, now(), userID)
	setSessionCookie(w, r, tok)
}

// keepSession gives a session in use its full time again, at most once a day,
// so a browser someone uses stays signed in and one left alone for sessionTTL
// does not. The cookie is sent again with the same token and the new time.
func (s *Server) keepSession(w http.ResponseWriter, r *http.Request) {
	c, err := r.Cookie(sessionCookie)
	if err != nil {
		return
	}
	id, t := hashToken(c.Value), now()
	var expires int64
	if s.r.QueryRow(`SELECT expires FROM sessions WHERE id = ?`, id).Scan(&expires) != nil || expires <= t || expires > t+sessionTTL-86400 {
		return
	}
	// Only a row that is still there: a sign-out at the same moment wins.
	res, err := s.w.Exec(`UPDATE sessions SET expires = ? WHERE id = ? AND expires > ?`, t+sessionTTL, id, t)
	if err != nil {
		return
	}
	if n, _ := res.RowsAffected(); n == 1 {
		setSessionCookie(w, r, c.Value)
	}
}

func setSessionCookie(w http.ResponseWriter, r *http.Request, tok string) {
	http.SetCookie(w, &http.Cookie{
		Name: sessionCookie, Value: tok, Path: "/", MaxAge: sessionTTL,
		HttpOnly: true, Secure: r.Header.Get("X-Forwarded-Proto") == "https", SameSite: http.SameSiteLaxMode,
	})
}

type authed func(http.ResponseWriter, *http.Request, *User)

func (s *Server) auth(h authed) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		u := s.sessionUser(r)
		if u == nil {
			fail(w, 401, "signed out")
			return
		}
		h(w, r, u)
	}
}

func (s *Server) admin(h authed) http.HandlerFunc {
	return s.auth(func(w http.ResponseWriter, r *http.Request, u *User) {
		if !u.isAdmin() {
			fail(w, 403, "administrators only")
			return
		}
		h(w, r, u)
	})
}

func (s *Server) isOperator(u *User) bool {
	return slices.Contains(s.cfg.Operators, strings.ToLower(u.Email))
}

func (s *Server) operator(h authed) http.HandlerFunc {
	return s.auth(func(w http.ResponseWriter, r *http.Request, u *User) {
		if !s.isOperator(u) {
			fail(w, 403, "operators only")
			return
		}
		h(w, r, u)
	})
}

// loginAddress completes what someone typed to sign in. A whole address is
// used as it is. A bare name ("jane") is the person here whose address
// starts with it, since organisations have their own mail domains; if
// several do, ambiguous is set and the person must type the whole address.
// No match gives the name on the shared mail domain, which then fails like
// any unknown address.
func (s *Server) loginAddress(v string) (email string, ambiguous bool) {
	v = strings.ToLower(strings.TrimSpace(v))
	if v == "" || strings.Contains(v, "@") {
		return v, false
	}
	// A range over the unique index: every address from "jane@" up to, not
	// including, "jane" followed by the character after "@".
	rows, err := s.r.Query(`SELECT email FROM users WHERE email >= ? AND email < ? AND kind = 'person' LIMIT 2`, v+"@", v+"A")
	if err == nil {
		defer rows.Close()
		var found []string
		for rows.Next() {
			var e string
			rows.Scan(&e)
			found = append(found, e)
		}
		if len(found) == 1 {
			return found[0], false
		}
		if len(found) > 1 {
			return "", true
		}
	}
	return v + "@" + s.cfg.MailDomain, false
}

// addressTaken: people and groups share one space of addresses.
func (s *Server) addressTaken(email string) bool {
	var n int
	s.r.QueryRow(`SELECT (SELECT count(*) FROM users WHERE email = ?1) + (SELECT count(*) FROM mail_groups WHERE email = ?1)`, email).Scan(&n)
	return n > 0
}

func validUsername(name string) string { return validLocalPart(name, true) }

// validLocalPart checks the part of an address before the @. Reserved names
// protect the installation's shared mail domain from impersonation.
func validLocalPart(name string, sharedDomain bool) string {
	if !usernameRe.MatchString(name) {
		return "Use 2 to 32 letters, digits, dots or dashes."
	}
	if sharedDomain && slices.Contains(reservedNames, name) {
		return "That address is reserved."
	}
	return ""
}

// handleSignupCheck answers as someone types: with ?slug= whether an
// organisation can have that domain, with ?username= whether the address on
// the shared domain is free (when organisations do not get their own).
func (s *Server) handleSignupCheck(w http.ResponseWriter, r *http.Request) {
	if !s.lim.allow("signup-check:"+clientIP(r), 60, time.Minute) {
		fail(w, 429, "Too many requests. Try again shortly.")
		return
	}
	if mode, _ := s.signupRule(); mode == "closed" {
		fail(w, 403, "Sign-up is closed on this server.")
		return
	}
	answer := func(reason string) {
		ok(w, map[string]any{"available": reason == "", "reason": reason})
	}
	if slug, found := r.URL.Query()["slug"]; found {
		if s.cfg.OrgDomainSuffix == "" {
			fail(w, 404, "Organisations here have no address of their own.")
			return
		}
		answer(s.checkSlug(strings.ToLower(strings.Join(slug, ""))))
		return
	}
	name := strings.ToLower(r.URL.Query().Get("username"))
	if msg := validUsername(name); msg != "" {
		answer(msg)
		return
	}
	answer(map[bool]string{true: "That address is taken.", false: ""}[s.addressTaken(name+"@"+s.cfg.MailDomain)])
}

// signupRule is the sign-up mode in force and the code it takes. Sign-up is
// closed unless the installation says otherwise, and a closed installation
// with nobody in it yet would have no owner and no way to get one. So until
// its first organisation exists it takes the setup code, which only someone
// on the server can know: it is derived from the installation's secret, and
// "opensuite setup-code" prints it (install.sh shows it after a fresh
// install). The first organisation spends it.
func (s *Server) signupRule() (mode, code string) {
	if s.cfg.Signup != "closed" || s.claimed.Load() {
		return s.cfg.Signup, s.cfg.SignupCode
	}
	var n int
	if s.r.QueryRow(`SELECT count(*) FROM (SELECT 1 FROM orgs LIMIT 1)`).Scan(&n) != nil || n > 0 {
		// Asked on every page until then, never again after.
		s.claimed.Store(n > 0)
		return "closed", ""
	}
	return "code", s.deriveHex("setup-code")[:20]
}

func (s *Server) handleSignup(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Org, Name, Username, Password, Code string
		// Slug names the organisation's own domain, <slug>.<suffix>, when
		// the installation gives organisations one; derived from Org if empty.
		Slug string
	}
	if readJSON(r, &in) != nil {
		fail(w, 400, "bad request")
		return
	}
	// Closed is the rule; open and code are the two ways out of it.
	switch mode, code := s.signupRule(); mode {
	case "open":
	case "code":
		given := strings.TrimSpace(in.Code)
		if given == "" || code == "" || subtle.ConstantTimeCompare([]byte(given), []byte(code)) != 1 {
			fail(w, 403, "That invitation code is not valid.")
			return
		}
	default:
		fail(w, 403, "Sign-up is closed on this server.")
		return
	}
	if !s.lim.allow("signup:"+clientIP(r), 5, time.Hour) {
		fail(w, 429, "Too many sign-ups from this network. Try again later.")
		return
	}
	in.Org, in.Name, in.Username = strings.TrimSpace(in.Org), strings.TrimSpace(in.Name), strings.ToLower(strings.TrimSpace(in.Username))
	if in.Org == "" || in.Name == "" {
		fail(w, 400, "Enter your name and your organisation's name.")
		return
	}
	domain := s.cfg.MailDomain
	if s.cfg.OrgDomainSuffix != "" {
		in.Slug = strings.ToLower(strings.TrimSpace(in.Slug))
		if in.Slug == "" {
			in.Slug = slugify(in.Org)
		}
		if msg := s.checkSlug(in.Slug); msg != "" {
			fail(w, 409, "Your organisation's address: "+msg)
			return
		}
		domain = in.Slug + "." + s.cfg.OrgDomainSuffix
	}
	if msg := validLocalPart(in.Username, domain == s.cfg.MailDomain); msg != "" {
		fail(w, 400, msg)
		return
	}
	if len(cleanPassword(in.Password)) < 10 {
		fail(w, 400, "Choose a password of at least 10 characters.")
		return
	}
	email := in.Username + "@" + domain
	if s.addressTaken(email) {
		fail(w, 409, "That address is taken.")
		return
	}
	orgID, userID := newID(10), newID(12)
	tx, err := s.w.Begin()
	if err != nil {
		fail(w, 500, "storage error")
		return
	}
	defer tx.Rollback()
	tx.Exec(`INSERT INTO orgs(id, name, created) VALUES(?,?,?)`, orgID, in.Org, now())
	if domain != s.cfg.MailDomain {
		if _, err = tx.Exec(`INSERT INTO domains(domain, org_id, kind, mail_ok, created) VALUES(?,?,'org',1,?)`, domain, orgID, now()); err != nil {
			fail(w, 409, "Your organisation's address: Another organisation has that name.")
			return
		}
	}
	_, err = tx.Exec(`INSERT INTO users(id, org_id, email, name, role, pw_hash, mx_local, mail_secret, created) VALUES(?,?,?,?,?,?,?,?,?)`,
		userID, orgID, email, in.Name, "owner", hashPassword(in.Password), chatLocalFor(userID), newToken(), now())
	if err != nil {
		fail(w, 409, "That address is taken.")
		return
	}
	if tx.Commit() != nil {
		fail(w, 500, "storage error")
		return
	}
	s.startSession(w, r, userID)
	u := s.userByID(userID)
	s.provision(u)
	ok(w, s.boot(s.userByID(userID)))
}

func (s *Server) userByID(id string) *User {
	u, _ := scanUser(s.r.QueryRow(`SELECT `+userCols+` FROM users u WHERE u.id = ?`, id))
	return u
}

func (s *Server) handleLogin(w http.ResponseWriter, r *http.Request) {
	var in struct{ Email, Password string }
	if readJSON(r, &in) != nil {
		fail(w, 400, "bad request")
		return
	}
	email, ambiguous := s.loginAddress(in.Email)
	typed := strings.ToLower(strings.TrimSpace(in.Email))
	key := email
	if ambiguous {
		key = typed
	}
	// The public demo's password is on the sign-in page, so there is nothing
	// to guess, and many visitors can share one network (a classroom, an
	// office). Its limit only keeps one address from making the server hash
	// passwords all day.
	limit := 10
	if s.demo != nil && s.demo.public != "" && email == s.demo.publicEmail {
		limit = 60
	}
	if !s.lim.allow("login:"+clientIP(r)+":"+key, limit, 5*time.Minute) {
		fail(w, 429, "Too many attempts. Wait a few minutes and try again.")
		return
	}
	if ambiguous {
		fail(w, 400, "More than one person here signs in as "+typed+". Enter your whole email address, with the part after the @.")
		return
	}
	var id, hash, status string
	err := s.r.QueryRow(`SELECT id, pw_hash, status FROM users WHERE email = ? AND status != 'removing'`, email).Scan(&id, &hash, &status)
	if err == sql.ErrNoRows {
		hashPassword(in.Password) // keep timing uniform
	}
	if err != nil || !checkPassword(hash, in.Password) {
		// The operator's log says which half was wrong; the person signing in
		// is never told, so addresses cannot be probed.
		reason := "wrong password"
		if err != nil {
			reason = "no such address"
		}
		log.Printf("auth: sign-in refused for %q: %s", email, reason)
		fail(w, 401, "That address and password don't match.")
		return
	}
	if status != "active" {
		fail(w, 403, "This account is suspended. Ask your administrator.")
		return
	}
	s.startSession(w, r, id)
	u := s.userByID(id)
	s.provision(u)
	ok(w, s.boot(s.userByID(id)))
}

// sessionsExpire drops the sessions past their time. The chat token was in
// those browsers too, so it goes with them.
func (s *Server) sessionsExpire() {
	t := now()
	gone := s.column(`SELECT DISTINCT user_id FROM sessions WHERE expires < ?`, t)
	s.w.Exec(`DELETE FROM sessions WHERE expires < ?`, t)
	for _, id := range gone {
		s.chatRevoke(id)
	}
}

func (s *Server) handleLogout(w http.ResponseWriter, r *http.Request) {
	if c, err := r.Cookie(sessionCookie); err == nil {
		var userID string
		s.r.QueryRow(`SELECT user_id FROM sessions WHERE id = ?`, hashToken(c.Value)).Scan(&userID)
		s.w.Exec(`DELETE FROM sessions WHERE id = ?`, hashToken(c.Value))
		// The chat token was in this browser too. A person's browsers share
		// one, so the others fetch the next (handleChatToken).
		if userID != "" {
			s.chatRevoke(userID)
		}
	}
	http.SetCookie(w, &http.Cookie{Name: sessionCookie, Value: "", Path: "/", MaxAge: -1, HttpOnly: true})
	ok(w, map[string]bool{"ok": true})
}

func (s *Server) handleSetPassword(w http.ResponseWriter, r *http.Request, u *User) {
	if s.demoPublic(u) {
		demoRefused(w, "the demo's password is shared, so it can't be changed.")
		return
	}
	var in struct{ Current, Password string }
	if readJSON(r, &in) != nil || len(cleanPassword(in.Password)) < 10 {
		fail(w, 400, "Choose a password of at least 10 characters.")
		return
	}
	var hash string
	s.r.QueryRow(`SELECT pw_hash FROM users WHERE id = ?`, u.ID).Scan(&hash)
	if !u.MustChange && !checkPassword(hash, in.Current) {
		fail(w, 403, "Your current password is not correct.")
		return
	}
	// A temporary password has been seen by an administrator, and maybe sent
	// in plain text: it must not stay in use.
	if checkPassword(hash, in.Password) {
		msg := "Choose a password different from your current one."
		if u.MustChange {
			msg = "Choose a password different from the temporary one."
		}
		fail(w, 400, msg)
		return
	}
	s.w.Exec(`UPDATE users SET pw_hash = ?, must_change = 0 WHERE id = ?`, hashPassword(in.Password), u.ID)
	// Sign out every other browser.
	keep := ""
	if c, err := r.Cookie(sessionCookie); err == nil {
		keep = hashToken(c.Value)
	}
	s.w.Exec(`DELETE FROM sessions WHERE user_id = ? AND id != ?`, u.ID, keep)
	s.chatRevoke(u.ID)
	ok(w, map[string]bool{"ok": true})
}

func (s *Server) handleSetProfile(w http.ResponseWriter, r *http.Request, u *User) {
	if s.demoPublic(u) {
		demoRefused(w, "the demo account's name can't be changed.")
		return
	}
	var in struct{ Name string }
	if readJSON(r, &in) != nil || strings.TrimSpace(in.Name) == "" {
		fail(w, 400, "Enter a name.")
		return
	}
	name := strings.TrimSpace(in.Name)
	s.w.Exec(`UPDATE users SET name = ? WHERE id = ?`, name, u.ID)
	u.Name = name
	go s.chatSetName(u)
	ok(w, map[string]bool{"ok": true})
}

// boot is everything the app shell needs to paint, in one object. It is
// inlined into the first HTML response and cached by the client, so no view
// starts with a request. Of the documents it carries only the most recent: a
// device keeps the whole list itself and follows it through GET /api/files
// (drive.go).
func (s *Server) boot(u *User) map[string]any {
	base := s.bootWithoutDocs(u)
	if u != nil {
		base["docs"] = s.recentDocs(u, bootDocs)
	}
	return base
}

func (s *Server) bootWithoutDocs(u *User) map[string]any {
	signup, _ := s.signupRule()
	base := map[string]any{
		"domain":     s.cfg.Domain,
		"mailDomain": s.cfg.MailDomain,
		"signup":     signup,
		// Set when organisations get <slug>.<suffix> (orgdomain.go).
		"orgDomainSuffix": s.cfg.OrgDomainSuffix,
	}
	// The demo login anyone may use, for the sign-in page's "Try the demo".
	// Only this one: the demo's other passwords never leave the server.
	if s.demo != nil && s.demo.public != "" {
		base["demo"] = map[string]string{"login": s.demo.publicEmail, "password": s.demo.passwords[s.demo.public]}
	}
	if u == nil {
		base["user"] = nil
		return base
	}
	var orgName, plan string
	s.r.QueryRow(`SELECT name, plan FROM orgs WHERE id = ?`, u.OrgID).Scan(&orgName, &plan)
	base["user"] = map[string]any{
		"id": u.ID, "name": u.Name, "email": u.Email, "role": u.Role,
		"mustChange": u.MustChange, "operator": s.isOperator(u), "agent": u.isAgent(),
		// The shared demo login: the app shows a note instead of the
		// controls it may not use (demo.go).
		"demo": s.demoPublic(u),
	}
	base["org"] = map[string]any{"id": u.OrgID, "name": orgName, "plan": plan, "limits": s.limitsFor(u.OrgID, plan),
		"mailDomains": s.mailDomainsFor(u.OrgID), "demo": s.demoOpen(u.OrgID)}
	base["people"] = s.people(u.OrgID)
	base["groups"] = s.orgGroups(u.OrgID, u)
	base["apps"] = s.userApps(u)
	// Mailboxes others opened to u, and who reads whose (delegates.go).
	base["delegated"] = s.delegatedTo(u)
	base["mailReaders"] = s.mailReaders(u)
	base["meetings"] = s.meetList(u)
	base["chat"] = map[string]any{
		"ready":  u.MxToken != "",
		"userId": s.mxid(u.MxLocal),
		"token":  u.MxToken,
		"server": s.cfg.MatrixName,
	}
	base["mail"] = map[string]any{
		"ready":     u.MailReady,
		"address":   u.Email,
		"accountId": u.MailID,
		"sendAs":    s.syncedSendAs(u.OrgID, u.MailID, u.Name),
	}
	return base
}

type Person struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Email  string `json:"email"`
	Role   string `json:"role"`
	Status string `json:"status"`
	Mx     string `json:"mx"`
	Seen   int64  `json:"seen"`
	Agent  bool   `json:"agent,omitempty"`
	// Photo changes whenever their picture does (photos.go); 0 for none.
	Photo int64 `json:"photo,omitempty"`
}

func (s *Server) people(orgID string) []Person {
	out := []Person{}
	// Someone being removed (removal.go) is on no list any more.
	rows, err := s.r.Query(`SELECT id, name, email, role, status, mx_local, last_seen, kind, photo FROM users WHERE org_id = ? AND status != 'removing' ORDER BY name COLLATE NOCASE`, orgID)
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var p Person
		var mx, kind string
		rows.Scan(&p.ID, &p.Name, &p.Email, &p.Role, &p.Status, &mx, &p.Seen, &kind, &p.Photo)
		p.Mx = s.mxid(mx)
		p.Agent = kind == "agent"
		out = append(out, p)
	}
	return out
}

func (s *Server) handleBoot(w http.ResponseWriter, r *http.Request) {
	u := s.sessionUser(r)
	if u != nil {
		s.keepSession(w, r)
	}
	if u != nil && (u.MxToken == "" || !u.MailReady) {
		s.provision(u)
		u = s.userByID(u.ID)
	}
	// A device that holds the drive (?docs=0) has the documents already.
	if r.URL.Query().Get("docs") == "0" {
		ok(w, s.bootWithoutDocs(u))
		return
	}
	ok(w, s.boot(u))
}
