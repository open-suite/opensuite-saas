package main

import "net/http"

// The Android app (android/), as Android knows it: its package name, and the
// SHA-256 of the certificate its releases are signed with.
const (
	androidPackage = "online.opensuite.app"
	androidCert    = "83:90:FE:84:C4:26:0B:A7:AB:4D:A1:F4:A3:7E:80:15:63:E2:E6:FC:19:31:51:C5:C9:DF:37:5A:B7:34:AD:10"
)

// GET /.well-known/assetlinks.json says that the app may open this server's
// links, which Android asks of every address in the app's manifest.
func handleAssetLinks(w http.ResponseWriter, r *http.Request) {
	ok(w, []map[string]any{{
		"relation": []string{"delegate_permission/common.handle_all_urls"},
		"target": map[string]any{
			"namespace": "android_app", "package_name": androidPackage,
			"sha256_cert_fingerprints": []string{androidCert},
		},
	}})
}
