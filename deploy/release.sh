# shellcheck shell=bash
# Releases of the app on the server. Sourced by install.sh (bash, GNU tools);
# tests/deploy-release.sh runs the same functions against a scratch directory.
#
#   $OPT/releases/<id>/bin/opensuite     the binary
#   $OPT/releases/<id>/web/              the web build
#   $OPT/releases/<id>/dist-headless/    the content engine
#   $OPT/current -> releases/<id>        what systemd runs and nginx serves
#
# A deploy stages its build as a new release beside the running one, points
# "current" at it in one step, restarts the app and asks its health route.
# If the app does not come up healthy, "current" and the settings file go
# back to what they were, the app is restarted, and the deploy fails.
#
# The caller sets OPT and SETTINGS (the settings file), and says how the app
# is run on this machine:
#   app_ensure <changed>   restart the app if changed is 1, else make sure it runs
#   app_pid                print the running app's process id, or nothing

: "${OPT:?release.sh needs OPT}" "${SETTINGS:?release.sh needs SETTINGS}"
# shellcheck source=deploy/custom-apps.sh
. "$(dirname "${BASH_SOURCE[0]}")/custom-apps.sh"
RELEASES_KEPT=5
# How long the files of earlier builds stay reachable for pages still open on them.
ASSET_DAYS=14
HEALTH_URL=${HEALTH_URL:-http://127.0.0.1:8600/api/health}
HEALTH_WAIT=${HEALTH_WAIT:-45}    # seconds the app has to become healthy
HEALTH_SETTLE=${HEALTH_SETTLE:-3} # and then to stay up, as the same process

# --- settings: kept as they were until the release is accepted ---

# settings_save keeps the settings as they are before this deploy merges into
# them. A copy left by a deploy that was killed half way holds the last
# settings that were accepted, so those are put back first.
settings_save() {
  if settings_restore; then
    echo "the last deploy did not finish: its settings were taken back" >&2
  fi
  if [ -f "$SETTINGS" ]; then cp -p "$SETTINGS" "$SETTINGS.before"; fi
}

# settings_changed: did this deploy change the settings?
settings_changed() { ! cmp -s "$SETTINGS" "$SETTINGS.before"; }

# settings_restore puts the saved settings back; false when there was
# nothing to put back.
settings_restore() {
  [ -f "$SETTINGS.before" ] || return 1
  mv "$SETTINGS.before" "$SETTINGS"
}

settings_commit() { rm -f "$SETTINGS.before"; }

# --- releases ---

# release_current prints the id "current" points at, or nothing.
release_current() {
  local target
  target=$(readlink "$OPT/current" 2>/dev/null) || return 0
  basename "$target"
}

# release_point <id>: "current" becomes that release, with no moment in
# which it is missing.
release_point() {
  ln -sfn "releases/$1" "$OPT/current.new"
  mv -T "$OPT/current.new" "$OPT/current"
}

# release_hash <bundle> names a build by everything in it.
release_hash() {
  (cd "$1" && {
    sha256sum opensuite
    find web dist-headless -type f -print0 | sort -z | xargs -0 sha256sum
  }) | sha256sum | cut -c1-12
}

# release_link_assets <from> <to>: the files under web/assets of one release
# that another lacks are linked into it. /assets/ is served as unchanging,
# and a page opened on an earlier build asks for that build's files when it
# first uses a part of the app, so they stay reachable for ASSET_DAYS after
# the last build that had them (a link keeps the file's date).
release_link_assets() {
  local from=$OPT/releases/$1/web/assets to=$OPT/releases/$2/web/assets f
  [ -d "$from" ] || return 0
  (cd "$from" && find . -type f -mtime "-$ASSET_DAYS" -print0) | while IFS= read -r -d '' f; do
    [ -e "$to/$f" ] && continue
    mkdir -p "$(dirname "$to/$f")"
    ln "$from/$f" "$to/$f"
  done
}

# release_adopt: an installation made before releases has its build straight
# under $OPT (bin/, web/, dist-headless/). It becomes the first release, so
# the first deploy with releases has something to go back to. The old paths
# stay until that deploy is accepted (release_forget_legacy), because the
# running app and nginx still read them.
release_adopt() {
  if [ -L "$OPT/current" ] || [ ! -x "$OPT/bin/opensuite" ]; then return 0; fi
  local dir=$OPT/releases/00000000-000000-adopted part
  rm -rf "$dir.new"
  mkdir -p "$dir.new"
  for part in bin web dist-headless; do
    if [ -d "$OPT/$part" ]; then cp -a "$OPT/$part" "$dir.new/"; fi
  done
  rm -rf "$dir"
  mv "$dir.new" "$dir"
  release_point 00000000-000000-adopted
}

release_forget_legacy() {
  if [ -L "$OPT/current" ]; then rm -rf "${OPT:?}/bin" "${OPT:?}/web" "${OPT:?}/dist-headless"; fi
}

# release_guard <bundle> [names]: refuses a build without a custom app, or a
# file of custom server code, that the running release has. Such a build comes
# up healthy, and the people who use the app find it gone. Names (comma-
# separated, from OS_REMOVE_APPS) are the ones to be taken away on purpose.
# Run before anything is changed.
release_guard() {
  local bundle=$1 allowed=,${2:-}, running=$OPT/current had has name missing=""
  # An installation from before releases has its build straight under $OPT.
  if [ ! -L "$running" ]; then running=$OPT; fi
  had=$(custom_list "$running/web" "$running/bin/opensuite")
  has=$(custom_list "$bundle/web" "$bundle/opensuite")
  while IFS= read -r name; do
    if [ -z "$name" ] || grep -qxF -- "$name" <<<"$has"; then continue; fi
    case "$allowed" in
      *",$name,"*) echo "custom apps: $name is removed, as asked" ;;
      *) missing+="  $name"$'\n' ;;
    esac
  done <<<"$had"
  [ -n "$missing" ] || return 0
  {
    echo "this build lacks custom apps that the running release has, so nothing was changed:"
    printf '%s' "$missing"
    echo "Deploy with OS_CUSTOM_APPS=<folder of the private apps>. Only if they are to be"
    echo "removed, name each of them in OS_REMOVE_APPS (comma-separated)."
  } >&2
  return 1
}

# release_stage <bundle>: the build deploy.sh shipped (opensuite, web/,
# dist-headless/) becomes a release, not yet in use. Sets RELEASE to its id,
# RELEASE_PREVIOUS to the one in use, and RELEASE_NEW to 0 when the build is
# the one already in use (nothing is staged then).
release_stage() {
  local bundle=$1 hash dir f
  for f in opensuite web/index.html web/sw.js dist-headless/engine.mjs; do
    if [ ! -f "$bundle/$f" ]; then
      echo "the build is incomplete: $bundle/$f is missing" >&2
      return 1
    fi
  done
  hash=$(release_hash "$bundle")
  RELEASE_PREVIOUS=$(release_current)
  if [ "${RELEASE_PREVIOUS##*-}" = "$hash" ]; then
    RELEASE=$RELEASE_PREVIOUS RELEASE_NEW=0
    return 0
  fi
  RELEASE=$(date -u +%Y%m%d-%H%M%S)-$hash RELEASE_NEW=1
  dir=$OPT/releases/$RELEASE
  rm -rf "$dir.new"
  mkdir -p "$dir.new/bin"
  install -m 755 "$bundle/opensuite" "$dir.new/bin/opensuite"
  cp -a "$bundle/web" "$bundle/dist-headless" "$dir.new/"
  mv "$dir.new" "$dir"
  if [ -n "$RELEASE_PREVIOUS" ]; then release_link_assets "$RELEASE_PREVIOUS" "$RELEASE"; fi
}

# release_healthy: the app answers its health route within HEALTH_WAIT
# seconds, and a moment later still does, as the same process. A build that
# starts, answers and dies is started again by systemd every two seconds and
# would otherwise pass between two deaths.
release_healthy() {
  local i pid
  for ((i = 0; i < HEALTH_WAIT; i++)); do
    if curl -fsS -m 3 -o /dev/null "$HEALTH_URL" 2>/dev/null; then
      pid=$(app_pid)
      sleep "$HEALTH_SETTLE"
      if [ -n "$pid" ] && [ "$(app_pid)" = "$pid" ] && curl -fsS -m 3 -o /dev/null "$HEALTH_URL" 2>/dev/null; then
        return 0
      fi
    else
      sleep 1
    fi
  done
  return 1
}

# release_activate <changed>: put the staged release in use (changed is 1
# when the settings or anything else the app reads changed, so it restarts
# even on the same build). Fails after putting everything back when the app
# does not come up healthy.
release_activate() {
  local changed=$1
  if [ "$RELEASE_NEW" = 1 ]; then
    release_point "$RELEASE"
    changed=1
  fi
  if app_ensure "$changed" && release_healthy; then
    settings_commit
    release_prune
    return 0
  fi
  echo "the app is not healthy on release $RELEASE (asked $HEALTH_URL for ${HEALTH_WAIT}s)" >&2
  release_rollback
  return 1
}

# release_rollback: the previous release and the previous settings, again.
release_rollback() {
  local restored=0
  if settings_restore; then restored=1; fi
  if [ "$RELEASE_NEW" = 1 ]; then
    if [ -z "$RELEASE_PREVIOUS" ]; then
      echo "there is no earlier release to go back to; release $RELEASE stays in place" >&2
      return 0
    fi
    # A page that started on the failed build in the meantime still finds
    # its files; its service worker is offered the previous build like any
    # other update (web/src/lib/update.js).
    release_link_assets "$RELEASE" "$RELEASE_PREVIOUS"
    release_point "$RELEASE_PREVIOUS"
    rm -rf "$OPT/releases/$RELEASE"
  elif [ "$restored" = 0 ]; then
    echo "this deploy changed neither the build nor the settings, so there is nothing to put back" >&2
    return 0
  fi
  if app_ensure 1 && release_healthy; then
    echo "rolled back: release $(release_current) with the settings from before this deploy is running and healthy" >&2
  else
    echo "rolled back to release $(release_current) and the settings from before this deploy, but the app is still not healthy" >&2
  fi
}

# release_prune keeps the release in use and the newest others, RELEASES_KEPT
# in all, and clears away what an interrupted staging left.
release_prune() {
  local current dirs i id kept=1
  current=$(release_current)
  rm -rf "$OPT"/releases/*.new
  dirs=("$OPT"/releases/*)
  for ((i = ${#dirs[@]} - 1; i >= 0; i--)); do
    id=$(basename "${dirs[i]}")
    [ "$id" = "$current" ] && continue
    kept=$((kept + 1))
    if [ "$kept" -gt "$RELEASES_KEPT" ]; then rm -rf "${dirs[i]}"; fi
  done
}
