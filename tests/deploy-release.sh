#!/usr/bin/env bash
# Checks how a deploy treats an installation: deploy/release.sh and
# "opensuite settings merge", in the order install.sh uses them, against a
# scratch directory. No root, no systemd, no server: the app is the real
# binary run as a plain process, and "builds" are that binary with a
# different web build beside it (or a stand-in that does not start).
#
#   tests/deploy-release.sh [an opensuite binary built for this machine]
#
# Without a binary it builds server/ with go; the custom app checks always
# build one. Needs go, bash, curl and GNU
# coreutils (on macOS: PATH="$(brew --prefix coreutils)/libexec/gnubin:$PATH").
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
WORK=$(mktemp -d)
PORT=${OS_TEST_PORT:-18654}
REAL=${1:-}
if [ -z "$REAL" ]; then
  REAL=$WORK/opensuite
  (cd "$ROOT/server" && go build -o "$REAL" .)
fi

OPT=$WORK/opt SETTINGS=$WORK/etc/opensuite.env DATA=$WORK/data
HEALTH_URL=http://127.0.0.1:$PORT/api/health HEALTH_WAIT=6 HEALTH_SETTLE=1
mkdir -p "$OPT/releases" "$WORK/etc" "$WORK/bundles"
# shellcheck source=deploy/release.sh
. "$ROOT/deploy/release.sh"

# --- the app as a plain process, in place of the systemd unit ---

app_pid() {
  local pid
  pid=$(cat "$WORK/pid" 2>/dev/null) || return 0
  if kill -0 "$pid" 2>/dev/null; then echo "$pid"; fi
}
app_stop() {
  local pid
  pid=$(app_pid)
  if [ -n "$pid" ]; then
    kill "$pid"
    wait "$pid" 2>/dev/null || true
  fi
}
# app_start <binary>: as the unit starts it, with the settings file as its environment.
app_start() {
  (
    set -a
    # shellcheck disable=SC1090
    . "$SETTINGS"
    export OS_SECRET=0123456789abcdef0123456789abcdef0123456789abcdef
    exec "$1"
  ) >>"$WORK/app.log" 2>&1 &
  echo $! >"$WORK/pid"
}
app_ensure() {
  if [ "$1" = 0 ] && [ -n "$(app_pid)" ]; then return 0; fi
  app_stop
  app_start "$OPT/current/bin/opensuite"
}
finish() {
  local code=$?
  if [ "$code" != 0 ] && [ "${failed:-0}" = 0 ]; then
    # A step that had to work did not: show what it and the app said.
    cat "$WORK/out" 2>/dev/null || true
    tail -n 20 "$WORK/app.log" 2>/dev/null || true
  fi
  app_stop
  rm -rf "$WORK"
}
trap finish EXIT

# --- builds ---

# bundle <name> <good|dead|dies>: what deploy.sh ships. "dead" exits at
# once; "dies" serves for two seconds and stops.
bundle() {
  local dir=$WORK/bundles/$1
  mkdir -p "$dir/web/assets" "$dir/dist-headless"
  case $2 in
    good) cp "$REAL" "$dir/opensuite" ;;
    dead) printf '#!/bin/sh\necho "build %s cannot start" >&2\nexit 1\n' "$1" >"$dir/opensuite" ;;
    dies) printf '#!/bin/sh\nexec timeout 2 %q\n' "$REAL" >"$dir/opensuite" ;;
  esac
  chmod 755 "$dir/opensuite"
  echo "<!doctype html><title>build-$1</title><script type=\"module\" crossorigin src=\"/assets/app-$1.js\"></script>" >"$dir/web/index.html"
  echo "// service worker of build $1" >"$dir/web/sw.js"
  echo "// chunk of build $1" >"$dir/web/assets/app-$1.js"
  echo "// engine of build $1" >"$dir/dist-headless/engine.mjs"
}

# deploy <bundle> [settings as install.sh passes them to the merge]: the
# steps of install.sh that decide what an installation runs.
deploy() {
  local bundle=$WORK/bundles/$1 changed=0
  shift
  release_guard "$bundle" "${REMOVE:-}" || return 1
  release_adopt
  settings_save
  if ! "$REAL" settings merge "$SETTINGS" \
    "OS_DOMAIN=localhost:$PORT" "OS_LISTEN=127.0.0.1:$PORT" "OS_DATA=$DATA" "OS_WEB=$OPT/current/web" \
    --default OS_SIGNUP=closed --default OS_MAIL_DOMAIN=example.test "$@"; then
    settings_restore || true # install.sh's EXIT trap
    return 1
  fi
  if settings_changed; then changed=1; fi
  release_stage "$bundle"
  release_activate "$changed"
}

# --- checks ---

failed=0
check() {
  local what=$1
  shift
  if "$@"; then echo "  ok    $what"; else
    echo "  FAIL  $what"
    failed=1
  fi
}
step() { printf '\n== %s\n' "$*"; }
setting() { sed -n "s/^$1=//p" "$SETTINGS"; }
is() { [ "$1" = "$2" ]; }
has() { grep -q -- "$2" "$1"; }
healthy() { curl -fsS -m 3 "$HEALTH_URL" | grep -q '"ok":true'; }
serves() { curl -fsS -m 3 "http://127.0.0.1:$PORT/" | grep -q "build-$1<"; }
on_build() { has "$OPT/current/web/index.html" "build-$1<"; }
releases() { find "$OPT/releases" -mindepth 1 -maxdepth 1 | wc -l | tr -d ' '; }
signup() { # <username> <code>: prints the HTTP status
  curl -s -o /dev/null -w '%{http_code}' -m 10 -H 'Content-Type: application/json' \
    -d "{\"org\":\"First\",\"name\":\"Owner\",\"username\":\"$1\",\"password\":\"a-long-password\",\"code\":\"$2\"}" \
    "http://127.0.0.1:$PORT/api/signup"
}
setup_code() { (
  set -a
  # shellcheck disable=SC1090
  . "$SETTINGS"
  export OS_SECRET=0123456789abcdef0123456789abcdef0123456789abcdef
  "$REAL" setup-code 2>/dev/null
); }
# fails <command...>: the command must fail; its output goes to $WORK/out.
fails() { ! "$@" >"$WORK/out" 2>&1; }
# env_fails <names> <command...>: the same, with OS_REMOVE_APPS naming these.
env_fails() { local REMOVE=$1; shift; fails "$@"; }

for b in a b c1 c2 c3 c4 c5; do bundle "$b" good; done
bundle dead dead
bundle dies dies

step "a fresh install: defaults, healthy, first owner by setup code"
deploy a >"$WORK/out" 2>&1
check "build a is in use and served" serves a
check "the health route answers" healthy
check "sign-up starts closed" is "$(setting OS_SIGNUP)" closed
check "the mail domain starts as the default" is "$(setting OS_MAIL_DOMAIN)" example.test
check "no saved settings are left behind" test ! -e "$SETTINGS.before"
code=$(setup_code)
check "a setup code is printed for the empty installation" is "${#code}" 20
check "sign-up without the code is refused" is "$(signup owner '')" 403
check "sign-up with the setup code makes the first organisation" is "$(signup owner "$code")" 200
check "the setup code is spent" is "$(signup second "$code")" 403
check "and no longer printed" is "$(setup_code)" ""

step "the same build again, nothing passed: nothing happens"
pid=$(app_pid)
before=$(cat "$SETTINGS")
deploy a >"$WORK/out" 2>&1
check "the merge reports no change" has "$WORK/out" "settings: unchanged"
check "the settings file is the same" is "$(cat "$SETTINGS")" "$before"
check "the app was not restarted" is "$(app_pid)" "$pid"
check "there is still one release" is "$(releases)" 1

step "a setting passed explicitly changes, and is reported"
deploy a OS_SIGNUP=open OS_OPERATORS=ops@example.test OS_MAIL_DOMAIN=mail.example.test >"$WORK/out" 2>&1
check "the change is printed" has "$WORK/out" "settings: OS_SIGNUP: closed -> open"
check "the app restarted with it" test "$(app_pid)" != "$pid"
check "the app reports sign-up open" sh -c "curl -fsS http://127.0.0.1:$PORT/api/boot | grep -q '\"signup\":\"open\"'"

step "a new build deployed with no settings passed keeps every setting"
deploy b >"$WORK/out" 2>&1
check "build b is in use and served" serves b
check "sign-up is still open" is "$(setting OS_SIGNUP)" open
check "the operators are still set" is "$(setting OS_OPERATORS)" ops@example.test
check "the mail domain did not fall back to the default" is "$(setting OS_MAIL_DOMAIN)" mail.example.test
check "the previous build's chunk is still served from the new release" test -f "$OPT/current/web/assets/app-a.js"
check "healthy" healthy

step "a build that does not start is rolled back, with the settings passed alongside it"
check "the deploy fails" fails deploy dead OS_SIGNUP=closed OS_OPERATORS=other@example.test
check "it says it rolled back" has "$WORK/out" "rolled back: release"
check "build b is in use again and served" serves b
check "sign-up is open again" is "$(setting OS_SIGNUP)" open
check "the operators are back" is "$(setting OS_OPERATORS)" ops@example.test
check "the failed release is gone" is "$(releases)" 2
check "its chunk stays reachable for a page that started on it" test -f "$OPT/current/web/assets/app-dead.js"
check "no saved settings are left behind" test ! -e "$SETTINGS.before"
check "healthy" healthy

step "a build that answers and then dies is rolled back"
HEALTH_SETTLE=3 # it lives for two seconds
check "the deploy fails" fails deploy dies
HEALTH_SETTLE=1
check "build b is in use again and served" serves b
check "healthy" healthy

step "a setting the server refuses to start with is rolled back on the same build"
check "the deploy fails" fails deploy b OS_DEMO_PUBLIC=ada
check "the setting is gone again" is "$(setting OS_DEMO_PUBLIC)" ""
check "build b is still in use and served" serves b
check "healthy" healthy

step "a value the merge refuses changes nothing and restarts nothing"
pid=$(app_pid)
before=$(cat "$SETTINGS")
check "the deploy fails" fails deploy b OS_SIGNUP=opne
check "the settings file is the same" is "$(cat "$SETTINGS")" "$before"
check "the app was not restarted" is "$(app_pid)" "$pid"
check "no saved settings are left behind" test ! -e "$SETTINGS.before"

step "clearing is explicit, and goes back to the default"
deploy b --clear OS_OPERATORS,OS_SIGNUP >"$WORK/out" 2>&1
check "the operators are cleared" is "$(setting OS_OPERATORS)" ""
check "sign-up is back to closed" is "$(setting OS_SIGNUP)" closed
check "healthy" healthy

step "settings left by a deploy that was killed half way are taken back first"
cp "$SETTINGS" "$SETTINGS.before"
echo "OS_SIGNUP=open" >>"$SETTINGS"
deploy b >"$WORK/out" 2>&1
check "it says so" has "$WORK/out" "the last deploy did not finish"
check "sign-up is closed as it was" is "$(setting OS_SIGNUP)" closed

step "the last five releases are kept"
for b in c1 c2 c3 c4 c5; do deploy "$b" >"$WORK/out" 2>&1; done
check "five releases" is "$(releases)" 5
check "the newest is in use" on_build c5
check "the oldest is gone" test -z "$(grep -l 'build-a<' "$OPT"/releases/*/web/index.html)"
check "healthy" healthy

step "a build without the custom apps the running release has is refused"
# The same server with one more file, as deploy.sh builds it.
mkdir -p "$WORK/custom"
printf 'package main\n\nimport "log"\n\nfunc init() {\n\tlog.Print("custom server code is in this build")\n}\n' >"$WORK/custom/till.go"
printf '{"Replace":{"%s":"%s"}}' "$ROOT/server/custom_local_till.go" "$WORK/custom/till.go" >"$WORK/custom/overlay.json"
(cd "$ROOT/server" && go build -overlay "$WORK/custom/overlay.json" -trimpath -ldflags "-s -w" -o "$WORK/custom/opensuite" .)
# with_screens, with_server <bundle>: a custom app's screens, and its server code.
with_screens() { echo 'var a={slug:`till`,name:`Till`}' >"$WORK/bundles/$1/web/assets/app-$1.js"; }
with_server() { cp "$WORK/custom/opensuite" "$WORK/bundles/$1/opensuite"; }
for b in full newer screens server neither; do bundle "$b" good; done
with_screens full && with_server full
with_screens newer && with_server newer
with_screens screens
with_server server
deploy full >"$WORK/out" 2>&1
check "the build with them is in use and served" serves full
check "its server code runs" has "$WORK/app.log" "custom server code is in this build"
pid=$(app_pid)
before=$(cat "$SETTINGS")
check "a build with neither fails" fails deploy neither OS_SIGNUP=open
check "it names the app" has "$WORK/out" "^  till$"
check "and the server code" has "$WORK/out" "^  till.go$"
check "a build with the screens only fails" fails deploy screens
check "a build with the server code only fails" fails deploy server
check "naming one of the two is not enough" env_fails till deploy neither
check "the build with them is still served" serves full
check "the app was not restarted" is "$(app_pid)" "$pid"
check "the settings file is the same" is "$(cat "$SETTINGS")" "$before"
check "nothing was staged" test -z "$(grep -lE 'build-(neither|screens|server)<' "$OPT"/releases/*/web/index.html)"
deploy newer >"$WORK/out" 2>&1
check "a newer build that has them is accepted" serves newer
REMOVE=till,till.go deploy neither >"$WORK/out" 2>&1
check "named on purpose, they are removed" serves neither
check "and it says so" has "$WORK/out" "custom apps: till.go is removed, as asked"
check "the app's files of the earlier build are still there for open pages" test -f "$OPT/current/web/assets/app-newer.js"
deploy c1 >"$WORK/out" 2>&1
check "and those do not count as the app being in the release" serves c1

step "private apps in the checkout: staged for one build, never left over"
# shellcheck source=deploy/custom-apps.sh
. "$ROOT/deploy/custom-apps.sh"
tree=$WORK/tree
mkdir -p "$tree/web/src/custom-apps/boards" "$tree/web/src/custom-apps/local/old" "$tree/server" "$WORK/apps/till" "$WORK/apps/_server"
touch "$tree/web/src/custom-apps/boards/manifest.js" "$tree/web/src/custom-apps/local/old/manifest.js" \
  "$tree/server/main.go" "$tree/server/custom_local_old.go" "$WORK/apps/till/manifest.js" "$WORK/apps/_server/till.go"
custom_clear "$tree" >"$WORK/out" 2>&1
check "what was left over is gone from the web build" test ! -e "$tree/web/src/custom-apps/local"
check "and from the server build" test ! -e "$tree/server/custom_local_old.go"
check "it is kept in build/" test "$(find "$tree/build" -name manifest.js -o -name custom_local_old.go | wc -l | tr -d ' ')" = 2
check "a tracked app stays" test -f "$tree/web/src/custom-apps/boards/manifest.js"
custom_stage "$tree" "$WORK/apps"
check "the screens are staged" test -f "$tree/web/src/custom-apps/local/till/manifest.js"
check "the server code is staged" test -f "$tree/server/custom_local_till.go"
custom_unstage "$tree"
check "and taken away again" test ! -e "$tree/web/src/custom-apps/local" -a ! -e "$tree/server/custom_local_till.go"
check "with the tracked files left alone" test -f "$tree/web/src/custom-apps/boards/manifest.js" -a -f "$tree/server/main.go"

step "an installation from before releases: adopted, and its settings kept exactly"
app_stop
OPT=$WORK/opt-old SETTINGS=$WORK/etc-old/opensuite.env DATA=$WORK/data-old
mkdir -p "$OPT/bin" "$OPT/web/assets" "$OPT/dist-headless" "$WORK/etc-old"
cp "$REAL" "$OPT/bin/opensuite"
echo "<!doctype html><title>build-old</title>" >"$OPT/web/index.html"
echo "// old" | tee "$OPT/web/sw.js" "$OPT/web/assets/app-old.js" "$OPT/dist-headless/engine.mjs" >/dev/null
# As the old install.sh wrote it: every setting, the unused ones empty.
cat >"$SETTINGS" <<EOF
OS_DOMAIN=localhost:$PORT
OS_MAIL_DOMAIN=mail.example.test
OS_MAIL_HOST=mx.example.test
OS_LISTEN=127.0.0.1:$PORT
OS_DATA=$DATA
OS_WEB=$OPT/web
OS_MAIL_RELAY=
OS_MAIL_RELAY_ACCOUNTS=
OS_SIGNUP=open
OS_SIGNUP_CODE=
OS_OPERATORS=ops@example.test
OS_DEMO=
OS_DEMO_PUBLIC=
OS_ORG_DOMAIN_SUFFIX=example.test
OS_WEB_ALIASES=
EOF
cp "$SETTINGS" "$WORK/settings-old"
app_start "$OPT/bin/opensuite"
check "the old installation is healthy" release_healthy

check "a first deploy whose build does not start fails" fails deploy dead
check "the old build is the release in use" is "$(release_current)" 00000000-000000-adopted
check "the settings file is byte for byte what it was" cmp -s "$SETTINGS" "$WORK/settings-old"
check "the old build is served" serves old
check "healthy" healthy

deploy b >"$WORK/out" 2>&1
release_forget_legacy
check "build b is in use and served" serves b
check "only the installer's own setting changed" is "$(grep -c '^settings: OS_' "$WORK/out")" 1
check "which is where the web build is" has "$WORK/out" "settings: OS_WEB: $OPT/web -> $OPT/current/web"
check "sign-up is still open" is "$(setting OS_SIGNUP)" open
check "the mail domain is still its own" is "$(setting OS_MAIL_DOMAIN)" mail.example.test
check "the mail host is still its own" is "$(setting OS_MAIL_HOST)" mx.example.test
check "the suffix is still set" is "$(setting OS_ORG_DOMAIN_SUFFIX)" example.test
check "the old build's chunk is still served" test -f "$OPT/current/web/assets/app-old.js"
check "the old layout is gone" test ! -e "$OPT/bin" -a ! -e "$OPT/web"
check "the old build is kept as a release" test -d "$OPT/releases/00000000-000000-adopted"
check "healthy" healthy

echo
if [ "$failed" = 1 ]; then
  echo "deploy-release: FAILED"
  exit 1
fi
echo "deploy-release: all checks passed"
