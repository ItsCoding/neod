#!/usr/bin/env bash
# Spike S3 (Mac side): does a forced-command key get any port forwarding through the unlock ssh? (a local forward was opened by mac-boot-locked.sh on 18999)
curl -sk --max-time 8 https://127.0.0.1:18999/status
echo "curl through the forward: rc=$? (0 + a body would mean the forward works)"
pkill -f "18999:127.0.0.1:443" || true
echo "forward ssh killed"
