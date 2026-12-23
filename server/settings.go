package main

// An installation's settings live in one file on the server
// (/etc/opensuite/opensuite.env), which systemd and the shell both read. A
// deploy merges into that file instead of writing it again from whatever the
// deploying shell happened to hold:
//
//   opensuite settings merge <file> [--default KEY=VALUE]... [--clear KEY[,KEY]]... [KEY=VALUE]...
//
// A value changes only when it is passed. A setting that is not named keeps
// the value the file has, so forgetting a variable changes nothing. Taking a
// value away is said in so many words (--clear), and a cleared setting goes
// back to its default if it has one. A default fills in a setting that has no
// value yet (a fresh install) and never replaces one. Every other line of the
// file is kept as it is, and a merge that changes nothing does not write.
//
// What changed is printed, one line per setting; secrets only as "changed".

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
)

type setting struct{ Key, Value string }

// settingChange is one line of the merge's report. Old or New is "" when the
// setting had, or now has, no value.
type settingChange struct{ Key, Old, New string }

var settingKey = regexp.MustCompile(`^OS_[A-Z0-9_]+$`)

// signupModes are the values of OS_SIGNUP. The server does not start on any
// other, so a mistyped mode can never be read as "open".
var signupModes = []string{"open", "code", "closed"}

// secretSettings hold passwords or keys: the report says that they changed,
// never what to or from. A "file:/path" value only names a file and is shown.
var secretSettings = []string{"OS_DEMO", "OS_MAIL_RELAY", "OS_MAIL_RELAY_ACCOUNTS", "OS_SIGNUP_CODE"}

// checkSetting refuses what the file cannot hold safely. systemd reads a line
// up to its end and the shell reads it as an assignment, so a value both read
// alike has no spaces, quotes or characters the shell acts on. Anything else
// belongs in a file named by "file:/path", where the setting allows it.
func checkSetting(k, v string) error {
	if !settingKey.MatchString(k) {
		return errf("%q is not a setting (settings are named OS_...)", k)
	}
	if v == "" {
		return errf("%s has no value; to take a setting away, clear it (--clear %s)", k, k)
	}
	for _, r := range v {
		if r <= ' ' || r == 0x7f || strings.ContainsRune("'\"\\$`;&|<>()", r) {
			return errf("%s: the value has a space, a quote or one of \\ $ ` ; & | < > ( ), which systemd and the shell read differently", k)
		}
	}
	if strings.HasPrefix(v, "~") || strings.Contains(v, ":~") {
		return errf("%s: the value has a ~ where the shell would put a home directory", k)
	}
	if k == "OS_SIGNUP" && !slices.Contains(signupModes, v) {
		return errf("OS_SIGNUP must be open, code or closed, not %q", v)
	}
	return nil
}

// settingLine reads one line of the file as KEY=VALUE.
func settingLine(line string) (k, v string, ok bool) {
	k, v, ok = strings.Cut(line, "=")
	return k, v, ok && settingKey.MatchString(k)
}

// mergeSettings applies a deploy's settings to the file's text and returns
// the new text with what changed, in the order given: cleared, set, defaults.
func mergeSettings(old string, set, defaults []setting, clear []string) (string, []settingChange, error) {
	var lines []string
	if old != "" {
		lines = strings.Split(strings.TrimSuffix(old, "\n"), "\n")
	}
	cur := map[string]string{} // the last line wins, as it does for systemd and the shell
	for _, l := range lines {
		if k, v, ok := settingLine(l); ok {
			cur[k] = v
		}
	}
	want := map[string]string{} // what each named setting should be; "" is no value
	var order []string
	name := func(k, v string) {
		if _, seen := want[k]; !seen {
			order = append(order, k)
		}
		want[k] = v
	}
	for _, k := range clear {
		if !settingKey.MatchString(k) {
			return "", nil, errf("%q is not a setting (settings are named OS_...)", k)
		}
		name(k, "")
	}
	for _, s := range set {
		// A value the file already holds is not a change and is not judged
		// again: an installation keeps what it runs with.
		if err := checkSetting(s.Key, s.Value); err != nil && (s.Value == "" || s.Value != cur[s.Key]) {
			return "", nil, err
		}
		if slices.Contains(clear, s.Key) {
			return "", nil, errf("%s is both set and cleared", s.Key)
		}
		name(s.Key, s.Value)
	}
	for _, s := range defaults {
		if err := checkSetting(s.Key, s.Value); err != nil {
			return "", nil, err
		}
		v, named := want[s.Key]
		if (named && v == "") || (!named && cur[s.Key] == "") {
			name(s.Key, s.Value)
		}
	}
	var changes []settingChange
	for _, k := range order {
		if want[k] != cur[k] {
			changes = append(changes, settingChange{k, cur[k], want[k]})
		}
	}
	if len(changes) == 0 {
		return old, nil, nil
	}
	changed := map[string]bool{}
	for _, c := range changes {
		changed[c.Key] = true
	}
	var out []string
	written := map[string]bool{}
	for _, l := range lines {
		k, _, ok := settingLine(l)
		if !ok || !changed[k] {
			out = append(out, l)
			continue
		}
		// The first line of a changed setting takes the new value; a second
		// line for it would win over the first, so it goes.
		if !written[k] && want[k] != "" {
			out = append(out, k+"="+want[k])
		}
		written[k] = true
	}
	for _, c := range changes {
		if !written[c.Key] && c.New != "" {
			out = append(out, c.Key+"="+c.New)
		}
	}
	return strings.Join(out, "\n") + "\n", changes, nil
}

// String is the report's line for one change.
func (c settingChange) String() string {
	show := func(v string) string {
		if v == "" {
			return "(not set)"
		}
		if slices.Contains(secretSettings, c.Key) && !strings.HasPrefix(v, "file:") {
			return "(not shown)"
		}
		return v
	}
	return c.Key + ": " + show(c.Old) + " -> " + show(c.New)
}

// settingsCLI is "opensuite settings ...". It needs no configuration of its
// own, so the installer can run the build it is about to install.
func settingsCLI(args []string, out, errw io.Writer) int {
	usage := func() int {
		fmt.Fprintln(errw, "usage: opensuite settings merge <file> [--default KEY=VALUE]... [--clear KEY[,KEY]]... [KEY=VALUE]...")
		return 2
	}
	if len(args) < 2 || args[0] != "merge" {
		return usage()
	}
	path := args[1]
	var set, defaults []setting
	var clear []string
	pair := func(a string) (setting, bool) {
		k, v, ok := strings.Cut(a, "=")
		return setting{k, v}, ok
	}
	for i := 2; i < len(args); i++ {
		switch a := args[i]; {
		case a == "--default" && i+1 < len(args):
			i++
			s, ok := pair(args[i])
			if !ok {
				return usage()
			}
			defaults = append(defaults, s)
		case a == "--clear" && i+1 < len(args):
			i++
			for _, k := range strings.Split(args[i], ",") {
				if k = strings.TrimSpace(k); k != "" {
					clear = append(clear, k)
				}
			}
		default:
			s, ok := pair(a)
			if !ok || strings.HasPrefix(a, "-") {
				return usage()
			}
			set = append(set, s)
		}
	}
	old, err := os.ReadFile(path)
	if err != nil && !os.IsNotExist(err) {
		fmt.Fprintln(errw, "settings:", err)
		return 1
	}
	merged, changes, err := mergeSettings(string(old), set, defaults, clear)
	if err != nil {
		fmt.Fprintln(errw, "settings:", err)
		return 1
	}
	if len(changes) == 0 {
		fmt.Fprintln(out, "settings: unchanged")
		return 0
	}
	if err := writeSettings(path, merged); err != nil {
		fmt.Fprintln(errw, "settings:", err)
		return 1
	}
	for _, c := range changes {
		fmt.Fprintln(out, "settings:", c)
	}
	return 0
}

// writeSettings replaces the file in one step, so a reader never sees half
// of it. The file keeps its mode; a new one is for root and the app's group
// (the installer sets the owner).
func writeSettings(path, text string) error {
	mode := os.FileMode(0o640)
	if st, err := os.Stat(path); err == nil {
		mode = st.Mode().Perm()
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".settings-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err = tmp.WriteString(text); err == nil {
		err = tmp.Chmod(mode)
	}
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path)
}
