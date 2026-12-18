#!/bin/bash
# Update this dedicated instance via its existing GCE startup mechanism.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${PROJECT:?Missing dedicated PROJECT}"
: "${RELAY_DIR:?Missing local RELAY_DIR}"
umask 077
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
function relay_compute() { gcloud --quiet --project="$PROJECT" compute instances "$@" --zone=us-central1-a; }
relay_compute describe home-relay --format=json >"$stage/instance.json"
gcloud --project="$PROJECT" compute addresses describe home-relay --region=us-central1 --format='value(address)' >"$stage/ip"
node --input-type=module - "$stage" <<'JS'
import {readFileSync} from 'node:fs';
const read = file=>readFileSync(process.argv[2]+"/"+file,"utf8");
const vm=JSON.parse(read("instance.json"));
const meta = Object.fromEntries(vm.metadata.items.map(m=>[m.key,m.value]));
const config=JSON.parse(readFileSync(process.env.RELAY_DIR+"/sender.json"));
const ip=new URL(config.url).hostname;
if(vm.status!=="RUNNING" || ip!==read("ip").trim()||vm.networkInterfaces[0].accessConfigs[0].natIP!==ip||!meta["relay-bundle"]||!meta["startup-script"]?.includes("HOME_RELAY_CERT")||vm.disks.some(d=>d.type!=="PERSISTENT"))throw Error("Unexpected VM");
JS
export COPYFILE_DISABLE=1
tar -czf "$stage/package.tgz" ./*.mjs deploy/home-relay.service
base64 <"$stage/package.tgz" | tr -d '\n' >"$stage/bundle"
shasum -a 256 "$stage/package.tgz"
relay_compute add-metadata home-relay --metadata-from-file="relay-bundle=$stage/bundle,startup-script=deploy/gce-startup.sh"
relay_compute stop home-relay
relay_compute start home-relay
