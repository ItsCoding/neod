#!/usr/bin/env bash
# Item 3: external (disk-only) snapshots: create, revert, delete, blockcommit, and the offline equivalents.
. "$(dirname "$0")/lib.sh"

d=s3ext
# show: where the domain points now, the qcow2 chain, the snapshot tree and the files on disk.
show() {
	stepsh "virsh domstate $d; virsh snapshot-list $d --tree; qemu-img info -U --backing-chain \$(virsh domblklist $d | awk '/vda/{print \$NF}') | grep -E 'image:|backing file:'; ls $work | grep '^$d\.'"
}
fresh() {
	nuke "$d"
	rm -f "$work/$d".* "$work"/alpine.[0-9]*
	domxml "$d" qcow2
	virsh define "$work/$d.xml" >/dev/null
}
snap() { step virsh snapshot-create-as "$d" "$1" --disk-only --atomic --diskspec "vda,snapshot=external,file=$work/$d.$1.qcow2" --diskspec sda,snapshot=no; }

item "03 A: create two external snapshots on a running domain"
fresh
step virsh start "$d"
sleep 3
snap a
snap b
show
stepsh "virsh snapshot-dumpxml $d a | grep -E '<state|<parent|disk name|source file'"
stepsh "virsh dumpxml $d --inactive | grep -c backingStore"

item "03 B: delete (running domain, chain orig <- a <- b)"
step virsh snapshot-delete "$d" a
show
step virsh snapshot-delete "$d" b
show

item "03 C: revert (running domain, chain orig <- a <- b)"
fresh
step virsh start "$d"
sleep 3
snap a
snap b
step virsh snapshot-revert "$d" a
show
stepsh "virsh domblklist $d; ls $work | grep -E '^(alpine|s3ext)\.[0-9]'"
step virsh start "$d"
step virsh domstate "$d"
note "revert again to b, one second later (new overlay names are epoch seconds)"
sleep 2
step virsh snapshot-revert "$d" b
show
stepsh "virsh domblklist $d; ls $work | grep -E '^(alpine|s3ext)\.[0-9]'"
note "revert again immediately (same epoch second as the previous revert would collide)"
step virsh snapshot-revert "$d" a
step virsh snapshot-revert "$d" a
note "and with --running after waiting out the second"
sleep 2
step virsh snapshot-revert "$d" a --running
step virsh domstate "$d"
stepsh "ls -l $work | grep -c ' alpine\.[0-9]'; qemu-img info -U \$(ls -t $work/alpine.[0-9]* | head -1) | grep -E 'backing|virtual size|file format'"
note "undefine + snapshot metadata removal: which of the revert overlays are left behind?"
nuke "$d"
stepsh "ls -l $work | grep -E ' (alpine|s3ext)\.[0-9]'"

item "03 D: blockcommit on a running domain, chain orig <- a <- b"
fresh
step virsh start "$d"
sleep 3
snap a
snap b
step virsh blockcommit "$d" vda --active --pivot --verbose
show
note "again: commit what is left of the top layer into the original"
step virsh blockcommit "$d" vda --active --pivot --verbose
show
note "shorten the chain from the middle: chain orig <- c <- d, commit c into orig"
snap c
snap d
step virsh blockcommit "$d" vda --base "$work/$d.qcow2" --top "$work/$d.c.qcow2" --wait --verbose
show
stepsh "virsh dumpxml $d | grep -E 'source file|backingStore'"
note "snapshot metadata is stale after the commits"
step virsh snapshot-list "$d"
step virsh snapshot-delete "$d" a --metadata
step virsh snapshot-delete "$d" b --metadata
step virsh snapshot-delete "$d" c --metadata
step virsh snapshot-delete "$d" d --metadata
step virsh blockcommit "$d" vda --active --pivot --verbose
show
step virsh blockcommit "$d" vda --active --pivot --verbose
note "files left over from the committed layers"
stepsh "ls -l $work | grep '^.* $d\.'"

item "03 E: stopped domain: create, revert, delete, blockcommit refused, qemu-img commit"
fresh
snap a
snap b
show
step virsh snapshot-revert "$d" a
show
step virsh blockcommit "$d" vda --active --pivot
step virsh snapshot-delete "$d" a
step virsh snapshot-delete "$d" b --metadata
show
note "offline commit of the active overlay into its backing file and re-pointing the definition"
src="$(virsh domblklist "$d" | awk '/vda/{print $NF}')"
echo "active overlay: $src"
step qemu-img commit -d -b "$work/$d.qcow2" "$src"
stepsh "virsh dumpxml $d --inactive | grep -n -E 'backingStore|source file'"
note "re-define with the plain original, once with the stale backingStore left in and once stripped"
stepsh "virsh dumpxml $d --inactive | sed \"s|$src|$work/$d.qcow2|\" > $work/$d.stale.xml; virsh define $work/$d.stale.xml; virsh start $d; virsh destroy $d"
stepsh "virsh dumpxml $d --inactive | perl -0pe 's{<disk .*?</disk>}{ my \$x=\$&; \$x =~ s{\\s*<backingStore.*</backingStore>}{}s; \$x =~ s{\\s*<backingStore/>}{}g; \$x }gse' | sed \"s|$src|$work/$d.qcow2|\" > $work/$d.clean.xml; virsh define $work/$d.clean.xml; virsh start $d; virsh domstate $d; virsh destroy $d"

item "03 E2: persistent definition keeps backingStore after a snapshot taken while running; hand-edited re-define trips on it"
fresh
step virsh start "$d"
sleep 3
snap a
step virsh destroy "$d"
step qemu-img commit -d -b "$work/$d.qcow2" "$work/$d.a.qcow2"
stepsh "virsh dumpxml $d --inactive | grep -n -E 'backingStore|source file'"
stepsh "virsh dumpxml $d --inactive | sed \"s|$work/$d.a.qcow2|$work/$d.qcow2|\" > $work/$d.stale.xml; virsh define $work/$d.stale.xml"
step virsh start "$d"
note "the same re-define with backingStore stripped from each disk"
stepsh "virsh dumpxml $d --inactive | perl -0pe 's{<disk .*?</disk>}{ my \$x=\$&; \$x =~ s{\\s*<backingStore.*</backingStore>}{}s; \$x =~ s{\\s*<backingStore/>}{}g; \$x }gse' | sed \"s|$work/$d.a.qcow2|$work/$d.qcow2|\" > $work/$d.clean.xml; virsh define $work/$d.clean.xml"
step virsh start "$d"
step virsh destroy "$d"

item "03 F: external memory+disk snapshot (running domain)"
fresh
step virsh start "$d"
sleep 3
step virsh snapshot-create-as "$d" mem --memspec "file=$work/$d.mem,snapshot=external" --diskspec "vda,snapshot=external,file=$work/$d.mem.qcow2" --diskspec sda,snapshot=no
stepsh "virsh snapshot-dumpxml $d mem | grep -E '<state|<memory'; ls -l $work/$d.mem"
step virsh snapshot-revert "$d" mem
show
step virsh snapshot-delete "$d" mem
show
nuke "$d"
