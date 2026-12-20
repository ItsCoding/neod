#!/usr/bin/env bash
# Runs the libvirt spike probes directly on this host (no Docker), as root, and keeps the transcripts.
# For the NUC: the probes were written against the Mac's dev target (TCG); the same transcripts on real hardware show
# what differs (KVM, AppArmor, swtpm, the VNC socket).
# Usage: sudo bash run-local.sh [probe-number...]   e.g. sudo bash run-local.sh 01 02 03 04   (default: 00 to 08)
# Transcripts: $NEO_SPIKE_OUT/NN.log (default /var/tmp/neo-spike). Scratch files: $NEO_SPIKE_WORK (default /var/lib/neo-spike).
# Probe 00 fetches the Alpine ISO and is run first on its own when that ISO is not there yet.
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
	echo "run as root: sudo bash $0 [probe-number...]" >&2
	exit 1
fi

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
out="${NEO_SPIKE_OUT:-/var/tmp/neo-spike}"
export NEO_SPIKE_WORK="${NEO_SPIKE_WORK:-/var/lib/neo-spike}"
mkdir -p "$out" "$NEO_SPIKE_WORK"

if [ "$#" -eq 0 ]; then
	set -- 00 01 02 03 04 05 06 07 08
fi

run_probe() {
	local probe
	probe="$(cd "$here" && ls "$1"-*.sh)"
	echo "== $probe"
	bash "$here/$probe" >"$out/$1.log" 2>&1 || echo "$probe exited non-zero"
}

case " $* " in
*" 00 "*) ;;
*)
	if [ ! -f "$NEO_SPIKE_WORK/alpine.iso" ]; then
		run_probe 00
	fi
	;;
esac

for n in "$@"; do
	run_probe "$n"
done
echo "transcripts in $out"
