#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'if [ -n "${pid:-}" ]; then kill "$pid" 2>/dev/null || true; fi; rm -rf "$tmp"' EXIT
export RELAY_DIR="$tmp/private"
export PORT="${PORT:-18787}"
mkdir "$tmp/work"
node relay.mjs init "http://127.0.0.1:$PORT"
node relay.mjs server > "$tmp/server.log" &
pid=$!
sleep 1
kill -0 "$pid"
task() {
  id=$(node relay.mjs send demo "$1")
  node relay.mjs worker "$tmp/work" --auto-read --once >&2
  node relay.mjs get "$id"
}
word="rain-$(date +%s)"
first=$(task "No tools. Remember this token $word and reply only OK.")
second=$(task "No tools. Reply only with the exact token from the previous message.")
printf '%s\n' "$first" "$second"
test "$second" = "$word"
