#!/usr/bin/env bash
# E3c stage A: the NUC layout fresh, the release built from the final head installed (the real installer, with Drop's stage 74), phase 1, checkpoint p1e3c.
# Also records what a guest boot knows that the unit-graph fixture needs: `systemctl cat rpcbind.socket rpcbind.service` (review 15, concern 4) and the root's ext4 features.
# build-all.sh (release + stick from the same commit) comes first; this script takes the newest tarball of dist-release.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
# shellcheck source-path=SCRIPTDIR
. "$HERE/lib.sh"
H="$HERE"
REL="$REPO_DIR/dist-release"
export NEO_QEMU_NUC_BASE=provisioned-nuc-layout.qcow2 NEO_QEMU_SATA=1
TAR="$REL/neo-0.0.0-$(git -C "$REPO_DIR" rev-parse --short=8 HEAD)-linux-amd64.tar.gz"
[ -f "$TAR" ] || die "$TAR does not exist: run build-all.sh first (the release and the stick must come from this commit)"
NAME="$(basename "$TAR")"
echo "release $NAME"
rm -f "$QC/iso/hot.iso"
bash "$H/scenarios.sh" fresh
bash "$H/vmssh.sh" neo-host --put "$TAR" /home/user/
bash "$H/vmssh.sh" neo-host --script "$H/guest/swap-release.sh" "$NAME"
# the base database carries an older numbering of this branch's migrations: back to main's state first (guest/revert-branch-migrations.sh)
bash "$H/vmssh.sh" neo-host sudo systemctl stop neo
bash "$H/vmssh.sh" neo-host --script "$H/guest/revert-branch-migrations.sh"
bash "$H/vmssh.sh" neo-host sudo rm -f /var/tmp/install-neo.log
bash "$H/vmssh.sh" neo-host --script "$H/guest/install-neo.sh"
bash "$H/vmwait.sh" neo-host /var/tmp/install-neo.log 'verify: [0-9]+ passed' 3000
bash "$H/vmssh.sh" neo-host sudo grep -a "verify:" /var/tmp/install-neo.log | tee "$QC/logs/install1-e3c.log"
bash "$H/vmssh.sh" neo-host 'systemctl cat rpcbind.socket rpcbind.service' > "$QC/logs/rpcbind-systemctl-cat.txt" 2>&1
bash "$H/vmssh.sh" neo-host 'sudo tune2fs -l /dev/sda2 | grep "^Filesystem features"; systemctl is-enabled neo-drop-files.service neo-drop-public.service neo-drop-public.socket; systemctl is-active neo-drop-files.service neo-drop-public.service neo-drop-public.socket' > "$QC/logs/baseline-e3c.log" 2>&1
cat "$QC/logs/baseline-e3c.log"
bash "$H/vmssh.sh" neo-host --script "$H/guest/refresh-backups.sh" > "$QC/logs/refresh-backups-e3c.log" 2>&1
tail -n 5 "$QC/logs/refresh-backups-e3c.log" | cut -c1-200
bash "$H/scenarios.sh" phase1 > "$QC/logs/phase1-e3c.log" 2>&1
tail -n 3 "$QC/logs/phase1-e3c.log" | cut -c1-200
bash "$H/scenarios.sh" checkpoint p1e3c
echo "E3C-A-DONE"
