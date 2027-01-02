#!/usr/bin/env bash
# Open Suite — native single-server install (Debian 13 or Ubuntu 24.04, x86_64 or arm64, run as root).
#
#   install.sh <domain> <acme-email> [mail-domain]
#
# Idempotent. Installs nginx, pandoc, Node (for the content engine, which the
# app starts on demand like pandoc), the three headless engines (Tuwunel for chat,
# Stalwart for mail, LiveKit for video) as plain systemd services bound to
# loopback, and the app binary and web build that deploy.sh shipped alongside
# this script. No containers, no cluster. A service is restarted only when its
# binary or configuration actually changed, so releasing the app does not
# interrupt calls, chat or mail.
#
# Settings live on this server, in /etc/opensuite/opensuite.env, and a run
# merges into them (server/settings.go): a setting changes only when it is
# passed in this run's environment (the OS_ variables listed under
# "settings" below), one that is not passed keeps its value, and
# OS_CLEAR=NAME,NAME takes values away. The mail domain is the same: without
# the third argument it stays what it is.
#
# The app is installed as a release behind /opt/opensuite/current, checked
# on its health route, and put back to the release and settings from before
# this run if it does not come up healthy (release.sh); the run then fails.
set -euo pipefail

# Only the systems this is tested on, before anything is changed: package
# versions and names differ between releases, and a guess would leave a server
# half installed.
system=$(. /etc/os-release 2>/dev/null && echo "${ID:-} ${VERSION_ID:-}") || true
case "$system" in
  "debian 13" | "ubuntu 24.04") ;;
  *)
    name=$(. /etc/os-release 2>/dev/null && echo "${PRETTY_NAME:-}") || true
    echo "Open Suite installs on Debian 13 and Ubuntu 24.04. This server runs ${name:-a system it does not recognise}, so nothing was changed." >&2
    exit 1
    ;;
esac

DOMAIN=${1:?usage: install.sh <domain> <acme-email> [mail-domain]}
ACME_EMAIL=${2:?usage: install.sh <domain> <acme-email> [mail-domain]}
MAIL_DOMAIN=${3:-}
# "file:/path" reads the address from a file on the server.
case "$ACME_EMAIL" in file:*) ACME_EMAIL=$(cat "${ACME_EMAIL#file:}") ;; esac

TUWUNEL_VERSION=v2.0.0
STALWART_VERSION=v1.1.1
LIVEKIT_VERSION=1.13.11
# The content engine (the app's own document code, run on demand by the API).
NODE_VERSION=24.21.0
PANDOC_VERSION=3.14
# Release names for this machine (x86_64 or arm64 servers), and the SHA-256
# of each download for exactly the versions above: nothing is installed or
# unpacked unless it is the file that was pinned (fetch, below). When a
# version changes, its two sums change with it. LiveKit's are from the
# release's checksums.txt, Node's from its SHASUMS256.txt, Stalwart's from
# the release's signature bundles (<asset>.sigstore.json). Tuwunel and
# pandoc publish no sums: theirs were taken from the release assets on
# 2026-12-22 (trust on first use) and agree with the digests GitHub records
# for those assets.
case "$(uname -m)" in
  x86_64)
    DEB_ARCH=amd64 GNU_ARCH=x86_64 TUWUNEL_ARCH=x86_64-v2 NODE_ARCH=x64
    PANDOC_SHA256=dedb81f20345b76d7168ba551d90abceb707977fece789a79874094fe3833915
    TUWUNEL_SHA256=808bb16a7ce4773028ae48d6c5b26af64f487b69348bc954232a223023b26c8a
    LIVEKIT_SHA256=1e9ee90ca301e1842b2887fc77cb122759756a9c8aeb4334ee91de3325ec43fb
    STALWART_SHA256=e15ac79fbc9a80828bc6563bd1576245fcef66497ed5636d466a7f0c79912a19
    NODE_SHA256=fd8e59d5a511510f6a298afb548f18c7d2b1be404d8b4a27d94fbe49f56cb2d6
    ;;
  aarch64)
    DEB_ARCH=arm64 GNU_ARCH=aarch64 TUWUNEL_ARCH=aarch64-v8 NODE_ARCH=arm64
    PANDOC_SHA256=3e8e676a641ff752284d474951fe7a7f4a08c04cb3915fe0b20049c1be27f6c4
    TUWUNEL_SHA256=80309b7094b150983239ff9fccb0dee7865825906702e5f0e99e70aae649fff5
    LIVEKIT_SHA256=2af6ce091d6b3c79d1677f8ff1bbb91a8007f40b2325c059b52d38383c0830b6
    STALWART_SHA256=a278a105537f22a316b0f0653e4f263a0ebf0b8eddbac2e390cb2b87e8dba57b
    NODE_SHA256=6ad1325edbdb5649c379b75a237147a666c95d4f9ae8d340fef2d1575d289ad2
    ;;
  *) echo "unsupported architecture $(uname -m)" >&2; exit 1 ;;
esac

HERE=$(cd "$(dirname "$0")" && pwd)
BUNDLE=$(dirname "$HERE") # deploy.sh ships: opensuite (binary), web/, dist-headless/, deploy/
ETC=/etc/opensuite
OPT=/opt/opensuite
DATA=/var/lib/opensuite
SETTINGS=$ETC/opensuite.env

say() { printf '\n== %s\n' "$*"; }
rand() { head -c 32 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c "${1:-40}"; }

# put <path> <mode> <owner:group>: write stdin to path if it differs.
# Returns 0 when the file changed, 1 when it was already up to date.
put() {
  local tmp
  tmp=$(mktemp)
  cat > "$tmp"
  if [ -f "$1" ] && cmp -s "$tmp" "$1"; then
    rm -f "$tmp"
    chown "$3" "$1"
    chmod "$2" "$1"
    return 1
  fi
  install -m "$2" -o "${3%%:*}" -g "${3##*:}" "$tmp" "$1"
  rm -f "$tmp"
}

# ensure <unit> <changed>: restart on change, otherwise just make sure it runs.
ensure() {
  systemctl enable -q "$1"
  if [ "$2" = 1 ]; then systemctl restart "$1"; else systemctl start "$1"; fi
}

# fetch <url> <sha256> <file>: download, and keep the file only if it is the
# one that was pinned. A different file stops the run before it is used.
fetch() {
  curl -fsSL -o "$3" "$1"
  if ! echo "$2  $3" | sha256sum -c --quiet -; then
    rm -f "$3"
    echo "$1 is not the file this script pins (expected sha256 $2); nothing was installed from it" >&2
    exit 1
  fi
}

# as_app <command...>: run the app's binary with the installation's settings
# and secrets, as the service gets them.
# shellcheck disable=SC1090,SC1091
as_app() { (set -a; . "$SETTINGS"; . "$ETC/secrets.env"; set +a; "$@"); }

# The app's releases, and how the app is run here (release.sh).
# shellcheck source=deploy/release.sh
. "$HERE/release.sh"
app_ensure() {
  # A build that kept dying may have used up systemd's start limit, which
  # would refuse the restart that puts the earlier build back.
  systemctl reset-failed opensuite 2>/dev/null || true
  ensure opensuite "$1"
}
app_pid() {
  local pid
  pid=$(systemctl show -p MainPID --value opensuite)
  if [ "$pid" != 0 ]; then echo "$pid"; fi
}

# Private root-only download directory (never predictable /tmp paths) and
# single-deploy lock so overlapping deploys cannot race.
WORKTMP=$(mktemp -d /tmp/opensuite-install.XXXXXX)
chmod 700 "$WORKTMP"
mkdir -p "$OPT"
exec 9>"$OPT/.deploy.lock"
flock -n 9 || { echo "another Open Suite deploy is already running" >&2; exit 1; }
if ! release_guard "$BUNDLE" "${OS_REMOVE_APPS:-}"; then
  rm -rf "$WORKTMP"
  exit 1
fi

# A run that stops before its release is accepted leaves the settings as
# they were (abandon). If it had already given the mail engine the new
# default domain and relay, the engine gets the earlier ones again
# (mail_retell), from the release that is in use. Any Stalwart recovery
# mode firewall rule is also cleaned up on exit.
accepted=0 mail_told=0 mail_recovery=0
mail_retell() {
  if [ "$mail_told" = 1 ] && [ -x "$OPT/current/bin/opensuite" ]; then
    as_app "$OPT/current/bin/opensuite" mail-setup http://127.0.0.1:8446 || true
  fi
}
mail_recovery_cleanup() {
  if [ "$mail_recovery" = 1 ]; then
    sed -i '/STALWART_RECOVERY_MODE/d' /etc/stalwart/stalwart.env 2>/dev/null || true
    iptables -D INPUT -p tcp --dport 8080 ! -i lo -j DROP 2>/dev/null || true
    command -v ip6tables >/dev/null && ip6tables -D INPUT -p tcp --dport 8080 ! -i lo -j DROP 2>/dev/null || true
    mail_recovery=0
  fi
}
abandon() {
  mail_recovery_cleanup
  rm -rf "$WORKTMP"
  if [ "$accepted" = 1 ] || ! settings_restore; then return; fi
  echo "this run did not finish: the settings are as they were before it" >&2
  mail_retell
}
trap abandon EXIT

say "packages"
# Installing our packages must never restart unrelated services on the host.
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_SUSPEND=1
# What this script and the app use. Ubuntu's server image has most of it,
# Debian's lacks iptables and xz-utils. restic runs only during a backup.
missing=()
for p in nginx curl ca-certificates iproute2 iptables procps xz-utils restic; do
  [ "$(dpkg-query -W -f='${db:Status-Status}' "$p" 2>/dev/null)" = installed ] || missing+=("$p")
done
if [ ${#missing[@]} -gt 0 ]; then
  apt-get update -qq
  apt-get install -y -qq "${missing[@]}" >/dev/null
fi
# The server's own addresses (ip comes with the packages above).
PUBLIC_IP=${OS_PUBLIC_IP:-$(ip -4 route get 1.1.1.1 | sed -n 's/.* src \([0-9.]*\).*/\1/p')}
# A server with no IPv6 route has no such address; that is not an error.
PUBLIC_IP6=${OS_PUBLIC_IP6:-$(ip -6 route get 2606:4700:4700::1111 2>/dev/null | sed -n 's/.* src \([0-9a-f:]*\).*/\1/p' || true)}
# Pandoc converts Word and OpenDocument files. The distributions' builds cannot
# write .docx under --sandbox (its data files live on disk, which the sandbox
# forbids); the project's own build carries them inside.
if [ "$(pandoc --version 2>/dev/null | awk 'NR==1{print $2}')" != "$PANDOC_VERSION" ]; then
  fetch "https://github.com/jgm/pandoc/releases/download/$PANDOC_VERSION/pandoc-$PANDOC_VERSION-1-$DEB_ARCH.deb" "$PANDOC_SHA256" "$WORKTMP/pandoc.deb"
  apt-get install -y -qq "$WORKTMP/pandoc.deb" >/dev/null
  rm -f "$WORKTMP/pandoc.deb"
fi

say "users and directories"
id opensuite >/dev/null 2>&1 || useradd --system --home "$DATA" --shell /usr/sbin/nologin opensuite
id opensuite-video >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin -U opensuite-video
getent group opensuite-certs >/dev/null || groupadd --system opensuite-certs
usermod -aG opensuite-certs opensuite
usermod -aG opensuite-certs www-data
mkdir -p "$ETC" "$OPT/releases" "$DATA/certs" "$DATA/blobs" "$DATA/files"
# The services read their own files here; secrets are protected per file.
chmod 0755 "$ETC"
chown opensuite:opensuite "$DATA/blobs" "$DATA/files"
# Uploaded files are read and written by the app alone.
chmod 0750 "$DATA/files"
# Certificates are written by the app and read by nginx and the mail engine.
chown opensuite:opensuite-certs "$DATA" "$DATA/certs"
chmod 0751 "$DATA"
chmod 2750 "$DATA/certs"
# An installation from before releases becomes its first release, before the
# settings below name /opt/opensuite/current (release.sh).
release_adopt

say "secrets"
if [ ! -f "$ETC/secrets.env" ]; then
  umask 077
  cat > "$ETC/secrets.env" <<EOF
OS_SECRET=$(rand 48)
OS_LIVEKIT_KEY=OS$(rand 12)
OS_LIVEKIT_SECRET=$(rand 48)
OS_MATRIX_SECRET=$(rand 48)
OS_MAIL_ADMIN=admin:$(rand 40)
EOF
  umask 022
fi
chmod 600 "$ETC/secrets.env"
# shellcheck disable=SC1091
. "$ETC/secrets.env"

say "settings"
# What this server already has stays unless this run passes it. First what
# the installer itself decides, then what the operator passed, then the
# values a fresh install starts with (sign-up closed; the web domain for
# mail). The merge prints every setting it changes.
settings_save
merge=(
  "OS_DOMAIN=$DOMAIN" "OS_ACME_EMAIL=$ACME_EMAIL" OS_LISTEN=127.0.0.1:8600
  "OS_DATA=$DATA" "OS_WEB=$OPT/current/web" "OS_NODE=$OPT/node/bin/node"
  OS_MATRIX_URL=http://127.0.0.1:8008 "OS_MATRIX_NAME=$DOMAIN"
  OS_MAIL_URL=http://127.0.0.1:8446 OS_LIVEKIT_URL=http://127.0.0.1:7880
  --default OS_SIGNUP=closed --default "OS_MAIL_DOMAIN=$DOMAIN" --default "OS_MAIL_HOST=$DOMAIN"
)
if [ -n "$PUBLIC_IP" ]; then merge+=("OS_PUBLIC_IPS=$PUBLIC_IP${PUBLIC_IP6:+,$PUBLIC_IP6}"); fi
if [ -n "$MAIL_DOMAIN" ]; then merge+=("OS_MAIL_DOMAIN=$MAIL_DOMAIN"); fi
for name in OS_MAIL_HOST OS_MAIL_RELAY OS_MAIL_RELAY_ACCOUNTS OS_SIGNUP OS_SIGNUP_CODE OS_OPERATORS OS_DEMO OS_DEMO_PUBLIC OS_ORG_DOMAIN_SUFFIX OS_WEB_ALIASES; do
  if [ -n "${!name:-}" ]; then merge+=("$name=${!name}"); fi
done
if [ -n "${OS_CLEAR:-}" ]; then merge+=(--clear "$OS_CLEAR"); fi
"$BUNDLE/opensuite" settings merge "$SETTINGS" "${merge[@]}"
chown root:opensuite "$SETTINGS"
chmod 640 "$SETTINGS"
app=0
if settings_changed; then app=1; fi
# From here on the script goes by what the server has, not by what was passed.
# shellcheck disable=SC1090
. "$SETTINGS"
# The app reads file:-backed secrets itself (as opensuite).
for f in "${OS_MAIL_RELAY:-}" "${OS_MAIL_RELAY_ACCOUNTS:-}" "${OS_DEMO:-}"; do
  case "$f" in file:*) chgrp opensuite "${f#file:}" && chmod 640 "${f#file:}" ;; esac
done

say "chat engine (Tuwunel $TUWUNEL_VERSION)"
chat=0
if ! dpkg-query -W -f='${Version}' tuwunel 2>/dev/null | grep -q "^${TUWUNEL_VERSION#v}"; then
  fetch "https://github.com/matrix-construct/tuwunel/releases/download/${TUWUNEL_VERSION}-assets/${TUWUNEL_VERSION}-assets-release-default-${TUWUNEL_ARCH}-linux-gnu-tuwunel.deb" "$TUWUNEL_SHA256" "$WORKTMP/tuwunel.deb"
  apt-get install -y -qq "$WORKTMP/tuwunel.deb" >/dev/null
  rm -f "$WORKTMP/tuwunel.deb"
  chat=1
fi
put /etc/tuwunel/tuwunel.toml 640 root:tuwunel <<EOF && chat=1
# Written by Open Suite install.sh. The homeserver is a headless engine: it
# listens on loopback only and accounts are created by the Open Suite app.
[global]
server_name = "$DOMAIN"
database_path = "/var/lib/tuwunel"

[global.http]
max_request_size = "50 MiB"
ip_source = "rightmost_x_forwarded_for"

[global.http.listen]
address = ["127.0.0.1"]
port = 8008

[global.registration]
enable = false
displayname_suffix = ""
shared_secret = "$OS_MATRIX_SECRET"

[global.registration.guests]
enable = false

[global.jwt]
enable = true
key = "$OS_MATRIX_SECRET"
format = "HMAC"
algorithm = "HS256"
register_user = true
require_exp = true
issuer = ["opensuite"]
audience = ["chat"]

[global.federation]
enable = false

[global.federation.keys]
trusted_servers = []

[global.directory.rooms]
allow_over_federation = false
allow_without_auth = false
lockdown = true

[global.profile]
allow_inbound_federation_lookups = false
require_auth = true

[global.presence]
allow_local = true
allow_incoming = false
allow_outgoing = false

[global.cache]
capacity_modifier = 0.5

[global.rocksdb]
cache_capacity_mb = 64.0
write_buffer_capacity_mb = 24.0
EOF
ensure tuwunel $chat

say "video engine (LiveKit $LIVEKIT_VERSION)"
video=0
if [ "$(/usr/local/bin/livekit-server --version 2>/dev/null | awk '{print $NF}')" != "$LIVEKIT_VERSION" ]; then
  fetch "https://github.com/livekit/livekit/releases/download/v${LIVEKIT_VERSION}/livekit_${LIVEKIT_VERSION}_linux_${DEB_ARCH}.tar.gz" "$LIVEKIT_SHA256" "$WORKTMP/livekit.tar.gz"
  tar -xzf "$WORKTMP/livekit.tar.gz" -C /usr/local/bin livekit-server
  rm -f "$WORKTMP/livekit.tar.gz"
  chmod 755 /usr/local/bin/livekit-server
  video=1
fi
put "$ETC/livekit.yaml" 640 root:opensuite-video <<EOF && video=1
port: 7880
bind_addresses: ["127.0.0.1"]
rtc:
  tcp_port: 7881
  udp_port: 7882
  use_external_ip: false
  node_ip: $PUBLIC_IP
keys:
  $OS_LIVEKIT_KEY: $OS_LIVEKIT_SECRET
# Joins and ends of meetings, so a call's notification stops ringing
# (server/pushchat.go).
webhook:
  api_key: $OS_LIVEKIT_KEY
  urls:
    - http://127.0.0.1:8600/api/meet/events
logging:
  level: warn
EOF
put /etc/systemd/system/opensuite-livekit.service 644 root:root < "$HERE/systemd/opensuite-livekit.service" && video=1
# Media needs room in the kernel's UDP buffers. Only our own file is applied,
# and a host that does not allow it (a container) still gets its install.
if put /etc/sysctl.d/60-opensuite.conf 644 root:root <<EOF; then
net.core.rmem_max = 5000000
net.core.wmem_max = 5000000
EOF
  sysctl -q -p /etc/sysctl.d/60-opensuite.conf || echo "warning: the UDP buffers could not be made larger; calls may be less smooth" >&2
fi

say "mail engine (Stalwart $STALWART_VERSION)"
mail=0
if [ "$(/usr/local/bin/stalwart -V 2>/dev/null | awk '{print $NF}')" != "${STALWART_VERSION#v}" ]; then
  fetch "https://github.com/stalwartlabs/stalwart/releases/download/${STALWART_VERSION}/stalwart-${GNU_ARCH}-unknown-linux-gnu.tar.gz" "$STALWART_SHA256" "$WORKTMP/stalwart.tar.gz"
  tar -xzf "$WORKTMP/stalwart.tar.gz" -C /usr/local/bin stalwart
  rm -f "$WORKTMP/stalwart.tar.gz"
  chmod 755 /usr/local/bin/stalwart
  mail=1
fi
id stalwart >/dev/null 2>&1 || useradd --system --home /var/lib/stalwart --shell /usr/sbin/nologin -U stalwart
usermod -aG opensuite-certs stalwart
mkdir -p /etc/stalwart /var/lib/stalwart
chown stalwart:stalwart /etc/stalwart /var/lib/stalwart
chmod 750 /etc/stalwart /var/lib/stalwart
[ -f /etc/stalwart/config.json ] || echo '{"@type":"RocksDb","path":"/var/lib/stalwart/"}' | install -m 640 -o stalwart -g stalwart /dev/stdin /etc/stalwart/config.json
put /etc/stalwart/stalwart.env 600 stalwart:stalwart <<EOF && mail=1
STALWART_RECOVERY_ADMIN=$OS_MAIL_ADMIN
STALWART_PUBLIC_URL=https://$DOMAIN
EOF
put /etc/systemd/system/opensuite-mail.service 644 root:root < "$HERE/systemd/opensuite-mail.service" && mail=1

say "content engine runtime (Node $NODE_VERSION)"
if [ "$("$OPT/node/bin/node" --version 2>/dev/null)" != "v$NODE_VERSION" ]; then
  tarball="node-v$NODE_VERSION-linux-$NODE_ARCH.tar.xz"
  fetch "https://nodejs.org/dist/v$NODE_VERSION/$tarball" "$NODE_SHA256" "$WORKTMP/$tarball"
  node_dir="$OPT/node-$NODE_VERSION"
  rm -rf "$node_dir.new"
  mkdir -p "$node_dir.new"
  tar -xJf "$WORKTMP/$tarball" -C "$node_dir.new" --strip-components=1 --no-same-owner
  rm -f "$WORKTMP/$tarball"
  rm -rf "$node_dir"
  mv "$node_dir.new" "$node_dir"
  # Swap atomically via symlink so a running app never hits ENOENT.
  if [ -d "$OPT/node" ] && [ ! -L "$OPT/node" ]; then
    mv "$OPT/node" "$OPT/node.old"
  fi
  ln -sfn "node-$NODE_VERSION" "$OPT/node.new"
  mv -T "$OPT/node.new" "$OPT/node"
  rm -rf "$OPT/node.old"
  app=1
fi

say "app"
# The build becomes a release beside the one in use (binary, web build and
# content engine together); nothing runs it until "release" below.
release_stage "$BUNDLE"
APP=$OPT/releases/$RELEASE/bin/opensuite
put /etc/systemd/system/opensuite.service 644 root:root < "$HERE/systemd/opensuite.service" && app=1

say "services"
systemctl daemon-reload
ensure opensuite-livekit $video
if [ ! -f /etc/stalwart/.configured ]; then
  say "mail engine first-time setup"
  # A fresh engine is configured through its setup port (8080, all
  # interfaces). Keep that port closed to the outside (IPv4 and IPv6) while
  # it is open, and always clean up in the EXIT trap if anything fails.
  mail_recovery=1
  echo "STALWART_RECOVERY_MODE=1" >> /etc/stalwart/stalwart.env
  iptables -C INPUT -p tcp --dport 8080 ! -i lo -j DROP 2>/dev/null || iptables -I INPUT -p tcp --dport 8080 ! -i lo -j DROP
  if command -v ip6tables >/dev/null; then
    ip6tables -C INPUT -p tcp --dport 8080 ! -i lo -j DROP 2>/dev/null || ip6tables -I INPUT -p tcp --dport 8080 ! -i lo -j DROP
  fi
  systemctl enable -q opensuite-mail
  systemctl restart opensuite-mail
  for _ in $(seq 1 30); do curl -fs -o /dev/null http://127.0.0.1:8080/ && break; sleep 1; done
  as_app "$APP" mail-setup http://127.0.0.1:8080
  mail_recovery_cleanup
  touch /etc/stalwart/.configured
  systemctl restart opensuite-mail
else
  ensure opensuite-mail $mail
  # Re-apply the default domain and relay, which may have changed.
  for _ in $(seq 1 30); do curl -fs -o /dev/null http://127.0.0.1:8446/ && break; sleep 1; done
  mail_told=1
  as_app "$APP" mail-setup http://127.0.0.1:8446
fi
# With sign-up closed and no organisation yet, the first one is made with
# this code (server/auth.go); empty on an installation that has its owner.
SETUP_CODE=$(as_app "$APP" setup-code)
# mail-setup runs as root and opens the database, creating it on a fresh
# server; the app must own it.
find "$DATA" -maxdepth 1 -name 'opensuite.db*' -exec chown opensuite:opensuite {} +

# --- backups (deploy/BACKUP.md) ----------------------------------------------
# A nightly set of everything this server would lose with its disk, written by
# "opensuite backup" (server/backup.go) to /var/backups/opensuite. Where a copy
# goes off the server is the operator's to choose, in /etc/opensuite/backup.env.
say "backups"
install -d -m 700 -o root -g root /var/backups/opensuite
# The operator's settings: written once, never replaced.
[ -f "$ETC/backup.env" ] || install -m 600 -o root -g root "$HERE/backup.env" "$ETC/backup.env"
# The key that encrypts what leaves the server: made once. A copy of it must be
# kept somewhere else, or the off-server backups cannot be read when this
# server is gone.
if [ ! -f "$ETC/backup.key" ]; then
  (umask 077; rand 48 > "$ETC/backup.key")
  echo "backup key made: keep a copy of $ETC/backup.key somewhere other than this server"
fi
put /etc/systemd/system/opensuite-backup.service 644 root:root < "$HERE/systemd/opensuite-backup.service" || true
put /etc/systemd/system/opensuite-backup.timer 644 root:root < "$HERE/systemd/opensuite-backup.timer" || true
systemctl daemon-reload
systemctl enable -q --now opensuite-backup.timer
# --- end of backups -----------------------------------------------------------

say "nginx"
web=0
# nginx before 1.25.1 (Ubuntu 24.04 has 1.24) does not know "http2 on" and
# takes http2 as a word of "listen", which later versions warn about.
http2=""
if dpkg --compare-versions "$(nginx -v 2>&1 | sed 's|.*nginx/\([0-9.]*\).*|\1|')" lt 1.25.1; then
  http2='/^ *http2 on;$/d; s/\(listen .*443 ssl\)/\1 http2/'
fi
sed "s/__DOMAIN__/$DOMAIN/g; $http2" "$HERE/nginx/opensuite.conf" | put /etc/nginx/sites-available/opensuite.conf 644 root:root && web=1
ln -sf /etc/nginx/sites-available/opensuite.conf /etc/nginx/sites-enabled/opensuite.conf
rm -f /etc/nginx/sites-enabled/default
systemctl enable -q nginx
if [ $web = 1 ] || ! systemctl is-active -q nginx; then
  nginx -t
  systemctl reload nginx 2>/dev/null || systemctl restart nginx
fi

say "release $RELEASE"
# Last, so that nginx already serves from "current" and passes certificate
# challenges to the app: switch to the staged release, restart the app if
# anything it reads changed, and ask its health route. A release that does
# not come up healthy is taken back, with the settings, and the run fails.
if ! release_activate "$app"; then
  mail_retell
  echo "deploy failed; see: journalctl -u opensuite -n 50" >&2
  exit 1
fi
accepted=1
release_forget_legacy
# The engines do not decide whether a release of the app is kept, but an
# engine that is down should not go unnoticed.
health=$(curl -fsS -m 3 "$HEALTH_URL" || true)
case "$health" in *false*) echo "warning: an engine is not answering: $health" >&2 ;; esac

say "done: https://$DOMAIN"
if [ -n "$SETUP_CODE" ]; then
  echo "No organisation exists here yet and sign-up is closed. Create the first one at"
  echo "  https://$DOMAIN/signup    invitation code: $SETUP_CODE"
  echo "The code works until that organisation exists, and never again after."
fi
