#!/usr/bin/env bash
set -euo pipefail

mkdir -p /data/home /data/orca /data/certs
chmod 700 /data/home /data/orca /data/certs

PUBLIC_HOST="${ORCA_PUBLIC_HOST:-127.0.0.1}"
PORT="${ORCA_INTERNAL_PORT:-6768}"

# Generate persistent self-signed TLS cert when running in IP / self-signed WSS mode
if [ ! -f /data/certs/server.crt ] || [ ! -f /data/certs/server.key ]; then
  echo "[orca-cloud] Generating persistent TLS certificate for ${PUBLIC_HOST}..."
  SAN="DNS:localhost,IP:127.0.0.1"
  if [[ "$PUBLIC_HOST" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    SAN="${SAN},IP:${PUBLIC_HOST}"
  else
    SAN="${SAN},DNS:${PUBLIC_HOST}"
  fi
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 \
    -days 3650 -nodes \
    -keyout /data/certs/server.key \
    -out /data/certs/server.crt \
    -subj "/CN=${PUBLIC_HOST}" \
    -addext "subjectAltName=${SAN}" 2>/dev/null
  chmod 600 /data/certs/server.key
fi

FINGERPRINT="$(openssl x509 -in /data/certs/server.crt -noout -fingerprint -sha256 | cut -d= -f2)"
echo "=================================================================="
echo " Orca Cloud + Reverse Device Tunnel Ready"
echo " Public Host        : ${PUBLIC_HOST}"
echo " TLS SHA-256 Pin    : ${FINGERPRINT}"
echo "=================================================================="

exec /opt/orca-server/bin/orca-ide serve \
  --supervise \
  --bind 0.0.0.0 \
  --port "${PORT}" \
  --allow-public \
  --pairing-address "${PUBLIC_HOST}"
