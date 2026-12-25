#!/usr/bin/env bash
# Spike S6 (Mac side): all power-cut runs one after the other. Each writes spike-logs/s6-cut-MODE-DELAY.log; the end marker is spike-logs/s6-all.done.
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
rm -f $HOME/git/neo-os/.superpowers/sdd/preboot/spike-logs/s6-all.done
for run in "init 4" "init 12" "init 18" "resume 25" "resume 60"; do
	# shellcheck disable=SC2086
	bash "$HERE/mac-s6-cut.sh" $run >/dev/null 2>&1
done
echo done >$HOME/git/neo-os/.superpowers/sdd/preboot/spike-logs/s6-all.done
