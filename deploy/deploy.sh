#!/usr/bin/env bash
# Build Open Suite here and install it on a server.
#
#   deploy/deploy.sh <ssh-host> <domain> <acme-email> [mail-domain]
#
# Builds the web app, the content engine and a static Linux binary, ships them with the install
# files and runs install.sh on the server. Safe to run for every release.
# Open pages are offered the new build as soon as they notice it (minutes at
# most); with OS_UPDATE_REQUIRED=1 in this shell the build is marked required:
# pages show a stronger prompt and switch by themselves while hidden.
#
# The installation's settings live on the server and stay as they are unless
# this run passes them (see "install" below). install.sh prints each setting
# it changes. If the app does not come up healthy on the new build, the
# server goes back to the build and settings it had and this script fails.
set -euo pipefail

HOST=${1:?usage: deploy.sh <ssh-host> <domain> <acme-email> [mail-domain]}
DOMAIN=${2:?usage: deploy.sh <ssh-host> <domain> <acme-email> [mail-domain]}
EMAIL=${3:?usage: deploy.sh <ssh-host> <domain> <acme-email> [mail-domain]}
# Only a fresh install needs the mail domain (default: the domain). Left out
# later, the installation keeps the one it has.
MAIL_DOMAIN=${4:-}
ROOT=$(cd "$(dirname "$0")/.." && pwd)
REMOTE=/root/opensuite-bundle
# shellcheck source=deploy/custom-apps.sh
. "$ROOT/deploy/custom-apps.sh"

echo "== build web"
# Optional private site-specific custom apps (e.g. OS_CUSTOM_APPS=../my-apps):
# each subdirectory with manifest.js is staged into web/src/custom-apps/local/
# and any _server/*.go files are staged into server/custom_local_*.go (both
# gitignored) so private apps bundle cleanly without touching upstream. An
# installation that has custom apps needs this on every deploy: the server
# refuses a build that lacks one of them (release_guard in release.sh).
custom_clear "$ROOT"
if [ -n "${OS_CUSTOM_APPS:-}" ]; then
  trap 'custom_unstage "$ROOT"' EXIT
  custom_stage "$ROOT" "$OS_CUSTOM_APPS"
fi
npm --prefix "$ROOT/web" ci --silent
npm --prefix "$ROOT/web" run build --silent

echo "== build server"
case "$(ssh "$HOST" uname -m)" in
  x86_64) GOARCH=amd64 ;;
  aarch64) GOARCH=arm64 ;;
  *) echo "unsupported server architecture" >&2; exit 1 ;;
esac
mkdir -p "$ROOT/build"
(cd "$ROOT/server" && GOOS=linux GOARCH=$GOARCH CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o "$ROOT/build/opensuite" .)
custom_verify "$ROOT" "$ROOT/build/opensuite"

echo "== ship"
# rsync is needed on both sides, and Debian's server image comes without it.
ssh "$HOST" "command -v rsync >/dev/null || { apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq rsync >/dev/null; }"
ssh "$HOST" "mkdir -p $REMOTE/web $REMOTE/dist-headless $REMOTE/deploy"
rsync -az "$ROOT/build/opensuite" "$HOST:$REMOTE/opensuite"
rsync -az --delete "$ROOT/web/dist/" "$HOST:$REMOTE/web/"
rsync -az --delete "$ROOT/web/dist-headless/" "$HOST:$REMOTE/dist-headless/"
rsync -az --delete "$ROOT/deploy/" "$HOST:$REMOTE/deploy/"

echo "== install"
# Settings. Each of these is passed on only when it is set, and not empty, in
# this shell; a setting that is not passed keeps the value the server has
# (install.sh, server/settings.go). So a deploy line names what it changes,
# and an empty or forgotten variable changes nothing:
# OS_SIGNUP (open|code|closed; a fresh install starts closed),
# OS_SIGNUP_CODE, OS_OPERATORS (comma-separated sign-in addresses),
# OS_MAIL_RELAY (host:port:user:password for an outbound smarthost; lines
# for further logins in a file, see server/mail.go parseRelay),
# OS_MAIL_RELAY_ACCOUNTS (mxroute:<username>:<api key>: the app makes each
# new person's and group's relay login, see server/relayaccounts.go),
# OS_DEMO (the demo organisation reset every morning, see server/demo.go),
# OS_DEMO_PUBLIC (the demo login shown on the sign-in page; never an operator),
# OS_ORG_DOMAIN_SUFFIX (new organisations get <slug>.<suffix>, see
# server/orgdomain.go) and OS_MAIL_HOST (the name the MX records point at,
# whose certificate the mail engine presents; a fresh install uses the domain) and
# OS_WEB_ALIASES (comma-separated other names that redirect to the domain,
# each with its own certificate; their DNS must point here).
# OS_MAIL_RELAY, OS_MAIL_RELAY_ACCOUNTS and OS_DEMO may be file:/path to read
# them from a file on the server.
# To take a value away, name the setting in OS_CLEAR (comma-separated), e.g.
# OS_CLEAR=OS_DEMO,OS_DEMO_PUBLIC; it goes back to its default if it has one.
# OS_REMOVE_APPS is not a setting: it names custom apps this deploy may take
# away (release_guard in release.sh).
passed=""
for name in OS_SIGNUP OS_SIGNUP_CODE OS_OPERATORS OS_MAIL_RELAY OS_MAIL_RELAY_ACCOUNTS OS_DEMO OS_DEMO_PUBLIC OS_ORG_DOMAIN_SUFFIX OS_MAIL_HOST OS_WEB_ALIASES OS_CLEAR OS_REMOVE_APPS; do
  if [ -n "${!name:-}" ]; then passed+="$name=$(printf %q "${!name}") "; fi
done
args="$(printf %q "$DOMAIN") $(printf %q "$EMAIL")"
if [ -n "$MAIL_DOMAIN" ]; then args+=" $(printf %q "$MAIL_DOMAIN")"; fi
# shellcheck disable=SC2029 # expanded here on purpose: the values are quoted for the server's shell
ssh "$HOST" "${passed}bash $REMOTE/deploy/install.sh $args"
