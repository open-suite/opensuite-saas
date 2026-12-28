package main

// Continuous mailbox sync (follow = 1, e.g. Gmail → shared group mailbox).
//
// Shares the wire-level IMAP→JMAP copier (importRun) with one-shot migrations
// in mailimport.go, but has its own lifecycle, concurrency pool, and backoff:
//   - Separate worker pool (syncJobs.slots) so long one-shot migrations never
//     starve continuous syncs.
//   - Exponential backoff on transient errors (2m -> 5m -> 15m -> 30m),
//     resetting to 2m on the first clean check.
//   - Wake-on-demand ("Sync now") while idle in status = 'following'.
//   - Credential-preserving Retry & password rotation: the sealed secret is
//     kept until an admin explicitly stops/disconnects the sync, so a provider
//     outage or temporary auth hiccup never destroys the stored credential.

import (
	"context"
	"errors"
	"log"
	"net/http"
	"sync"
	"time"
)

type syncHandle struct {
	cancel context.CancelCauseFunc
	wake   chan struct{}
}

type syncManager struct {
	mu      sync.Mutex
	running map[string]*syncHandle
	slots   chan struct{}
	wg      sync.WaitGroup
}

var syncJobs = &syncManager{
	running: map[string]*syncHandle{},
	slots:   make(chan struct{}, 4),
}

// syncBackoff returns how long to wait before the next check. On a clean check
// (fails == 0) it returns base (2m in production, or s.importFollowGap in tests).
// On consecutive transient errors it backs off up to 30m.
func syncBackoff(base time.Duration, fails int) time.Duration {
	if fails <= 0 || base < time.Second {
		return base
	}
	steps := []time.Duration{2 * time.Minute, 5 * time.Minute, 15 * time.Minute, 30 * time.Minute}
	idx := fails - 1
	if idx >= len(steps) {
		idx = len(steps) - 1
	}
	if steps[idx] < base {
		return base
	}
	return steps[idx]
}

// startSync runs a continuous (follow = 1) mailbox sync in the background.
func (s *Server) startSync(ctx context.Context, job *importJob, password string) bool {
	m := syncJobs
	m.mu.Lock()
	if m.running[job.ID] != nil {
		m.mu.Unlock()
		return false
	}
	ctx, cancel := context.WithCancelCause(ctx)
	wake := make(chan struct{}, 1)
	m.running[job.ID] = &syncHandle{cancel: cancel, wake: wake}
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
		var perm permanentError
		fails := 0
		for ctx.Err() == nil && (err == nil || !errors.As(err, &perm)) {
			msg := ""
			if err != nil {
				fails++
				msg = "The last check for new mail failed (" + err.Error() + "); trying again."
				log.Printf("mail sync %s: %v (attempt %d)", job.ID, err, fails)
			} else {
				fails = 0
			}
			s.w.Exec(`UPDATE mail_imports SET status = 'following', error = ?, folder = '', finished = ?, heartbeat = ? WHERE id = ?`, msg, now(), now(), job.ID)
			<-m.slots
			holding = false
			wait := syncBackoff(s.importFollowEvery(), fails)
			timer := time.NewTimer(wait)
			select {
			case <-ctx.Done():
				timer.Stop()
			case <-wake:
				timer.Stop()
			case <-timer.C:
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
		log.Printf("mail sync %s into %s from %s@%s: %s (imported %d, skipped %d, failed %d)", job.ID, job.Target, job.Source.Username, job.Source.Host, status, run.imported, run.skipped, run.failed)
	}()
	return true
}

func (s *Server) stopSync(id string) bool {
	syncJobs.mu.Lock()
	defer syncJobs.mu.Unlock()
	if h := syncJobs.running[id]; h != nil {
		h.cancel(errImportStopped)
		return true
	}
	return false
}

func (s *Server) wakeSync(id string) bool {
	syncJobs.mu.Lock()
	defer syncJobs.mu.Unlock()
	if h := syncJobs.running[id]; h != nil {
		select {
		case h.wake <- struct{}{}:
		default:
		}
		return true
	}
	return false
}

func (s *Server) syncRunning(id string) bool {
	syncJobs.mu.Lock()
	defer syncJobs.mu.Unlock()
	return syncJobs.running[id] != nil
}

// handleImportSync triggers an immediate check on a continuous sync ("Sync
// now"), resumes a paused/failed sync using its stored sealed secret
// ("Retry"), or rotates the stored password without losing folder UID state.
func (s *Server) handleImportSync(w http.ResponseWriter, r *http.Request, u *User) {
	v := s.viewedImport(w, r, u, false)
	if v == nil {
		return
	}
	if !v.Follow {
		fail(w, 409, "Only continuous mailbox syncs can be synced here.")
		return
	}
	var in struct {
		Password string
	}
	// Body is optional (empty body = Sync now / Retry with stored secret).
	_ = readJSON(r, &in)
	job := s.importJob(v.ID)
	if job == nil {
		fail(w, 404, "No such import.")
		return
	}

	if in.Password != "" {
		// Validate the new password before replacing the stored credential.
		ctx, cancel := context.WithTimeout(r.Context(), 45*time.Second)
		defer cancel()
		c, err := dialSource(ctx, job.Source, in.Password, s.importAnyHost)
		if err != nil {
			var perm permanentError
			if errors.As(err, &perm) {
				fail(w, 400, upperFirst(perm.Error())+".")
			} else {
				fail(w, 502, "Could not connect to "+job.Source.Host+": "+err.Error())
			}
			return
		}
		c.Logout().Wait()
		c.Close()
		if s.stopSync(v.ID) {
			for i := 0; i < 50 && s.syncRunning(v.ID); i++ {
				time.Sleep(100 * time.Millisecond)
			}
		}
		s.w.Exec(`UPDATE mail_imports SET secret = ?, status = 'queued', error = '', heartbeat = 0 WHERE id = ?`, s.sealSecret(v.ID, in.Password), v.ID)
		s.startSync(s.lifetime(), job, in.Password)
		ok(w, s.importView(v.ID, false))
		return
	}

	// Already active in the sync loop: wake it for an immediate check.
	if s.wakeSync(v.ID) {
		ok(w, s.importView(v.ID, false))
		return
	}

	// Not running (e.g. failed/paused): resume with the stored sealed secret.
	var sealed []byte
	s.r.QueryRow(`SELECT secret FROM mail_imports WHERE id = ?`, v.ID).Scan(&sealed)
	if len(sealed) == 0 {
		fail(w, 409, "No password is stored for this sync. Update the password to resume.")
		return
	}
	pw, err := s.openSecret(v.ID, sealed)
	if err != nil {
		fail(w, 409, "The stored password could not be read. Update the password to resume.")
		return
	}
	s.w.Exec(`UPDATE mail_imports SET status = 'queued', error = '', heartbeat = 0 WHERE id = ?`, v.ID)
	s.startSync(s.lifetime(), job, pw)
	ok(w, s.importView(v.ID, false))
}
