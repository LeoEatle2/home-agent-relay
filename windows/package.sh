#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
: "${RELAY_DIR:?Missing RELAY_DIR}"
: "${OUT:?Set OUT to an absolute zip filename}"
[[ "$OUT" = /* && ! -e "$OUT" ]] || exit 1
umask 077
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
cp protocol.mjs sessions.mjs agents.mjs cli.mjs desktop.mjs desktop.ps1 relay.mjs worker.mjs server.mjs updates.mjs coordinator.mjs control.mjs windows/pair.mjs windows/check.mjs "$stage/"
awk '{printf "%s\r\n", $0}' windows/Start.cmd > "$stage/Start.cmd"
awk '{printf "%s\r\n", $0}' windows/Check.cmd > "$stage/Check.cmd"
cd "$stage"
node pair.mjs pack
zip -q "$OUT" *.mjs desktop.ps1 *.cmd pair.json endpoint.json
