#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
: "${PROJECT:?Set PROJECT}"
: "${RELAY_DIR:?Set RELAY_DIR}"
umask 077
gcloud --project="$PROJECT" compute instances get-serial-port-output home-relay --zone=us-central1-a --port=1 \
  | sed -n 's/^.*HOME_RELAY_CERT \([A-Za-z0-9+\/=]*\).*$/\1/p' | tail -1 | node --input-type=module -e '
import {readFileSync,writeFileSync} from "node:fs"
import {X509Certificate} from "node:crypto"
import {api} from "./protocol.mjs"
const ca=Buffer.from(readFileSync(0,"utf8").trim(),"base64").toString()
if (!ca) throw Error("No certificate on serial port yet")
const cert=new X509Certificate(ca)
const dir=process.env.RELAY_DIR
const configs=["sender","home"].map(role => {
  const path=dir+"/"+role+".json"
  const config=JSON.parse(readFileSync(path))
  if (!cert.checkIP(new URL(config.url).hostname)) throw Error("Unexpected certificate IP")
  if (config.ca && config.ca!==ca) throw Error("Unexpected certificate change")
  return {path,config:{...config,ca}}
})
await api(configs[1].config,"/next")
for (const {path,config} of configs) writeFileSync(path,JSON.stringify(config,null,2),{mode:0o600})
console.log("Verified HTTPS and home authentication",cert.validTo)
'
