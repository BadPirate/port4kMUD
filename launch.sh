#!/bin/bash
# Launch script for Port4kMUD - Handles both MUD server and web interface startup
set -e

echo "===== Starting Port4kMUD Launch Script ====="

# Create required directories for MUD operation
echo "===== Setting up MUD directories ====="
mkdir -p mud/log
mkdir -p mud/lib/text
mkdir -p mud/lib/world/zon
# The web portal's accounts database lives here too, on the same persistent
# volume, so accounts survive a redeploy (see COOLIFY.md).
mkdir -p mud/lib/etc

# Seed the persistent volume the first time it comes up empty. The image ships
# the initial game data as mud/lib-dist rather than mud/lib, because a copy at
# mud/lib would be shadowed by the volume mounted over it.
if [ ! -f mud/lib/text/motd ]; then
  echo "Initializing MUD data files..."
  if [ -d mud/lib-dist ]; then
    cp -r mud/lib-dist/* mud/lib/
  fi
fi

# Write the list of recent changes that the game shows under its message of the
# day. A checkout knows its own history; the image has no .git (and Coolify
# deletes it before building), so there the history comes from GitHub, the same
# public repository that `copyover` pulls from. Coolify names the deployed
# commit in SOURCE_COMMIT, which keeps newer, undeployed commits off the list.
# Only commits that touch mud/ or server/ count, not CI or deployment.
#
# Commit subjects are written for developers, so a commit says what it means for
# players in "Players:" lines in its message, one entry each; an entry may go on
# in indented lines. "Players: none" keeps the commit off the list. A commit
# without such a line is listed by its subject. See mud/README.md.
#
# Nothing here may stop the game from starting: on any failure the list from the
# previous start stays in place.
update_recent_changes() {
  local out=mud/lib/text/changes repo=. tmp="" rev=HEAD log list
  if [ ! -e .git ]; then
    tmp=$(mktemp -d) || return 1
    repo=$tmp
    if ! GIT_TERMINAL_PROMPT=0 timeout 20 git clone -q --bare --depth 50 \
      --filter=blob:none --single-branch \
      https://github.com/BadPirate/port4kMUD.git "$tmp"; then
      rm -rf "$tmp"
      return 1
    fi
    if [ -n "${SOURCE_COMMIT:-}" ] &&
      timeout 10 git -C "$repo" cat-file -e "$SOURCE_COMMIT^{commit}" 2>/dev/null; then
      rev=$SOURCE_COMMIT
    fi
  fi
  log=$(timeout 20 git -C "$repo" log --no-merges -50 --date=format:'%d %b %Y' \
    --format='%x01[ %cd ] %x02%s%n%b' "$rev" -- mud server)
  [ -z "$tmp" ] || rm -rf "$tmp"
  [ -n "$log" ] || return 1

  # \001 starts a commit, \002 ends its date.
  list=$(printf '%s\n' "$log" | LC_ALL=C awk '
    function finish(   i) {
      if (!notes && subject != "") note[++notes] = subject
      for (i = 1; i <= notes; i++)
        if (tolower(note[i]) !~ /^(none\.?)?$/ && shown++ < 5) print date note[i]
      notes = open = 0
    }
    { sub(/[ \t\r]+$/, "") }
    /^\001/ {
      finish()
      split(substr($0, 2), part, "\002")
      date = part[1]; subject = part[2]
      sub(/ \(#[0-9]+\)$/, "", subject)
      next
    }
    /^Players:/ { sub(/^Players:[ \t]*/, ""); note[++notes] = $0; open = 1; next }
    open && /^[ \t]+[^ \t]/ { sub(/^[ \t]+/, ""); note[notes] = note[notes] " " $0; next }
    { open = 0 }
    END { finish() }')
  [ -n "$list" ] || return 1

  # Drop anything a telnet client may not show, keep "&x" from being read as a
  # colour code, and indent the lines an entry goes on in, as in the motd.
  {
    printf '\nMost recent changes:\n'
    printf '%s\n' "$list" | LC_ALL=C tr -cd '\n\040-\176' |
      sed -e 's/&\([^ ]\)/\& \1/g' | fold -s -w 76 |
      sed -e 's/ *$//' -e '/^\[ .* \] /!s/^/  /'
  } > "$out.new" && mv "$out.new" "$out"
}
echo "===== Updating the list of recent changes ====="
update_recent_changes || echo "Could not read the recent changes; keeping the previous list"

# This script stays PID 1 and gets the SIGTERM a redeploy sends. The game goes
# first, while the web client can still show its players the warning; it warns
# everybody, saves them and exits. The same happens if the web app dies.
MUD_PID=""
WEB_PID=""
UPDATER_PID=""
stop_all() {
  trap - TERM INT
  if [ -n "$UPDATER_PID" ]; then
    kill -TERM "$UPDATER_PID" 2>/dev/null || true
  fi
  if [ -n "$MUD_PID" ] && kill -TERM "$MUD_PID" 2>/dev/null; then
    echo "===== Waiting for the MUD to warn and save its players ====="
    wait "$MUD_PID" || true
  fi
  if [ -n "$WEB_PID" ]; then
    kill -TERM "$WEB_PID" 2>/dev/null || true
  fi
}
trap stop_all EXIT
trap 'exit 0' TERM INT

# With AUTO_COPYOVER_BRANCH set, a merge to that branch that changes the source
# of the game reaches the players without a redeploy: it is built here, next to
# the running game, which then copies over into the new program (see
# copyover_check_update in mud/src/act.wizard.c). A merge that changes one of
# REDEPLOY_PATHS is left alone, because Coolify redeploys for it and the new
# image brings the game along. Keep that list equal to the Watch Paths in
# COOLIFY.md. As with a redeploy, mud/lib is never touched.
REDEPLOY_PATHS="server Dockerfile .dockerignore launch.sh"
GAME_PATHS="mud/src mud/configure.in mud/Makefile.in"
UPDATE_INTERVAL=60

# Build the source of commit $2, checked out in $1, and offer it to the game.
build_update() {
  local src=$1/mud
  mkdir -p "$src/bin" &&
    (cd "$src" && autoconf && ./configure && nice make -C src) \
      > /tmp/port4k-update-build.log 2>&1 || return 1
  # Does it load the world that is really there? This only reads, and exits.
  (cd mud && timeout 120 "$src/bin/circle" -c) \
    >> /tmp/port4k-update-build.log 2>&1 || return 1
  # The new program reads the list of changes when it starts.
  SOURCE_COMMIT=$2 update_recent_changes ||
    echo "Could not read the recent changes; keeping the previous list"
  # The rename makes it appear in one piece.
  cp "$src/bin/circle" mud/bin/circle.tmp &&
    chmod 755 mud/bin/circle.tmp &&
    mv mud/bin/circle.tmp mud/bin/circle.new
}

watch_for_updates() {
  local branch=$AUTO_COPYOVER_BRANCH url=https://github.com/BadPirate/port4kMUD.git
  local running="" seen="" head repo
  export GIT_TERMINAL_PROMPT=0
  # What this container was built from. Without it, assume the newest commit.
  if [[ "${SOURCE_COMMIT:-}" =~ ^[0-9a-f]{40}$ ]]; then
    running=$SOURCE_COMMIT
  fi
  while :; do
    head=$(timeout 30 git ls-remote "$url" "refs/heads/$branch" | cut -f1) || head=""
    [ -n "$running" ] || running=$head
    if [ -n "$head" ] && [ "$head" != "$running" ] && [ "$head" != "$seen" ]; then
      if repo=$(mktemp -d /tmp/port4k-update-XXXXXX) && git init -q "$repo" &&
        timeout 300 git -C "$repo" fetch -q --depth 1 "$url" "$running" "$head"; then
        seen=$head
        if ! git -C "$repo" diff --quiet "$running" "$head" -- $REDEPLOY_PATHS; then
          echo "Update $head changes more than the game; leaving it to a redeploy"
          running=$head
        elif git -C "$repo" diff --quiet "$running" "$head" -- $GAME_PATHS; then
          running=$head
        elif echo "Building update $head of the game" &&
          git -C "$repo" checkout -q "$head" -- mud && build_update "$repo" "$head"; then
          echo "Built update $head; the game copies over into it"
          running=$head
        else
          # "running" stays, so the next merge tries this change again too.
          echo "Update $head does not build or start; the game goes on as it is:"
          tail -n 20 /tmp/port4k-update-build.log
        fi
      else
        echo "Could not fetch update $head; trying again"
      fi
      rm -rf "$repo"
    fi
    sleep "$UPDATE_INTERVAL"
  done
}

echo "===== Starting MUD Server ====="
# Start the MUD server and redirect output to log file
cd mud
# Run the MUD on port 4000 as CircleMUD expects
bin/circle 4000 > >(sed 's/^/MUD: /') 2> >(sed 's/^/MUDERR: /' >&2) &
MUD_PID=$!
echo "MUD server started with PID: $MUD_PID"
cd ..

# Give the MUD server a moment to initialize
sleep 5

if [ -n "${AUTO_COPYOVER_BRANCH:-}" ]; then
  echo "===== Watching branch $AUTO_COPYOVER_BRANCH for updates of the game ====="
  watch_for_updates > >(sed -u 's/^/UPDATE: /') 2>&1 &
  UPDATER_PID=$!
fi

echo "===== Starting Web Interface ====="
# Start the web app, which will be the primary process
cd server
echo "===== Applying portal database migrations ====="
# Called through node_modules/.bin rather than `yarn prisma:migrate` so the
# production image needs nothing from yarn at boot.
./node_modules/.bin/prisma migrate deploy
echo "Starting web interface on port $PORT"
# Run directly rather than through `yarn start`, which would swallow the SIGTERM
# from stop_all. NODE_ENV=production is set in the image.
node dist/server.js &
WEB_PID=$!
# The container lives as long as the web app does, and ends with its status.
wait "$WEB_PID"
