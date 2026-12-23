package main

// GET /api/health, for the deploy's probe (deploy/release.sh) and for
// monitoring. It needs no sign-in and says nothing about the installation:
// no names, no counts, no version.
//
//   {"ok": true, "database": true, "engines": {"chat": true, "mail": true, "video": false}}
//
// 200 means this process is serving and can read its database; 503 means it
// cannot. The engines are reported beside that and never change the status:
// an engine that is down is not a reason to take back a release of the app,
// which keeps serving everything else.

import (
	"context"
	"net/http"
	"sync"
	"time"
)

// engineHealth remembers the engines' answers for a few seconds, so that
// anyone can ask as often as they like without each request making three
// more.
type engineHealth struct {
	mu sync.Mutex
	at time.Time
	up map[string]bool
}

const engineHealthFor = 5 * time.Second

// engineProbes are the addresses asked, by the engine's part in the suite;
// an engine this installation does not have is left out.
func (s *Server) engineProbes() map[string]string {
	probes := map[string]string{}
	if s.cfg.MailURL != "" {
		probes["mail"] = s.cfg.MailURL + "/"
	}
	if s.cfg.MatrixURL != "" {
		probes["chat"] = s.cfg.MatrixURL + "/_matrix/client/versions"
	}
	if s.cfg.LiveKitURL != "" {
		probes["video"] = s.cfg.LiveKitURL + "/"
	}
	return probes
}

// enginesUp tells which engines answer on their loopback address. Any answer
// short of a server error counts: this asks whether the engine is there, not
// whether a particular page of it exists.
func (s *Server) enginesUp(ctx context.Context) map[string]bool {
	h := &s.health
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.up != nil && time.Since(h.at) < engineHealthFor {
		return h.up
	}
	ctx, cancel := context.WithTimeout(ctx, time.Second)
	defer cancel()
	probes := s.engineProbes()
	up := make(map[string]bool, len(probes))
	var mu sync.Mutex
	var wg sync.WaitGroup
	for name, url := range probes {
		wg.Add(1)
		go func() {
			defer wg.Done()
			ok := false
			if req, err := http.NewRequestWithContext(ctx, "GET", url, nil); err == nil {
				if res, err := s.http.Do(req); err == nil {
					res.Body.Close()
					ok = res.StatusCode < 500
				}
			}
			mu.Lock()
			up[name] = ok
			mu.Unlock()
		}()
	}
	wg.Wait()
	h.up, h.at = up, time.Now()
	return up
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
	defer cancel()
	// One row of a table every installation has: the file opens, the schema
	// is there and a page of it can be read.
	var n int
	err := s.r.QueryRowContext(ctx, `SELECT count(*) FROM (SELECT 1 FROM orgs LIMIT 1)`).Scan(&n)
	code := 200
	if err != nil {
		code = 503
	}
	writeJSON(w, code, map[string]any{"ok": err == nil, "database": err == nil, "engines": s.enginesUp(r.Context())})
}
