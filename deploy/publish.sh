#!/bin/bash
# Run on the paired Mac. With --push this is the entire push, CI and release flow.
set -euo pipefail
cd "$(dirname "$0")/.."
export RELAY_DIR="${RELAY_DIR:-$HOME/.home-relay}"
rev=$(git rev-parse HEAD)
test -z "$(git status --porcelain)"
if [ "${1:-}" = --push ]; then git push origin HEAD:refs/heads/main; fi
repo=LeoEatle2/home-agent-relay
head_matches() { test "$(gh api "repos/$repo/commits/main" --jq .sha)" = "$rev"; }
head_matches
for attempt in {1..18}; do
  id=$(gh run list --repo "$repo" --workflow 'Relay tests' --branch main --event push --commit "$rev" --limit 1 --json databaseId --jq '.[0].databaseId // empty')
  if [ -n "$id" ]; then break; fi
  sleep 5
done
test -n "$id"
gh run watch "$id" --repo "$repo" --exit-status --interval 10
test "$(gh run view "$id" --repo "$repo" --json conclusion,headSha --jq '.conclusion+" "+.headSha')" = "success $rev"
head_matches
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
git archive "$rev" | tar -xf - -C "$stage"
cd "$stage"
node --input-type=module - "$rev" <<'JS'
import {readFileSync} from "node:fs";
import {api} from "./protocol.mjs";
import {senderKey,publicId} from "./sessions.mjs";
import {bundle,validate} from "./updates.mjs";
const dir=process.env.RELAY_DIR;
const sender=JSON.parse(readFileSync(dir+"/sender.json"));
const key=senderKey(dir);
const envelope=bundle(".",process.argv[2],key);
validate(envelope,publicId(key));
await api(sender,"/release",envelope);
const current=validate(await api(sender,"/release"),publicId(key));
if(current.seq!==envelope.seq||current.revision!==process.argv[2])throw Error("Release readback mismatch");
console.log("Published and verified",current.revision);
JS
