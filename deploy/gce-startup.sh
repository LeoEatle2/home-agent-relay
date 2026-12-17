#!/bin/bash
# Dedicated Debian 13 VM. No credentials in metadata except random token hashes.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
app=/opt/home-relay
if [ -e "$app/installed" ]; then exit 0; fi
meta() {
  curl --noproxy '*' -fsS --retry 5 -H 'Metadata-Flavor: Google' "http://metadata.google.internal/computeMetadata/v1/instance/$1"
}
ip=$(meta network-interfaces/0/access-configs/0/external-ip)
[[ "$ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]
apt-get -o Acquire::Retries=5 update -qq
apt-get -o Acquire::Retries=5 install -y --no-install-recommends openssl xz-utils ca-certificates
install -d -m 755 "$app"
cd "$app"
meta attributes/relay-bundle | base64 -d | tar -xz --no-same-owner
meta attributes/relay-hashes > server.json
chmod 600 server.json
curl -fsS --retry 5 https://nodejs.org/dist/v24.24.0/node-v24.24.0-linux-x64.tar.xz -o node.tar.xz
echo 'e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17  node.tar.xz' | sha256sum -c -
tar -xJf node.tar.xz --strip-components=2 node-v24.24.0-linux-x64/bin/node
rm node.tar.xz
openssl req -new -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -noenc \
  -days 365 -subj /CN=home-relay -addext "subjectAltName=IP:$ip" -addext 'basicConstraints=critical,CA:FALSE' \
  -keyout tls.key -out tls.crt
chmod 600 tls.key
sed 's|ExecStart=/usr/bin/node|ExecStart=/opt/home-relay/node|' deploy/home-relay.service >/etc/systemd/system/home-relay.service
mkdir -p /etc/systemd/system/home-relay.service.d
cat >/etc/systemd/system/home-relay.service.d/https.conf <<'UNIT'
[Service]
LoadCredential=tls.key:/opt/home-relay/tls.key
LoadCredential=tls.crt:/opt/home-relay/tls.crt
Environment=RELAY_TLS=1
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
UNIT
systemctl daemon-reload
systemctl enable home-relay.service
systemctl restart home-relay.service
code=$(curl --noproxy '*' -sS --retry 6 --retry-connrefused --cacert tls.crt --connect-to "$ip:443:127.0.0.1:443" -o /dev/null -w '%{http_code}' "https://$ip/next")
test "$code" = 401
touch installed
echo "HOME_RELAY_CERT $(base64 -w0 tls.crt)" >/dev/ttyS0
