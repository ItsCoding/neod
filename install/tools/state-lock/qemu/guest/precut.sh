#!/bin/bash
# Before a power cut of the running, unlocked host (items 9, 17): a forced full check at the next unlock (mount count past the maximum), a synced marker file (A) and an unsynced one (B).
set -u
dev=/dev/mapper/neo-state
tune2fs -c 1 -C 5 "$dev" 2>&1 | tail -2
expect_match 9 "the volume is set to a forced check" 'Maximum mount count: *1' "$(tune2fs -l $dev | grep -i 'maximum mount count')"
sync
echo A-synced >/var/lib/neo/pc-A
sync
tune2fs -l /dev/mapper/neo-state | grep -i "maximum mount count"; sync
info 9 "forced check set and synced"
