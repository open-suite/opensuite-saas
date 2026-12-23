package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// What an installation deployed with the old script has on disk: every
// setting written out, the ones it does not use as empty lines.
const settingsBefore = `OS_DOMAIN=office.example.test
OS_MAIL_DOMAIN=example.test
OS_MAIL_HOST=mail.example.test
OS_LISTEN=127.0.0.1:8600
OS_MAIL_RELAY=file:/etc/opensuite/mail-relay
OS_MAIL_RELAY_ACCOUNTS=
OS_SIGNUP=open
OS_SIGNUP_CODE=
OS_OPERATORS=ops@ops.example.test
OS_DEMO=org1,ada:ada-password,grace:grace-password
OS_DEMO_PUBLIC=ada
OS_ORG_DOMAIN_SUFFIX=example.test
OS_WEB_ALIASES=demo.example.test
`

func pairs(kv ...string) []setting {
	var out []setting
	for i := 0; i < len(kv); i += 2 {
		out = append(out, setting{kv[i], kv[i+1]})
	}
	return out
}

// The defaults install.sh passes on every run.
var settingsDefaults = pairs("OS_SIGNUP", "closed", "OS_MAIL_DOMAIN", "office.example.test", "OS_MAIL_HOST", "office.example.test")

func TestSettingsMergeKeepsWhatIsNotPassed(t *testing.T) {
	// A deploy that passes nothing but what it always passes changes nothing:
	// sign-up stays open here, the mail domain stays, the demo stays.
	got, changes, err := mergeSettings(settingsBefore, pairs("OS_DOMAIN", "office.example.test", "OS_LISTEN", "127.0.0.1:8600"), settingsDefaults, nil)
	if err != nil || len(changes) != 0 || got != settingsBefore {
		t.Fatalf("a deploy with no settings changed the file: %v %v\n%s", err, changes, got)
	}
	// An installation that has sign-up closed keeps it closed, and one that
	// has it open keeps it open, whatever the default is.
	closed := strings.Replace(settingsBefore, "OS_SIGNUP=open", "OS_SIGNUP=closed", 1)
	if got, changes, _ = mergeSettings(closed, nil, pairs("OS_SIGNUP", "open"), nil); len(changes) != 0 || got != closed {
		t.Errorf("a default replaced a value: %v", changes)
	}
}

func TestSettingsMergeChangesOnlyWhatIsPassed(t *testing.T) {
	got, changes, err := mergeSettings(settingsBefore, pairs("OS_SIGNUP", "closed", "OS_OPERATORS", "ops@ops.example.test", "OS_LIVEKIT_URL", "http://127.0.0.1:7880"), settingsDefaults, nil)
	if err != nil {
		t.Fatal(err)
	}
	want := strings.Replace(settingsBefore, "OS_SIGNUP=open", "OS_SIGNUP=closed", 1) + "OS_LIVEKIT_URL=http://127.0.0.1:7880\n"
	if got != want {
		t.Errorf("merged file:\n%s\nwant:\n%s", got, want)
	}
	if len(changes) != 2 || changes[0] != (settingChange{"OS_SIGNUP", "open", "closed"}) || changes[1] != (settingChange{"OS_LIVEKIT_URL", "", "http://127.0.0.1:7880"}) {
		t.Errorf("changes = %v", changes)
	}
}

func TestSettingsMergeClear(t *testing.T) {
	got, changes, err := mergeSettings(settingsBefore, nil, settingsDefaults, []string{"OS_DEMO", "OS_DEMO_PUBLIC", "OS_SIGNUP_CODE", "OS_SIGNUP"})
	if err != nil {
		t.Fatal(err)
	}
	for _, gone := range []string{"OS_DEMO=", "OS_DEMO_PUBLIC="} {
		if strings.Contains(got, gone) {
			t.Errorf("%s is still in the file", gone)
		}
	}
	// A cleared setting with a default goes back to it; one that had no value
	// is not a change.
	if !strings.Contains(got, "OS_SIGNUP=closed\n") || !strings.Contains(got, "OS_SIGNUP_CODE=\n") {
		t.Errorf("merged file:\n%s", got)
	}
	if len(changes) != 3 {
		t.Errorf("changes = %v", changes)
	}
	if _, _, err = mergeSettings(settingsBefore, pairs("OS_DEMO", "x,y:z"), nil, []string{"OS_DEMO"}); err == nil {
		t.Error("a setting both set and cleared was accepted")
	}
}

func TestSettingsMergeFreshInstall(t *testing.T) {
	got, changes, err := mergeSettings("", pairs("OS_DOMAIN", "office.example.test"), settingsDefaults, nil)
	if err != nil {
		t.Fatal(err)
	}
	want := "OS_DOMAIN=office.example.test\nOS_SIGNUP=closed\nOS_MAIL_DOMAIN=office.example.test\nOS_MAIL_HOST=office.example.test\n"
	if got != want || len(changes) != 4 {
		t.Errorf("fresh file:\n%s\nchanges %v", got, changes)
	}
	// A passed value wins over the default.
	got, _, _ = mergeSettings("", pairs("OS_SIGNUP", "code", "OS_MAIL_DOMAIN", "example.test"), settingsDefaults, nil)
	if !strings.Contains(got, "OS_SIGNUP=code\n") || !strings.Contains(got, "OS_MAIL_DOMAIN=example.test\n") || strings.Contains(got, "closed") {
		t.Errorf("fresh file with settings:\n%s", got)
	}
}

func TestSettingsMergeKeepsOtherLines(t *testing.T) {
	old := "# written by hand\nOS_SIGNUP=open\n\nexport SOMETHING=else\nOS_SIGNUP=code\nOS_DATA=/var/lib/opensuite\n"
	got, changes, err := mergeSettings(old, pairs("OS_SIGNUP", "closed"), nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	// The value in force was the last line's; one line is left for it.
	if want := "# written by hand\nOS_SIGNUP=closed\n\nexport SOMETHING=else\nOS_DATA=/var/lib/opensuite\n"; got != want {
		t.Errorf("merged file:\n%s", got)
	}
	if len(changes) != 1 || changes[0].Old != "code" {
		t.Errorf("changes = %v", changes)
	}
}

func TestSettingsRefused(t *testing.T) {
	for name, s := range map[string]setting{
		"unknown sign-up mode": {"OS_SIGNUP", "close"},
		"empty value":          {"OS_OPERATORS", ""},
		"space":                {"OS_OPERATORS", "a@x.test, b@x.test"},
		"shell expansion":      {"OS_SIGNUP_CODE", "pa$$word"},
		"quote":                {"OS_SIGNUP_CODE", "it's"},
		"line break":           {"OS_OPERATORS", "a@x.test\nOS_SIGNUP=open"},
		"home directory":       {"OS_MAIL_RELAY", "host:587:user:~secret"},
		"not a setting":        {"PATH", "/tmp"},
	} {
		if _, _, err := mergeSettings(settingsBefore, []setting{s}, nil, nil); err == nil {
			t.Errorf("%s: accepted %q", name, s.Value)
		}
	}
	if _, _, err := mergeSettings(settingsBefore, nil, nil, []string{"path"}); err == nil {
		t.Error("cleared something that is not a setting")
	}
	// A value the installation already runs with is passed again on every
	// deploy; it is not a change, so it is not refused now.
	old := "OS_DEMO=org1,ada:pa$$word\n"
	if got, changes, err := mergeSettings(old, pairs("OS_DEMO", "org1,ada:pa$$word"), nil, nil); err != nil || len(changes) != 0 || got != old {
		t.Errorf("a value already in the file: %v %v", err, changes)
	}
}

func TestSettingsReportHidesSecrets(t *testing.T) {
	for _, c := range []settingChange{
		{"OS_DEMO", "org1,ada:old-password", "org1,ada:new-password"},
		{"OS_SIGNUP_CODE", "", "invitation"},
		{"OS_MAIL_RELAY", "smtp.example.test:587:user:hunter2", "file:/etc/opensuite/mail-relay"},
	} {
		line := c.String()
		for _, secret := range []string{"password", "invitation", "hunter2"} {
			if strings.Contains(line, secret) {
				t.Errorf("the report shows a secret: %s", line)
			}
		}
	}
	if got := (settingChange{"OS_MAIL_RELAY", "a:1:b:c", "file:/etc/opensuite/mail-relay"}).String(); got != "OS_MAIL_RELAY: (not shown) -> file:/etc/opensuite/mail-relay" {
		t.Errorf("report line = %q", got)
	}
	if got := (settingChange{"OS_SIGNUP", "open", "closed"}).String(); got != "OS_SIGNUP: open -> closed" {
		t.Errorf("report line = %q", got)
	}
	if got := (settingChange{"OS_DEMO_PUBLIC", "ada", ""}).String(); got != "OS_DEMO_PUBLIC: ada -> (not set)" {
		t.Errorf("report line = %q", got)
	}
}

func TestSettingsCLI(t *testing.T) {
	path := filepath.Join(t.TempDir(), "opensuite.env")
	os.WriteFile(path, []byte(settingsBefore), 0o640)
	before, _ := os.Stat(path)
	var out, errw bytes.Buffer

	// Nothing passed: the file is not written at all.
	if code := settingsCLI([]string{"merge", path, "--default", "OS_SIGNUP=closed", "OS_DOMAIN=office.example.test"}, &out, &errw); code != 0 || out.String() != "settings: unchanged\n" {
		t.Fatalf("unchanged merge: %d %q %q", code, out.String(), errw.String())
	}
	if after, _ := os.Stat(path); !after.ModTime().Equal(before.ModTime()) {
		t.Error("an unchanged merge wrote the file")
	}

	out.Reset()
	if code := settingsCLI([]string{"merge", path, "--clear", "OS_DEMO_PUBLIC, OS_DEMO", "OS_SIGNUP=closed"}, &out, &errw); code != 0 {
		t.Fatalf("merge: %d %q", code, errw.String())
	}
	if want := "settings: OS_DEMO_PUBLIC: ada -> (not set)\nsettings: OS_DEMO: (not shown) -> (not set)\nsettings: OS_SIGNUP: open -> closed\n"; out.String() != want {
		t.Errorf("report:\n%s", out.String())
	}
	got, _ := os.ReadFile(path)
	if strings.Contains(string(got), "OS_DEMO") || !strings.Contains(string(got), "OS_SIGNUP=closed\n") || !strings.Contains(string(got), "OS_MAIL_DOMAIN=example.test\n") {
		t.Errorf("file after merge:\n%s", got)
	}
	if st, _ := os.Stat(path); st.Mode().Perm() != 0o640 {
		t.Errorf("mode %o", st.Mode().Perm())
	}

	// A refused value leaves the file alone and fails.
	errw.Reset()
	if code := settingsCLI([]string{"merge", path, "OS_SIGNUP=opne"}, &out, &errw); code != 1 || !strings.Contains(errw.String(), "open, code or closed") {
		t.Errorf("refused merge: %d %q", code, errw.String())
	}
	if again, _ := os.ReadFile(path); string(again) != string(got) {
		t.Error("a refused merge changed the file")
	}
	if code := settingsCLI([]string{"merge"}, &out, &errw); code != 2 {
		t.Errorf("usage: %d", code)
	}

	// A fresh install has no file yet.
	fresh := filepath.Join(t.TempDir(), "opensuite.env")
	if code := settingsCLI([]string{"merge", fresh, "--default", "OS_SIGNUP=closed", "OS_DOMAIN=office.example.test"}, &out, &errw); code != 0 {
		t.Fatalf("fresh merge: %d %q", code, errw.String())
	}
	if got, _ := os.ReadFile(fresh); string(got) != "OS_DOMAIN=office.example.test\nOS_SIGNUP=closed\n" {
		t.Errorf("fresh file:\n%s", got)
	}
}
