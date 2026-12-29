// The data disks on a system with the older lock (docs/encrypted-state.md): the root starts by itself, everything that changes lies in one encrypted
// volume that a person opens after every start. Its folder of images is a bind from that volume, so Docker's store has two mounts to come and go with
// (m6 case S5). The volume is made here as the conversion makes it; the installer does the wiring.

import assert from "node:assert/strict";
import { join } from "node:path";
import {
	boot,
	listed,
	machine,
	picture,
	samePicture,
	setUp,
	waitDocker,
	waitState,
} from "./apps-kit.mjs";
import { disk, pause, ROOT } from "./vm.mjs";

const PASSWORD = "a disk password for the proof";
const PLACE = "/srv/disks/disk1";
const STORE = "/var/lib/containerd";
const active = (vm, unit) =>
	vm.sh(`systemctl is-active ${unit} || true`).split("\n")[0];
const top = (vm) => vm.sh(`findmnt -no SOURCE,OPTIONS ${STORE} | tail -n 1`);

function unlock(vm) {
	const r = vm.ssh("sudo neo-unlock --stdin", {
		input: PASSWORD,
		timeoutS: 300,
		ok: true,
	});
	assert.equal(
		r.code,
		0,
		`${r.out}${r.err}`.replaceAll(PASSWORD, "(password)"),
	);
	vm.waitNeod();
}

export function locked(group) {
	const state = { id: "state", file: disk("locked-state", { gib: 24 }) };
	const { vm, data } = machine(group, "locked", "plain", {
		memory: 6144,
		extra: [state],
	});
	let before = "";

	group.case(
		"S5.0",
		"a system with the older lock, as the installer wires it",
		() => {
			boot(vm);
			vm.put(
				join(ROOT, "install/tools/state-lock/qemu/guest/fake-cert.sh"),
				"/root/proof/fake-cert.sh",
			);
			vm.sh(
				`export DEBIAN_FRONTEND=noninteractive
# a server of its own wants units of the volume while the system is locked, and the installer refuses that
apt-get purge -y -qq nfs-kernel-server >/dev/null
apt-get install -y -qq cryptsetup-bin rsync >/dev/null
d=/dev/${vm.dev("state")}
echo 'type=linux' | sfdisk -q --label gpt "$d"; udevadm settle
printf '%s' '${PASSWORD}' | cryptsetup luksFormat --batch-mode --type luks2 --pbkdf-memory 262144 --key-file - "\${d}1"
printf '%s' '${PASSWORD}' | cryptsetup open --key-file - "\${d}1" neo-state
mkfs.ext4 -q /dev/mapper/neo-state
mkdir -p /srv/neo-state; mount /dev/mapper/neo-state /srv/neo-state
systemctl stop neo.service docker.socket docker.service containerd.service libvirtd.service
while read -r kind path _; do
	case "$kind" in
	dir) mkdir -p "/srv/neo-state/binds$path" "$path"; rsync -aAXHx --numeric-ids "$path/" "/srv/neo-state/binds$path/" ;;
	file) mkdir -p "/srv/neo-state/binds$(dirname "$path")"; cp -a "$path" "/srv/neo-state/binds$path" ;;
	esac
done < <(grep -E '^(dir|file) ' /root/release/neo/install/state-lock/binds.list)
printf '{"version":1,"partUuid":"%s","mapper":"neo-state","mountPoint":"/srv/neo-state"}\\n' "$(blkid -s PARTUUID -o value "\${d}1")" >/etc/neo/state-lock.conf
chmod 0644 /etc/neo/state-lock.conf
mkdir -p /usr/local/lib/neo/state-lock
cp /root/release/neo/install/state-lock/{binds.sh,binds.list,units.list,dropin.conf,rewire.sh} /usr/local/lib/neo/state-lock/
chmod 0755 /usr/local/lib/neo/state-lock/*.sh
# as the conversion does it: the root keeps the folders and nothing in them
sync
while read -r kind path _; do
	case "$kind" in
	dir) find "$path" -xdev -mindepth 1 -delete ;;
	file) : >"$path" ;;
	esac
done < <(grep -E '^(dir|file) ' /usr/local/lib/neo/state-lock/binds.list)
/usr/local/lib/neo/state-lock/binds.sh up
/usr/local/lib/neo/state-lock/binds.sh check`,
				{ timeoutS: 900 },
			);
			group.note(
				vm.sh(
					`bash /root/proof/fake-cert.sh neo.example.com || true
cd /root/release/neo
bash install/install.sh --allow-tcg --no-tailscale --no-cloudflared --no-virtio-win --skip-bridge --skip-gateway --no-netflows --login-user user --yes >/root/install2.log 2>&1 </dev/null || { tail -n 60 /root/install2.log; exit 1; }
grep -i -A8 'state lock' /root/install2.log | tail -n 40; systemctl get-default`,
					{ timeoutS: 1500 },
				),
			);
			assert.equal(vm.sh("systemctl get-default"), "neo-locked.target");
			vm.reboot();
			assert.notEqual(active(vm, "docker.service"), "active");
			assert.equal(vm.sh("findmnt -no SOURCE /srv/neo-state || true"), "");
			unlock(vm);
			waitDocker(vm);
			assert.match(top(vm), /neo-state/);
		},
	);

	group.case(
		"S5.1",
		"Docker's images to a data disk there: the same containers, and back after a locked start",
		() => {
			vm.sh(
				"docker run -d --name keeps --restart unless-stopped -v /unnamed busybox:1.37 sh -c 'date >>/unnamed/starts; sleep 86400' >/dev/null",
			);
			setUp(vm, "one", "Data one");
			group.note(`encrypted: ${waitState(vm, "ready").encrypted}`);
			before = picture(vm);
			const { jobId } = vm.neod("mutate", "disk.docker.move", {
				to: "disk1",
				stopApps: true,
			});
			const job = vm.neod("job", jobId, "1500");
			group.note(job.log.join("\n"));
			assert.equal(job.state, "succeeded", JSON.stringify(job));
			samePicture(vm, before);
			group.note(top(vm));
			vm.reboot();
			group.note(
				vm.sh(
					`systemctl is-active neo-docker-store.service containerd docker srv-disks-disk1.mount || true; ls -A ${PLACE} ${STORE}`,
				),
			);
			assert.notEqual(active(vm, "docker.service"), "active");
			assert.notEqual(active(vm, "containerd.service"), "active");
			unlock(vm);
			waitDocker(vm);
			samePicture(vm, before);
			assert.match(top(vm), /neod\/docker/);
			assert.equal(
				vm.sh("journalctl -b --no-pager | grep -i 'ordering cycle' || true"),
				"",
			);
		},
		{ needs: ["S5.0"] },
	);

	group.case(
		"S5.2",
		"unlocked without the disk: Docker waits and writes nothing; it goes on when the disk is back",
		() => {
			vm.off();
			vm.disks = vm.disks.filter((d) => d !== data);
			vm.start();
			vm.waitSsh();
			unlock(vm);
			waitState(vm, "missing");
			pause(20_000);
			assert.notEqual(active(vm, "docker.service"), "active");
			assert.notEqual(active(vm, "containerd.service"), "active");
			// the bind of the volume may lie there; what it holds is the old store's place, which has to stay empty
			assert.equal(
				vm.sh(`ls -A ${PLACE} ${STORE} | grep -v ':$' | grep . || true`),
				"",
			);
			vm.plug(data);
			vm.dev("one");
			pause(15_000);
			if (listed(vm).state !== "ready")
				vm.neod("mutate", "disk.data.retry", { slot: "disk1" });
			waitState(vm, "ready");
			waitDocker(vm);
			samePicture(vm, before);
		},
		{ needs: ["S5.1"] },
	);

	group.case(
		"S5.3",
		"the images back in the encrypted volume, and a locked start after it",
		() => {
			vm.neod("mutate", "disk.docker.removeCopy", { place: "system" });
			const { jobId } = vm.neod("mutate", "disk.docker.move", {
				to: "system",
				stopApps: true,
			});
			const job = vm.neod("job", jobId, "1500");
			group.note(job.log.join("\n"));
			assert.equal(job.state, "succeeded", JSON.stringify(job));
			samePicture(vm, before);
			assert.match(top(vm), /neo-state/);
			vm.reboot();
			assert.notEqual(active(vm, "docker.service"), "active");
			unlock(vm);
			waitDocker(vm);
			samePicture(vm, before);
			assert.match(top(vm), /neo-state/);
		},
		{ needs: ["S5.1"] },
	);
}
