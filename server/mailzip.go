package main

import (
	"archive/zip"
	"io"
	"net/http"
	"net/url"
	"path"
	"strconv"
	"strings"
	"time"
)

const zipMaxFiles = 100

// handleMailZip sends several attachments of a message as one zip, streamed
// as each comes from the mail engine: "Download all". Each b is a blob, with
// its name (n) and declared type (t) at the same position. Files are stored,
// not compressed again: attachments are mostly PDFs, images and Office files,
// which already are, and storing keeps the first bytes flowing at once.
func (s *Server) handleMailZip(w http.ResponseWriter, r *http.Request, u *User) {
	if !u.MailReady {
		http.NotFound(w, r)
		return
	}
	acct, code, msg := s.mailAccount(r, u)
	if code != 0 {
		fail(w, code, msg)
		return
	}
	q := r.URL.Query()
	blobs, names, types := q["b"], q["n"], q["t"]
	if len(blobs) == 0 || len(blobs) > zipMaxFiles || len(names) != len(blobs) || len(types) != len(blobs) {
		fail(w, 400, "Choose between 1 and 100 attachments.")
		return
	}
	name := cleanName(r.PathValue("name"))
	if !strings.HasSuffix(strings.ToLower(name), ".zip") {
		name += ".zip"
	}
	h := w.Header()
	h.Set("Cache-Control", "no-store")
	h.Set("Content-Type", "application/zip")
	h.Set("Content-Disposition", "attachment; filename*=UTF-8''"+url.PathEscape(name))
	h.Set("X-Content-Type-Options", "nosniff")
	zw := zip.NewWriter(w)
	used := map[string]bool{}
	for i, blob := range blobs {
		res, err := s.mailBlob(r.Context(), u, acct, blob)
		if err != nil {
			cutShort()
		}
		if res.StatusCode != 200 {
			res.Body.Close()
			if res.StatusCode != 404 {
				cutShort()
			}
			continue // no longer there
		}
		body := newPeeker(res.Body)
		file, _ := fileIdentity(cleanName(names[i]), types[i], body.sniff)
		f, err := zw.CreateHeader(&zip.FileHeader{Name: freeZipName(used, file), Method: zip.Store, Modified: time.Now()})
		if err == nil {
			_, err = io.Copy(f, body.Reader())
		}
		res.Body.Close()
		if err != nil {
			cutShort()
		}
	}
	zw.Close()
}

// cutShort breaks the connection of a zip that can't be finished, so the
// browser reports a failed download. Returning would end the answer as if it
// were whole, and leave the person with a file that doesn't open.
func cutShort() {
	panic(http.ErrAbortHandler)
}

// freeZipName gives a name not yet in the zip: "report.pdf", then
// "report (2).pdf", and so on.
func freeZipName(used map[string]bool, name string) string {
	ext := path.Ext(name)
	stem := strings.TrimSuffix(name, ext)
	out := name
	for n := 2; used[strings.ToLower(out)]; n++ {
		out = stem + " (" + strconv.Itoa(n) + ")" + ext
	}
	used[strings.ToLower(out)] = true
	return out
}
