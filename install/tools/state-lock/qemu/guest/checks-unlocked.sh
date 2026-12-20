#!/bin/bash
# The unlocked host (S6): what must hold after the unlock. Run as root over ssh. Prints CHECK lines.
set -u
# lib.sh as the installer sees it: HERE holds lib.sh and state-lock/ (the lists the stage 58 installed)
INSTALL=/run/neo-check-install
mkdir -p "$INSTALL" && cp /opt/neo/lib.sh "$INSTALL/lib.sh" && ln -sfn /usr/local/lib/neo/state-lock "$INSTALL/state-lock"
STATE=/srv/neo-state

# the volume, the binds
[ -b /dev/mapper/neo-state ] && pass 3 "the mapper node /dev/mapper/neo-state exists in the host /dev" || fail 3 "no /dev/mapper/neo-state"
mp="$(findmnt -no SOURCE,FSTYPE "$STATE" 2>/dev/null | tr '\n' ' ')"
expect_match 8 "$STATE is the mapper's ext4" '/dev/mapper/neo-state ext4' "$mp"
bchk="$("$INSTALL/../../../usr/local/lib/neo/state-lock/binds.sh" check 2>&1 || /usr/local/lib/neo/state-lock/binds.sh check 2>&1)"
if /usr/local/lib/neo/state-lock/binds.sh check >/dev/null 2>&1; then pass 8 "binds.sh check passes"; else fail 8 "binds.sh check: $bchk"; fi
mountpoint -q /etc/neo/neo.env && pass 8 "neo.env is a file bind and mountpoint works on it" || fail 8 "/etc/neo/neo.env is not a mount point"
for t in /var/lib/neo /var/lib/docker /var/lib/libvirt /srv/stacks /home /var/log /mnt/neo; do
	if mountpoint -q "$t"; then pass 8 "$t is a bind mount"; else fail 8 "$t is not a mount point"; fi
done

# services
for u in neo.service docker.service libvirtd.service containerd.service; do
	st="$(systemctl is-active "$u" 2>/dev/null || true)"
	expect_eq 6 "$u is active after the unlock" active "$st"
done
failed="$(systemctl --failed --no-legend --plain 2>/dev/null | awk '{ print $1 }' | tr '\n' ' ')"
expect_empty 2 "systemctl --failed is empty after the unlock" "$failed"
cyc="$(journalctl -b --no-pager 2>/dev/null | grep -ci 'ordering cycle' || true)"
expect_eq 1 "no ordering cycle in the journal after the unlock" 0 "${cyc:-0}"

# 10 journald into the volume
jp="$(pidof systemd-journald | awk '{ print $1 }')"
# the path in /proc is the one the journald namespace sees (/var/log/journal is the bind of the volume's binds/var/log): the file system under it decides
outside=''
inside=0
for fd in /proc/$jp/fd/*; do
	target="$(readlink "$fd" 2>/dev/null || true)"
	case "$target" in *.journal) ;; *) continue ;; esac
	inside=$((inside + 1))
	src="$(findmnt -no SOURCE -T "$target" 2>/dev/null || true)"
	case "$src" in /dev/mapper/neo-state*) ;; *) outside="$outside$target on ${src:-?}|" ;; esac
done
expect_empty 10 "no journald file descriptor points outside the volume" "$outside"
info 10 "journal fds: $inside"
# the root below /var/log: a bind of / without its submounts
mkdir -p /mnt/rootview && mount --bind / /mnt/rootview
[ ! -d /mnt/rootview/var/log/journal ] && pass 10 "no /var/log/journal on the root below the bind" || fail 10 "the root has /var/log/journal: $(ls /mnt/rootview/var/log/journal | head -3 | tr '\n' ' ')"

# 11 swap
sw="$(swapon --show --noheadings --raw 2>/dev/null | awk '{ print $1 }' | tr '\n' ' ')"
expect_eq 11 "only the volume's swapfile is on" "$STATE/swapfile " "$sw"

# 12 shares
nasetc="$(ls /etc/systemd/system 2>/dev/null | grep -E '^mnt-neo-' || true)"
expect_empty 12 "no mnt-neo-* below /etc/systemd/system" "$nasetc"
nasrun="$(ls /run/systemd/system /srv/neo-state/systemd 2>/dev/null | grep -E '^mnt-neo-secretshare' | tr '\n' ' ')"
expect_match 12 "the NAS units are in /run/systemd/system or the volume" 'mnt-neo-secretshare' "$nasrun"
ls /mnt/neo/secretshare >/dev/null 2>&1
nfs="$(findmnt -no FSTYPE /mnt/neo/secretshare 2>/dev/null | tr '\n' ' ')"
expect_match 12 "the share mounts after the unlock (nfs on top of the automount)" 'nfs' "$nfs"

# E3b review 14, m7: rpcbind is held back while locked and comes back with the unlock (NFS v3 and a local portmapper query); LLMNR stays off
rpcb="$(systemctl is-active rpcbind.socket 2>/dev/null || true)"
expect_eq 28 "rpcbind.socket is active after the unlock (wanted by neo-unlocked.target)" active "$rpcb"
rpcq="$(rpcinfo -p localhost 2>&1 | head -3 | tr '\n' '|')"
expect_match 28 "rpcbind answers a local portmapper query (rpcinfo -p localhost)" 'portmapper' "$rpcq"
llmnr_now="$(ss -H -lnu 2>/dev/null | awk '$4 ~ /:5355$/ || $5 ~ /:5355$/')"
expect_empty 2 "nothing listens for LLMNR (UDP 5355) after the unlock either" "$llmnr_now"
# 11: no GPT auto-swap partition and no swap file on the root (the old one is gone)
[ ! -e /swapfile ] || [ "$(findmnt -no SOURCE -T /swapfile 2>/dev/null)" != "$(findmnt -no SOURCE / 2>/dev/null)" ] && pass 11 "the root has no /swapfile of its own" || fail 11 "/swapfile is on the root"
swp="$(lsblk -rno PARTTYPENAME 2>/dev/null | grep -ci 'swap' || true)"
expect_eq 11 "no partition has the swap partition type (no GPT auto-swap)" 0 "${swp:-0}"
nbind="$(findmnt -no SOURCE,FSTYPE /var/lib/neonotesnas 2>/dev/null | tr '\n' ' ')"
info 12 "the Notes mount point /var/lib/neonotesnas: ${nbind:-not mounted (no Notes share in this VM)}"

# 29 root below the binds
below="$(HERE=$INSTALL bash -c ". $INSTALL/lib.sh; state_lock_root_below_binds" 2>&1 || true)"
info 29 "state_lock_root_below_binds: $(printf '%s' "$below" | head -c 600 | tr '\n' '|')"
stray="$(HERE=$INSTALL bash -c ". $INSTALL/lib.sh; state_lock_stray_dependents" 2>&1 || true)"
expect_empty 2 "no stray dependents after the unlock" "$stray"

# the data: stacks, the machine, the repository
sleep 1
st_state="$(docker ps --format '{{.Names}}' 2>/dev/null | tr '\n' ' ')"
info 6 "running containers: $st_state"
vm="$(virsh list --all --name 2>/dev/null | tr '\n' ' ')"
expect_match 6 "the libvirt machine secretvm is defined" 'secretvm' "$vm"
data="$(docker run --rm --network none -v secretstack_data:/d busybox:1.37 cat /d/file 2>&1 | head -1)"
expect_eq 6 "the stack's volume content is there" "data of secretstack" "$data"
note="$(cat /srv/stacks/secretstack/note.txt 2>&1)"
expect_eq 6 "the stack's project folder is there" "project note of secretstack" "$note"
# the recovery folder
rm_="$(stat -c '%a %U:%G' $STATE/recovery 2>/dev/null) $(stat -c '%a %U:%G' $STATE/recovery/recovery-key 2>/dev/null) $(stat -c '%a %U:%G' $STATE/recovery/neo-recovery-code 2>/dev/null)"
# neo-recovery-code exists only after `recovery-kit --new-neo-code` (the conversion writes the recovery key alone)
expect_match 56 "recovery folder and files are 0700/0600 root" '^700 root:root 600 root:root( 600 root:root)? *$' "$rm_"
echo "state of the system: $(systemctl is-system-running 2>&1)"
