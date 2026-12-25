#!/usr/bin/env bash
# Spike S1 (Mac side): sums the per-process RSS and the memory used (MemTotal - MemAvailable) out of boot-LABEL-locked.log
for l in "$@"; do
	f="$HOME/git/neo-os/.superpowers/sdd/preboot/spike-logs/boot-$l-locked.log"
	awk -v l="$l" '
		/^=== meminfo/ { m = 1 }
		m && /^MemTotal/ { t = $2 }
		m && /^MemAvailable/ { a = $2 }
		m && /^MemFree/ { fr = $2 }
		m && /^Cached/ { c = $2 }
		/^[0-9]+ .* uid=.* rss=/ { sub(/kB/, "", $NF); sub(/rss=/, "", $NF); sum += $NF; n++ }
		END { printf "%s: processes %d, RSS sum %.0f MiB; MemTotal-MemAvailable %.0f MiB; MemFree %.0f MiB; Cached (initramfs files) %.0f MiB\n", l, n, sum / 1024, (t - a) / 1024, fr / 1024, c / 1024 }
	' "$f"
	grep -E "page answered" "$f"
done
