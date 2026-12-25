#!/usr/bin/env bash
# shellcheck disable=SC2034
# Helpers of the two-disk scenarios (system move, plan M5). Sourced, never run. Everything builds on the state-lock harness (run.sh, disks.sh, vmssh.sh,
# lib.sh in install/tools/state-lock/qemu): the old disk "neo-host" is a SATA SSD (sda, serial NEOSSD000001), the new system disk an NVMe SSD
# (nvme0n1, serial NEOMOVE000002), a second VM "nas" is the NFS server of the backups. Nothing here touches the Mac's disks or any real machine.
M5_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SQ="$(cd "$M5_DIR/../../state-lock/qemu" && pwd)"
# shellcheck source=../../state-lock/qemu/lib.sh
# shellcheck source-path=SCRIPTDIR/../../state-lock/qemu
. "$SQ/lib.sh"
RESULTS_DIR="${NEO_M5_RESULTS:-$HOME/git/neo-os/.superpowers/sdd/preboot/m5}"
LOGS="$RESULTS_DIR/logs"
DISKS="$QC/disks"
# The names of the base images (made by provision.sh): the old disk with the NUC's layout, the NAS.
BASE_NUC="${NEO_M5_BASE_NUC:-provisioned-nuc-layout.qcow2}"
BASE_NAS="${NEO_M5_BASE_NAS:-nas-provisioned.qcow2}"
export NEO_QEMU_SATA=1
# no bootindex on the disks: the firmware's own boot entries and BootNext decide, as on the NUC (with a bootindex OVMF re-sorts BootOrder at every start of QEMU,
# so every cold start of a checkpoint booted the old disk whatever the move had set: found by the QEMU proof P8, P10, P11, G14, D10)
export NEO_QEMU_NO_BOOTINDEX=1
# The harness's own test values (never a real secret). The passwords reach the guests through files in $QC (0600), never through argv.
M5_PW_FILE="$QC/ssh/m5-disk-password"
M5_PW='a disk password for the qemu proofs'
M5_WRONG='this is not the disk password'

mkdir -p "$LOGS"

m5_say() { printf '==> %s %s\n' "$(date +%H:%M:%S)" "$*"; }

# ---- machines ----
run() { bash "$SQ/run.sh" "$@"; }
vms_stopped() {
	[ "$(run status neo-host)" = stopped ] && [ "$(run status nas)" = stopped ]
}
# g CMD...: a command as the login user on the old host. gs SCRIPT [ARGS]: a script file as root there (guest/checklib.sh in front of it).
g() { bash "$SQ/vmssh.sh" neo-host "$@"; }
gs() { bash "$SQ/vmssh.sh" neo-host --script "$@"; }
gput() { bash "$SQ/vmssh.sh" neo-host --put "$1" "$2"; }
gget() { bash "$SQ/vmssh.sh" neo-host --get "$1" "$2"; }
ns() { bash "$SQ/vmssh.sh" nas "$@"; }

# the NAS first (the old host mounts its share), the old host with both disks. $@ goes to run.sh start of the old host (--fresh-vars, --smp ...).
boot_nas() {
	run status nas | grep -q running && return 0
	bash "$SQ/boot.sh" nas
}
# boot_old [run.sh options]: the old disk and the new NVMe disk attached, the NAS segment, forwards for the unlock environment.
boot_old() {
	local nvme_opt=()
	[ ! -f "$DISKS/nvme.qcow2" ] || nvme_opt=(--nvme "$DISKS/nvme.qcow2")
	run start neo-host --disk "$DISKS/nuc.qcow2" "${nvme_opt[@]}" --lan connect:5577 --lan-mac 52:54:00:77:00:02 --fwd 2224:2222 "$@"
}
# boot_new [run.sh options]: ONLY the new disk (the old one is not attached): what a machine without the old disk does.
boot_new() {
	run start neo-host --no-main --nvme "$DISKS/nvme.qcow2" --lan connect:5577 --lan-mac 52:54:00:77:00:02 --fwd 2224:2222 "$@"
}
# boot_both [options]: the firmware decides (BootNext, BootOrder): both disks attached, no bootindex (the entries of the NVRAM decide).
boot_both() { boot_old "$@"; }
wait_ssh() { run wait-ssh neo-host "${1:-1500}"; }
power_cut() { run kill neo-host; }
stop_vms() {
	run stop neo-host --wait 300 >/dev/null 2>&1 || true
	run stop nas --wait 120 >/dev/null 2>&1 || true
}
# wait_serial REGEX [S]: the console log of the old host (the serial port is logged by run.sh)
wait_serial() { run wait-log neo-host "$1" "${2:-900}"; }
serial_log() { printf '%s/run/neo-host/serial.log' "$QC"; }

# ---- screenshots (CI uploads $RESULTS_DIR/screenshots) ----
# m5_shot_page NAME: the lock page as a browser shows it (headless Chrome of the runner, the forward of the page to 127.0.0.1:8443; the certificate is the
# harness's own). Nothing when there is no Chrome (the Mac). m5_shot_vga NAME: what the guest's VGA console shows.
m5_timeout() { if command -v timeout >/dev/null 2>&1; then timeout "$@"; else shift; "$@"; fi; }
m5_shot_page() {
	local chrome f="$RESULTS_DIR/screenshots/$1.png"
	chrome="$(command -v google-chrome || command -v chromium || command -v chromium-browser || true)"
	[ -n "$chrome" ] || return 0
	mkdir -p "$RESULTS_DIR/screenshots"
	m5_timeout 90 "$chrome" --headless=new --no-sandbox --disable-gpu --ignore-certificate-errors --window-size=900,700 --screenshot="$f" "https://127.0.0.1:8443/" >/dev/null 2>&1 || true
}
m5_shot_vga() {
	mkdir -p "$RESULTS_DIR/screenshots"
	m5_timeout 60 bash "$SQ/run.sh" screenshot neo-host "$RESULTS_DIR/screenshots/$1.png" >/dev/null 2>&1 || true
}
