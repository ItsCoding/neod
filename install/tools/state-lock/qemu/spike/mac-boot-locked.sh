#!/usr/bin/env bash
# Spike (Mac side): boots the target VM "a" from the NVMe disk only (no SATA disk, fresh UEFI variables) and measures the LOCKED state.
#   mac-boot-locked.sh LABEL        writes $QC/../sdd/preboot/spike-logs/boot-LABEL-locked.log
# t0 = the moment qemu is started. "page" = the first HTTPS 200 from the lock page forwarded to 127.0.0.1:8443. dropbear (unlock environment) is forwarded 2224->2222.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
Q="$HERE/.."
label="${1:?label}"
LOG="$HOME/git/neo-os/.superpowers/sdd/preboot/spike-logs/boot-$label-locked.log"
QC="${NEO_QEMU_CACHE:-$HOME/git/neo-os/.superpowers/qemu-cache}"
KEY="$QC/ssh/id_ed25519"
SSHO=(-i "$KEY" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o ConnectTimeout=10 -o BatchMode=yes)
: >"$LOG"
bash "$Q/run.sh" stop a --wait 5 >/dev/null 2>&1 || true
bash "$Q/run.sh" clean a >/dev/null 2>&1 || true
t0=$(date +%s)
bash "$HERE/mac-vm.sh" a-nvme >>"$LOG" 2>&1
echo "t0 qemu started" >>"$LOG"
t=0
until curl -sk --max-time 5 https://127.0.0.1:8443/status >/dev/null 2>&1; do
	[ "$t" -lt 1500 ] || { echo "NO PAGE after $t s" >>"$LOG"; exit 1; }
	sleep 3
	t=$(($(date +%s) - t0))
done
echo "page answered after $(($(date +%s) - t0)) s (boot-to-page, TCG, 4 CPUs)" >>"$LOG"
echo "--- GET /status: $(curl -sk https://127.0.0.1:8443/status)" >>"$LOG"
echo "--- GET /stats: $(curl -sk https://127.0.0.1:8443/stats)" >>"$LOG"
# the unlock environment's ssh (dropbear, 2222 -> 2224)
echo "--- ssh to dropbear (unrestricted harness key)" >>"$LOG"
for i in 1 2 3 4 5 6; do
	if ssh "${SSHO[@]}" -p 2224 root@127.0.0.1 'echo ssh-ok; id' >>"$LOG" 2>&1; then break; fi
	sleep 5
done
ssh "${SSHO[@]}" -p 2224 root@127.0.0.1 'sh -s' <"$HERE/31-initramfs-probe.sh" >>"$LOG" 2>&1 || echo "probe failed rc=$?" >>"$LOG"
if [ -f "$QC/ssh/restricted" ]; then
	echo "--- S3: forced-command key: command=status" >>"$LOG"
	ssh -i "$QC/ssh/restricted" "${SSHO[@]:2}" -p 2224 root@127.0.0.1 status >>"$LOG" 2>&1 || echo "rc=$?" >>"$LOG"
	echo "--- S3: forced-command key: asks for a shell (command ignored)" >>"$LOG"
	ssh -i "$QC/ssh/restricted" "${SSHO[@]:2}" -p 2224 root@127.0.0.1 'id; cat /etc/passwd' >>"$LOG" 2>&1 || echo "rc=$?" >>"$LOG"
	echo "--- S3: forced-command key: port forward (-L) must be refused" >>"$LOG"
	ssh -i "$QC/ssh/restricted" "${SSHO[@]:2}" -p 2224 -o ExitOnForwardFailure=yes -L 18999:127.0.0.1:443 -N -f root@127.0.0.1 >>"$LOG" 2>&1 || echo "rc=$?" >>"$LOG"
	echo "--- S3: password login must be refused" >>"$LOG"
	ssh -o PreferredAuthentications=password -o PubkeyAuthentication=no -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o BatchMode=yes -p 2224 root@127.0.0.1 true >>"$LOG" 2>&1 || echo "rc=$?" >>"$LOG"
fi
echo "--- S3: host key fingerprint of the unlock ssh vs the real system's sshd (different, on purpose)" >>"$LOG"
ssh-keyscan -p 2224 -t ed25519 127.0.0.1 2>/dev/null | ssh-keygen -lf - >>"$LOG" 2>&1 || true
echo "done" >>"$LOG"
