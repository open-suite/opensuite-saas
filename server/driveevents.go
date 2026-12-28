package main

import (
	"context"
	"fmt"
	"net/http"
	"sync"
	"time"
)

// driveEvents tells every open Files screen in an organisation that its
// drive has a new version (a colleague uploaded, renamed, moved, shared or
// deleted something, or filed a document), so the screen asks at once for
// what changed since the version it holds (GET /api/files?since=) instead
// of when the window next gets focus. The event carries only the version:
// what each person may see of the change is decided, as always, by that
// request. The zero value is ready to use.
type driveEvents struct {
	mu   sync.Mutex
	subs map[string]map[chan int64]struct{} // org id -> listeners
	owed map[string]bool                    // org id -> a reset of its devices could not be written (driveReset)
}

func (d *driveEvents) owe(org string, owed bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.owed == nil {
		d.owed = map[string]bool{}
	}
	if owed {
		d.owed[org] = true
	} else {
		delete(d.owed, org)
	}
}

func (d *driveEvents) owes(org string) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.owed[org]
}

func (d *driveEvents) owing() (orgs []string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	for org := range d.owed {
		orgs = append(orgs, org)
	}
	return orgs
}

func (d *driveEvents) listen(org string) (chan int64, func()) {
	c := make(chan int64, 1)
	d.mu.Lock()
	if d.subs == nil {
		d.subs = map[string]map[chan int64]struct{}{}
	}
	if d.subs[org] == nil {
		d.subs[org] = map[chan int64]struct{}{}
	}
	d.subs[org][c] = struct{}{}
	d.mu.Unlock()
	return c, func() {
		d.mu.Lock()
		delete(d.subs[org], c)
		if len(d.subs[org]) == 0 {
			delete(d.subs, org)
		}
		d.mu.Unlock()
	}
}

// changed gives the organisation's listeners its new version. A version a
// listener has not yet passed on is replaced: one look covers both.
func (d *driveEvents) changed(org string, seq int64) {
	d.mu.Lock()
	defer d.mu.Unlock()
	for c := range d.subs[org] {
		select {
		case <-c:
		default:
		}
		c <- seq
	}
}

// userStreams tracks active SSE stream contexts per user so suspension,
// removal, or password reset terminates live feeds immediately.
var userStreams = struct {
	mu sync.Mutex
	m  map[string]map[*context.CancelFunc]struct{}
}{m: map[string]map[*context.CancelFunc]struct{}{}}

func trackUserStream(parent context.Context, userID string) (context.Context, func()) {
	ctx, cancel := context.WithCancel(parent)
	key := &cancel
	userStreams.mu.Lock()
	if userStreams.m[userID] == nil {
		userStreams.m[userID] = map[*context.CancelFunc]struct{}{}
	}
	userStreams.m[userID][key] = struct{}{}
	userStreams.mu.Unlock()
	return ctx, func() {
		userStreams.mu.Lock()
		if set := userStreams.m[userID]; set != nil {
			delete(set, key)
			if len(set) == 0 {
				delete(userStreams.m, userID)
			}
		}
		userStreams.mu.Unlock()
		cancel()
	}
}

func revokeUserStreams(userID string) {
	if userID == "" {
		return
	}
	userStreams.mu.Lock()
	set := userStreams.m[userID]
	delete(userStreams.m, userID)
	userStreams.mu.Unlock()
	for fn := range set {
		(*fn)()
	}
}

// handleDriveEvents is GET /api/files/events, an event stream with one
// "files" event per new version, its data the version. The browser
// reconnects by itself and asks what changed on every (re)connection, so
// nothing missed in between is lost.
func (s *Server) handleDriveEvents(w http.ResponseWriter, r *http.Request, u *User) {
	fl, okFlush := w.(http.Flusher)
	if !okFlush {
		fail(w, 500, "streaming unsupported")
		return
	}
	ctx, stopStream := trackUserStream(r.Context(), u.ID)
	defer stopStream()
	c, stop := s.drive.listen(u.OrgID)
	defer stop()
	h := w.Header()
	h.Set("Content-Type", "text/event-stream")
	h.Set("Cache-Control", "no-store")
	h.Set("X-Accel-Buffering", "no")
	w.WriteHeader(200)
	w.Write([]byte("retry: 3000\n\n"))
	fl.Flush()
	ping := time.NewTicker(30 * time.Second)
	defer ping.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case seq := <-c:
			fmt.Fprintf(w, "event: files\ndata: %d\n\n", seq)
		case <-ping.C:
			w.Write([]byte(": ping\n\n"))
		}
		fl.Flush()
	}
}
