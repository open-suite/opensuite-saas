package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

// Replies in the engine's own format and in plain SMTP read the same.
func TestSMTPReplies(t *testing.T) {
	for _, c := range []struct {
		reply, text string
		code        int
	}{
		{"Code: 550, Enhanced code: 5.7.1, Message: From header is not permitted", "550 5.7.1 From header is not permitted", 550},
		{"Code: 451, Message: Try later", "451 Try later", 451},
		{"550 5.1.1 <x@example.com>: Recipient address rejected: User unknown", "550 5.1.1 <x@example.com>: Recipient address rejected: User unknown", 550},
		{"554-5.7.1 Message rejected", "554 5.7.1 Message rejected", 554},
		{"Connection refused", "Connection refused", 0},
	} {
		code, _, _ := smtpParts(c.reply)
		if code != c.code || smtpText(c.reply) != c.text {
			t.Errorf("%q: %d %q", c.reply, code, smtpText(c.reply))
		}
	}
	for _, c := range []struct{ state, reply, want string }{
		{"failed", "Code: 550, Enhanced code: 5.7.1, Message: From header is not permitted by this relay", "refused to send it from your address"},
		{"failed", "550 5.1.1 User unknown", "does not exist"},
		{"failed", "Code: 552, Enhanced code: 5.2.2, Message: Mailbox full", "mailbox is full"},
		{"failed", "Code: 552, Enhanced code: 5.3.4, Message: Message size exceeds fixed limit", "too large"},
		{"failed", "Code: 554, Enhanced code: 5.7.1, Message: Service unavailable; client host blocked using Spamhaus", "spam"},
		{"failed", "Code: 554, Message: Transaction failed", "refused the message"},
		{"failed", "Code: 451, Enhanced code: 4.3.0, Message: Try again", "kept refusing"},
		{"delayed", "Code: 451, Enhanced code: 4.7.1, Message: Greylisted, try again later", "sent again later"},
		{"delayed", "Code: 452, Enhanced code: 4.2.2, Message: Over quota", "mailbox is full"},
		{"delayed", "Code: 421, Message: Too busy", "not accepting it at the moment"},
	} {
		if got := deliveryReason(c.state, c.reply); !strings.Contains(got, c.want) {
			t.Errorf("%s %q: %q, want %q", c.state, c.reply, got, c.want)
		}
	}
}

// A submission as the engine reports it (captured from Stalwart 1.1.1).
const engineSubmission = `{"id":"b","emailId":"M1","identityId":"b","threadId":"T1",
 "envelope":{"mailFrom":{"email":"alice@office.test"},"rcptTo":[{"email":"reject@example.com"},{"email":"ok@example.com"},{"email":"later@example.com"},{"email":"new@example.com"},{"email":"bob@office.test"}]},
 "sendAt":"2026-12-04T21:46:08Z","undoStatus":"pending","deliveryStatus":{
  "reject@example.com":{"delivered":"no","smtpReply":"Code: 550, Enhanced code: 5.7.1, Message: From header is not permitted by this relay","displayed":"unknown"},
  "ok@example.com":{"delivered":"yes","smtpReply":"Code: 250, Enhanced code: 2.1.5, Message: Ok","displayed":"unknown"},
  "later@example.com":{"delivered":"queued","smtpReply":"Code: 451, Enhanced code: 4.3.0, Message: Mailbox temporarily unavailable, try again later","displayed":"unknown"},
  "new@example.com":{"delivered":"queued","smtpReply":"250 2.1.5 Queued","displayed":"unknown"},
  "bob@office.test":{"delivered":"yes","smtpReply":"Code: 250, Enhanced code: 2.1.5, Message: OK","displayed":"unknown"}},
 "dsnBlobIds":[],"mdnBlobIds":[]}`

func TestDeliveryOf(t *testing.T) {
	var sub jmapSubmission
	if err := json.Unmarshal([]byte(engineSubmission), &sub); err != nil {
		t.Fatal(err)
	}
	d := deliveryOf(&sub, map[string]queueRetry{"later@example.com": {2, "2026-12-04T21:53:08Z", "2026-12-07T21:46:08Z"}})
	if d.ID != "M1" || d.State != "failed" || len(d.Recipients) != 5 {
		t.Fatalf("%+v", d)
	}
	want := []string{"failed", "delivered", "delayed", "sending", "delivered"}
	for i, r := range d.Recipients {
		if r.State != want[i] {
			t.Errorf("%s: %s, want %s", r.Email, r.State, want[i])
		}
	}
	if r := d.Recipients[0]; r.Email != "reject@example.com" || r.SMTPReply != "550 5.7.1 From header is not permitted by this relay" || r.Reason == "" {
		t.Errorf("failed recipient: %+v", r)
	}
	if r := d.Recipients[2]; r.Attempts != 2 || r.NextAttempt != "2026-12-04T21:53:08Z" || r.GivesUpAt == "" || !strings.Contains(r.Reason, "tried again") {
		t.Errorf("delayed recipient: %+v", r)
	}
	if r := d.Recipients[3]; r.SMTPReply != "" || r.Reason != "" {
		t.Errorf("a recipient not tried yet has no reply to show: %+v", r)
	}
	if got := d.delayed(); len(got) != 1 || got[0] != "later@example.com" {
		t.Errorf("delayed: %v", got)
	}
	// Without the failure the message as a whole is waiting on a retry.
	delete(sub.DeliveryStatus, "reject@example.com")
	sub.Envelope = nil
	if d := deliveryOf(&sub, nil); d.State != "delayed" || d.Recipients[0].Email != "bob@office.test" {
		t.Errorf("without the failure: %+v", d)
	}
}

// deliveryEngine stands in for the mail engine: one message sent to two
// recipients, one of whom refuses it.
type deliveryEngine struct {
	mu          sync.Mutex
	calls       []string
	args        map[string][]map[string]json.RawMessage
	bounceFound bool   // the engine's own bounce is already in the Inbox
	uploaded    string // the last message uploaded
	status      string // deliveryStatus of the submission
}

func (f *deliveryEngine) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	if strings.HasPrefix(r.URL.Path, "/jmap/upload/") {
		b, _ := io.ReadAll(r.Body)
		f.uploaded = string(b)
		json.NewEncoder(w).Encode(map[string]string{"blobId": "notice"})
		return
	}
	var in struct{ MethodCalls [][]json.RawMessage }
	json.NewDecoder(r.Body).Decode(&in)
	var out [][]any
	for _, c := range in.MethodCalls {
		var name string
		var args map[string]json.RawMessage
		json.Unmarshal(c[0], &name)
		json.Unmarshal(c[1], &args)
		f.calls = append(f.calls, name)
		if f.args == nil {
			f.args = map[string][]map[string]json.RawMessage{}
		}
		f.args[name] = append(f.args[name], args)
		var res any = map[string]any{}
		switch name {
		case "Email/set":
			if args["create"] != nil {
				res = map[string]any{"created": map[string]any{"m": map[string]string{"id": "M1", "threadId": "T1"}}}
			} else {
				res = map[string]any{"updated": map[string]any{"M1": nil}}
			}
		case "EmailSubmission/set":
			res = map[string]any{"created": map[string]any{"s": map[string]string{"id": "S1"}}}
		case "EmailSubmission/query":
			res = map[string]any{"ids": []string{"S1"}}
		case "EmailSubmission/get":
			res = json.RawMessage(`{"list":[{"id":"S1","emailId":"M1","threadId":"T1","sendAt":"2026-12-04T21:46:08Z",
				"envelope":{"rcptTo":[{"email":"reject@example.com"},{"email":"later@example.com"}]},"deliveryStatus":` + f.status + `}]}`)
		case "x:QueuedMessage/query":
			res = map[string]any{"ids": []string{"q1"}}
		case "x:QueuedMessage/get":
			res = json.RawMessage(`{"list":[{"createdAt":"2026-12-04T21:46:09Z","recipients":{"later@example.com":{"retryCount":3,"retryDue":"2026-12-04T22:10:00Z","expires":{"expiresAt":"2026-12-07T21:46:08Z"}}}}]}`)
		case "Mailbox/query":
			res = map[string]any{"ids": []string{"in"}}
		case "Email/get":
			res = map[string]any{"list": []map[string]any{{"id": "M1", "threadId": "T1", "subject": "Budget", "from": []map[string]string{{"email": "alice@office.test"}},
				"messageId": []string{"budget-1@office.test"}, "keywords": map[string]bool{undeliveredMark: true}}}}
		case "Email/query":
			ids := []string{}
			if f.bounceFound {
				ids = []string{"bounce"}
			}
			res = map[string]any{"ids": ids}
		case "Email/import":
			res = map[string]any{"created": map[string]any{"n": map[string]string{"id": "N1"}}}
		}
		out = append(out, []any{name, res, c[2]})
	}
	json.NewEncoder(w).Encode(map[string]any{"methodResponses": out})
}

func (f *deliveryEngine) take() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := f.calls
	f.calls = nil
	return out
}

const (
	statusPending = `{"reject@example.com":{"delivered":"queued","smtpReply":"250 2.1.5 Queued"},"later@example.com":{"delivered":"queued","smtpReply":"250 2.1.5 Queued"}}`
	statusFailed  = `{"reject@example.com":{"delivered":"no","smtpReply":"Code: 550, Enhanced code: 5.7.1, Message: From header is not permitted"},"later@example.com":{"delivered":"queued","smtpReply":"Code: 451, Enhanced code: 4.3.0, Message: Try again later"}}`
	statusDone    = `{"reject@example.com":{"delivered":"no","smtpReply":"Code: 550, Enhanced code: 5.7.1, Message: From header is not permitted"},"later@example.com":{"delivered":"yes","smtpReply":"Code: 250, Message: Ok"}}`
)

func newDeliveryOrg(t *testing.T) (*Server, *httptest.Server, *client, *deliveryEngine) {
	engine := &deliveryEngine{status: statusPending}
	fake := httptest.NewServer(engine)
	t.Cleanup(fake.Close)
	s, ts := newTestServer(t, func(c *Config) { c.MailURL, c.MailAdmin = fake.URL, "admin:secret" })
	a := newClient(t, ts)
	a.signup("Alpha", "alice")
	s.w.Exec(`UPDATE users SET mail_ready = 1, mail_id = 'acc'`)
	s.w.Exec(`UPDATE orgs SET plan = 'team'`)
	return s, ts, a, engine
}

func sendFromApp(t *testing.T, a *client) {
	t.Helper()
	code := a.do("POST", "/api/mail/jmap", map[string]any{"methodCalls": [][]any{
		{"Email/set", map[string]any{"create": map[string]any{"m": map[string]any{"from": []map[string]string{{"email": "alice@office.test"}},
			"to": []map[string]string{{"email": "reject@example.com"}, {"email": "later@example.com"}}, "subject": "Budget"}}}, "0"},
		{"EmailSubmission/set", map[string]any{"create": map[string]any{"s": map[string]any{"identityId": "idn", "emailId": "#m"}}}, "1"},
	}}, nil)
	if code != 200 {
		t.Fatalf("send: %d", code)
	}
}

// A message one recipient refuses: the sender's copy is marked at once, a
// notice lands in the Inbox once the engine's own bounce has had time to,
// and the submission is watched until the other recipient has an answer.
func TestDeliveryWatch(t *testing.T) {
	s, _, a, engine := newDeliveryOrg(t)
	ctx := context.Background()
	sendFromApp(t, a)
	var created, next int64
	if s.r.QueryRow(`SELECT created, next_check FROM mail_deliveries WHERE account = 'acc' AND submission = 'S1'`).Scan(&created, &next) != nil {
		t.Fatal("the submission is not watched")
	}
	engine.take()

	s.checkDeliveries(ctx, created) // not due yet
	if calls := engine.take(); len(calls) != 0 {
		t.Fatalf("looked before it was due: %v", calls)
	}
	s.checkDeliveries(ctx, next) // both still queued
	if calls := engine.take(); strings.Join(calls, ",") != "EmailSubmission/get" {
		t.Fatalf("pending: %v", calls)
	}

	engine.status = statusFailed
	t1 := next + 100
	s.checkDeliveries(ctx, t1)
	if calls := engine.take(); strings.Join(calls, ",") != "EmailSubmission/get,Email/set" {
		t.Fatalf("on failure: %v", calls)
	}
	set := engine.args["Email/set"][len(engine.args["Email/set"])-1]
	if !strings.Contains(string(set["update"]), `"keywords/`+undeliveredMark+`":true`) || string(set["accountId"]) != `"acc"` {
		t.Errorf("the sent message is not marked: %s", set["update"])
	}
	s.checkDeliveries(ctx, t1+1) // waiting for the engine's bounce
	if calls := engine.take(); len(calls) != 0 {
		t.Fatalf("did not wait for the engine's bounce: %v", calls)
	}
	s.checkDeliveries(ctx, t1+deliveryWait)
	calls := strings.Join(engine.take(), ",")
	if !strings.Contains(calls, "Email/query") || !strings.HasSuffix(calls, "Email/import") {
		t.Fatalf("notice: %v", calls)
	}
	imp := string(engine.args["Email/import"][0]["emails"])
	if !strings.Contains(imp, `"in":true`) || !strings.Contains(imp, nonDeliveryMark) {
		t.Errorf("notice filed as %s", imp)
	}
	for _, want := range []string{"Subject: Not delivered: Budget", "To: <alice@office.test>", "In-Reply-To: <budget-1@office.test>",
		"Your message to reject@example.com was not delivered.", "refused to send it from your address", "550 5.7.1 From header is not permitted"} {
		if !strings.Contains(engine.uploaded, want) {
			t.Errorf("notice lacks %q:\n%s", want, engine.uploaded)
		}
	}
	if strings.Contains(engine.uploaded, "later@example.com") {
		t.Error("the notice names a recipient that has not failed")
	}

	// Still watched for the delayed recipient; the failure is not reported twice.
	var handled string
	s.r.QueryRow(`SELECT handled, next_check FROM mail_deliveries WHERE submission = 'S1'`).Scan(&handled, &next)
	if handled != "reject@example.com" {
		t.Fatalf("handled %q", handled)
	}
	s.checkDeliveries(ctx, next)
	if calls := engine.take(); strings.Join(calls, ",") != "EmailSubmission/get" {
		t.Fatalf("a second look: %v", calls)
	}
	engine.status = statusDone
	s.r.QueryRow(`SELECT next_check FROM mail_deliveries WHERE submission = 'S1'`).Scan(&next)
	s.checkDeliveries(ctx, next)
	var left int
	s.r.QueryRow(`SELECT count(*) FROM mail_deliveries`).Scan(&left)
	if left != 0 {
		t.Error("a finished submission is still watched")
	}
}

// When the engine's own bounce reached the Inbox, no second notice is filed.
func TestDeliveryEngineBounce(t *testing.T) {
	s, _, a, engine := newDeliveryOrg(t)
	engine.bounceFound = true
	engine.status = statusDone
	sendFromApp(t, a)
	var next int64
	s.r.QueryRow(`SELECT next_check FROM mail_deliveries`).Scan(&next)
	s.checkDeliveries(context.Background(), next)
	s.checkDeliveries(context.Background(), next+deliveryWait)
	for _, c := range engine.take() {
		if c == "Email/import" {
			t.Fatal("a second notice beside the engine's bounce")
		}
	}
	var left int
	s.r.QueryRow(`SELECT count(*) FROM mail_deliveries`).Scan(&left)
	if left != 0 {
		t.Error("still watched")
	}
}

// The app reads delivery from EmailSubmission/get answers, the API from
// get_message_delivery and on messages.
func TestDeliveryReported(t *testing.T) {
	_, ts, a, engine := newDeliveryOrg(t)
	engine.status = statusFailed
	var res struct{ MethodResponses [][]json.RawMessage }
	a.do("POST", "/api/mail/jmap", map[string]any{"methodCalls": [][]any{{"EmailSubmission/get", map[string]any{"ids": []string{"S1"}}, "0"}}}, &res)
	var g struct {
		List []struct {
			OsDelivery delivery `json:"osDelivery"`
		}
	}
	json.Unmarshal(res.MethodResponses[0][1], &g)
	if len(g.List) != 1 || g.List[0].OsDelivery.State != "failed" || g.List[0].OsDelivery.Recipients[1].Attempts != 3 {
		t.Fatalf("app: %s", res.MethodResponses[0][1])
	}

	tok := a.token("agent", true)
	var d delivery
	if code := bearer(t, ts, tok, "GET", "/api/v1/mail/messages/M1/delivery", nil, &d); code != 200 || d.State != "failed" || d.ID != "M1" {
		t.Fatalf("API: %d %+v", code, d)
	}
	if r := d.Recipients[1]; r.State != "delayed" || r.NextAttempt != "2026-12-04T22:10:00Z" || r.GivesUpAt != "2026-12-07T21:46:08Z" {
		t.Errorf("retry schedule: %+v", r)
	}
	var m message
	if code := bearer(t, ts, tok, "GET", "/api/v1/mail/messages/M1", nil, &m); code != 200 || m.Delivery == nil || m.Delivery.State != "failed" || !m.Undelivered {
		t.Errorf("message: %d %+v", code, m.Delivery)
	}
}
