// A data disk that is not encrypted, and the drive operations beside it, on devices as a real kernel and udev have them (m6 cases G2 and G3):
// the dev target makes its partition nodes itself and cannot take a disk away.

import assert from "node:assert/strict";
import { boot, listed, machine, waitState } from "./apps-kit.mjs";
import { disk, pause } from "./vm.mjs";

const PLACE = "/srv/disks/disk1";

export function plain(group) {
	const stick = {
		id: "two",
		file: disk("plain-two", { gib: 3 }),
		bus: "usb",
	};
	const { vm, data } = machine(group, "plain", "plain", {
		gib: 3,
		extra: [stick],
		memory: 4096,
	});

	group.case(
		"G3",
		"one partition is formatted while the other stays as it is, twenty times; then the whole drive",
		() => {
			boot(vm);
			const dev = vm.dev("two");
			vm.neod("partition", dev, [
				{ sizeBytes: 500 * 1024 * 1024, fs: "ext4", label: "files" },
				{ sizeBytes: "rest", fs: "ext4", label: "share" },
			]);
			vm.sh(
				`udevadm settle; mount /dev/${dev}1 /mnt; echo mine >/mnt/mine; umount /mnt`,
			);
			for (let i = 1; i <= 20; i++) {
				vm.neod("format", dev, `/dev/${dev}2`, `try${i}`);
				vm.sh("udevadm settle");
				assert.equal(
					vm.sh(`blkid -p -o value -s LABEL /dev/${dev}2`),
					`try${i}`,
				);
			}
			assert.equal(
				vm.sh(`mount -o ro /dev/${dev}1 /mnt; cat /mnt/mine; umount /mnt`),
				"mine",
			);
			vm.neod("format", dev, `/dev/${dev}`, "whole");
			assert.equal(vm.sh(`blkid -p -o value -s LABEL /dev/${dev}`), "whole");
		},
	);

	group.case(
		"G2a",
		"a stick with files is kept, pulled out and put in again",
		() => {
			const dev = vm.dev("two");
			vm.sh(`mount /dev/${dev} /mnt; echo mine >/mnt/mine; umount /mnt`);
			const job = vm.neod("keep", dev, `/dev/${dev}`, "Stick");
			assert.equal(job.state, "succeeded", JSON.stringify(job));
			assert.equal(waitState(vm, "ready").removable, true);
			assert.equal(vm.sh(`cat ${PLACE}/mine`), "mine");
			vm.unplug("two");
			waitState(vm, "missing");
			assert.equal(vm.sh(`ls -A ${PLACE}`), "");
			assert.equal(vm.sh(`findmnt ${PLACE} || echo none`), "none");
			vm.plug(stick);
			// a removable disk is wanted by its device: nobody has to press anything
			waitState(vm, "ready", 60);
			assert.equal(vm.sh(`cat ${PLACE}/mine`), "mine");
			vm.neod("mutate", "disk.data.stop", { slot: "disk1" });
			waitState(vm, "stopped");
		},
		{ needs: ["G3"] },
	);

	group.case(
		"G2b",
		"a plain disk: erased, missing at the start, plugged in later",
		() => {
			const job = vm.neod("erase", vm.dev("one"), "Data one");
			assert.equal(job.state, "succeeded", JSON.stringify(job));
			const { slot } = job;
			assert.equal(waitState(vm, "ready", 60, slot).encrypted, false);
			vm.sh(`echo mine >/srv/disks/${slot}/mine; sync`);
			vm.off();
			vm.disks = vm.disks.filter((d) => d !== data);
			group.note(
				`ssh after ${boot(vm)} s; ${vm.sh("systemd-analyze time | head -n 1")}`,
			);
			waitState(vm, "missing", 60, slot);
			assert.equal(vm.sh(`ls -A /srv/disks/${slot}`), "");
			assert.notEqual(vm.try(`touch /srv/disks/${slot}/x`).code, 0);
			vm.plug(data);
			pause(45_000);
			group.note(
				`45 s after it was plugged in: ${JSON.stringify(listed(vm, slot))}`,
			);
			if (listed(vm, slot).state !== "ready")
				vm.neod("mutate", "disk.data.retry", { slot });
			waitState(vm, "ready", 60, slot);
			assert.equal(vm.sh(`cat /srv/disks/${slot}/mine`), "mine");
		},
		{ needs: ["G3"] },
	);

	group.case(
		"G2c",
		"Stop using a plain disk, and a restart: it stays off until it is wanted again",
		() => {
			const { slot } = listed(vm, "disk2") ?? listed(vm);
			vm.neod("mutate", "disk.data.stop", { slot });
			waitState(vm, "stopped", 60, slot);
			vm.reboot();
			vm.waitNeod();
			pause(45_000);
			group.note(
				`${JSON.stringify(listed(vm, slot))}; ${vm.sh(`systemctl is-enabled srv-disks-${slot}.mount || true; findmnt /srv/disks/${slot} || echo 'not mounted'`)}`,
			);
			assert.equal(listed(vm, slot).state, "stopped");
			assert.equal(
				vm.sh(`findmnt /srv/disks/${slot} || echo 'not mounted'`),
				"not mounted",
			);
			vm.neod("mutate", "disk.data.retry", { slot });
			waitState(vm, "ready", 60, slot);
			assert.equal(vm.sh(`cat /srv/disks/${slot}/mine`), "mine");
		},
		{ needs: ["G2b"] },
	);
}
