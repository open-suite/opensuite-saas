package main

// Delivery status of sent mail. The engine records, per recipient, what
// happened to each message it was asked to send (the JMAP EmailSubmission's
// deliveryStatus); this file turns that into words a person can act on, adds
// the retry schedule from the engine's queue, and makes sure a person learns
// when a message did not arrive:
//
//   - Every submission made through the app or the API is remembered in
//     mail_deliveries and checked by deliveryWatch until each recipient has a
//     final answer. The engine pushes nothing when a delivery attempt ends,
//     so this is the only way to hear about it while nobody is looking.
//   - A recipient refusing a message for good marks the sent message with
//     undeliveredMark (the browser hears that as an ordinary Email change,
//     shows it in Sent and raises a notice) and puts a non-delivery notice in
//     the Inbox of the mailbox it was sent from, unless the engine's own
//     bounce already landed there. The engine sends its bounce to the
//     envelope sender, which is not the person when the relay needs its own
//     login as envelope sender (OS_MAIL_RELAY_SENDER): that bounce goes to
//     the relay's address instead and the person would hear nothing.
//   - EmailSubmission/get answers (to the app through /api/mail/jmap, and the
//     API) carry the result as osDelivery, so the browser has no copy of the
//     rules.

import (
	"context"
	"database/sql"
	"encoding/json"
	"log"
	"mime"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

const (
	undeliveredMark = "os-undelivered" // on a sent message a recipient refused for good
	nonDeliveryMark = "os-nondelivery" // on the notice filed in the sender's Inbox
)

const schemaDelivery = `
CREATE TABLE IF NOT EXISTS mail_deliveries(
  account TEXT NOT NULL,
  submission TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created INTEGER NOT NULL,
  next_check INTEGER NOT NULL,
  checks INTEGER NOT NULL DEFAULT 0,
  failed_at INTEGER NOT NULL DEFAULT 0,
  handled TEXT NOT NULL DEFAULT '',
  PRIMARY KEY(account, submission)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS mail_deliveries_due ON mail_deliveries(next_check);
`

func init() {
	migrations = append(migrations, func(w *sql.DB) error {
		_, err := w.Exec(schemaDelivery)
		return err
	})
	components["RecipientDelivery"] = object(js{
		"email": str("The recipient."),
		"state": enum("sending: not tried yet. delayed: the receiving server refused it for now; it is being retried. "+
			"delivered: the receiving server accepted it. relayed: handed on to a server that gives no confirmation. "+
			"failed: refused for good; it will not arrive.", deliveryStates...),
		"reason":      str("Why it is delayed or failed, in plain words."),
		"smtpReply":   str("What the receiving server answered, as it said it."),
		"attempts":    integer("Delivery attempts so far (delayed only)."),
		"nextAttempt": str("RFC 3339: when it is tried again (delayed only)."),
		"givesUpAt":   str("RFC 3339: when retrying stops and it counts as failed (delayed only)."),
	}, "email", "state")
	components["Delivery"] = object(js{
		"id": str("The sent message's id."),
		"state": enum("The message as a whole: failed if any recipient failed, else delayed, sending, then delivered. "+
			"none: it was not sent from this mailbox (or so long ago that the record is gone).", append(deliveryStates[:3:3], "failed", "none")...),
		"sentAt":     str("RFC 3339."),
		"recipients": array(ref("RecipientDelivery"), "In the order they were addressed."),
	}, "id", "state", "recipients")
}

var deliveryStates = []string{"sending", "delayed", "delivered", "relayed", "failed"}

// --- reading the engine's answer --------------------------------------------

type jmapSubmission struct {
	ID       string `json:"id"`
	EmailID  string `json:"emailId"`
	ThreadID string `json:"threadId"`
	SendAt   string `json:"sendAt"`
	Envelope *struct {
		RcptTo []jmapAddr `json:"rcptTo"`
	} `json:"envelope"`
	DeliveryStatus map[string]struct {
		Delivered string `json:"delivered"`
		SMTPReply string `json:"smtpReply"`
	} `json:"deliveryStatus"`
}

type rcptDelivery struct {
	Email       string `json:"email"`
	State       string `json:"state"`
	Reason      string `json:"reason,omitempty"`
	SMTPReply   string `json:"smtpReply,omitempty"`
	Attempts    int    `json:"attempts,omitempty"`
	NextAttempt string `json:"nextAttempt,omitempty"`
	GivesUpAt   string `json:"givesUpAt,omitempty"`
}

type delivery struct {
	ID         string         `json:"id"`
	State      string         `json:"state"`
	SentAt     string         `json:"sentAt,omitempty"`
	Recipients []rcptDelivery `json:"recipients"`
}

// queueRetry is what the engine's queue knows about a recipient still waiting.
type queueRetry struct {
	Attempts      int
	Next, Expires string
}

var (
	stalwartReply = regexp.MustCompile(`(?s)^Code: (\d{3})(?:, Enhanced code: (\d\.\d{1,3}\.\d{1,3}))?(?:, Message: (.*))?$`)
	smtpReplyRe   = regexp.MustCompile(`(?s)^(\d{3})(?:[ -](\d\.\d{1,3}\.\d{1,3}))?[ -]?(.*)$`)
)

// smtpParts splits a reply into its code, enhanced status code and text. The
// engine reports replies as "Code: 550, Enhanced code: 5.7.1, Message: ...";
// other servers' plain "550 5.7.1 ..." is read too.
func smtpParts(reply string) (int, string, string) {
	reply = strings.TrimSpace(reply)
	for _, re := range []*regexp.Regexp{stalwartReply, smtpReplyRe} {
		if m := re.FindStringSubmatch(reply); m != nil {
			code, _ := strconv.Atoi(m[1])
			return code, m[2], strings.TrimSpace(m[3])
		}
	}
	return 0, "", reply
}

// smtpText is a reply as the receiving server said it ("550 5.7.1 text").
func smtpText(reply string) string {
	code, enh, text := smtpParts(reply)
	if code == 0 {
		return text
	}
	return strings.TrimSpace(strings.Join(slices.DeleteFunc([]string{strconv.Itoa(code), enh, text}, func(s string) bool { return s == "" }), " "))
}

// rcptState reads one recipient's entry of deliveryStatus.
func rcptState(delivered, reply string) string {
	switch delivered {
	case "yes":
		return "delivered"
	case "unknown":
		return "relayed"
	case "no":
		return "failed"
	}
	// "queued": the first answer is the engine's own "250 Queued"; after a
	// refused attempt it is the receiving server's temporary error.
	code, _, text := smtpParts(reply)
	if code >= 200 && code < 300 || code == 0 && text == "" {
		return "sending"
	}
	return "delayed"
}

func has(text string, words ...string) bool {
	text = strings.ToLower(text)
	for _, w := range words {
		if strings.Contains(text, w) {
			return true
		}
	}
	return false
}

// deliveryReason says in plain words why a recipient's delivery is delayed or
// failed, from the receiving server's reply.
func deliveryReason(state, reply string) string {
	code, enh, text := smtpParts(reply)
	if code == 0 && enh == "" && text == "" {
		if state == "failed" {
			return "The message could not be delivered."
		}
		return ""
	}
	switch state {
	case "delayed":
		switch {
		case code == 0:
			return "The recipient's mail server could not be reached. It will be tried again."
		case enh == "4.2.2" || has(text, "quota", "mailbox full", "over quota"):
			return "The recipient's mailbox is full for now. It will be tried again."
		case has(text, "greylist", "graylist"):
			return "The recipient's server asked for it to be sent again later, a usual check on new senders. It will be tried again."
		}
		return "The recipient's server is not accepting it at the moment. It will be tried again."
	case "failed":
	default:
		return ""
	}
	switch {
	case code >= 400 && code < 500:
		return "The recipient's server kept refusing it, so sending was given up."
	case code == 0 && has(text, "mx", "dns", "domain", "nxdomain", "not found", "no such host"):
		return "The recipient's domain does not exist or does not accept mail. Check the address."
	case code == 0:
		return "The recipient's mail server could not be reached."
	case strings.HasPrefix(enh, "5.1.1") || enh == "5.1.0" || has(text, "user unknown", "unknown user", "no such user", "does not exist", "doesn't exist",
		"no mailbox", "mailbox unavailable", "recipient not found", "unknown recipient", "invalid recipient", "address rejected", "user not found"):
		return "This address does not exist. Check it for typing mistakes."
	case enh == "5.1.2" || enh == "5.4.4" || has(text, "domain not found", "host not found", "no mx"):
		return "The recipient's domain does not exist or does not accept mail. Check the address."
	case enh == "5.2.1" || has(text, "disabled", "inactive", "suspended"):
		return "The recipient's mailbox is closed."
	case enh == "5.2.2" || has(text, "quota", "mailbox full", "over quota"):
		return "The recipient's mailbox is full."
	case enh == "5.3.4" || enh == "5.2.3" || has(text, "too large", "too big", "size limit", "message size"):
		return "The message is too large for the recipient's server. Try sending the attachments as a link from Files."
	case has(text, "spam", "blocked", "blacklist", "blocklist", "reputation", "denied", "rbl", "abuse"):
		return "The receiving server refused it as possible spam."
	case strings.HasPrefix(enh, "5.7") && has(text, "from", "sender", "envelope", "spf", "dmarc", "dkim", "authenticat", "not permitted", "not allowed", "relay"):
		return "The mail server refused to send it from your address."
	case strings.HasPrefix(enh, "5.7"):
		return "The receiving server refused it under its own rules."
	}
	return "The receiving server refused the message."
}

// deliveryOf reads a submission, with the queue's retry schedule for
// recipients that are waiting when one is known.
func deliveryOf(sub *jmapSubmission, retries map[string]queueRetry) delivery {
	d := delivery{ID: sub.EmailID, SentAt: sub.SendAt, Recipients: []rcptDelivery{}}
	var order []string
	if sub.Envelope != nil {
		for _, a := range sub.Envelope.RcptTo {
			order = append(order, a.Email)
		}
	}
	for addr := range sub.DeliveryStatus {
		if !slices.ContainsFunc(order, func(o string) bool { return strings.EqualFold(o, addr) }) {
			order = append(order, addr)
		}
	}
	if sub.Envelope == nil {
		slices.Sort(order)
	}
	rank := map[string]int{"failed": 4, "delayed": 3, "sending": 2, "delivered": 1, "relayed": 1}
	best := 0
	d.State = "sending"
	for _, addr := range order {
		st, found := sub.DeliveryStatus[addr]
		if !found {
			for k, v := range sub.DeliveryStatus {
				if strings.EqualFold(k, addr) {
					st, found = v, true
				}
			}
		}
		r := rcptDelivery{Email: addr, State: "sending"}
		if found {
			r.State = rcptState(st.Delivered, st.SMTPReply)
			if r.State != "sending" {
				r.SMTPReply = smtpText(st.SMTPReply)
			}
			r.Reason = deliveryReason(r.State, st.SMTPReply)
		}
		if q, known := retries[strings.ToLower(addr)]; known && r.State == "delayed" {
			r.Attempts, r.NextAttempt, r.GivesUpAt = q.Attempts, q.Next, q.Expires
		}
		if rank[r.State] > best {
			best = rank[r.State]
			d.State = map[string]string{"relayed": "delivered"}[r.State]
			if d.State == "" {
				d.State = r.State
			}
		}
		d.Recipients = append(d.Recipients, r)
	}
	return d
}

// delayed lists the recipients still being retried.
func (d *delivery) delayed() []string {
	var out []string
	for _, r := range d.Recipients {
		if r.State == "delayed" {
			out = append(out, r.Email)
		}
	}
	return out
}

// queueRetries looks the submission's message up in the engine's queue for
// the retry schedule of its waiting recipients. The queue does not know the
// submission, so the message is the one made at the same moment that is
// still waiting for those recipients.
func (s *Server) queueRetries(ctx context.Context, sentAt string, waiting []string) map[string]queueRetry {
	if len(waiting) == 0 || s.cfg.MailURL == "" {
		return nil
	}
	sent, err := time.Parse(time.RFC3339, sentAt)
	if err != nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	res, err := s.jmapAdmin(ctx, s.cfg.MailURL,
		jmapCall{"x:QueuedMessage/query", map[string]any{"filter": map[string]string{"text": waiting[0]}, "limit": 50}},
		jmapCall{"x:QueuedMessage/get", map[string]any{"#ids": map[string]any{"resultOf": "0", "name": "x:QueuedMessage/query", "path": "/ids"},
			"properties": []string{"createdAt", "recipients"}}})
	if err != nil {
		return nil
	}
	var g struct {
		List []struct {
			CreatedAt  string `json:"createdAt"`
			Recipients map[string]struct {
				RetryCount int    `json:"retryCount"`
				RetryDue   string `json:"retryDue"`
				Expires    struct {
					ExpiresAt string `json:"expiresAt"`
				} `json:"expires"`
			} `json:"recipients"`
		} `json:"list"`
	}
	json.Unmarshal(res[1].Args, &g)
	for _, m := range g.List {
		made, err := time.Parse(time.RFC3339, m.CreatedAt)
		if err != nil || made.Sub(sent).Abs() > 5*time.Second {
			continue
		}
		out := map[string]queueRetry{}
		for addr, r := range m.Recipients {
			out[strings.ToLower(addr)] = queueRetry{r.RetryCount, r.RetryDue, r.Expires.ExpiresAt}
		}
		if _, mine := out[strings.ToLower(waiting[0])]; mine {
			return out
		}
	}
	return nil
}

// fixSubmissionResponses adds osDelivery to every submission in the
// EmailSubmission/get answers of a JMAP response.
func (s *Server) fixSubmissionResponses(ctx context.Context, raw []byte) []byte {
	var top map[string]json.RawMessage
	if json.Unmarshal(raw, &top) != nil {
		return raw
	}
	var responses [][]json.RawMessage
	if json.Unmarshal(top["methodResponses"], &responses) != nil {
		return raw
	}
	changed := false
	for _, r := range responses {
		var name string
		if len(r) < 2 || json.Unmarshal(r[0], &name) != nil || name != "EmailSubmission/get" {
			continue
		}
		if fixed, did := s.fixSubmissionList(ctx, r[1]); did {
			r[1], changed = fixed, true
		}
	}
	if !changed {
		return raw
	}
	top["methodResponses"], _ = plainJSON(responses)
	out, err := plainJSON(top)
	if err != nil {
		return raw
	}
	return out
}

func (s *Server) fixSubmissionList(ctx context.Context, args json.RawMessage) (json.RawMessage, bool) {
	var g map[string]json.RawMessage
	if json.Unmarshal(args, &g) != nil {
		return args, false
	}
	var list []map[string]json.RawMessage
	if json.Unmarshal(g["list"], &list) != nil || len(list) == 0 {
		return args, false
	}
	changed := false
	for _, item := range list {
		if item["deliveryStatus"] == nil {
			continue
		}
		raw, _ := json.Marshal(item)
		var sub jmapSubmission
		json.Unmarshal(raw, &sub)
		d := deliveryOf(&sub, nil)
		if waiting := d.delayed(); len(waiting) > 0 {
			d = deliveryOf(&sub, s.queueRetries(ctx, sub.SendAt, waiting))
		}
		item["osDelivery"], _ = plainJSON(d)
		changed = true
	}
	if !changed {
		return args, false
	}
	g["list"], _ = plainJSON(list)
	out, err := plainJSON(g)
	if err != nil {
		return args, false
	}
	return out, true
}

// --- watching submissions -----------------------------------------------------

// trackSubmissions remembers the submissions an EmailSubmission/set answer
// created, so deliveryWatch follows them to the end.
func (s *Server) trackSubmissions(u *User, account string, setArgs json.RawMessage) {
	var sr struct {
		Created map[string]struct {
			ID string `json:"id"`
		} `json:"created"`
	}
	json.Unmarshal(setArgs, &sr)
	for _, c := range sr.Created {
		if c.ID == "" {
			continue
		}
		t := now()
		s.w.Exec(`INSERT OR IGNORE INTO mail_deliveries(account, submission, user_id, created, next_check) VALUES (?, ?, ?, ?, ?)`,
			account, c.ID, u.ID, t, t+deliveryBackoff(0))
	}
}

// trackResponses finds EmailSubmission/set answers in a raw JMAP response.
func (s *Server) trackResponses(u *User, account string, raw []byte) {
	var top struct {
		MethodResponses [][]json.RawMessage `json:"methodResponses"`
	}
	if json.Unmarshal(raw, &top) != nil {
		return
	}
	for _, r := range top.MethodResponses {
		var name string
		if len(r) >= 2 && json.Unmarshal(r[0], &name) == nil && name == "EmailSubmission/set" {
			s.trackSubmissions(u, account, r[1])
		}
	}
}

// deliveryBackoff is how long to wait before the next look at a submission:
// most deliveries finish within seconds, a refused one may be retried for
// days.
func deliveryBackoff(checks int) int64 {
	steps := []int64{2, 3, 5, 10, 20, 30, 60, 120, 300}
	if checks < len(steps) {
		return steps[checks]
	}
	return 600
}

// deliveryGiveUp is when a submission stops being watched: past the engine's
// own retry period (3 days).
const deliveryGiveUp = 8 * 86400

// deliveryWait is how long after a failure the app waits for the engine's
// own bounce before filing its notice.
const deliveryWait = 5

func (s *Server) deliveryWatch(ctx context.Context) {
	t := time.NewTicker(time.Second)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			if s.cfg.MailURL != "" {
				s.checkDeliveries(ctx, now())
			}
		}
	}
}

type deliveryRow struct {
	account, submission, user string
	created, failedAt         int64
	checks                    int
	handled                   []string
}

// checkDeliveries looks at every submission that is due, one engine request
// per mailbox and sender.
func (s *Server) checkDeliveries(ctx context.Context, t int64) {
	rows, err := s.r.Query(`SELECT account, submission, user_id, created, checks, failed_at, handled FROM mail_deliveries WHERE next_check <= ? ORDER BY next_check LIMIT 200`, t)
	if err != nil {
		return
	}
	type key struct{ user, account string }
	due := map[key][]*deliveryRow{}
	var keys []key
	for rows.Next() {
		d := &deliveryRow{}
		var handled string
		rows.Scan(&d.account, &d.submission, &d.user, &d.created, &d.checks, &d.failedAt, &handled)
		if handled != "" {
			d.handled = strings.Split(handled, "\n")
		}
		k := key{d.user, d.account}
		if due[k] == nil {
			keys = append(keys, k)
		}
		due[k] = append(due[k], d)
	}
	rows.Close()
	for _, k := range keys {
		s.checkMailbox(ctx, t, k.user, k.account, due[k])
	}
}

func (s *Server) forgetDelivery(d *deliveryRow) {
	s.w.Exec(`DELETE FROM mail_deliveries WHERE account = ? AND submission = ?`, d.account, d.submission)
}

func (s *Server) checkMailbox(ctx context.Context, t int64, userID, account string, list []*deliveryRow) {
	u := s.userByID(userID)
	if u == nil || !u.MailReady {
		for _, d := range list {
			s.forgetDelivery(d)
		}
		return
	}
	ids := make([]string, len(list))
	for i, d := range list {
		ids[i] = d.submission
	}
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	res, err := s.jmapAs(ctx, u, jmapUsing, jmapCall{"EmailSubmission/get", map[string]any{"accountId": account, "ids": ids}})
	if err != nil {
		// The engine is down or the person lost the mailbox: look again later.
		for _, d := range list {
			s.w.Exec(`UPDATE mail_deliveries SET next_check = ? WHERE account = ? AND submission = ?`, t+60, d.account, d.submission)
		}
		return
	}
	var g struct {
		List     []jmapSubmission `json:"list"`
		NotFound []string         `json:"notFound"`
	}
	json.Unmarshal(res[0].Args, &g)
	byID := map[string]*jmapSubmission{}
	for i := range g.List {
		byID[g.List[i].ID] = &g.List[i]
	}
	for _, d := range list {
		sub := byID[d.submission]
		if sub == nil {
			s.forgetDelivery(d)
			continue
		}
		s.deliveryStep(ctx, t, u, d, sub)
	}
}

// deliveryStep acts on one submission's current state.
func (s *Server) deliveryStep(ctx context.Context, t int64, u *User, d *deliveryRow, sub *jmapSubmission) {
	dl := deliveryOf(sub, nil)
	var fresh []rcptDelivery // failed, and not acted on yet
	pending := false
	for _, r := range dl.Recipients {
		switch {
		case r.State == "failed" && !slices.Contains(d.handled, strings.ToLower(r.Email)):
			fresh = append(fresh, r)
		case r.State == "sending" || r.State == "delayed":
			pending = true
		}
	}
	next := t + deliveryBackoff(d.checks)
	if len(fresh) > 0 {
		if d.failedAt == 0 {
			// Say so on the message at once; the browser hears it as a change.
			s.jmapAs(ctx, u, jmapUsing, jmapCall{"Email/set", map[string]any{"accountId": d.account,
				"update": map[string]any{sub.EmailID: map[string]any{"keywords/" + undeliveredMark: true}}}})
			d.failedAt = t
			s.w.Exec(`UPDATE mail_deliveries SET failed_at = ?, next_check = ? WHERE account = ? AND submission = ?`, t, t+deliveryWait, d.account, d.submission)
			return
		}
		if t < d.failedAt+deliveryWait {
			s.w.Exec(`UPDATE mail_deliveries SET next_check = ? WHERE account = ? AND submission = ?`, d.failedAt+deliveryWait, d.account, d.submission)
			return
		}
		if err := s.noticeNonDelivery(ctx, u, d.account, sub, fresh); err != nil {
			log.Printf("mail: non-delivery notice for %s: %v", u.Email, err)
			if t-d.created <= deliveryGiveUp {
				s.w.Exec(`UPDATE mail_deliveries SET checks = checks + 1, next_check = ? WHERE account = ? AND submission = ?`,
					t+60, d.account, d.submission)
				return
			}
		}
		for _, r := range fresh {
			d.handled = append(d.handled, strings.ToLower(r.Email))
		}
		d.failedAt = 0
		next = t + deliveryBackoff(d.checks)
	}
	if !pending || t-d.created > deliveryGiveUp {
		s.forgetDelivery(d)
		return
	}
	s.w.Exec(`UPDATE mail_deliveries SET checks = checks + 1, next_check = ?, failed_at = ?, handled = ? WHERE account = ? AND submission = ?`,
		next, d.failedAt, strings.Join(d.handled, "\n"), d.account, d.submission)
}

// noticeNonDelivery files a non-delivery notice in the Inbox of the mailbox a
// message was sent from, for the recipients the engine's own bounce did not
// already report there.
func (s *Server) noticeNonDelivery(ctx context.Context, u *User, account string, sub *jmapSubmission, failed []rcptDelivery) error {
	res, err := s.jmapAs(ctx, u, jmapUsing,
		jmapCall{"Mailbox/query", map[string]any{"accountId": account, "filter": map[string]string{"role": "inbox"}}},
		jmapCall{"Email/get", map[string]any{"accountId": account, "ids": []string{sub.EmailID}, "properties": []string{"from", "subject", "messageId", "references", "sentAt"}}})
	if err != nil {
		return err
	}
	var q queryResult
	json.Unmarshal(res[0].Args, &q)
	var g struct {
		List []jmapEmail `json:"list"`
	}
	json.Unmarshal(res[1].Args, &g)
	if len(q.IDs) == 0 || len(g.List) == 0 {
		return errf("no inbox or no message %s", sub.EmailID)
	}
	inbox, orig := q.IDs[0], &g.List[0]
	// The engine's bounce, when it reached this mailbox, names the recipient.
	after := sub.SendAt
	if at, err := time.Parse(time.RFC3339, sub.SendAt); err == nil {
		after = at.Add(-time.Minute).UTC().Format(time.RFC3339)
	}
	var missing []rcptDelivery
	for _, r := range failed {
		res, err := s.jmapAs(ctx, u, jmapUsing, jmapCall{"Email/query", map[string]any{"accountId": account, "limit": 1, "filter": map[string]any{
			"operator": "AND", "conditions": []any{map[string]any{"inMailbox": inbox}, map[string]any{"from": "MAILER-DAEMON"},
				map[string]any{"text": r.Email}, map[string]any{"after": after}}}}})
		if err != nil {
			return err
		}
		var found queryResult
		json.Unmarshal(res[0].Args, &found)
		if len(found.IDs) == 0 {
			missing = append(missing, r)
		}
	}
	if len(missing) == 0 {
		return nil
	}
	raw := nonDeliveryNotice(orig, sub.SendAt, missing, time.Now())
	blob, err := s.mailUpload(ctx, u, account, raw)
	if err != nil {
		return err
	}
	res, err = s.jmapAs(ctx, u, jmapUsing, jmapCall{"Email/import", map[string]any{"accountId": account, "emails": map[string]any{"n": map[string]any{
		"blobId": blob, "mailboxIds": map[string]bool{inbox: true}, "keywords": map[string]bool{nonDeliveryMark: true},
		"receivedAt": time.Now().UTC().Format(time.RFC3339)}}}})
	if err != nil {
		return err
	}
	var imp struct {
		NotCreated map[string]json.RawMessage `json:"notCreated"`
	}
	json.Unmarshal(res[0].Args, &imp)
	if len(imp.NotCreated) > 0 {
		return errf("import refused: %s", res[0].Args)
	}
	return nil
}

// nonDeliveryNotice writes the notice as a message: to the sender, from the
// mail system of the sender's own domain, in the same conversation as the
// message that did not arrive.
func nonDeliveryNotice(orig *jmapEmail, sentAt string, failed []rcptDelivery, at time.Time) []byte {
	to := "postmaster"
	if len(orig.From) > 0 {
		to = orig.From[0].Email
	}
	domain := "localhost"
	if i := strings.LastIndexByte(to, '@'); i >= 0 {
		domain = to[i+1:]
	}
	subject := orig.Subject
	if subject == "" {
		subject = "(no subject)"
	}
	when := sentAt
	if t, err := time.Parse(time.RFC3339, sentAt); err == nil {
		when = t.UTC().Format("Mon, 2 Jan 2006 at 15:04 UTC")
	}
	var b strings.Builder
	if len(failed) == 1 {
		b.WriteString("Your message to " + failed[0].Email + " was not delivered.\n\n" + failed[0].Reason + "\n")
	} else {
		b.WriteString("Your message was not delivered to these recipients:\n")
		for _, r := range failed {
			b.WriteString("\n" + r.Email + "\n" + r.Reason + "\n")
		}
	}
	b.WriteString("\nSubject: " + subject + "\nSent: " + when + "\n\nWhat the receiving server said:\n")
	for _, r := range failed {
		b.WriteString(r.Email + ": " + r.SMTPReply + "\n")
	}
	b.WriteString("\nThe message is in Sent, where you can check the address and send it again.\n")

	h := []string{
		"From: " + mime.QEncoding.Encode("utf-8", "Mail delivery") + " <mailer-daemon@" + domain + ">",
		"To: <" + to + ">",
		"Subject: " + mime.QEncoding.Encode("utf-8", "Not delivered: "+subject),
		"Date: " + at.UTC().Format(time.RFC1123Z),
		"Message-ID: <" + newID(20) + ".nondelivery@" + domain + ">",
		"Auto-Submitted: auto-generated",
	}
	if len(orig.MessageID) > 0 {
		refs := append(append([]string{}, orig.References...), orig.MessageID[0])
		for i := range refs {
			refs[i] = "<" + refs[i] + ">"
		}
		h = append(h, "In-Reply-To: <"+orig.MessageID[0]+">", "References: "+strings.Join(refs, " "))
	}
	h = append(h, "MIME-Version: 1.0", "Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: 8bit")
	body := strings.ReplaceAll(b.String(), "\n", "\r\n")
	return []byte(strings.Join(h, "\r\n") + "\r\n\r\n" + body)
}

// --- the API ------------------------------------------------------------------

// submissionCalls ask for the submissions of messages matching filter (by
// emailIds or threadIds), after calls already in a request.
func submissionCalls(base int, filter map[string]any) []jmapCall {
	return []jmapCall{
		{"EmailSubmission/query", map[string]any{"filter": filter, "sort": []any{map[string]any{"property": "sentAt", "isAscending": true}}}},
		{"EmailSubmission/get", map[string]any{"#ids": map[string]any{"resultOf": itoa(base), "name": "EmailSubmission/query", "path": "/ids"}}},
	}
}

// deliveriesFrom reads an EmailSubmission/get answer into one delivery per
// message, the latest submission winning.
func (s *Server) deliveriesFrom(ctx context.Context, args json.RawMessage) map[string]delivery {
	var g struct {
		List []jmapSubmission `json:"list"`
	}
	json.Unmarshal(args, &g)
	out := map[string]delivery{}
	for i := range g.List {
		sub := &g.List[i]
		d := deliveryOf(sub, nil)
		if waiting := d.delayed(); len(waiting) > 0 {
			d = deliveryOf(sub, s.queueRetries(ctx, sub.SendAt, waiting))
		}
		if prev, seen := out[sub.EmailID]; !seen || prev.SentAt <= d.SentAt {
			out[sub.EmailID] = d
		}
	}
	return out
}

// deliveryFor is a message's delivery, or what is known without a record.
func deliveryFor(e *jmapEmail, known map[string]delivery) *delivery {
	if d, found := known[e.ID]; found {
		return &d
	}
	state := "none"
	if e.Keywords[undeliveredMark] {
		state = "failed"
	}
	return &delivery{ID: e.ID, State: state, SentAt: e.SentAt, Recipients: []rcptDelivery{}}
}

func (s *Server) handleDelivery(w http.ResponseWriter, r *http.Request, u *User) {
	acct, code, msg := s.mailAccount(r, u)
	if code != 0 {
		fail(w, code, msg)
		return
	}
	if !acct.maySend() {
		fail(w, 403, "As a viewer of this group you can read its mail, but not what happened to what it sent.")
		return
	}
	id := r.PathValue("id")
	calls := append([]jmapCall{{"Email/get", map[string]any{"ids": []string{id}, "properties": []string{"id", "keywords", "sentAt"}}}},
		submissionCalls(1, map[string]any{"emailIds": []string{id}})...)
	res := s.mailCall(w, r, u, calls...)
	if res == nil {
		return
	}
	var g struct {
		List []jmapEmail `json:"list"`
	}
	json.Unmarshal(res[0].Args, &g)
	if len(g.List) == 0 {
		fail(w, 404, "No such message.")
		return
	}
	ok(w, deliveryFor(&g.List[0], s.deliveriesFrom(r.Context(), res[2].Args)))
}
