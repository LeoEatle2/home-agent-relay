#!/bin/sh
# Uses your signed-in Codex CLI with a temporary read-only test workspace.
set -eu
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'if [ -n "${pid:-}" ]; then kill "$pid" 2>/dev/null || true; fi; rm -rf "$tmp"' EXIT
export RELAY_DIR="$tmp/private"
export PORT="${PORT:-18788}"
mkdir "$tmp/work"
node relay.mjs init "http://127.0.0.1:$PORT"
node relay.mjs server >"$tmp/server.log" &
pid=$!
key=$(node relay.mjs sender-key)
sleep 1
kill -0 "$pid"
consume() {
  node relay.mjs worker "$tmp/work" --trust-full "$key" --once
  node relay.mjs get "$1"
}
word="river-$(date +%s)"
id=$(node relay.mjs new vj --model gpt-6.3-astra --persistent --access read "No tools. Remember this token $word and reply only OK.")
consume "$id"
id=$(node relay.mjs follow vj "No tools. Reply only with the token from my last message.")
result=$(consume "$id")
echo "$result"
test "$(echo "$result" | tail -1)" = "$word"
