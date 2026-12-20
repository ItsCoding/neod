# shellcheck shell=bash disable=SC2034
# Stage 66: what background jobs need. neo-server runs a job as a transient systemd unit neo-job-<id> (user neo,
# sandboxed) so it survives a restart of neo.service. Starting a system unit as a non-root user goes through polkit:
# the rule installed here lets neo start and stop units with exactly that name pattern, nothing else (see the rule file
# for the security note). Also the jobs directory.


jobs_changed=0

if [ "$(dpkg-query -W -f='${db:Status-Status}' polkitd 2>/dev/null || true)" != installed ]; then
	log "installing polkitd"
	export DEBIAN_FRONTEND=noninteractive
	apt-get update -qq
	apt-get install -y -qq --no-install-recommends polkitd
	jobs_changed=1
fi

if ! cmp -s "$HERE/polkit/50-neo-jobs.rules" "$NEO_POLKIT_RULE"; then
	install -d -m 0755 -o root -g root /etc/polkit-1/rules.d
	install -m 0644 -o root -g root "$HERE/polkit/50-neo-jobs.rules" "$NEO_POLKIT_RULE"
	systemctl restart polkit.service
	jobs_changed=1
	log "installed the polkit rule for neo-job-* units"
fi
systemctl is-active --quiet polkit.service || systemctl start polkit.service

install -d -m 0700 -o "$NEO_USER" -g "$NEO_USER" "$NEO_JOBS_DIR"

# With polkitd present libvirt authorises through polkit: neo must still reach it.
setsid --wait runuser -u "$NEO_USER" -- virsh -c qemu:///system list --all >/dev/null \
	|| die "neod cannot reach libvirt after polkitd was set up (check: runuser -u $NEO_USER -- virsh -c qemu:///system list --all; the user must be in the group libvirt)"

if [ "$jobs_changed" -eq 0 ]; then
	log "jobs: no change"
fi
