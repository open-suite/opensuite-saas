package main

import (
	"database/sql"
	"fmt"
	"log"
	"time"
)

// A document's snapshot has a table of its own. Inside the docs row it made
// every read of a column stored after it, and every write to the row (the
// sequence number on each edit, a new title), cost as much as the snapshot
// is large: SQLite walks a blob's overflow pages to reach what follows it and
// rewrites them with the row.
//
// seq is the sequence number the snapshot covers. It is written only with
// the snapshot and read only to decide what to do with it, so it lives here,
// ahead of the blob where reading it alone does not touch the blob. A
// document without a row has no snapshot. Deleting a document deletes its
// snapshot with it.
const schemaDocSnaps = `
CREATE TABLE IF NOT EXISTS doc_snaps(
  doc_id TEXT PRIMARY KEY REFERENCES docs(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  data BLOB NOT NULL
);
`

func init() {
	migrations = append(migrations, func(w *sql.DB) error {
		_, err := w.Exec(schemaDocSnaps)
		return err
	})
}

// setSnap stores a document's snapshot and the sequence number it covers
// (arguments: document id, sequence number, state).
const setSnap = `INSERT INTO doc_snaps(doc_id, seq, data) VALUES(?1, ?2, coalesce(?3, x''))
	ON CONFLICT(doc_id) DO UPDATE SET seq = excluded.seq, data = excluded.data`

// snapBatch is how many bytes of snapshots moveDocSnaps moves per transaction.
const snapBatch = 16 << 20

// moveDocSnaps brings a database made before doc_snaps existed to this
// layout: it moves every snapshot out of docs.snap and docs.snap_seq, then
// drops the two columns. Like ensureColumn it goes by what the schema holds,
// so it does nothing on a database that has no such column.
//
// Snapshots move a batch per transaction (about batch bytes each), and a row
// holds its snapshot in exactly one of the two places after every commit, so
// a process that dies on the way carries on where it stopped. The pages a
// batch frees in docs are taken by the next batch's rows: the file grows by
// about one batch, and there is nothing for a VACUUM to give back.
//
// It is not one of the migrations above because those also run in the
// command-line subcommands, and install.sh runs one (mail-setup) from the
// new binary while the previous build is still serving; that build reads the
// old columns. Only the server calls this, before it listens.
//
// progress, if given, is called after each batch with the bytes moved so far
// and the bytes there were to move.
func moveDocSnaps(w *sql.DB, batch int64, progress func(moved, total int64)) error {
	if old, err := hasColumn(w, "docs", "snap"); err != nil || !old {
		return err
	}
	var total int64
	if err := w.QueryRow(`SELECT coalesce(sum(length(snap)), 0) FROM docs`).Scan(&total); err != nil {
		return err
	}
	var after, moved int64
	for {
		// One batch is the rows after the last one, up to the row that fills it.
		rows, err := w.Query(`SELECT rowid, coalesce(length(snap), 0) FROM docs WHERE rowid > ? ORDER BY rowid LIMIT 1000`, after)
		if err != nil {
			return err
		}
		upto, size := after, int64(0)
		for size < batch && rows.Next() {
			var n int64
			if err := rows.Scan(&upto, &n); err != nil {
				rows.Close()
				return err
			}
			size += n
		}
		if err := rows.Close(); err != nil {
			return err
		}
		if upto == after {
			break
		}
		tx, err := w.Begin()
		if err != nil {
			return err
		}
		// A snapshot can be empty and still count (a spreadsheet restored to
		// a version taken before its first snapshot), hence snap_seq.
		_, err = tx.Exec(`INSERT INTO doc_snaps(doc_id, seq, data) SELECT id, snap_seq, coalesce(snap, x'') FROM docs
			WHERE rowid > ? AND rowid <= ? AND (length(snap) > 0 OR snap_seq > 0)`, after, upto)
		if err == nil {
			_, err = tx.Exec(`UPDATE docs SET snap = NULL, snap_seq = 0 WHERE rowid > ? AND rowid <= ? AND (snap IS NOT NULL OR snap_seq != 0)`, after, upto)
		}
		if err == nil {
			err = tx.Commit()
		}
		if err != nil {
			tx.Rollback()
			return fmt.Errorf("moving snapshots: %w", err)
		}
		after, moved = upto, moved+size
		if progress != nil {
			progress(moved, total)
		}
	}

	// DROP COLUMN rewrites the rows, small now, without the column and leaves
	// the table itself in place: its rowids, its indexes, the search triggers
	// and the foreign keys that point at it are not touched.
	tx, err := w.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var left int
	if err := tx.QueryRow(`SELECT count(*) FROM docs WHERE snap IS NOT NULL OR snap_seq != 0`).Scan(&left); err != nil {
		return err
	}
	if left > 0 {
		return fmt.Errorf("moving snapshots: %d documents were written to while they moved; is another server running on this database?", left)
	}
	for _, column := range []string{"snap", "snap_seq"} {
		if _, err := tx.Exec(`ALTER TABLE docs DROP COLUMN ` + column); err != nil {
			return fmt.Errorf("moving snapshots: %w", err)
		}
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	// The log grew to the size of a batch; hand that back.
	w.Exec(`PRAGMA wal_checkpoint(TRUNCATE)`)
	return nil
}

// logSnapMove is moveDocSnaps's progress as the server's log shows it: a line
// every few seconds on a large database, and one at the end.
func logSnapMove() func(moved, total int64) {
	start := time.Now()
	last, finished := start, false
	return func(moved, total int64) {
		if finished || (moved < total && time.Since(last) < 5*time.Second) {
			return
		}
		last, finished = time.Now(), moved >= total
		log.Printf("moving document snapshots to their own table: %.1f of %.1f MB (%s)", float64(moved)/(1<<20), float64(total)/(1<<20), time.Since(start).Round(time.Millisecond))
	}
}

func hasColumn(w *sql.DB, table, column string) (bool, error) {
	var n int
	err := w.QueryRow(`SELECT count(*) FROM pragma_table_info(?) WHERE name = ?`, table, column).Scan(&n)
	return n > 0, err
}
