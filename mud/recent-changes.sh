#!/bin/bash
# Write the lists of recent changes that the game shows under its message of the
# day: lib/text/changes for players and lib/text/ichanges for immortals.
#
#   recent-changes.sh          at a start, from launch.sh
#   recent-changes.sh <clone>  at a copyover, from src/copyover_update.c, with
#                              the clone that the new game was built from
#
# At a start, a checkout knows its own history; the image has no .git (and
# Coolify deletes it before building), so there the history comes from GitHub,
# the same public repository that `copyover` pulls from. Coolify names the
# deployed commit in SOURCE_COMMIT, which keeps newer, undeployed commits off
# the lists. Only commits that touch mud/ or server/ count, not CI or deployment.
#
# A copyover replaces the game but not the web portal. So its lists have the
# commits to mud/ in the clone, and those to server/ only up to SOURCE_COMMIT;
# where that is not known, none.
#
# Commit subjects are written for developers, so a commit says what it means for
# players in "Players:" lines in its message, one entry each; an entry may go on
# in indented lines. "Players: none" keeps the commit off the list. A commit
# without such a line is listed by its subject. "Immortals:" lines work the same
# way for the immortals' list, except that a commit without one is not on it.
# See README.md.
#
# On any failure the previous lists stay in place and the exit status is not 0.
cd "$(dirname "$0")" || exit 1

# The newest commits to path $3, as seen from revision $2 of repository $1.
commits_to() {
  timeout 20 git -C "$1" rev-list --no-merges -50 "$2" -- "$3"
}

update_recent_changes() {
  local repo=${1:-..} tmp="" rev=HEAD web_rev=HEAD deployed=""
  local commits log
  if [ -z "${1:-}" ] && [ ! -e ../.git ]; then
    tmp=$(mktemp -d) || return 1
    repo=$tmp
    if ! GIT_TERMINAL_PROMPT=0 timeout 20 git clone -q --bare --depth 50 \
      --filter=blob:none --single-branch \
      https://github.com/BadPirate/port4kMUD.git "$tmp"; then
      rm -rf "$tmp"
      return 1
    fi
  fi
  if [ -n "${SOURCE_COMMIT:-}" ] &&
    timeout 10 git -C "$repo" cat-file -e "$SOURCE_COMMIT^{commit}" 2>/dev/null; then
    deployed=$SOURCE_COMMIT
  fi
  if [ -n "${1:-}" ]; then
    web_rev=$deployed
  elif [ -n "$tmp" ] && [ -n "$deployed" ]; then
    rev=$deployed
    web_rev=$deployed
  fi

  commits=$(commits_to "$repo" "$rev" :/mud
    [ -z "$web_rev" ] || commits_to "$repo" "$web_rev" :/server)
  # --no-walk lists just these commits, newest first.
  [ -z "$commits" ] || log=$(printf '%s\n' "$commits" | sort -u |
    timeout 20 git -C "$repo" log --no-walk --stdin --date=format:'%d %b %Y' \
      --format='%x01[ %cd ] %x02%s%n%b')
  [ -z "$tmp" ] || rm -rf "$tmp"
  [ -n "$log" ] || return 1

  # Nothing for the immortals is normal, not a failure.
  write_changes Immortals "Most recent changes for immortals:" \
    lib/text/ichanges "$log" || true
  write_changes Players "Most recent changes:" lib/text/changes "$log"
}

# write_changes <label> <heading> <file> <log>: write the list of the entries
# that the commits in the log have under "<label>:".
write_changes() {
  local label=$1 heading=$2 out=$3 log=$4 list

  # \001 starts a commit, \002 ends its date.
  list=$(printf '%s\n' "$log" | LC_ALL=C awk -v label="$label:" '
    function finish(   i) {
      if (!notes && subject != "" && label == "Players:") note[++notes] = subject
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
    index($0, label) == 1 {
      $0 = substr($0, length(label) + 1)
      sub(/^[ \t]+/, "")
      note[++notes] = $0; open = 1
      next
    }
    open && /^[ \t]+[^ \t]/ { sub(/^[ \t]+/, ""); note[notes] = note[notes] " " $0; next }
    { open = 0 }
    END { finish() }')
  [ -n "$list" ] || return 1

  # Drop anything a telnet client may not show, keep "&x" from being read as a
  # colour code, and indent the lines an entry goes on in, as in the motd.
  {
    printf '\n%s\n' "$heading"
    printf '%s\n' "$list" | LC_ALL=C tr -cd '\n\040-\176' |
      sed -e 's/&\([^ ]\)/\& \1/g' | fold -s -w 76 |
      sed -e 's/ *$//' -e '/^\[ .* \] /!s/^/  /'
  } > "$out.new" && mv "$out.new" "$out"
}

update_recent_changes "$@"
