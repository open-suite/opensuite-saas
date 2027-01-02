package main

import (
	"os"
	"strings"
	"testing"
)

// Android opens links in the app only when the server names the app's own
// package and a certificate.
func TestAssetLinks(t *testing.T) {
	_, ts := newTestServer(t, nil)
	var got []struct {
		Target struct {
			Package string   `json:"package_name"`
			Certs   []string `json:"sha256_cert_fingerprints"`
		}
	}
	if code := newClient(t, ts).do("GET", "/.well-known/assetlinks.json", nil, &got); code != 200 || len(got) != 1 || len(got[0].Target.Certs) != 1 {
		t.Fatalf("%d %+v", code, got)
	}
	gradle, err := os.ReadFile("../android/app/build.gradle.kts")
	if err != nil || !strings.Contains(string(gradle), `applicationId = "`+got[0].Target.Package+`"`) {
		t.Fatalf("the app is not %s", got[0].Target.Package)
	}
}
