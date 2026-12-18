#!/bin/bash
# Run only in a fresh dedicated project after checking billing and credits.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${PROJECT:?Set PROJECT to the dedicated project ID}"
: "${RELAY_DIR:?Set RELAY_DIR to a new absolute path for local secrets}"
[[ "$RELAY_DIR" = /* && ! -e "$RELAY_DIR" ]] || { echo 'Use a fresh key directory' >&2; exit 1; }
umask 077
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
export COPYFILE_DISABLE=1
tar -czf - relay.mjs worker.mjs protocol.mjs sessions.mjs agents.mjs cli.mjs desktop.mjs server.mjs updates.mjs coordinator.mjs control.mjs deploy/home-relay.service | base64 | tr -d '\n' > "$stage/bundle"
region=us-central1
zone=us-central1-a
gc() { gcloud --project="$PROJECT" compute "$@"; }
gc networks create home-relay --subnet-mode=custom
gc networks subnets create home-relay-subnet --network=home-relay --region="$region" --range=10.90.0.0/28
gc firewall-rules create home-relay-https --network=home-relay --target-tags=home-relay --allow=tcp:443 --source-ranges=0.0.0.0/0
gc addresses create home-relay --region="$region"
ip=$(gc addresses describe home-relay --region="$region" --format='value(address)')
[[ "$ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]
node relay.mjs init "https://$ip"
gc instances create home-relay --zone="$zone" --machine-type=e2-micro \
  --subnet=home-relay-subnet --address="$ip" --tags=home-relay \
  --boot-disk-type=pd-standard --boot-disk-size=12GB --image-project=debian-cloud --image-family=debian-13 \
  --no-service-account --no-scopes --shielded-secure-boot \
  --metadata=block-project-ssh-keys=TRUE \
  --metadata-from-file="startup-script=deploy/gce-startup.sh,relay-bundle=$stage/bundle,relay-hashes=$RELAY_DIR/server.json"
