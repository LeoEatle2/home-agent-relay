#!/bin/sh
# Prepare an upgrade for an already paired PC. Never copy tokens or private keys.
set -eu
cd "$(dirname "$0")/.."
: "${RELAY_DIR:?Set RELAY_DIR to the Mac configuration directory}"
: "${OUT:?Set OUT to a new absolute zip filename}"
case "$OUT" in /*.zip) ;; *) exit 1 ;; esac
test ! -e "$OUT"
umask 077
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
key=$(node relay.mjs sender-key)
cp relay.mjs protocol.mjs sessions.mjs agents.mjs cli.mjs worker.mjs server.mjs updates.mjs control.mjs relay-display.mjs windows/check.mjs "$stage/"
node --input-type=module -e '
import {readFileSync,writeFileSync} from "node:fs"
import {join} from "node:path"
const {url,ca}=JSON.parse(readFileSync(join(process.env.RELAY_DIR,"sender.json")))
writeFileSync(join(process.argv[1],"endpoint.json"),JSON.stringify({url,ca}))
' "$stage"
sed "s/__PUBLIC_KEY__/$key/g" windows/Start-Full.cmd.in | awk '{printf "%s\r\n",$0}' > "$stage/Start-Full.cmd"
cp windows/Relay-Recovery.ps1 "$stage/"
cd "$stage"
zip -q "$OUT" *.mjs Relay-Recovery.ps1 endpoint.json Start-Full.cmd
