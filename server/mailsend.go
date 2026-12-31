package main

// Send as a synced external address (e.g. kentonasian@gmail.com synced into
// shared@kentonasian.com).
//
// When a mailbox has an active continuous sync (follow = 1) with a stored
// credential in mail_imports, anyone who can send from that mailbox (owner,
// or group user/admin — never viewers) may send mail with From set to the
// synced external address. The server submits the message directly over TLS
// SMTP to the external provider (e.g. smtp.gmail.com:587) so SPF/DKIM pass
// natively, then files a copy into the mailbox's Sent folder in Stalwart,
// removes any draft it replaced, and marks any replied message as answered.

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"mime"
	"mime/quotedprintable"
	"net"
	"net/http"
	"net/mail"
	"net/smtp"
	"net/url"
	"slices"
	"strings"
	"time"
)

type SendAs struct {
	Email string `json:"email"`
	Name  string `json:"name,omitempty"`
}

// smtpForIMAP maps an IMAP host to its matching outbound SMTP submission server.
func smtpForIMAP(imapHost string) (host string, port int, ok bool) {
	h := strings.ToLower(strings.TrimSpace(imapHost))
	switch h {
	case "imap.gmail.com", "imap.googlemail.com":
		return "smtp.gmail.com", 587, true
	case "outlook.office365.com", "imap-mail.outlook.com":
		return "smtp.office365.com", 587, true
	case "imap.mail.yahoo.com":
		return "smtp.mail.yahoo.com", 465, true
	case "imap.fastmail.com":
		return "smtp.fastmail.com", 465, true
	}
	if rest, found := strings.CutPrefix(h, "imap."); found && strings.Contains(rest, ".") {
		return "smtp." + rest, 587, true
	}
	return "", 0, false
}

// syncedSendAs returns the external addresses that an account (Stalwart mail_id)
// may send as based on active continuous syncs in mail_imports.
func (s *Server) syncedSendAs(orgID, accountID, fallbackName string) []SendAs {
	if accountID == "" {
		return nil
	}
	rows, err := s.r.Query(`
		SELECT host, username FROM mail_imports
		WHERE org_id = ? AND account = ? AND follow = 1
		  AND status IN ('queued', 'running', 'following')
		  AND secret IS NOT NULL AND length(secret) > 0
		ORDER BY created ASC`, orgID, accountID)
	if err != nil {
		return nil
	}
	defer rows.Close()
	var out []SendAs
	seen := map[string]bool{}
	for rows.Next() {
		var host, username string
		if rows.Scan(&host, &username) != nil {
			continue
		}
		email := strings.ToLower(strings.TrimSpace(username))
		if !strings.Contains(email, "@") || seen[email] {
			continue
		}
		if _, _, ok := smtpForIMAP(host); !ok {
			continue
		}
		seen[email] = true
		out = append(out, SendAs{Email: email, Name: fallbackName})
	}
	return out
}

type sendExternalAddr struct {
	Name  string `json:"name"`
	Email string `json:"email"`
}

type sendExternalAttachment struct {
	BlobID string `json:"blobId"`
	Name   string `json:"name"`
	Type   string `json:"type"`
}

type sendExternalReq struct {
	FromEmail   string                   `json:"fromEmail"`
	FromName    string                   `json:"fromName"`
	To          []sendExternalAddr       `json:"to"`
	Cc          []sendExternalAddr       `json:"cc"`
	Bcc         []sendExternalAddr       `json:"bcc"`
	Subject     string                   `json:"subject"`
	HTML        string                   `json:"html"`
	Text        string                   `json:"text"`
	InReplyTo   []string                 `json:"inReplyTo"`
	References  []string                 `json:"references"`
	Attachments []sendExternalAttachment `json:"attachments"`
	Replaces    string                   `json:"replaces"`
	Answers     string                   `json:"answers"`
}

func formatAddrList(list []sendExternalAddr) (string, []string, error) {
	var formatted, rcpts []string
	for _, a := range list {
		addr := strings.TrimSpace(a.Email)
		if addr == "" {
			continue
		}
		parsed, err := mail.ParseAddress(addr)
		if err != nil || !strings.Contains(parsed.Address, "@") {
			return "", nil, errf("Invalid email address: %s", addr)
		}
		ma := mail.Address{Name: strings.TrimSpace(a.Name), Address: parsed.Address}
		formatted = append(formatted, ma.String())
		rcpts = append(rcpts, parsed.Address)
	}
	return strings.Join(formatted, ", "), rcpts, nil
}

func sanitizeHeader(v string) string {
	return strings.NewReplacer("\r", "", "\n", "").Replace(v)
}

type mimeAttachment struct {
	Name string
	Type string
	Data []byte
}

func buildMIME(from mail.Address, toHeader, ccHeader, subject, textBody, htmlBody string, inReplyTo, references []string, msgID string, atts []mimeAttachment) []byte {
	var buf bytes.Buffer
	writeHdr := func(k, v string) {
		if v != "" {
			fmt.Fprintf(&buf, "%s: %s\r\n", k, sanitizeHeader(v))
		}
	}
	writeHdr("Date", time.Now().UTC().Format(time.RFC1123Z))
	writeHdr("Message-ID", msgID)
	writeHdr("From", from.String())
	writeHdr("To", toHeader)
	writeHdr("Cc", ccHeader)
	writeHdr("Subject", mime.QEncoding.Encode("utf-8", sanitizeHeader(subject)))
	if len(inReplyTo) > 0 {
		ids := make([]string, 0, len(inReplyTo))
		for _, id := range inReplyTo {
			if id = strings.Trim(sanitizeHeader(strings.TrimSpace(id)), "<>"); id != "" {
				ids = append(ids, "<"+id+">")
			}
		}
		writeHdr("In-Reply-To", strings.Join(ids, " "))
	}
	if len(references) > 0 {
		ids := make([]string, 0, len(references))
		for _, id := range references {
			if id = strings.Trim(sanitizeHeader(strings.TrimSpace(id)), "<>"); id != "" {
				ids = append(ids, "<"+id+">")
			}
		}
		writeHdr("References", strings.Join(ids, " "))
	}
	writeHdr("MIME-Version", "1.0")

	altBound := "os_alt_" + newID(16)
	writeAlt := func(w *bytes.Buffer) {
		fmt.Fprintf(w, "Content-Type: multipart/alternative; boundary=%q\r\n\r\n", altBound)
		fmt.Fprintf(w, "--%s\r\n", altBound)
		w.WriteString("Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n")
		qp := quotedprintable.NewWriter(w)
		qp.Write([]byte(textBody))
		qp.Close()
		w.WriteString("\r\n")
		if strings.TrimSpace(htmlBody) != "" {
			fmt.Fprintf(w, "--%s\r\n", altBound)
			w.WriteString("Content-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n")
			qph := quotedprintable.NewWriter(w)
			qph.Write([]byte(htmlBody))
			qph.Close()
			w.WriteString("\r\n")
		}
		fmt.Fprintf(w, "--%s--\r\n", altBound)
	}

	if len(atts) == 0 {
		writeAlt(&buf)
		return buf.Bytes()
	}

	mixBound := "os_mix_" + newID(16)
	fmt.Fprintf(&buf, "Content-Type: multipart/mixed; boundary=%q\r\n\r\n", mixBound)
	fmt.Fprintf(&buf, "--%s\r\n", mixBound)
	writeAlt(&buf)
	for _, a := range atts {
		ctype := normType(a.Type)
		if ctype == "" {
			ctype = "application/octet-stream"
		}
		fname := sanitizeHeader(a.Name)
		if fname == "" {
			fname = "attachment"
		}
		fmt.Fprintf(&buf, "--%s\r\n", mixBound)
		fmt.Fprintf(&buf, "Content-Type: %s; name=%q\r\n", ctype, fname)
		fmt.Fprintf(&buf, "Content-Disposition: attachment; filename=%q\r\n", fname)
		buf.WriteString("Content-Transfer-Encoding: base64\r\n\r\n")
		enc := base64.StdEncoding.EncodeToString(a.Data)
		for i := 0; i < len(enc); i += 76 {
			end := min(i+76, len(enc))
			buf.WriteString(enc[i:end])
			buf.WriteString("\r\n")
		}
	}
	fmt.Fprintf(&buf, "--%s--\r\n", mixBound)
	return buf.Bytes()
}

func (s *Server) smtpSend(ctx context.Context, host string, port int, username, password, from string, rcpts []string, raw []byte) error {
	if s.testSMTPSend != nil {
		return s.testSMTPSend(host, port, username, password, from, rcpts, raw)
	}
	addr := net.JoinHostPort(host, itoa(port))
	tlsCfg := &tls.Config{ServerName: host, MinVersion: tls.VersionTLS12}
	dialer := &net.Dialer{Timeout: 15 * time.Second}

	var conn net.Conn
	var err error
	if port == 465 {
		conn, err = tls.DialWithDialer(dialer, "tcp", addr, tlsCfg)
	} else {
		conn, err = dialer.DialContext(ctx, "tcp", addr)
	}
	if err != nil {
		return err
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(30 * time.Second))

	c, err := smtp.NewClient(conn, host)
	if err != nil {
		return err
	}
	defer c.Close()

	if port != 465 {
		if ok, _ := c.Extension("STARTTLS"); !ok {
			return errf("%s does not support STARTTLS", host)
		}
		if err := c.StartTLS(tlsCfg); err != nil {
			return err
		}
	}
	if err := c.Auth(smtp.PlainAuth("", username, password, host)); err != nil {
		return err
	}
	if err := c.Mail(from); err != nil {
		return err
	}
	for _, rcpt := range rcpts {
		if err := c.Rcpt(rcpt); err != nil {
			return err
		}
	}
	w, err := c.Data()
	if err != nil {
		return err
	}
	if _, err := w.Write(raw); err != nil {
		return err
	}
	if err := w.Close(); err != nil {
		return err
	}
	return c.Quit()
}

func (s *Server) handleMailSendExternal(w http.ResponseWriter, r *http.Request, u *User) {
	acct, code, msg := s.mailAccount(r, u)
	if code != 0 {
		fail(w, code, msg)
		return
	}
	if acct.Role == "viewer" {
		fail(w, 403, "Viewers cannot send mail from this group.")
		return
	}
	if s.demoPublic(u) {
		demoRefused(w, "the public demo cannot send through external accounts.")
		return
	}
	var plan string
	s.r.QueryRow(`SELECT plan FROM orgs WHERE id = ?`, u.OrgID).Scan(&plan)
	if !planFor(plan).MailOutside {
		fail(w, 403, "Your plan cannot send mail to outside addresses.")
		return
	}

	var in sendExternalReq
	if readJSON(r, &in) != nil {
		fail(w, 400, "bad request")
		return
	}
	fromEmail := strings.ToLower(strings.TrimSpace(in.FromEmail))
	if fromEmail == "" {
		fail(w, 400, "fromEmail is required")
		return
	}

	// Verify this mailbox has an active continuous sync for fromEmail with a stored secret.
	var jobID, imapHost, username string
	var sealed []byte
	err := s.r.QueryRow(`
		SELECT id, host, username, secret FROM mail_imports
		WHERE org_id = ? AND account = ? AND lower(username) = ?
		  AND follow = 1 AND status IN ('queued', 'running', 'following')
		  AND secret IS NOT NULL AND length(secret) > 0
		LIMIT 1`, u.OrgID, acct.ID, fromEmail).Scan(&jobID, &imapHost, &username, &sealed)
	if err != nil {
		fail(w, 403, "This mailbox is not configured to send as "+fromEmail+".")
		return
	}
	smtpHost, smtpPort, okSMTP := smtpForIMAP(imapHost)
	if !okSMTP {
		fail(w, 400, "Outbound SMTP is not supported for "+imapHost+".")
		return
	}
	password, err := s.openSecret(jobID, sealed)
	if err != nil {
		fail(w, 500, "Could not unlock the synced account password.")
		return
	}

	toHdr, toRcpts, err := formatAddrList(in.To)
	if err != nil {
		fail(w, 400, err.Error())
		return
	}
	ccHdr, ccRcpts, err := formatAddrList(in.Cc)
	if err != nil {
		fail(w, 400, err.Error())
		return
	}
	_, bccRcpts, err := formatAddrList(in.Bcc)
	if err != nil {
		fail(w, 400, err.Error())
		return
	}
	var allRcpts []string
	for _, list := range [][]string{toRcpts, ccRcpts, bccRcpts} {
		for _, r := range list {
			if !slices.Contains(allRcpts, r) {
				allRcpts = append(allRcpts, r)
			}
		}
	}
	if len(allRcpts) == 0 {
		fail(w, 400, "Add at least one recipient.")
		return
	}

	// Finish sending even if the browser closes the tab mid-request.
	ctx := context.WithoutCancel(r.Context())

	// Fetch any attachments that were uploaded to this mailbox's blob store.
	var atts []mimeAttachment
	for _, a := range in.Attachments {
		if a.BlobID == "" || s.cfg.MailURL == "" {
			continue
		}
		req, err := http.NewRequestWithContext(ctx, "GET", s.cfg.MailURL+"/jmap/download/"+url.PathEscape(acct.ID)+"/"+url.PathEscape(a.BlobID)+"/file", nil)
		if err != nil {
			continue
		}
		req.SetBasicAuth(u.Email, u.MailSecret)
		res, err := mailClient.Do(req)
		if err != nil {
			fail(w, 502, "Could not read attachment.")
			return
		}
		data, err := io.ReadAll(io.LimitReader(res.Body, 25<<20))
		res.Body.Close()
		if res.StatusCode != 200 || err != nil {
			fail(w, 502, "Could not read attachment.")
			return
		}
		atts = append(atts, mimeAttachment{Name: a.Name, Type: a.Type, Data: data})
	}

	fromName := strings.TrimSpace(in.FromName)
	if fromName == "" {
		fromName = acct.Name
	}
	_, domain, _ := strings.Cut(fromEmail, "@")
	msgID := fmt.Sprintf("<%s.%d@%s>", newID(16), now(), domain)
	raw := buildMIME(
		mail.Address{Name: fromName, Address: fromEmail},
		toHdr, ccHdr, in.Subject, in.Text, in.HTML,
		in.InReplyTo, in.References, msgID, atts,
	)

	if err := s.smtpSend(ctx, smtpHost, smtpPort, username, password, fromEmail, allRcpts, raw); err != nil {
		fail(w, 502, "Could not send through "+smtpHost+": "+err.Error())
		return
	}

	// File a copy into Stalwart's Sent mailbox, drop the draft, and mark answered.
	sentID := s.fileExternalSent(ctx, u, acct, raw, in.Replaces, in.Answers)
	ok(w, map[string]any{"ok": true, "id": sentID, "messageId": msgID})
}

// fileExternalSent uploads the sent RFC 5322 copy into the mailbox's Sent
// folder in Stalwart, deletes any replaced draft, and marks the replied email.
func (s *Server) fileExternalSent(ctx context.Context, u *User, acct *mailAccount, raw []byte, replaces, answers string) string {
	if s.cfg.MailURL == "" || acct.ID == "" {
		return ""
	}
	// 1. Upload raw message blob
	upReq, err := http.NewRequestWithContext(ctx, "POST", s.cfg.MailURL+"/jmap/upload/"+url.PathEscape(acct.ID)+"/", bytes.NewReader(raw))
	if err != nil {
		return ""
	}
	upReq.SetBasicAuth(u.Email, u.MailSecret)
	upReq.Header.Set("Content-Type", "message/rfc822")
	upRes, err := mailClient.Do(upReq)
	if err != nil {
		return ""
	}
	var uploaded struct {
		BlobID string `json:"blobId"`
	}
	_ = json.NewDecoder(upRes.Body).Decode(&uploaded)
	upRes.Body.Close()
	if uploaded.BlobID == "" {
		return ""
	}

	// 2. Find Sent mailbox id
	sentBoxID := s.findRoleMailbox(ctx, u, acct, "sent")
	if sentBoxID == "" {
		return ""
	}

	calls := [][]any{
		{"Email/import", map[string]any{
			"accountId": acct.ID,
			"emails": map[string]any{
				"s": map[string]any{
					"blobId":     uploaded.BlobID,
					"mailboxIds": map[string]bool{sentBoxID: true},
					"keywords":   map[string]bool{"$seen": true},
				},
			},
		}, "0"},
	}
	if replaces != "" {
		calls = append(calls, []any{"Email/set", map[string]any{"accountId": acct.ID, "destroy": []string{replaces}}, "1"})
	}
	if answers != "" && acct.Group != "" {
		calls = append(calls, []any{"Email/set", map[string]any{
			"accountId": acct.ID,
			"update":    map[string]any{answers: map[string]any{"keywords/" + replyMark(u.ID): true}},
		}, "2"})
	}
	body, _ := json.Marshal(map[string]any{
		"using":       []string{"urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"},
		"methodCalls": calls,
	})
	req, err := http.NewRequestWithContext(ctx, "POST", s.cfg.MailURL+"/jmap", bytes.NewReader(body))
	if err != nil {
		return ""
	}
	req.SetBasicAuth(u.Email, u.MailSecret)
	req.Header.Set("Content-Type", "application/json")
	res, err := mailClient.Do(req)
	if err != nil {
		return ""
	}
	defer res.Body.Close()
	var jresp struct {
		MethodResponses [][]json.RawMessage `json:"methodResponses"`
	}
	if json.NewDecoder(res.Body).Decode(&jresp) == nil && len(jresp.MethodResponses) > 0 && len(jresp.MethodResponses[0]) > 1 {
		var imp struct {
			Created map[string]struct{ ID string } `json:"created"`
		}
		if json.Unmarshal(jresp.MethodResponses[0][1], &imp) == nil {
			return imp.Created["s"].ID
		}
	}
	return ""
}

func (s *Server) findRoleMailbox(ctx context.Context, u *User, acct *mailAccount, role string) string {
	body, _ := json.Marshal(map[string]any{
		"using": []string{"urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"},
		"methodCalls": [][]any{
			{"Mailbox/get", map[string]any{"accountId": acct.ID, "properties": []string{"id", "role"}}, "0"},
		},
	})
	req, err := http.NewRequestWithContext(ctx, "POST", s.cfg.MailURL+"/jmap", bytes.NewReader(body))
	if err != nil {
		return ""
	}
	req.SetBasicAuth(u.Email, u.MailSecret)
	req.Header.Set("Content-Type", "application/json")
	res, err := mailClient.Do(req)
	if err != nil {
		return ""
	}
	defer res.Body.Close()
	var jresp struct {
		MethodResponses [][]json.RawMessage `json:"methodResponses"`
	}
	if json.NewDecoder(res.Body).Decode(&jresp) != nil || len(jresp.MethodResponses) == 0 || len(jresp.MethodResponses[0]) < 2 {
		return ""
	}
	var mb struct {
		List []struct {
			ID   string `json:"id"`
			Role string `json:"role"`
		} `json:"list"`
	}
	if json.Unmarshal(jresp.MethodResponses[0][1], &mb) != nil {
		return ""
	}
	for _, m := range mb.List {
		if strings.EqualFold(m.Role, role) {
			return m.ID
		}
	}
	return ""
}
