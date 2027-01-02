// Open Suite: one binary that owns identity, organisations, documents and the
// glue to the three headless engines (mail, chat, video). Everything the
// browser touches lives on one origin behind one session cookie.
package main

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"slices"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
)

type Config struct {
	Domain     string // primary web host, e.g. office.opensuite.online
	// Aliases are other names that lead here (OS_WEB_ALIASES, e.g.
	// demo.opensuite.online): each gets a certificate and redirects to Domain.
	Aliases    []string
	MailDomain string // default mailbox domain
	// OrgDomainSuffix, when set, gives every new organisation a mail domain of
	// its own under it: <slug>.<suffix> (orgdomain.go).
	OrgDomainSuffix string
	Listen          string
	DataDir    string
	WebDir     string
	Secret     []byte
	Signup     string // open | code | closed
	SignupCode string
	PublicIPs  []string // addresses a custom domain must resolve to
	Operators  []string // platform operator logins
	Demo       string   // the public demo organisation and its passwords (demo.go)
	DemoPublic string   // the demo login shown on the sign-in page (demo.go)

	LiveKitKey    string
	LiveKitSecret string
	LiveKitURL    string // internal, e.g. http://127.0.0.1:7880; only asked whether it is up (health.go)

	MatrixURL    string // internal, e.g. http://127.0.0.1:8008
	MatrixName   string // server_name
	MatrixSecret string // shared JWT secret

	MailURL   string // internal Stalwart HTTP, e.g. http://127.0.0.1:8446
	MailAdmin string // user:password of the engine admin
	MailHost  string // public MX host name, e.g. mail.opensuite.online

	AcmeEmail string
	AcmeURL   string
	CertDir   string

	// PushGateway is where the chat engine sends notifications (pushchat.go);
	// default https://<Domain>/_matrix/push/v1/notify.
	PushGateway string
	// PushTestService (development and tests only) is the address of a
	// stand-in push service that subscriptions may also point at, since a
	// test browser cannot reach a real one (tests/e2e-push.cjs).
	PushTestService string
}

type Server struct {
	cfg   Config
	w     *sql.DB // single writer
	r     *sql.DB // readers
	hub   *Hub
	index textIndex   // document text waiting to be written to the search index (search.go)
	drive driveEvents // open Files screens, told when their drive changes
	tls   *CertManager
	lim   *limiter
	http  *http.Client

	ops    []*apiOp       // the public API (api.go), also served as MCP tools
	engine *contentEngine // reads and writes document content (engine.go)
	links  sheetLinks     // spreadsheets waiting to bring values from others (links.go)
	demo   *demoConfig    // nil when there is no demo organisation

	health  engineHealth // which engines answered a moment ago (health.go)
	claimed atomic.Bool  // an organisation exists, so the setup code is spent (auth.go)

	baseCtx context.Context // the server's lifetime; background mail imports run under it
	// Tests only: import from any address (the fake source is on loopback)
	// and into a stand-in mailbox.
	importAnyHost bool
	testSink      func(account string) mailSink
	// importFollowGap overrides how often a following import checks (tests).
	importFollowGap time.Duration
	// testSMTPSend intercepts outbound external SMTP in unit tests (mailsend.go).
	testSMTPSend func(host string, port int, user, pass, from string, rcpts []string, raw []byte) error
}

func env(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

func splitList(s string) []string {
	var out []string
	for _, p := range strings.Split(s, ",") {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, strings.ToLower(p))
		}
	}
	return out
}

// aliasRedirect sends a request for one of the aliases to the same path on
// the primary name. Certificate challenges reach the app on plain http and
// must be answered on the alias itself, so they pass through.
func (s *Server) aliasRedirect(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host := strings.ToLower(r.Host)
		if h, _, err := net.SplitHostPort(host); err == nil {
			host = h
		}
		if slices.Contains(s.cfg.Aliases, host) && !strings.HasPrefix(r.URL.Path, "/.well-known/acme-challenge/") {
			http.Redirect(w, r, "https://"+s.cfg.Domain+r.URL.RequestURI(), http.StatusMovedPermanently)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// derive gives each subsystem its own key from the one master secret.
func (s *Server) derive(purpose string) []byte {
	m := hmac.New(sha256.New, s.cfg.Secret)
	m.Write([]byte(purpose))
	return m.Sum(nil)
}

func (s *Server) deriveHex(purpose string) string { return hex.EncodeToString(s.derive(purpose)) }

func main() {
	log.SetFlags(log.LstdFlags | log.Lmicroseconds)
	// "opensuite backup" and "opensuite restore" work on the stores
	// themselves, beside a running server or with none (backup.go).
	if len(os.Args) >= 2 && (os.Args[1] == "backup" || os.Args[1] == "restore") {
		os.Exit(backupCLI(os.Args[1:]))
	}
	// "opensuite settings merge <file> ..." is run by the installer before
	// anything is configured (settings.go).
	if len(os.Args) >= 2 && os.Args[1] == "settings" {
		os.Exit(settingsCLI(os.Args[2:], os.Stdout, os.Stderr))
	}
	cfg := Config{
		Domain:        strings.ToLower(env("OS_DOMAIN", "localhost")),
		Listen:        env("OS_LISTEN", "127.0.0.1:8600"),
		DataDir:       env("OS_DATA", "./data"),
		WebDir:        env("OS_WEB", "../web/dist"),
		Secret:        []byte(env("OS_SECRET", "")),
		Signup:        env("OS_SIGNUP", "closed"),
		SignupCode:    env("OS_SIGNUP_CODE", ""),
		Aliases:       splitList(env("OS_WEB_ALIASES", "")),
		PublicIPs:     splitList(env("OS_PUBLIC_IPS", "")),
		Operators:     splitList(env("OS_OPERATORS", "")),
		Demo:          env("OS_DEMO", ""),
		DemoPublic:    env("OS_DEMO_PUBLIC", ""),
		LiveKitKey:    env("OS_LIVEKIT_KEY", ""),
		LiveKitSecret: env("OS_LIVEKIT_SECRET", ""),
		LiveKitURL:    strings.TrimRight(env("OS_LIVEKIT_URL", ""), "/"),
		MatrixURL:    strings.TrimRight(env("OS_MATRIX_URL", ""), "/"),
		MatrixSecret:  env("OS_MATRIX_SECRET", ""),
		MailURL:       strings.TrimRight(env("OS_MAIL_URL", ""), "/"),
		MailAdmin:     env("OS_MAIL_ADMIN", ""),
		AcmeEmail:     env("OS_ACME_EMAIL", ""),
		AcmeURL:       env("OS_ACME_URL", "https://acme-v02.api.letsencrypt.org/directory"),
	}
	cfg.MailDomain = strings.ToLower(env("OS_MAIL_DOMAIN", cfg.Domain))
	cfg.OrgDomainSuffix = strings.Trim(strings.ToLower(env("OS_ORG_DOMAIN_SUFFIX", "")), ".")
	cfg.MatrixName = env("OS_MATRIX_NAME", cfg.Domain)
	cfg.MailHost = env("OS_MAIL_HOST", cfg.Domain)
	cfg.CertDir = env("OS_CERTS", cfg.DataDir+"/certs")
	cfg.PushGateway = env("OS_PUSH_GATEWAY", "https://"+cfg.Domain+"/_matrix/push/v1/notify")
	cfg.PushTestService = strings.TrimRight(env("OS_PUSH_TEST_SERVICE", ""), "/")
	if len(cfg.Secret) < 32 {
		log.Fatal("OS_SECRET must be set to at least 32 characters")
	}
	// A mistyped mode must not be read as any of the three.
	if !slices.Contains(signupModes, cfg.Signup) {
		log.Fatalf("OS_SIGNUP must be open, code or closed, not %q", cfg.Signup)
	}
	for _, d := range []string{cfg.DataDir, cfg.DataDir + "/blobs", cfg.CertDir} {
		if err := os.MkdirAll(d, 0o750); err != nil {
			log.Fatal(err)
		}
	}
	w, r, err := openDB(cfg.DataDir)
	if err != nil {
		log.Fatal(err)
	}
	s := &Server{cfg: cfg, w: w, r: r, lim: newLimiter(), http: &http.Client{Timeout: 20 * time.Second}}
	s.hub = newHub(s)
	s.tls = newCertManager(s)
	s.engine = newContentEngine(cfg)
	if s.demo, err = demoSettings(cfg); err != nil {
		log.Fatal(err)
	}

	// "opensuite mail-setup <engine url>" is run once by the installer.
	if len(os.Args) == 3 && os.Args[1] == "mail-setup" {
		ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
		defer cancel()
		if err := s.mailSetup(ctx, strings.TrimRight(os.Args[2], "/")); err != nil {
			log.Fatal(err)
		}
		log.Print("mail engine configured")
		return
	}

	// "opensuite setup-code" prints the code that makes this installation's
	// first organisation, and nothing once it has one or when sign-up is not
	// closed (auth.go). The installer shows it after a fresh install.
	if len(os.Args) == 2 && os.Args[1] == "setup-code" {
		if mode, code := s.signupRule(); mode == "code" && cfg.Signup == "closed" {
			fmt.Println(code)
		}
		return
	}

	// "opensuite move-address <old> <new>" gives a person a new address,
	// keeping their mailbox, documents, files and chats.
	if len(os.Args) == 4 && os.Args[1] == "move-address" {
		ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
		defer cancel()
		if err := s.moveAddress(ctx, os.Args[2], os.Args[3]); err != nil {
			log.Fatal(err)
		}
		log.Printf("%s is now %s", os.Args[2], os.Args[3])
		return
	}

	// "opensuite drop-mailbox <address>" deletes a mailbox in the mail engine
	// that no member or group holds, mail included. A new person's mailbox is
	// not made while one with mail in it is in the way (mailCreateAccount).
	if len(os.Args) == 3 && os.Args[1] == "drop-mailbox" {
		ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
		defer cancel()
		if err := s.dropMailbox(ctx, os.Args[2]); err != nil {
			log.Fatal(err)
		}
		log.Printf("the mailbox at %s is deleted", os.Args[2])
		return
	}

	// "opensuite mail-import --to <address> --host <imap host> ..." copies a
	// mailbox from another provider, in the foreground (mailimport.go).
	if len(os.Args) >= 2 && os.Args[1] == "mail-import" {
		code := s.mailImportCLI(os.Args[2:])
		w.Close()
		r.Close()
		os.Exit(code)
	}

	// Here and not in openDB: the commands above also run beside a server
	// that is still the previous build (see moveDocSnaps).
	if err := moveDocSnaps(w, snapBatch, logSnapMove()); err != nil {
		log.Fatal(err)
	}

	srv := &http.Server{
		Addr:              cfg.Listen,
		Handler:           s.aliasRedirect(s.routes()),
		ReadHeaderTimeout: 10 * time.Second,
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	s.baseCtx = ctx
	s.repairStranded()
	go s.removalLoop(ctx)
	go s.mailImportResume(ctx)
	go s.tls.run(ctx)
	go s.janitor(ctx)
	go s.mailGroupware(ctx)
	go s.deliveryWatch(ctx)
	go s.relayEnsureAll()
	go s.delegateSyncAll()
	go s.pushStart(ctx)
	go s.chatWatch(ctx)
	for _, start := range customAppStart {
		go start(s, ctx)
	}
	if s.demo != nil {
		go s.demoSchedule(ctx)
	}
	go func() {
		log.Printf("opensuite listening on %s for %s", cfg.Listen, cfg.Domain)
		if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatal(err)
		}
	}()
	<-ctx.Done()
	sctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	srv.Shutdown(sctx)
	// Mail imports stop at their next message and record where they got to.
	imports := make(chan struct{})
	go func() { importJobs.wg.Wait(); syncJobs.wg.Wait(); close(imports) }()
	select {
	case <-imports:
	case <-sctx.Done():
	}
	w.Close()
	r.Close()
}

func (s *Server) routes() http.Handler {
	m := http.NewServeMux()

	// is this process serving? (health.go)
	m.HandleFunc("GET /api/health", s.handleHealth)

	// identity
	m.HandleFunc("GET /api/boot", s.handleBoot)
	m.HandleFunc("GET /api/signup/check", s.handleSignupCheck)
	m.HandleFunc("POST /api/signup", s.handleSignup)
	m.HandleFunc("POST /api/login", s.handleLogin)
	m.HandleFunc("POST /api/logout", s.handleLogout)
	m.HandleFunc("POST /api/account/password", s.auth(s.handleSetPassword))
	m.HandleFunc("POST /api/account/profile", s.auth(s.handleSetProfile))

	// organisation admin
	m.HandleFunc("GET /api/admin/overview", s.admin(s.handleAdminOverview))
	m.HandleFunc("POST /api/admin/users", s.admin(s.handleUserCreate))
	m.HandleFunc("PATCH /api/admin/users/{id}", s.admin(s.handleUserUpdate))
	m.HandleFunc("DELETE /api/admin/users/{id}", s.admin(s.handleUserDelete))
	m.HandleFunc("PATCH /api/admin/org", s.admin(s.handleOrgUpdate))
	m.HandleFunc("POST /api/admin/domains", s.admin(s.handleDomainAdd))
	m.HandleFunc("POST /api/admin/domains/{domain}/verify", s.admin(s.handleDomainVerify))
	m.HandleFunc("DELETE /api/admin/domains/{domain}", s.admin(s.handleDomainDelete))

	// platform operator
	m.HandleFunc("GET /api/operator/orgs", s.operator(s.handleOperatorOrgs))
	m.HandleFunc("PATCH /api/operator/orgs/{id}", s.operator(s.handleOperatorOrgUpdate))
	m.HandleFunc("POST /api/operator/demo-reset", s.operator(s.handleDemoReset))
	m.HandleFunc("GET /api/operator/backup", s.operator(s.handleBackupStatus))

	// documents and spreadsheets
	m.HandleFunc("GET /api/docs", s.auth(s.handleDocList))
	m.HandleFunc("POST /api/docs", s.auth(s.handleDocCreate))
	m.HandleFunc("PATCH /api/docs/{id}", s.auth(s.handleDocUpdate))
	m.HandleFunc("DELETE /api/docs/{id}", s.auth(s.handleDocDelete))
	m.HandleFunc("GET /api/docs/{id}/sync", s.auth(s.handleDocSync))
	m.HandleFunc("GET /api/docs/{id}/state", s.auth(s.handleDocState))
	m.HandleFunc("GET /api/search", s.auth(s.handleSearch))
	m.HandleFunc("POST /api/docs/{id}/links", s.auth(s.handleLinksRefresh))
	m.HandleFunc("GET /api/docs/{id}/versions", s.auth(s.handleVersionList))
	m.HandleFunc("POST /api/docs/{id}/versions", s.auth(s.handleVersionCreate))
	m.HandleFunc("GET /api/docs/{id}/versions/{version}", s.auth(s.handleVersionGet))
	m.HandleFunc("PATCH /api/docs/{id}/versions/{version}", s.auth(s.handleVersionRename))
	m.HandleFunc("POST /api/docs/{id}/versions/{version}/restore", s.auth(s.handleVersionRestore))
	m.HandleFunc("POST /api/convert", s.auth(s.handleConvert))
	m.HandleFunc("POST /api/blobs", s.auth(s.handleBlobPut))
	m.HandleFunc("GET /api/blobs/{id}", s.auth(s.handleBlobGet))
	s.routesFiles(m)

	// meetings (join is open to guests holding the link)
	m.HandleFunc("GET /api/meet", s.auth(s.handleMeetList))
	m.HandleFunc("POST /api/meet", s.auth(s.handleMeetCreate))
	m.HandleFunc("DELETE /api/meet/{code}", s.auth(s.handleMeetDelete))
	m.HandleFunc("GET /api/meet/{code}", s.handleMeetInfo)
	m.HandleFunc("POST /api/meet/{code}/join", s.handleMeetJoin)

	s.routesChat(m)

	// push notifications (push.go); the chat engine's push gateway and the
	// video engine's webhook verify their callers themselves
	m.HandleFunc("GET /api/push", s.auth(s.handlePushGet))
	m.HandleFunc("POST /api/push/subscribe", s.auth(s.handlePushSubscribe))
	m.HandleFunc("POST /api/push/unsubscribe", s.auth(s.handlePushUnsubscribe))
	m.HandleFunc("POST /api/push/app", s.auth(s.handlePushApp))
	m.HandleFunc("GET /api/push/stream", s.auth(s.handlePushStream))
	m.HandleFunc("POST /api/push/calls/{code}/decline", s.auth(s.handleCallDecline))
	m.HandleFunc("POST /_matrix/push/v1/notify", s.handlePushGateway)
	m.HandleFunc("POST /api/meet/events", s.handleMeetEvents)

	// mail: one JMAP endpoint, proxied with the caller's mailbox credentials
	m.HandleFunc("POST /api/mail/jmap", s.auth(s.handleJMAP))
	m.HandleFunc("POST /api/mail/send-external", s.auth(s.handleMailSendExternal))
	m.HandleFunc("GET /api/mail/blob/{blob}/{name}", s.auth(s.handleMailBlob))
	m.HandleFunc("GET /api/mail/zip/{name}", s.auth(s.handleMailZip))
	m.HandleFunc("POST /api/mail/upload", s.auth(s.handleMailUpload))
	m.HandleFunc("GET /api/mail/events", s.auth(s.handleMailEvents))
	m.HandleFunc("GET /api/mail/docs", s.auth(s.handleMailDocs))
	m.HandleFunc("POST /api/mail/docs", s.auth(s.handleMailDocCreate))
	m.HandleFunc("POST /api/calendar/freebusy", s.auth(s.handleFreeBusy))

	// custom apps (customapps.go)
	s.routesCustomApps(m)

	// the public API, its OAuth server and the MCP server
	s.routesAPI(m)
	s.routesOAuth(m)
	m.HandleFunc("/mcp", s.handleMCP)

	// upload links are open to whoever holds one (uploadlink.go)
	for _, path := range []string{"/api/upload/{token}", "/api/upload/{token}/{name}"} {
		m.HandleFunc("GET "+path, s.handleUploadLinkUse)
		m.HandleFunc("POST "+path, s.handleUploadLinkUse)
		m.HandleFunc("PUT "+path, s.handleUploadLinkUse)
	}

	// ACME HTTP-01 and nginx on-demand hooks
	m.HandleFunc("GET /.well-known/acme-challenge/{token}", s.tls.handleChallenge)
	m.HandleFunc("GET /.well-known/assetlinks.json", handleAssetLinks)
	m.HandleFunc("GET /.well-known/matrix/client", s.handleWellKnownClient)
	m.HandleFunc("GET /.well-known/matrix/server", s.handleWellKnownServer)

	m.HandleFunc("/api/", func(w http.ResponseWriter, r *http.Request) { fail(w, 404, "not found") })
	m.HandleFunc("/", s.handleApp)
	return s.guard(m)
}

// janitor drops expired sessions, documents a month in the bin and what
// deleted documents left behind. It does not compact document logs: only an
// editor can, since the server cannot read a document (applySnapshot).
func (s *Server) janitor(ctx context.Context) {
	t := time.NewTicker(time.Hour)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			s.sessionsExpire()
			s.tokensJanitor()
			s.pushAppJanitor()
			s.purgeTrashedDocs()
			s.w.Exec(`DELETE FROM doc_updates WHERE doc_id NOT IN (SELECT id FROM docs)`)
			s.filesJanitor()
			s.w.Exec(`DELETE FROM doc_versions WHERE doc_id NOT IN (SELECT id FROM docs)`)
			s.w.Exec(`DELETE FROM doc_editors WHERE doc_id NOT IN (SELECT id FROM docs)`)
		}
	}
}
