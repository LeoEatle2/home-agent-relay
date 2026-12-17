#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
"${OPENSSL:-openssl}" req -new -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
  -days 1 -subj /CN=home-relay -addext "subjectAltName=IP:127.0.0.1" -addext 'basicConstraints=critical,CA:FALSE' \
  -keyout "$tmp/tls.key" -out "$tmp/tls.crt"
node test/tls.mjs "$tmp/tls.crt" "$tmp/tls.key"
