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

# Write the lists of recent changes that the game shows under its message of the
# day, one for players and one for immortals. A copyover runs the same script.
# It must not stop the game from starting.
echo "===== Updating the lists of recent changes ====="
mud/recent-changes.sh || echo "Could not read the recent changes; keeping the previous lists"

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
