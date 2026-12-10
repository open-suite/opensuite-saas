package main

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/hkdf"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Web Push (RFC 8030) with VAPID (RFC 8292) and message encryption
// (RFC 8291, aes128gcm). Only the browser's push service sits between the
// server and the device, and it sees ciphertext: the payload is encrypted to
// the key the browser made for that subscription.

// The VAPID key pair is derived from the installation's master secret, like
// every other key the server holds (derive): it is the same after every
// restart and deploy, needs no file of its own, and a subscription made
// against it stays valid for as long as OS_SECRET does.
var vapidOnce struct {
	sync.Once
	key *ecdsa.PrivateKey
	pub string // base64url of the uncompressed point, the browser's applicationServerKey
}

func (s *Server) vapid() (*ecdsa.PrivateKey, string) {
	vapidOnce.Do(func() {
		seed := s.derive("vapid")
		for {
			if k, err := ecdsa.ParseRawPrivateKey(elliptic.P256(), seed); err == nil {
				vapidOnce.key = k
				break
			}
			// A scalar outside the curve's order (odds about 2^-32): step on.
			h := sha256.Sum256(seed)
			seed = h[:]
		}
		raw, _ := vapidOnce.key.PublicKey.Bytes()
		vapidOnce.pub = b64(raw)
	})
	return vapidOnce.key, vapidOnce.pub
}

// vapidAuth is the Authorization header for one push service.
func (s *Server) vapidAuth(endpoint string) (string, error) {
	u, err := url.Parse(endpoint)
	if err != nil {
		return "", err
	}
	key, pub := s.vapid()
	head := b64([]byte(`{"typ":"JWT","alg":"ES256"}`))
	body, _ := json.Marshal(map[string]any{
		"aud": u.Scheme + "://" + u.Host,
		"exp": time.Now().Add(12 * time.Hour).Unix(),
		"sub": "https://" + s.cfg.Domain,
	})
	msg := head + "." + b64(body)
	h := sha256.Sum256([]byte(msg))
	r, sg, err := ecdsa.Sign(rand.Reader, key, h[:])
	if err != nil {
		return "", err
	}
	sig := make([]byte, 64)
	r.FillBytes(sig[:32])
	sg.FillBytes(sig[32:])
	return "vapid t=" + msg + "." + b64(sig) + ", k=" + pub, nil
}

// decodeB64 reads the browser's keys, which come in base64url with or
// without padding.
func decodeB64(v string) ([]byte, error) {
	v = strings.TrimRight(strings.NewReplacer("+", "-", "/", "_").Replace(v), "=")
	return base64.RawURLEncoding.DecodeString(v)
}

// encryptPush encrypts a message for one subscription (RFC 8291 §3.4): one
// aes128gcm record, keyed from an ECDH agreement between a fresh key pair and
// the browser's key, mixed with the subscription's auth secret.
func encryptPush(plain, uaPublic, authSecret []byte) ([]byte, error) {
	as, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	salt := make([]byte, 16)
	rand.Read(salt)
	return encryptPushWith(plain, uaPublic, authSecret, as, salt)
}

func encryptPushWith(plain, uaPublic, authSecret []byte, as *ecdh.PrivateKey, salt []byte) ([]byte, error) {
	ua, err := ecdh.P256().NewPublicKey(uaPublic)
	if err != nil {
		return nil, errf("push: bad subscription key")
	}
	if len(authSecret) != 16 {
		return nil, errf("push: bad auth secret")
	}
	shared, err := as.ECDH(ua)
	if err != nil {
		return nil, err
	}
	asPublic := as.PublicKey().Bytes()
	// IKM = HKDF(auth secret, ECDH secret, "WebPush: info" || 0 || ua || as)
	info := "WebPush: info\x00" + string(uaPublic) + string(asPublic)
	ikm, err := hkdf.Key(sha256.New, shared, authSecret, info, 32)
	if err != nil {
		return nil, err
	}
	prk, err := hkdf.Extract(sha256.New, ikm, salt)
	if err != nil {
		return nil, err
	}
	cek, _ := hkdf.Expand(sha256.New, prk, "Content-Encoding: aes128gcm\x00", 16)
	nonce, _ := hkdf.Expand(sha256.New, prk, "Content-Encoding: nonce\x00", 12)
	block, err := aes.NewCipher(cek)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	// One record: the message, then the last-record delimiter, no padding.
	record := append(append([]byte{}, plain...), 2)
	var out bytes.Buffer
	out.Write(salt)
	binary.Write(&out, binary.BigEndian, uint32(4096))
	out.WriteByte(byte(len(asPublic)))
	out.Write(asPublic)
	out.Write(gcm.Seal(nil, nonce, record, nil))
	return out.Bytes(), nil
}

// pushHosts are the browsers' push services. A subscription's endpoint is
// chosen by the browser, but the server is the one that requests it, so
// anything else is refused: the server must never be pointed at an address
// of the caller's choosing.
var pushHosts = []string{
	"fcm.googleapis.com",         // Chrome, Edge on Android, other Chromium browsers
	".push.services.mozilla.com", // Firefox
	".push.apple.com",            // Safari, iOS home-screen apps
	".notify.windows.com",        // Edge on Windows
}

func (s *Server) pushEndpointOK(endpoint string) bool {
	if t := s.cfg.PushTestService; t != "" && strings.HasPrefix(endpoint, t+"/") {
		return true
	}
	u, err := url.Parse(endpoint)
	if err != nil || u.Scheme != "https" || u.User != nil || len(endpoint) > 1024 {
		return false
	}
	host := strings.ToLower(u.Hostname())
	if u.Port() != "" && u.Port() != "443" {
		return false
	}
	for _, h := range pushHosts {
		if host == h || (strings.HasPrefix(h, ".") && strings.HasSuffix(host, h)) {
			return true
		}
	}
	return false
}

// pushClient does not follow redirects: a push service answers directly.
var pushClient = &http.Client{
	Timeout:       15 * time.Second,
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

type pushOpts struct {
	TTL     int    // seconds the push service keeps it for an offline device
	Urgency string // very-low | low | normal | high
	Topic   string // a later message with the same topic replaces an undelivered one
}

// webPush sends one encrypted message and returns the push service's status.
func (s *Server) webPush(ctx context.Context, endpoint, p256dh, auth string, msg []byte, o pushOpts) (int, error) {
	if !s.pushEndpointOK(endpoint) {
		return 0, errf("push: endpoint refused")
	}
	ua, err := decodeB64(p256dh)
	if err != nil {
		return 0, errf("push: bad subscription key")
	}
	secret, err := decodeB64(auth)
	if err != nil {
		return 0, errf("push: bad auth secret")
	}
	body, err := encryptPush(msg, ua, secret)
	if err != nil {
		return 0, err
	}
	authz, err := s.vapidAuth(endpoint)
	if err != nil {
		return 0, err
	}
	req, err := http.NewRequestWithContext(ctx, "POST", endpoint, bytes.NewReader(body))
	if err != nil {
		return 0, err
	}
	req.Header.Set("Authorization", authz)
	req.Header.Set("Content-Encoding", "aes128gcm")
	req.Header.Set("Content-Type", "application/octet-stream")
	req.Header.Set("TTL", strconv.Itoa(o.TTL))
	if o.Urgency != "" {
		req.Header.Set("Urgency", o.Urgency)
	}
	if o.Topic != "" {
		// At most 32 characters of the URL-safe alphabet.
		h := sha256.Sum256([]byte(o.Topic))
		req.Header.Set("Topic", b64(h[:])[:32])
	}
	res, err := pushClient.Do(req)
	if err != nil {
		return 0, err
	}
	defer res.Body.Close()
	io.Copy(io.Discard, io.LimitReader(res.Body, 64<<10))
	return res.StatusCode, nil
}

// pushKey is the key the chat engine names when it asks this server to
// notify someone: their id and a MAC over it, so the gateway endpoint, which
// anyone can reach, cannot be used to send someone notifications.
func (s *Server) pushKey(userID string) string {
	m := hmac.New(sha256.New, s.derive("push-gateway"))
	m.Write([]byte(userID))
	return userID + "." + b64(m.Sum(nil))
}

// pushKeyUser returns the user a key belongs to, or "".
func (s *Server) pushKeyUser(key string) string {
	id, _, found := strings.Cut(key, ".")
	if !found || !hmac.Equal([]byte(s.pushKey(id)), []byte(key)) {
		return ""
	}
	return id
}
