package main

import "database/sql"

// The ids of stored updates, kept durably.
//
// Every update starts with an 8-byte id chosen by its author, and a device
// keeps what it sent until it sees the acknowledgement, resending it on the
// next connection, which can be days later. doc_ops remembers the id of
// every stored update beside its sequence, in the same transaction as the
// update, and compaction leaves it there: a resend is recognised after the
// room has emptied, after the log was folded into a snapshot and after a
// restart.
//
// It is bounded. A compaction keeps the ids of the opKeep newest updates
// under the snapshot and forgets older ones; docs.op_floor is the sequence
// below which ids may have been forgotten. That gives the rule for
// documents whose updates are order-dependent (applyUpdate): an update says
// which sequence it was built on, so it can only have been stored after
// that. Built on the floor or later and not in doc_ops, it was never
// stored. Built below the floor and not in doc_ops, nobody can tell, and it
// is refused instead of stored a second time.

// opKeep is how many updates under a document's snapshot keep their id:
// how far behind a device may be and still have a lost acknowledgement
// recognised, or an edit made offline accepted. About 40 bytes each.
var opKeep int64 = 16384

// orderedKinds are the documents whose updates only mean something in the
// order the server gave them (engine diffs). The others are Yjs: their
// updates merge in any order and applying one twice changes nothing.
var orderedKinds = map[string]bool{"sheet": true}

func init() {
	migrations = append(migrations, func(w *sql.DB) error {
		var have int
		if err := w.QueryRow(`SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = 'doc_ops'`).Scan(&have); err != nil || have > 0 {
			return err
		}
		tx, err := w.Begin()
		if err != nil {
			return err
		}
		defer tx.Rollback()
		// Existing documents: the ids still in their logs are remembered, and
		// the floor is where each log begins. What was folded into a snapshot
		// before this table existed left no id behind.
		for _, q := range []string{
			`CREATE TABLE doc_ops(
			  doc_id TEXT NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
			  op BLOB NOT NULL,
			  seq INTEGER NOT NULL,
			  PRIMARY KEY(doc_id, op)
			) WITHOUT ROWID`,
			`ALTER TABLE docs ADD COLUMN op_floor INTEGER NOT NULL DEFAULT 0`,
			`INSERT OR IGNORE INTO doc_ops(doc_id, op, seq)
			  SELECT doc_id, substr(data, 1, 8), seq FROM doc_updates
			  WHERE length(data) >= 8 AND doc_id IN (SELECT id FROM docs) ORDER BY doc_id, seq`,
			`UPDATE docs SET op_floor = coalesce((SELECT min(seq) - 1 FROM doc_updates WHERE doc_id = docs.id), seq)`,
		} {
			if _, err := tx.Exec(q); err != nil {
				return err
			}
		}
		return tx.Commit()
	})
}

// opSeq is the sequence the update with this id was stored at, if its id is
// still remembered. A refused update is remembered too, under minus the
// sequence the document stood at (applyUpdate). Called with rm.mu held.
func (s *Server) opSeq(rm *room, op []byte) (seq int64, known bool) {
	known = s.r.QueryRow(`SELECT seq FROM doc_ops WHERE doc_id = ? AND op = ?`, rm.id, op).Scan(&seq) == nil
	return seq, known
}

// keepOp remembers a stored update's id, in the transaction that stores it.
// A restored version's updates come back under new sequences, hence REPLACE.
func keepOp(tx *sql.Tx, doc string, op []byte, seq int64) error {
	_, err := tx.Exec(`INSERT OR REPLACE INTO doc_ops(doc_id, op, seq) VALUES(?,?,?)`, doc, op, seq)
	return err
}

// trimOps runs in the transaction that moves a document's snapshot to snap:
// ids more than opKeep under it are forgotten. floor is the lowest floor the
// caller allows (a version restore raises it to the restore itself, so an
// unstored edit made on the state before it is refused). It returns the
// document's new floor, for the room once the transaction is in.
func trimOps(tx *sql.Tx, rm *room, snap, floor int64) int64 {
	forget := snap - opKeep
	if forget > 0 {
		tx.Exec(`DELETE FROM doc_ops WHERE doc_id = ? AND abs(seq) <= ?`, rm.id, forget)
	}
	floor = max(floor, forget, rm.floor)
	if floor != rm.floor {
		tx.Exec(`UPDATE docs SET op_floor = ? WHERE id = ?`, floor, rm.id)
	}
	return floor
}
