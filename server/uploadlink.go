package main

// Upload links: an assistant that cannot put a file's bytes in a tool call
// makes a short-lived link instead, and the person opens it and picks the
// files, or a program sends one to it. The link carries who made it, the
// folder and when it ends, signed; nothing is stored. It only adds files, as
// that person, and shows nothing of what is there. It is under /api/ because
// the app's service worker answers every other address with the app.

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"html/template"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const (
	uploadLinkTTL   = 30 * 60 // seconds
	uploadLinkFiles = 50      // files a link's page takes at a time
)

type uploadLink struct {
	User   string `json:"u"`
	Folder string `json:"f,omitempty"`
	Ends   int64  `json:"e"`
}

func (s *Server) uploadSig(body string) string {
	m := hmac.New(sha256.New, s.derive("upload-link"))
	m.Write([]byte(body))
	return b64(m.Sum(nil))
}

func (s *Server) handleUploadLink(w http.ResponseWriter, r *http.Request, u *User) {
	var in struct{ Folder string }
	if readJSON(r, &in) != nil {
		fail(w, 400, "bad request")
		return
	}
	if code, msg := s.placeIn(u, in.Folder); code != 0 {
		fail(w, code, msg)
		return
	}
	l := uploadLink{u.ID, in.Folder, now() + uploadLinkTTL}
	raw, _ := json.Marshal(l)
	body := b64(raw)
	ok(w, map[string]any{"url": baseURL(r) + "/api/upload/" + body + "." + s.uploadSig(body), "expires": l.Ends})
}

// uploadLinkUser is the person a link was made by, while it lasts and they
// are still a member. They are looked up again on every request.
func (s *Server) uploadLinkUser(token string) (*User, *uploadLink) {
	body, sig, _ := strings.Cut(token, ".")
	if !hmac.Equal([]byte(sig), []byte(s.uploadSig(body))) {
		return nil, nil
	}
	raw, err := base64.RawURLEncoding.DecodeString(body)
	var l uploadLink
	if err != nil || json.Unmarshal(raw, &l) != nil || now() > l.Ends {
		return nil, nil
	}
	u := s.userByID(l.User)
	if u == nil || u.Status != "active" {
		return nil, nil
	}
	return u, &l
}

var uploadPage = template.Must(template.New("upload").Parse(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Upload files</title>
<style>
:root { color-scheme: light dark; --bg: #f5f7fa; --card: #fff; --ink: #16202c; --muted: #617385; --line: #d8dfe7; --accent: #1269e8; }
@media (prefers-color-scheme: dark) { :root { --bg: #10161d; --card: #18212b; --ink: #e8eef4; --muted: #9aabba; --line: #2c3946; --accent: #4d92f5; } }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--bg); color: var(--ink); font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, Arial, sans-serif; }
main { box-sizing: border-box; width: min(440px, 100vw - 32px); padding: 28px; background: var(--card); border: 1px solid var(--line); border-radius: 14px; }
h1 { margin: 0 0 6px; font-size: 20px; } p { margin: 0 0 18px; color: var(--muted); } ul { margin: 0 0 18px; padding-left: 20px; overflow-wrap: anywhere; }
input { display: block; width: 100%; box-sizing: border-box; margin-bottom: 18px; padding: 14px; border: 1px dashed var(--line); border-radius: 10px; font: inherit; color: inherit; }
button { padding: 10px 18px; border: 0; border-radius: 9px; background: var(--accent); color: #fff; font: inherit; font-weight: 600; cursor: pointer; }
</style></head><body><main>
{{if .Error}}<h1>{{.Error}}</h1><p>Ask for a new link.</p>
{{else}}{{if .Done}}<h1>Uploaded</h1><ul>{{range .Done}}<li>{{.}}</li>{{end}}</ul>{{else}}<h1>Upload files</h1>{{end}}
<p>Files go to {{.Name}}'s Files in {{.Org}}. This link works until {{.Until}} UTC.</p>
{{if .Problem}}<p role="alert">{{.Problem}}</p>{{end}}
<form method="post" enctype="multipart/form-data"><input type="file" name="file" multiple required aria-label="Files"><button>Upload</button></form>{{end}}
</main></body></html>`))

func (s *Server) handleUploadLinkUse(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("Cache-Control", "no-store")
	// Not no-referrer: the page's own form would then be sent with no origin,
	// which guard refuses.
	h.Set("Referrer-Policy", "same-origin")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'")
	form := strings.HasPrefix(r.Header.Get("Content-Type"), "multipart/form-data")
	page := func(code int, data map[string]any) {
		h.Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(code)
		uploadPage.Execute(w, data)
	}
	if !s.lim.allow("uploadlink:"+clientIP(r), 120, 10*time.Minute) {
		fail(w, 429, "Too many attempts. Try again shortly.")
		return
	}
	u, l := s.uploadLinkUser(r.PathValue("token"))
	if u == nil {
		if r.Method == "GET" || form {
			page(410, map[string]any{"Error": "This upload link has ended."})
		} else {
			fail(w, 410, "This upload link has ended. Make a new one.")
		}
		return
	}
	if r.Method != "GET" && !form {
		// A program sends one file as the body, named by ?name= or the rest
		// of the address (curl -T file <link>/).
		q := url.Values{"name": {r.URL.Query().Get("name")}, "folder": {l.Folder}}
		if q.Get("name") == "" {
			q.Set("name", r.PathValue("name"))
		}
		r.URL.RawQuery = q.Encode()
		s.handleUploadV1(w, r, u)
		return
	}
	var org string
	s.r.QueryRow(`SELECT name FROM orgs WHERE id = ?`, u.OrgID).Scan(&org)
	data := map[string]any{"Name": u.Name, "Org": org, "Until": time.Unix(l.Ends, 0).UTC().Format("15:04")}
	if r.Method == "GET" {
		page(200, data)
		return
	}
	names, code, problem := s.takeForm(r, u, l.Folder)
	data["Done"], data["Problem"] = names, problem
	page(code, data)
}

// takeForm stores the files of the page's form, one after another as they
// arrive.
func (s *Server) takeForm(r *http.Request, u *User, folder string) ([]string, int, string) {
	names := []string{}
	if code, msg := s.placeIn(u, folder); code != 0 {
		return names, code, msg
	}
	size := r.ContentLength
	if size < 0 {
		return names, 411, "The upload must say how large it is."
	}
	if size > maxFileSize {
		return names, 413, "Those files are too large (2 GB limit)."
	}
	if !s.reserve(u.OrgID, size) {
		return names, 507, "The organisation's storage is full."
	}
	defer s.release(u.OrgID, size)
	parts, err := r.MultipartReader()
	if err != nil {
		return names, 400, "The upload was interrupted."
	}
	for len(names) < uploadLinkFiles {
		p, err := parts.NextPart()
		if err == io.EOF {
			break
		}
		if err != nil {
			return names, 400, "The upload was interrupted."
		}
		if p.FileName() == "" {
			continue
		}
		n, code, msg := s.storeFile(u, "", folder, p.FileName(), p.Header.Get("Content-Type"), p, size, true)
		if code != 0 {
			return names, code, msg
		}
		names = append(names, n.Name)
	}
	if len(names) == 0 {
		return names, 400, "Choose a file first."
	}
	return names, 200, ""
}
