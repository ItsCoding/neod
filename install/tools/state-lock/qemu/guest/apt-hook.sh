#!/bin/bash
# Items 43 and 57 (the harness side of it): `apt-get install --reinstall docker-ce` on the converted, unlocked host. Debian's postinst enables docker.service and docker.socket again;
# the apt hook (/etc/apt/apt.conf.d/53neo-state-lock, DPkg::Post-Invoke) must take them out of multi-user.target before the next boot, leave the drop-in, and not fail the apt run.
# The installed copy of rewire.sh is replaced by the working tree's first when /tmp/install-now2 exists (iteration). Prints CHECK lines.
set -u
[ ! -f /tmp/install-now2/state-lock/rewire.sh ] || install -m 0755 /tmp/install-now2/state-lock/rewire.sh /usr/local/lib/neo/state-lock/rewire.sh
W=/etc/systemd/system/multi-user.target.wants
[ -e /etc/apt/apt.conf.d/53neo-state-lock ] && pass 43 "/etc/apt/apt.conf.d/53neo-state-lock exists" || fail 43 "no apt hook"
info 43 "before: multi-user links: $(ls $W | grep -E 'docker|containerd|libvirt' | tr '\n' ' ')"
export DEBIAN_FRONTEND=noninteractive
out="$(apt-get install --reinstall -y docker-ce 2>&1)"
rc=$?
printf '%s\n' "$out" | tail -5 | cut -c1-200
if [ "$rc" -eq 0 ]; then pass 43 "apt-get install --reinstall docker-ce succeeded with the hook in place"; else fail 43 "apt rc=$rc"; fi
expect_empty 43 "no docker or containerd link in multi-user.target.wants or sockets.target.wants after apt" "$(ls $W /etc/systemd/system/sockets.target.wants 2>/dev/null | grep -E '^(docker|containerd)')"
[ -e /etc/systemd/system/neo-unlocked.target.wants/docker.service ] && pass 43 "docker.service is wanted by neo-unlocked.target" || fail 43 "docker.service lost its wants link"
cmp -s /usr/local/lib/neo/state-lock/dropin.conf /etc/systemd/system/docker.service.d/50-neo-state.conf && pass 43 "the drop-in 50-neo-state.conf is still there" || fail 43 "drop-in missing or changed"
expect_eq 43 "docker is running after the reinstall (the unlocked host)" active "$(systemctl is-active docker)"
