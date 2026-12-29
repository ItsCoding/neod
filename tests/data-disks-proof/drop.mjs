// Drop's files on a data disk (m6 case P): its file process is confined to two folders and was started before the disk was there, and it must let
// go of a disk that leaves, or that disk cannot be connected again.

import assert from "node:assert/strict";
import { boot, listed, machine, setUp, waitState } from "./apps-kit.mjs";
import { pause } from "./vm.mjs";

const PLACE = "/srv/disks/disk1";
const MIB = 1024 * 1024;

function cases(group, image) {
	const id = (n) => (image === "plain" ? n : `S6.${n}`);
	const { vm, data } = machine(group, `drop-${image}`, image, { gib: 4 });
	let first = "";
	const get = (name) => vm.neod("drop-get", name);

	group.case(
		id("P1"),
		"a disk set up while Drop runs is chosen for it, and takes a file",
		() => {
			boot(vm);
			// the image has no gateway, and the rule that lets neod start Drop's file process again comes with the gateway's stage
			vm.sh(
				"install -m 0644 /root/release/neo/install/polkit/51-neo-gateway.rules /etc/polkit-1/rules.d/; systemctl restart polkit",
			);
			vm.neod("drop-put", "before.bin", String(MIB));
			vm.neod("mutate", "drop.items.remove", {
				id: vm.neod("query", "drop.items.list", {}).items[0].id,
			});
			setUp(vm, "one", "Data one");
			assert.equal(waitState(vm, "ready").encrypted, image === "encrypted");
			const change = {
				target: { kind: "disk", disk: "disk1" },
				quotaBytes: 1024 * MIB,
			};
			if (image === "plain") {
				const r = vm.neodTry("mutate", "drop.settings.set", change);
				assert.match(r.error ?? "", /is not encrypted/);
				change.acceptPlain = true;
			}
			vm.neod("mutate", "drop.settings.set", change);
			first = vm.neod("drop-put", "first.bin", String(60 * MIB));
			assert.equal(get("first.bin"), first);
			group.note(vm.sh(`find ${PLACE}/neod/drop -printf '%M %u:%g %s %P\\n'`));
			assert.match(
				vm.sh(
					`find ${PLACE}/neod/drop -type f -size +50M -exec sha256sum {} +`,
				),
				new RegExp(`^${first}`),
				"the file lies on the disk",
			);
		},
	);
	group.case(
		id("P2"),
		"pulled and put back: Drop lets go, the disk is connected again, the file is whole",
		() => {
			vm.unplug("one");
			waitState(vm, "missing");
			const r = vm.neodTry("drop-get", "first.bin");
			group.note(`without the disk: ${JSON.stringify(r).slice(0, 400)}`);
			assert(r.error);
			const put = vm.neodTry("drop-put", "lost.bin", String(MIB));
			group.note(`an upload then: ${JSON.stringify(put).slice(0, 400)}`);
			assert(put.error);
			assert.equal(vm.sh(`ls -A ${PLACE}`), "");
			vm.plug(data);
			vm.dev("one");
			pause(45_000);
			group.note(`45 s after it is back: ${JSON.stringify(listed(vm))}`);
			if (listed(vm).state !== "ready")
				group.note(
					JSON.stringify(
						vm.neodTry("mutate", "disk.data.retry", { slot: "disk1" }),
					),
				);
			waitState(vm, "ready");
			assert.equal(get("first.bin"), first);
			const second = vm.neod("drop-put", "second.bin", String(3 * MIB));
			assert.equal(get("second.bin"), second);
		},
		{ needs: [id("P1")] },
	);
	group.case(
		id("P3"),
		"Stop using while Drop has files there, connected again, and a restart",
		() => {
			group.note(
				JSON.stringify(
					vm.neodTry("mutate", "disk.data.stop", { slot: "disk1" }),
				),
			);
			if (listed(vm).state === "stopped") {
				assert(vm.neodTry("drop-get", "first.bin").error);
				vm.neod("mutate", "disk.data.retry", { slot: "disk1" });
			}
			waitState(vm, "ready");
			assert.equal(get("first.bin"), first);
			vm.reboot();
			vm.waitNeod();
			waitState(vm, "ready");
			assert.equal(get("first.bin"), first);
		},
		{ needs: [id("P2")] },
	);
}
export const drop = (group) => cases(group, "plain");
export const dropEnc = (group) => cases(group, "encrypted");
