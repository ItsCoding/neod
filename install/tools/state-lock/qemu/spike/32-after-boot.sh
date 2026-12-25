#!/bin/bash
# Spike: inside the REAL system after switch_root (as root through vmssh --script). S2 (host tailscaled), S5 (NetworkManager hand-over), S9 (/run files).
echo "=== uptime / root / cmdline"
cut -d' ' -f1 /proc/uptime
findmnt -n -o SOURCE,FSTYPE /
cat /proc/cmdline
echo "=== S9: /run/neo-preboot after switch_root"
ls -la /run/neo-preboot 2>&1
stat -c '%a %U %n' /run/neo-preboot/* 2>&1
echo "--- spike.log:"
cat /run/neo-preboot/spike.log 2>&1
echo "--- attempts:"; cat /run/neo-preboot/attempts 2>&1
echo "--- opened:"; cat /run/neo-preboot/opened 2>&1; echo
findmnt -n -o TARGET,FSTYPE,OPTIONS /run
echo "=== S5: network after the hand-over"
ip -br a
ip route
nmcli -t -f GENERAL.STATE,IP4.ADDRESS,IP4.GATEWAY,GENERAL.CONNECTION device show enp0s2 2>&1
nmcli -t connection show --active 2>&1
journalctl -b -u NetworkManager --no-pager 2>&1 | grep -iE 'dhcp|enp0s2|activation|state change|link|lease' | head -25
echo "--- when did NM get its lease relative to switch_root?"
journalctl -b -o short-monotonic --no-pager 2>&1 | grep -E 'systemd\[1\]: (Started|Starting) .*(NetworkManager|OpenBSD|ssh)|Reached target Network|NetworkManager.*DHCP4.*address|NetworkManager.*state change.*activated|dhcp4 \(enp0s2\): state changed' | head -12
echo "=== S2: the host tailscaled (its own, untouched state) after switch_root"
systemctl is-active tailscaled
tailscale status 2>&1 | head -6
tailscale ip -4 2>&1
sha256sum /var/lib/tailscale/tailscaled.state
echo "--- unlock node state in the image vs the host state:"
ls -la /etc/neo/preboot/ts-unlock/ 2>&1
echo "=== S4: any cryptsetup-initramfs side effects on the real system?"
ls /etc/crypttab 2>&1
dmsetup ls
cryptsetup status neo-root 2>&1 | head -12
cryptsetup luksDump "$(findmnt -n -o SOURCE /boot | sed 's/p2$/p3/')" 2>&1 | grep -E 'Version|UUID|PBKDF|Memory|Time cost|cipher|Cipher' | head -10
echo "=== journal: errors from the early boot"
journalctl -b -p warning --no-pager 2>&1 | head -25
echo "=== S3: dropbear and the unlock program after switch_root"
pgrep -a dropbear || echo "no dropbear process"
pgrep -af 'neo-preboot|unlock-spike' || echo "no unlock program process"
ss -ltn | awk 'NR == 1 || /:(22|443|2222|53) /'
ls -la /root/.ssh 2>&1 | head -3
echo "=== S1: memory of the real system right after the unlock (for comparison)"
grep -E '^(MemTotal|MemAvailable):' /proc/meminfo
