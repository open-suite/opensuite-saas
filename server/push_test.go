package main

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

// decryptPush is the browser's side of RFC 8291, written from the RFC
// independently of encryptPush.
func decryptPush(t *testing.T, body []byte, ua *ecdh.PrivateKey, auth []byte) []byte {
	t.Helper()
	salt, rs, idlen := body[:16], binary.BigEndian.Uint32(body[16:20]), int(body[20])
	if rs != 4096 || idlen != 65 {
		t.Fatalf("header: rs %d idlen %d", rs, idlen)
	}
	asPub, err := ecdh.P256().NewPublicKey(body[21 : 21+idlen])
	if err != nil {
		t.Fatal(err)
	}
	shared, _ := ua.ECDH(asPub)
	prkKey, _ := hkdf.Extract(sha256.New, shared, auth)
	ikm, _ := hkdf.Expand(sha256.New, prkKey, "WebPush: info\x00"+string(ua.PublicKey().Bytes())+string(asPub.Bytes()), 32)
	prk, _ := hkdf.Extract(sha256.New, ikm, salt)
	cek, _ := hkdf.Expand(sha256.New, prk, "Content-Encoding: aes128gcm\x00", 16)
	nonce, _ := hkdf.Expand(sha256.New, prk, "Content-Encoding: nonce\x00", 12)
	block, _ := aes.NewCipher(cek)
	gcm, _ := cipher.NewGCM(block)
	plain, err := gcm.Open(nil, nonce, body[21+idlen:], nil)
	if err != nil {
		t.Fatalf("decrypt: %v", err)
	}
	if plain[len(plain)-1] != 2 {
		t.Fatal("missing last-record delimiter")
	}
	return plain[:len(plain)-1]
}

// RFC 8291 Appendix A: the same keys and salt give the same message.
func TestPushEncryptionVector(t *testing.T) {
	d := func(v string) []byte {
		b, err := base64.RawURLEncoding.DecodeString(v)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	as, err := ecdh.P256().NewPrivateKey(d("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"))
	if err != nil {
		t.Fatal(err)
	}
	out, err := encryptPushWith([]byte("When I grow up, I want to be a watermelon"),
		d("BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4"),
		d("BTBZMqHH6r4Tts7J_aSIgg"), as, d("DGv6ra1nlYgDCS1FRnbzlw"))
	if err != nil {
		t.Fatal(err)
	}
	want := "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN"
	if got := base64.RawURLEncoding.EncodeToString(out); got != want {
		t.Fatalf("encrypted message differs from RFC 8291:\n got %s\nwant %s", got, want)
	}
}

// fakePushService stands in for a browser's push service: it checks the
// VAPID signature, decrypts each message as the browser would, and answers
// with status.
type fakePushService struct {
	mu     sync.Mutex
	got    []pushMsg
	topics []string
	status int
	ts     *httptest.Server
	ua     *ecdh.PrivateKey
	auth   []byte
}

func newFakePush(t *testing.T, s *Server) *fakePushService {
	f := &fakePushService{status: 201}
	f.ua, _ = ecdh.P256().GenerateKey(rand.Reader)
	f.auth = make([]byte, 16)
	rand.Read(f.auth)
	_, pub := s.vapid()
	f.ts = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		authz := r.Header.Get("Authorization")
		tok, k, _ := strings.Cut(strings.TrimPrefix(authz, "vapid t="), ", k=")
		if k != pub || !vapidValid(tok, k) {
			t.Errorf("bad VAPID header %q", authz)
		}
		if r.Header.Get("Content-Encoding") != "aes128gcm" || r.Header.Get("TTL") == "" {
			t.Errorf("headers %v", r.Header)
		}
		body, _ := io.ReadAll(r.Body)
		var m pushMsg
		json.Unmarshal(decryptPush(t, body, f.ua, f.auth), &m)
		f.mu.Lock()
		f.got = append(f.got, m)
		f.topics = append(f.topics, r.Header.Get("Topic"))
		code := f.status
		f.mu.Unlock()
		w.WriteHeader(code)
	}))
	t.Cleanup(f.ts.Close)
	return f
}

func (f *fakePushService) messages() []pushMsg {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]pushMsg{}, f.got...)
}

func (f *fakePushService) subscription(path string) map[string]any {
	return map[string]any{"endpoint": f.ts.URL + path, "keys": map[string]string{
		"p256dh": b64(f.ua.PublicKey().Bytes()), "auth": base64.StdEncoding.EncodeToString(f.auth)}}
}

func vapidValid(tok, k string) bool {
	parts := strings.Split(tok, ".")
	if len(parts) != 3 {
		return false
	}
	raw, _ := base64.RawURLEncoding.DecodeString(k)
	x, y := elliptic.Unmarshal(elliptic.P256(), raw)
	if x == nil {
		return false
	}
	sig, _ := base64.RawURLEncoding.DecodeString(parts[2])
	h := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	return len(sig) == 64 && ecdsa.Verify(&ecdsa.PublicKey{Curve: elliptic.P256(), X: x, Y: y}, h[:], new(big.Int).SetBytes(sig[:32]), new(big.Int).SetBytes(sig[32:]))
}

func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(20 * time.Millisecond) {
		if cond() {
			return
		}
	}
	t.Fatalf("timed out waiting for %s", what)
}

func TestPushSubscribeAndChat(t *testing.T) {
	s, ts := newTestServer(t, nil)
	a := newClient(t, ts)
	a.signup("Acme", "ann")
	b := newClient(t, ts)
	b.signup("Bmax", "bob")
	f := newFakePush(t, s)

	// Endpoints outside the browsers' push services are refused.
	if code := a.do("POST", "/api/push/subscribe", map[string]any{"subscription": f.subscription("/x"), "chat": true}, nil); code != 400 {
		t.Fatalf("loopback endpoint accepted: %d", code)
	}
	s.cfg.PushTestService = f.ts.URL
	for ep, want := range map[string]bool{
		"https://fcm.googleapis.com/fcm/send/abc": true, "https://updates.push.services.mozilla.com/wpush/v2/x": true,
		"https://web.push.apple.com/Q": true, "https://wns2-par02p.notify.windows.com/w/?token=x": true,
		"https://evil.example/fcm.googleapis.com": false, "http://fcm.googleapis.com/x": false, "https://fcm.googleapis.com:8443/x": false,
		"https://push.apple.com.evil.example/x": false,
	} {
		if s.pushEndpointOK(ep) != want {
			t.Errorf("pushEndpointOK(%s) != %v", ep, want)
		}
	}
	if s.pushEndpointOK(f.ts.URL+"x/y") || !s.pushEndpointOK(f.ts.URL+"/y") {
		t.Error("the stand-in push service is matched by more than its address")
	}

	var get struct {
		Key     string
		Devices []struct{ Chat, Calls, Mail bool }
	}
	a.do("GET", "/api/push", nil, &get)
	if raw, _ := base64.RawURLEncoding.DecodeString(get.Key); len(raw) != 65 || len(get.Devices) != 0 {
		t.Fatalf("GET /api/push: %+v", get)
	}
	if code := a.do("POST", "/api/push/subscribe", map[string]any{"subscription": f.subscription("/ann"), "chat": true, "calls": true, "mail": false}, nil); code != 200 {
		t.Fatalf("subscribe: %d", code)
	}
	a.do("GET", "/api/push", nil, &get)
	if len(get.Devices) != 1 || !get.Devices[0].Chat || get.Devices[0].Mail {
		t.Fatalf("devices: %+v", get.Devices)
	}

	// Ann and Bob as colleagues, with the chat names of accounts made before
	// names came from ids.
	var ann User
	s.r.QueryRow(`SELECT id, org_id, mx_local FROM users WHERE email LIKE 'ann@%'`).Scan(&ann.ID, &ann.OrgID, &ann.MxLocal)
	s.w.Exec(`UPDATE users SET mx_local = 'ann' WHERE id = ?`, ann.ID)
	s.w.Exec(`UPDATE users SET mx_local = 'bob', org_id = ? WHERE email LIKE 'bob@%'`, ann.OrgID)
	gateway := func(key, sender, room, body string) (rejected []string) {
		var out struct{ Rejected []string }
		code := newClient(t, ts).do("POST", "/_matrix/push/v1/notify", map[string]any{"notification": map[string]any{
			"event_id": "$" + newID(8), "room_id": "!r1:office.test", "type": "m.room.message", "sender": sender,
			"sender_display_name": "Bob", "room_name": room, "content": map[string]string{"msgtype": "m.text", "body": body},
			"devices": []map[string]string{{"app_id": pushAppID, "pushkey": key}}}}, &out)
		if code != 200 {
			t.Fatalf("gateway: %d", code)
		}
		return out.Rejected
	}

	// A key without our MAC is rejected and nothing is sent.
	if r := gateway(ann.ID+".forged", "@bob:office.test", "", "hi"); len(r) != 1 {
		t.Fatalf("forged key not rejected: %v", r)
	}
	// Own messages are never told.
	gateway(s.pushKey(ann.ID), "@ann:office.test", "", "my own")
	gateway(s.pushKey(ann.ID), "@bob:office.test", "", "Lunch?")
	waitFor(t, "the chat push", func() bool { return len(f.messages()) == 1 })
	m := f.messages()[0]
	if m.Kind != "chat" || m.Title != "Bob" || m.Body != "Lunch?" || m.Tag != "chat:!r1:office.test" || m.URL != "/chat/%21r1:office.test" {
		t.Fatalf("chat push: %+v", m)
	}
	gateway(s.pushKey(ann.ID), "@bob:office.test", "Planning", "Agenda attached")
	waitFor(t, "the group push", func() bool { return len(f.messages()) == 2 })
	if m := f.messages()[1]; m.Title != "Planning" || m.Body != "Bob: Agenda attached" {
		t.Fatalf("group push: %+v", m)
	}
	// The push service must deliver every message, not replace one it still
	// holds with the next.
	if f.topics[0] != "" || f.topics[1] != "" {
		t.Fatalf("topics %v", f.topics)
	}

	// A call rings, and declining on one device stops it everywhere.
	gateway(s.pushKey(ann.ID), "@bob:office.test", "", "Join the meeting: https://office.test/meet/abc-defg-hij")
	waitFor(t, "the ring", func() bool { return len(f.messages()) == 3 })
	if tp := f.topics[2]; tp == "" || len(tp) > 32 {
		t.Fatalf("a call's topic %q", tp)
	}
	if m := f.messages()[2]; m.Kind != "call" || !m.Ring || m.Title != "Bob is calling" || m.URL != "/meet/abc-defg-hij" || m.Tag != "call:!r1:office.test" {
		t.Fatalf("ring: %+v", m)
	}
	if code := a.do("POST", "/api/push/calls/abc-defg-hij/decline", nil, nil); code != 200 {
		t.Fatalf("decline: %d", code)
	}
	waitFor(t, "the close", func() bool { return len(f.messages()) == 4 })
	if m := f.messages()[3]; !m.Close || m.Tag != "call:!r1:office.test" {
		t.Fatalf("close: %+v", m)
	}
	// Unanswered, it becomes a missed call.
	callRingFor = 200 * time.Millisecond
	defer func() { callRingFor = 45 * time.Second }()
	gateway(s.pushKey(ann.ID), "@bob:office.test", "", "Join the meeting: https://office.test/meet/abc-defg-hij")
	waitFor(t, "the missed call", func() bool { return len(f.messages()) == 6 })
	if m := f.messages()[5]; m.Title != "Missed call from Bob" || m.Ring {
		t.Fatalf("missed: %+v", m)
	}
	// Called twice in a row: the first call's end does not stop the second.
	gateway(s.pushKey(ann.ID), "@bob:office.test", "", "Join the meeting: https://office.test/meet/aaa-aaaa-aaa")
	waitFor(t, "the first of two rings", func() bool { return len(f.messages()) == 7 })
	gateway(s.pushKey(ann.ID), "@bob:office.test", "", "Join the meeting: https://office.test/meet/bbb-bbbb-bbb")
	waitFor(t, "one missed call", func() bool { return len(f.messages()) == 9 })
	if m := f.messages()[8]; m.Ring || m.URL != "/meet/bbb-bbbb-bbb" {
		t.Fatalf("missed the second call: %+v", m)
	}

	// The push service forgot the device: it is removed, and the gateway
	// then rejects the key so the chat engine drops the pusher.
	f.mu.Lock()
	f.status = 410
	f.mu.Unlock()
	gateway(s.pushKey(ann.ID), "@bob:office.test", "", "still there?")
	waitFor(t, "the device to go", func() bool {
		var n int
		s.r.QueryRow(`SELECT count(*) FROM push_subs`).Scan(&n)
		return n == 0
	})
	if r := gateway(s.pushKey(ann.ID), "@bob:office.test", "", "hello?"); len(r) != 1 {
		t.Fatalf("key of a person with no devices not rejected: %v", r)
	}

	// Another person's device cannot be changed, and everything off removes it.
	a.do("POST", "/api/push/subscribe", map[string]any{"subscription": f.subscription("/ann"), "chat": true}, nil)
	b.do("POST", "/api/push/unsubscribe", map[string]string{"endpoint": f.ts.URL + "/ann"}, nil)
	a.do("GET", "/api/push", nil, &get)
	if len(get.Devices) != 1 {
		t.Fatal("someone else removed a device")
	}
	a.do("POST", "/api/push/subscribe", map[string]any{"subscription": f.subscription("/ann")}, nil)
	a.do("GET", "/api/push", nil, &get)
	if len(get.Devices) != 0 {
		t.Fatal("a device with everything off was kept")
	}
}

func TestMailIsNews(t *testing.T) {
	at := time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC)
	base := func() mailHead {
		m := mailHead{ThreadID: "T1", MailboxIDs: map[string]bool{"inbox": true}, Keywords: map[string]bool{},
			Subject: "Invoice", Preview: "Please find", ReceivedAt: at.Add(-time.Minute).Format(time.RFC3339)}
		m.From = append(m.From, struct {
			Name  string `json:"name"`
			Email string `json:"email"`
		}{"Grace", "grace@x.test"})
		return m
	}
	if !mailIsNews(base(), "inbox", "ann@x.test", at) {
		t.Fatal("new inbox mail is news")
	}
	for name, change := range map[string]func(*mailHead){
		"junk":  func(m *mailHead) { m.MailboxIDs = map[string]bool{"junk": true} },
		"read":  func(m *mailHead) { m.Keywords["$seen"] = true },
		"draft": func(m *mailHead) { m.Keywords["$draft"] = true },
		"own":   func(m *mailHead) { m.From[0].Email = "ANN@x.test" },
		"old":   func(m *mailHead) { m.ReceivedAt = at.Add(-2 * time.Hour).Format(time.RFC3339) },
	} {
		m := base()
		change(&m)
		if mailIsNews(m, "inbox", "ann@x.test", at) {
			t.Errorf("%s mail told as news", name)
		}
	}
	if p := mailPush(base()); p.Title != "Grace" || p.Body != "Invoice" || p.Tag != "mail:T1" || p.URL != "/mail?open=T1" {
		t.Fatalf("mail push: %+v", p)
	}
}

func TestMeetEventsSigned(t *testing.T) {
	s, _ := newTestServer(t, nil)
	body := []byte(`{"event":"room_finished","room":{"name":"abc-defg-hij"}}`)
	h := sha256.Sum256(body)
	good := signHS256([]byte("secret"), map[string]any{"iss": "key", "exp": now() + 60, "sha256": base64.StdEncoding.EncodeToString(h[:])})
	if !s.liveKitSigned(good, body) {
		t.Fatal("a signed webhook was refused")
	}
	if s.liveKitSigned(good, []byte(`{"event":"room_finished","room":{"name":"other"}}`)) {
		t.Fatal("a changed body was accepted")
	}
	if s.liveKitSigned(signHS256([]byte("wrong"), map[string]any{"iss": "key", "sha256": base64.StdEncoding.EncodeToString(h[:])}), body) {
		t.Fatal("a webhook signed with another secret was accepted")
	}
}
