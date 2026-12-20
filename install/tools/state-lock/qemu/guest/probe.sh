#!/bin/bash
# What the guest looks like (run in the guest as root).
lsblk -o NAME,SIZE,TRAN,MODEL,SERIAL,PTTYPE,PARTLABEL
findmnt -no SOURCE,FSTYPE /
df -h / | tail -1
nproc
free -m | head -2
ip -4 addr show | grep inet
head -2 /etc/os-release
bash --version | head -1
cryptsetup --version
systemctl is-system-running || true
start=$(date +%s.%N)
dd if=/dev/zero bs=1M count=200 of=/tmp/x conv=fsync 2>&1 | tail -1
rm /tmp/x
echo "dd seconds: $(echo "$(date +%s.%N) - $start" | bc 2>/dev/null)"
openssl speed -evp aes-256-xts -seconds 2 2>&1 | tail -2
