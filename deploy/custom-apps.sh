# shellcheck shell=bash
# Custom apps in a build. Sourced by deploy.sh, which stages private apps
# into the checkout for one build, and by release.sh, which refuses a build
# that lacks custom apps the running release has (release_guard).

# custom_clear <root>: a build starts without private apps from earlier. What
# is there was left by a deploy that was killed, or put there by hand, so it
# is moved to build/ rather than deleted. Tracked apps are elsewhere.
custom_clear() {
  local root=$1 aside f
  aside=$root/build/custom-apps-leftover-$(date -u +%Y%m%d-%H%M%S)-$$
  for f in "$root/web/src/custom-apps/local" "$root/server"/custom_local_*.go; do
    if [ ! -e "$f" ] && [ ! -L "$f" ]; then continue; fi
    mkdir -p "$aside"
    mv "$f" "$aside/"
    echo "left from an earlier build, moved to $aside: ${f#"$root"/}" >&2
  done
}

# custom_stage <root> <dir>: the private apps in <dir> go into the checkout:
# each folder with a manifest.js, and the server code in _server/*.go.
custom_stage() {
  local root=$1 from=$2 f
  mkdir -p "$root/web/src/custom-apps/local"
  rsync -a --exclude=_server --exclude=.git "$from/" "$root/web/src/custom-apps/local/"
  for f in "$from"/_server/*.go; do
    if [ -e "$f" ]; then cp "$f" "$root/server/custom_local_$(basename "$f")"; fi
  done
}

# custom_unstage <root>: removes what custom_stage put there.
custom_unstage() {
  rm -rf "$1/web/src/custom-apps/local" "$1/server"/custom_local_*.go
}

# custom_list <web build> <binary>: the custom apps in a build, one a line: an
# app's slug, and the name of each file of custom server code. Read from the
# build itself, so it works for any release. Only the script index.html starts
# with counts for the web part: web/assets also holds files of earlier builds
# (release_link_assets), which say nothing about this one.
custom_list() {
  local web=$1 binary=$2 entry
  {
    entry=$(sed -n 's/.*<script[^>]* src="\([^"]*\)".*/\1/p' "$web/index.html" 2>/dev/null | head -n 1) || true
    if [ -n "$entry" ] && [ -f "$web$entry" ]; then
      LC_ALL=C grep -oE "slug:[\`\"'][a-z0-9-]+[\`\"']" "$web$entry" | LC_ALL=C sed -E "s/^slug:.(.*).$/\1/" || true
    fi
    if [ -f "$binary" ]; then
      LC_ALL=C grep -aoE '/custom_local_[A-Za-z0-9_.-]+\.go' "$binary" | sed 's|^/custom_local_||' || true
    fi
  } | LC_ALL=C sort -u
}

# custom_verify <root> <binary>: everything in the checkout must be found in
# the build made from it. Otherwise custom_list no longer understands what
# the build tools write, and the guard on the server would see nothing.
custom_verify() {
  local root=$1 binary=$2 found f name lost=""
  found=$(custom_list "$root/web/dist" "$binary")
  for f in "$root"/web/src/custom-apps/*/manifest.js "$root"/web/src/custom-apps/local/*/manifest.js; do
    [ -e "$f" ] || continue
    name=$(basename "$(dirname "$f")")
    if ! grep -qxF -- "$name" <<<"$found"; then lost+=" $name"; fi
  done
  for f in "$root/server"/custom_local_*.go; do
    case "$f" in *_test.go) continue ;; esac
    [ -e "$f" ] || continue
    name=$(basename "$f")
    name=${name#custom_local_}
    # A file with no function in it leaves no name in the binary.
    grep -q '^func ' "$f" || continue
    if ! grep -qxF -- "$name" <<<"$found"; then lost+=" $name"; fi
  done
  if [ -n "$lost" ]; then
    echo "these custom apps are in the checkout but not found in the build:$lost (custom_list in deploy/custom-apps.sh)" >&2
    return 1
  fi
}
