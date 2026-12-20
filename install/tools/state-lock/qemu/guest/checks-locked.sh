#!/bin/bash
# The locked host (S4): what must hold after the first locked boot and every later one, until the unlock. Run as root over ssh (the key login works while
# locked: /etc/ssh/authorized_keys/user). Prints CHECK lines.
set -u
# lib.sh as the installer sees it: HERE holds lib.sh and state-lock/ (the lists the stage 58 installed)
INSTALL=/run/neo-check-install
mkdir -p "$INSTALL" && cp /opt/neo/lib.sh "$INSTALL/lib.sh" && ln -sfn /usr/local/lib/neo/state-lock "$INSTALL/state-lock"

# 1 no ordering cycle
cycles="$(journalctl -b --no-pager 2>/dev/null | grep -ci 'ordering cycle' || true)"
expect_eq 1 "no ordering cycle in this boot's journal" 0 "${cycles:-0}"
verify_out="$(systemd-analyze verify /etc/systemd/system/neo*.service /etc/systemd/system/neo*.target /etc/systemd/system/neo*.socket 2>&1 | grep -iE 'cycle|loop' || true)"
expect_empty 1 "systemd-analyze verify finds no cycle in the neo units" "$verify_out"

# 2 quiet locked boot
failed="$(systemctl --failed --no-legend --plain 2>/dev/null | awk '{ print $1 }' | tr '\n' ' ')"
expect_empty 2 "systemctl --failed is empty" "$failed"
jobs_now="$(systemctl list-jobs --no-legend 2>/dev/null | tr '\n' '|')"
expect_empty 2 "no start job is waiting" "$jobs_now"
dev_job="$(journalctl -b --no-pager 2>/dev/null | grep -F 'dev-mapper-neo' | grep -iE 'start job|timed out|timeout' | head -3 || true)"
expect_empty 2 "no start job for dev-mapper-neo-state.device in the journal" "$dev_job"
chain="$(systemd-analyze critical-chain 2>/dev/null | grep -E '[0-9]+min [0-9.]+s|[0-9]{2}\.[0-9]+s' | head -5 || true)"
info 2 "critical chain lines with a long time: ${chain:-none}"
for u in virtlogd.socket virtlockd.socket docker.service libvirtd.service neo.service containerd.service; do
	st="$(systemctl is-active "$u" 2>/dev/null || true)"
	case "$st" in inactive | failed | unknown) pass 2 "$u is $st while locked" ;; *) fail 2 "$u is $st while locked" ;; esac
done
stray="$(HERE=$INSTALL bash -c ". $INSTALL/lib.sh; state_lock_stray_dependents" 2>&1 || true)"
expect_empty 2 "state_lock_stray_dependents is empty" "$stray"
listen="$(ss -H -ltnupx 2>/dev/null | awk '{ print $1, $5, $NF }' | sort -u | tr '\n' ';')"
info 2 "listeners (sockets): $listen"
info 2 "listeners (tcp/udp with their process): $(ss -H -ltunp 2>/dev/null | awk '{ n = $7; sub(/^users:\(\("/, "", n); sub(/".*/, "", n); print $1, $5, n }' | sort -u | tr '\n' ';')"
# E3b review 14, m7: only sshd, tailscaled, the lock page and the locked DNS answers listen outside loopback (the DHCP client's UDP 68 is not a server)
unexpected="$(ss -H -ltunp 2>/dev/null | awk '
	{ addr = $5; n = $7; sub(/^users:\(\("/, "", n); sub(/".*/, "", n)
	  if (addr ~ /^127\./ || addr ~ /^\[::1\]/ || addr ~ /:68$/) next
	  if (n ~ /^(sshd|tailscaled|node|MainThread|dnsmasq)$/) next
	  print $1, addr, n }' | tr '\n' ';')"
expect_empty 2 "nothing but sshd, tailscaled, the lock page (node) and the locked DNS (dnsmasq) listens outside loopback" "$unexpected"
page="$(ss -H -ltnp 2>/dev/null | awk '$4 ~ /:443$/ && $6 ~ /(node|MainThread)/' | head -1)"
expect_match 2 "the lock page itself is in the listener list (node, shown by ss as MainThread, on :443)" ':443' "$page"
sshl="$(ss -H -ltnp 2>/dev/null | awk '$4 ~ /:22$/ && $6 ~ /sshd/' | head -1)"
expect_match 2 "sshd is in the listener list (:22)" ':22' "$sshl"
rpc="$(systemctl is-active rpcbind.socket rpcbind.service 2>/dev/null | tr '\n' ' ')"
expect_match 2 "rpcbind.socket and rpcbind.service are not active while locked" '^(inactive|unknown|failed)[ ]+(inactive|unknown|failed)' "$rpc"
llmnr="$(ss -H -lnu 2>/dev/null | awk '$4 ~ /:5355$/ || $5 ~ /:5355$/')"
expect_empty 2 "nothing listens for LLMNR (UDP 5355) while locked" "$llmnr"

# 7 ssh
sshd_t="$(sshd -T -C user=user,host=localhost,addr=10.0.2.15 2>/dev/null | grep -iE '^(authorizedkeysfile|pubkeyauthentication) ' | tr '\n' ';')"
expect_match 7 "sshd reads the keys from /etc/ssh/authorized_keys/%u" 'authorizedkeysfile /etc/ssh/authorized_keys/%u' "$sshd_t"
home_n="$(find /home -mindepth 1 -maxdepth 1 2>/dev/null | wc -l)"
expect_eq 7 "/home is empty while locked (ssh reads the root copy of the keys)" 0 "$home_n"

# 19 config
conf="$(stat -c '%a %U:%G' /etc/neo/state-lock.conf 2>/dev/null || echo missing)"
expect_eq 19 "state-lock.conf is 0640 root:neo" "640 root:neo" "$conf"

# 11 no swap, 10 no persistent journal on the root
swaps="$(swapon --show --noheadings 2>/dev/null | tr '\n' '|')"
expect_empty 11 "no swap while locked" "$swaps"
[ ! -d /var/log/journal ] && pass 10 "no /var/log/journal on the root while locked" || fail 10 "/var/log/journal exists on the root: $(ls /var/log/journal | head -3 | tr '\n' ' ')"

# 12 no NAS units below /etc/systemd/system
nas="$(ls /etc/systemd/system 2>/dev/null | grep -E '^mnt-neo-' || true)"
expect_empty 12 "no mnt-neo-* unit below /etc/systemd/system" "$nas"

# the state is not on the root
for d in /var/lib/neo /var/lib/docker /srv/stacks /var/lib/libvirt /etc/libvirt; do
	n="$(find "$d" -mindepth 1 2>/dev/null | head -3 | tr '\n' '|')"
	expect_empty 15 "the root holds nothing below $d" "$n"
done
env_size="$(stat -c %s /etc/neo/neo.env 2>/dev/null || echo missing)"
info 124 "root neo.env size while locked: $env_size"

# the lock page and the opener
lp="$(systemctl is-active neo-unlock-web.service neo-unlock-open.socket 2>/dev/null | tr '\n' ' ')"
expect_match 20 "the lock page and the opener socket are active" 'active active' "$lp"
st="$(curl -sk --max-time 20 https://10.0.2.15/status 2>&1 | head -c 200)"
expect_match 6 "the lock page answers /status with state locked" '"state":"locked"' "$st"
lo="$(curl -sk --max-time 5 -o /dev/null -w '%{http_code}' https://127.0.0.1/status 2>&1 || true)"
expect_match 6 "the lock page is not on loopback" '^000$' "$lo"
echo "state of the system: $(systemctl is-system-running 2>&1)"
