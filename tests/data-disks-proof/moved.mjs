// The data disks on a system that neod itself encrypted (docs/encrypted-state.md): the system move to an encrypted disk, a locked start, the lock
// page. m6 cases S3 and E17: the other groups use an encrypted root of the proof's own making (base.mjs), this one shows that it is the same.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { listed, setUp, waitState } from "./enc.mjs";
import { disk, IMAGES, pause, ROOT, Vm } from "./vm.mjs";

const PASSWORD = "a disk password for the proof";
const MOVE = "/root/release/neo/install/tools/system-move/move.sh";
const PLACE = "/srv/disks/disk1";

/** Sends the disk password to the lock page when it answers; what the page said the last time. */
function unlocker(vm) {
	const at = `https://127.0.0.1:${vm.page}`;
	vm.unlock = () => {
		const r = spawnSync(
			"curl",
			[
				...["-sk", "--max-time", "120", "-X", "POST", `${at}/unlock`],
				...["-H", "content-type: application/json", "-H", `Origin: ${at}`],
				...["--data-binary", "@-"],
			],
			{ encoding: "utf8", input: JSON.stringify({ password: PASSWORD }) },
		);
		if (r.stdout) vm.pageSaid = r.stdout.slice(0, 300);
	};
}

/** The plain image as a system neod's tool can move: UEFI with a boot entry, UUIDs, few images, a repository on a share. */
export function source(vm, group, { plain = false } = {}) {
	vm.start();
	vm.waitSsh(300);
	vm.waitNeod();
	// the move reads everything several times: the less there is, the better
	vm.sh(
		"until docker info >/dev/null 2>&1; do sleep 1; done; docker rmi postgres:17-alpine debian:trixie-slim >/dev/null; apt-get clean",
	);
	// Debian's cloud image starts by the fallback path and names its disk by PARTUUID; an installed Debian has a boot entry and UUIDs
	vm.sh(
		`export DEBIAN_FRONTEND=noninteractive
apt-get install -y -qq cryptsetup-bin efibootmgr dosfstools grub-efi-amd64-bin >/dev/null
root="$(findmnt -no SOURCE /)"; esp="$(findmnt -no SOURCE /boot/efi)"
printf 'UUID=%s / ext4 defaults,errors=remount-ro 0 1\\nUUID=%s /boot/efi vfat umask=0077 0 1\\n' "$(blkid -s UUID -o value "$root")" "$(blkid -s UUID -o value "$esp")" >/etc/fstab
printf 'GRUB_DISABLE_LINUX_UUID=false\\nGRUB_DISABLE_LINUX_PARTUUID=true\\n' >/etc/default/grub.d/99-proof.cfg
grub-install --target=x86_64-efi --efi-directory=/boot/efi --bootloader-id=debian 2>&1 | tail -n 1
update-grub 2>&1 | tail -n 1; systemctl daemon-reload`,
		{ timeoutS: 400 },
	);
	vm.reboot();
	vm.waitNeod();
	group.note(vm.sh("efibootmgr; cat /proc/cmdline"));
	if (!plain) {
		vm.put(
			join(ROOT, "install/tools/state-lock/qemu/guest/fake-cert.sh"),
			"/root/proof/fake-cert.sh",
		);
		vm.sh(
			"bash /root/proof/fake-cert.sh neo.example.com; neo-preboot prepare --tailscale off",
			{ timeoutS: 400 },
		);
	}
	// the move wants a backup repository on a network share: one this machine exports to itself
	vm.sh(`mkdir -p /srv/proof-export; chmod 0777 /srv/proof-export
echo '/srv/proof-export 10.0.2.15(rw,sync,no_root_squash,no_subtree_check)' >/etc/exports
systemctl enable --now nfs-server; exportfs -ra`);
	// the preparation has started neod again
	vm.waitNeod();
	vm.neod("mutate", "storage.mounts.add", {
		spec: {
			name: "proofshare",
			server: "10.0.2.15",
			export: "/srv/proof-export",
			version: "4.2",
			readOnly: false,
		},
		purposes: ["backups"],
	});
	vm.sh("ls /mnt/neo/proofshare; findmnt -t nfs4 /mnt/neo/proofshare");
	vm.neod("mutate", "backups.docker.update", {
		target: { mount: "proofshare", folder: "neo-backups/docker" },
	});
	vm.neod("mutate", "backups.docker.initRepository", {});
}

export function moved(group) {
	const target = {
		id: "new",
		file: disk("moved-new", { gib: 80 }),
		fast: true,
	};
	const data = { id: "one", file: disk("moved-one", { gib: 8 }) };
	const old = {
		id: "sys",
		file: disk("moved-sys", { on: join(IMAGES, "plain.qcow2") }),
		fast: true,
	};
	// E17. A plain one: the move starts from a system that is not encrypted, and there no data disk is
	const plain = { id: "two", file: disk("moved-two", { gib: 2 }) };
	const vm = new Vm("moved", {
		disks: [old, target, plain],
		efi: true,
		page: 8443,
		memory: 6144,
	});
	group.vms.push(vm);
	const tool = (what, answers = []) => {
		const r = vm.ssh(`sudo bash ${MOVE} ${what}`, {
			input: answers.map((a) => `${a}\n`).join(""),
			timeoutS: 1500,
			ok: true,
		});
		group.note(
			`move.sh ${what}: exit ${r.code}\n${`${r.out}${r.err}`.replaceAll(PASSWORD, "(password)").slice(-2500)}`,
		);
		assert.equal(r.code, 0, `move.sh ${what}`);
	};

	group.case(
		"S3.0",
		"the system is moved to an encrypted disk by neod's own tool",
		() => {
			source(vm, group);
			setUp(vm, "two", "Data two");
			vm.sh(`echo theirs >${PLACE}/theirs.txt; sync`);
			vm.neod("mutate", "disk.data.stop", { slot: "disk1" });
			waitState(vm, "stopped");
			const from = `/dev/${vm.dev("sys")}`;
			const to = `/dev/${vm.dev("new")}`;
			tool(`check --from ${from} --to ${to} --encrypted`);
			tool(`prepare --from ${from} --to ${to} --encrypted`, [
				"NEOPROOFNEW",
				"encrypt the new disk",
				PASSWORD,
				PASSWORD,
			]);
			tool("copy", [PASSWORD]);
			tool("cutover", [PASSWORD, "stop neod and move"]);
			if (vm.running()) vm.try("systemctl poweroff");
			for (let i = 0; i < 120 && vm.running(); i++) pause(1000);
			if (vm.running()) vm.cutPower();
			unlocker(vm);
			vm.start();
			group.note(
				`ssh, with the unlock at the page, after ${vm.waitSsh(600)} s: ${vm.pageSaid}`,
			);
			vm.waitNeod();
			assert.equal(vm.sh("findmnt -no SOURCE /"), "/dev/mapper/neo-root");
			tool("finish", ["finish the move"]);
			group.note(
				`the data disk of the old system: ${JSON.stringify(listed(vm))}; ${vm.sh("lsattr -d /srv/disks/disk1")}`,
			);
			if (listed(vm).state !== "ready")
				vm.neod("mutate", "disk.data.retry", { slot: "disk1" });
			waitState(vm, "ready");
			assert.equal(vm.sh(`cat ${PLACE}/theirs.txt`), "theirs");
			vm.neod("mutate", "disk.data.stop", { slot: "disk1" });
			waitState(vm, "stopped");
			group.note(vm.ssh("sudo neo disks forget disk1 --yes", { ok: true }).out);
			vm.off();
			vm.disks = [target, data];
		},
	);

	group.case(
		"S3.1",
		"an encrypted data disk there: set up, recovery key shown, open after a locked start",
		() => {
			vm.start();
			vm.waitSsh(600);
			vm.waitNeod();
			const job = setUp(vm, "one", "Data one");
			group.note(job.log.join("\n"));
			assert.equal(waitState(vm, "ready").encrypted, true);
			vm.sh(`echo mine >${PLACE}/proof.txt; sync`);
			const shown = vm.ssh("sudo neo disks recovery-key disk1", {
				input: `${PASSWORD}\n`,
				ok: true,
			});
			group.note(`${shown.code} ${shown.out}${shown.err}`);
			assert.equal(shown.code, 0);
			const key = /[A-Z2-7]{7}(?:-[A-Z2-7]{7}){7}/.exec(shown.out)[0];
			assert.equal(vm.sh("cat /etc/neo/disk-keys/recovery/disk1"), key);
			assert.notEqual(
				vm.ssh("sudo neo disks recovery-key disk1", {
					input: "wrong password\n",
					ok: true,
				}).code,
				0,
			);
			group.note(`ssh after ${vm.reboot(600)} s`);
			vm.waitNeod();
			waitState(vm, "ready");
			assert.equal(vm.sh(`cat ${PLACE}/proof.txt`), "mine");
		},
		{ needs: ["S3.0"] },
	);

	group.case(
		"S3.2",
		"Docker's images on it, a locked start with the disk and one without",
		() => {
			vm.sh(
				"until docker info >/dev/null 2>&1; do sleep 1; done; docker run -d --name keeps --restart unless-stopped -v /unnamed busybox:1.37 sh -c 'date >>/unnamed/starts; sleep 86400'",
			);
			const { jobId } = vm.neod("mutate", "disk.docker.move", {
				to: "disk1",
				stopApps: true,
			});
			const job = vm.neod("job", jobId);
			group.note(job.log.join("\n"));
			assert.equal(job.state, "succeeded", JSON.stringify(job));
			vm.reboot(600);
			vm.waitNeod();
			vm.until(
				"the container runs",
				"docker exec keeps cat /unnamed/starts",
				120,
			);
			group.note(vm.sh("findmnt -no SOURCE,OPTIONS /var/lib/containerd"));
			assert.equal(
				vm.sh("journalctl -b --no-pager | grep -i 'ordering cycle' || true"),
				"",
			);
			vm.off();
			vm.disks = [target];
			vm.start();
			group.note(`ssh without the disk after ${vm.waitSsh(600)} s`);
			vm.waitNeod();
			waitState(vm, "missing");
			assert.equal(
				vm
					.sh("systemctl is-active docker containerd | sort -u || true")
					.split("\n")
					.includes("active"),
				false,
			);
			assert.equal(
				vm.sh(
					`ls -A ${PLACE} /var/lib/containerd | grep -v ':$' | grep . || true`,
				),
				"",
			);
			vm.plug(data);
			vm.dev("one");
			pause(15_000);
			if (listed(vm).state !== "ready")
				vm.neod("mutate", "disk.data.retry", { slot: "disk1" });
			waitState(vm, "ready");
			vm.until("the container runs again", "docker exec keeps true", 180);
		},
		{ needs: ["S3.1"] },
	);

	group.case(
		"S3.3",
		"use-again on this system refuses its own system disk's twin",
		() => {
			// the disk the system was moved from is plain; the encrypted one is in use and must not even be looked into
			const part = vm.sh(
				"lsblk -nrpo NAME,FSTYPE | awk '$2 == \"crypto_LUKS\" { print $1 }' | head -n 1",
			);
			const r = vm.ssh(`echo x | sudo neo disks use-again disk2 ${part}`, {
				ok: true,
			});
			group.note(`${r.code} ${r.err}`);
			assert.notEqual(r.code, 0);
		},
		{ needs: ["S3.1"] },
	);
}
