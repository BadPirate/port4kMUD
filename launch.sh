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
# Only the game and the web client count, not CI or documentation.
#
# Nothing here may stop the game from starting: on any failure the list from the
# previous start stays in place.
update_recent_changes() {
  local out=mud/lib/text/changes repo=. tmp="" rev=HEAD log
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
  log=$(timeout 20 git -C "$repo" log --no-merges -5 --date=format:'%d %b %Y' \
    --format='[ %cd ] %s' "$rev" -- mud server)
  [ -z "$tmp" ] || rm -rf "$tmp"
  [ -n "$log" ] || return 1

  # Drop pull request numbers and anything a telnet client may not show, and
  # keep "&x" from being read as a colour code.
  {
    printf '\nMost recent changes:\n'
    printf '%s\n' "$log" | LC_ALL=C tr -cd '\n\040-\176' |
      sed -e 's/ (#[0-9]*)$//' -e 's/&\([^ ]\)/\& \1/g' | fold -s -w 78
  } > "$out.new" && mv "$out.new" "$out"
}
echo "===== Updating the list of recent changes ====="
update_recent_changes || echo "Could not read the recent changes; keeping the previous list"

# This script stays PID 1 and gets the SIGTERM a redeploy sends. The game goes
# first, while the web client can still show its players the warning; it warns
# everybody, saves them and exits. The same happens if the web app dies.
MUD_PID=""
WEB_PID=""
stop_all() {
  trap - TERM INT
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
