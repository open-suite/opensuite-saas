package main

import (
	"net/http"
	"sync"
	"time"
)

// driveEvents tells every open Files screen in an organisation that its
// drive changed (a colleague uploaded, renamed, moved, shared or deleted
// something, or filed a document), so the screen asks for the list again at
// once instead of when the window next gets focus. The event carries no
// data: what each person may see is decided, as always, by GET /api/files.
// The zero value is ready to use.
type driveEvents struct {
	mu   sync.Mutex
	subs map[string]map[chan struct{}]struct{} // org id -> listeners
}

func (d *driveEvents) listen(org string) (chan struct{}, func()) {
	c := make(chan struct{}, 1)
	d.mu.Lock()
	if d.subs == nil {
		d.subs = map[string]map[chan struct{}]struct{}{}
	}
	if d.subs[org] == nil {
		d.subs[org] = map[chan struct{}]struct{}{}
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

// changed wakes the organisation's listeners. A listener that has not yet
// passed on the last change gets nothing more: one look covers both.
func (d *driveEvents) changed(org string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	for c := range d.subs[org] {
		select {
		case c <- struct{}{}:
		default:
		}
	}
}

// handleDriveEvents is GET /api/files/events, an event stream with one
// "files" event per change. The browser reconnects by itself and lists the
// drive again on every (re)connection, so nothing missed in between is lost.
func (s *Server) handleDriveEvents(w http.ResponseWriter, r *http.Request, u *User) {
	fl, okFlush := w.(http.Flusher)
	if !okFlush {
		fail(w, 500, "streaming unsupported")
		return
	}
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
		case <-r.Context().Done():
			return
		case <-c:
			w.Write([]byte("event: files\ndata: \n\n"))
		case <-ping.C:
			w.Write([]byte(": ping\n\n"))
		}
		fl.Flush()
	}
}
