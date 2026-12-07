package main

// Relay accounts. A relay such as MXroute accepts mail only from its logins'
// own addresses (envelope sender and From), so every person and group that
// sends through it needs a login of its own (mailRelay). With
// OS_MAIL_RELAY_ACCOUNTS set, the app makes that login itself whenever it adds
// a person or a group, keeps the password in relay_accounts and routes the
// address's mail through it, so a new group can send at once. Addresses that
// already have a line in OS_MAIL_RELAY keep it.
//
// OS_MAIL_RELAY_ACCOUNTS is mxroute:<panel username>:<API key>, or file:/path
// to read that from a file. The MXroute server is the host of the first
// OS_MAIL_RELAY line.

import (
	"bytes"
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"io"
	"log"
	"math/big"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"
)

const schemaRelayAccounts = `
CREATE TABLE IF NOT EXISTS relay_accounts(
  address TEXT PRIMARY KEY,
  password TEXT NOT NULL,
  created INTEGER NOT NULL
) WITHOUT ROWID;
`

func init() {
	migrations = append(migrations, func(w *sql.DB) error {
		_, err := w.Exec(schemaRelayAccounts)
		return err
	})
}

// relayAccountsConfig is the parsed OS_MAIL_RELAY_ACCOUNTS.
type relayAccountsConfig struct {
	Provider, User, Key string
}

func parseRelayAccounts(v string) (*relayAccountsConfig, error) {
	if path, ok := strings.CutPrefix(v, "file:"); ok {
		b, err := os.ReadFile(path)
		if err != nil {
			return nil, err
		}
		v = string(b)
	}
	if v = strings.TrimSpace(v); v == "" {
		return nil, nil
	}
	p := strings.SplitN(v, ":", 3)
	if len(p) != 3 || p[0] != "mxroute" || p[1] == "" || p[2] == "" {
		return nil, errf("OS_MAIL_RELAY_ACCOUNTS must be mxroute:<username>:<api key>")
	}
	return &relayAccountsConfig{p[0], p[1], p[2]}, nil
}

// mxrouteAPI is MXroute's account API; tests point it elsewhere.
var mxrouteAPI = "https://api.mxroute.com"

// relayCreateAccount makes the address's account on the relay. It reports
// exists when the relay already has one (made outside the app: its password
// is unknown here) and errNotRelayDomain when the relay does not serve the
// domain at all.
func (s *Server) relayCreateAccount(ctx context.Context, cfg *relayAccountsConfig, server, address, password string) (exists bool, err error) {
	local, domain, _ := strings.Cut(address, "@")
	body, _ := json.Marshal(map[string]any{"username": local, "password": password, "quota": 0, "limit": 9600})
	req, err := http.NewRequestWithContext(ctx, "POST", mxrouteAPI+"/domains/"+url.PathEscape(domain)+"/email-accounts", bytes.NewReader(body))
	if err != nil {
		return false, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Server", server)
	req.Header.Set("X-Username", cfg.User)
	req.Header.Set("X-API-Key", cfg.Key)
	res, err := s.http.Do(req)
	if err != nil {
		return false, err
	}
	defer res.Body.Close()
	answer, _ := io.ReadAll(io.LimitReader(res.Body, 4096))
	switch {
	case res.StatusCode < 300:
		return false, nil
	case res.StatusCode == http.StatusConflict:
		return true, nil
	case res.StatusCode == http.StatusNotFound:
		return false, errNotRelayDomain
	}
	return false, errf("MXroute refused %s (%d): %s", address, res.StatusCode, answer)
}

var errNotRelayDomain = errf("the relay does not serve this domain")

// relayPassword is long and random, with the classes password rules ask for.
func relayPassword() string {
	const alphabet = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789"
	b := []byte("Os7!")
	for range 28 {
		n, _ := rand.Int(rand.Reader, big.NewInt(int64(len(alphabet))))
		b = append(b, alphabet[n.Int64()])
	}
	return string(b)
}

// relayMu lets one change at a time at the relay's accounts and routes.
var relayMu sync.Mutex

// relayEnsure gives the addresses relay logins where they lack one, then
// re-applies the routes. It does nothing without OS_MAIL_RELAY_ACCOUNTS.
func (s *Server) relayEnsure(addresses ...string) {
	cfg, err := parseRelayAccounts(env("OS_MAIL_RELAY_ACCOUNTS", ""))
	if err != nil {
		log.Printf("relay: %v", err)
		return
	}
	if cfg == nil || s.cfg.MailURL == "" {
		return
	}
	logins, err := parseRelay(env("OS_MAIL_RELAY", ""))
	if err != nil {
		log.Printf("relay: %v", err)
	}
	if len(logins) == 0 {
		return
	}
	relayMu.Lock()
	defer relayMu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	have := map[string]bool{}
	for _, l := range s.relayLogins(logins) {
		have[strings.ToLower(l.User)] = true
	}
	skipDomain := map[string]bool{}
	added := 0
	for _, a := range addresses {
		a = strings.ToLower(strings.TrimSpace(a))
		_, domain, _ := strings.Cut(a, "@")
		if a == "" || have[a] || skipDomain[domain] {
			continue
		}
		pw := relayPassword()
		exists, err := s.relayCreateAccount(ctx, cfg, logins[0].Host, a, pw)
		switch {
		case err == errNotRelayDomain:
			skipDomain[domain] = true
			continue
		case err != nil:
			log.Printf("relay: creating %s: %v", a, err)
			continue
		case exists:
			log.Printf("relay: %s already has an account on the relay; add its login to OS_MAIL_RELAY so its mail can be sent", a)
			continue
		}
		if _, err := s.w.Exec(`INSERT OR REPLACE INTO relay_accounts(address, password, created) VALUES(?,?,?)`, a, pw, now()); err != nil {
			log.Printf("relay: keeping %s: %v", a, err)
			continue
		}
		log.Printf("relay: made the relay account %s", a)
		have[a] = true
		added++
	}
	if added == 0 {
		return
	}
	if err := s.mailRelay(ctx, s.cfg.MailURL); err != nil {
		log.Printf("relay: applying the routes: %v", err)
	}
}

// relayLogins is OS_MAIL_RELAY's lines followed by the accounts the app made,
// on the first line's host and port. A line in OS_MAIL_RELAY wins.
func (s *Server) relayLogins(logins []relayLogin) []relayLogin {
	if len(logins) == 0 {
		return logins
	}
	seen := map[string]bool{}
	for _, l := range logins {
		seen[strings.ToLower(l.User)] = true
	}
	rows, err := s.r.Query(`SELECT address, password FROM relay_accounts ORDER BY created, address`)
	if err != nil {
		return logins
	}
	defer rows.Close()
	for rows.Next() {
		var a, pw string
		if rows.Scan(&a, &pw) == nil && !seen[a] {
			logins = append(logins, relayLogin{logins[0].Host, logins[0].Port, a, pw})
			seen[a] = true
		}
	}
	return logins
}

// relayEnsureAll gives every person and group with a mailbox a relay login;
// run at start, so groups made before the setting was on can send too.
func (s *Server) relayEnsureAll() {
	if env("OS_MAIL_RELAY_ACCOUNTS", "") == "" {
		return
	}
	rows, err := s.r.Query(`SELECT email FROM users WHERE mail_ready = 1 UNION SELECT email FROM mail_groups`)
	if err != nil {
		log.Printf("relay: %v", err)
		return
	}
	var all []string
	for rows.Next() {
		var a string
		if rows.Scan(&a) == nil {
			all = append(all, a)
		}
	}
	rows.Close()
	s.relayEnsure(all...)
}
