#!/bin/bash
# Stands in for the lock page certificate that neo copies from Caddy (no gateway, no ACME in QEMU: MUST-PROVE S12). A self-signed pair for the panel
# name in /etc/neo/unlock-tls (root:neo-unlock, 0640), valid 90 days, like what neo's helper writes.
set -euo pipefail
name="${1:-neo.lab.test}"
dir=/etc/neo/unlock-tls
install -d -m 0750 -o root -g neo-unlock "$dir"
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 90 -subj "/CN=$name" -addext "subjectAltName=DNS:$name,IP:10.0.2.15" -keyout "$dir/key.pem" -out "$dir/cert.pem" 2>/dev/null
chown root:neo-unlock "$dir/key.pem" "$dir/cert.pem"
chmod 0640 "$dir/key.pem" "$dir/cert.pem"
ls -l "$dir"
