package main

import (
	"crypto/rand"
	"database/sql"
	"encoding/binary"
	"net/http"
	"strconv"
)

// The log epoch names the timeline this installation's document logs belong
// to. A device copy of a spreadsheet is "the workbook at sequence n", and n
// only means something on the timeline it was counted on: after a restore
// from backup the log reaches the same numbers again with other edits. So the
// hello carries the epoch, a device copy records it, and a copy from another
// epoch is given the base again instead of being resumed (docs.go). A restore
// replaces the epoch (backup.go); it is random, not a counter, because two
// restores of one backup start two timelines from the same number.

func init() {
	migrations = append(migrations, func(w *sql.DB) error {
		_, err := w.Exec(`INSERT OR IGNORE INTO kv(k, v) VALUES('log-epoch', ?)`, newEpoch())
		return err
	})
}

// newEpoch is 48 random bits, never zero: exact in a browser's numbers.
func newEpoch() int64 {
	var b [8]byte
	rand.Read(b[:])
	return int64(binary.BigEndian.Uint64(b[:])>>16) | 1
}

func (s *Server) logEpoch() uint64 {
	var v int64
	s.r.QueryRow(`SELECT v FROM kv WHERE k = 'log-epoch'`).Scan(&v)
	return uint64(v)
}

// timeline returns the epoch for the hello. When the copy the device resumes
// from was not made under it, since becomes -1, which is below every
// snapshot: the base is sent again whatever the copy's sequence number says.
// A page that names no epoch at all runs a build from before epochs existed.
// It is resumed as it always was: that build keeps its workbook when the
// base it is sent is empty and would apply the whole log to it a second time.
// A device with no copy (no epoch, sequence 0) has nothing to discard.
func (s *Server) timeline(r *http.Request, since *int64) uint64 {
	epoch := s.logEpoch()
	q := r.URL.Query()
	if has := q.Get("epoch"); q.Has("epoch") && has != strconv.FormatUint(epoch, 10) && (has != "" || *since != 0) {
		*since = -1
	}
	return epoch
}
