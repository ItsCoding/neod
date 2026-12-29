// Drop's files on a data disk (m6 case P): its file process is confined to two folders and was started before the disk was there, and it must let
// go of a disk that leaves, or that disk cannot be connected again.

import assert from "node:assert/strict";
import {
	boot,
	listed,
	machine,
	setUp,
	stack,
	waitDocker,
	waitState,
} from "./apps-kit.mjs";
import { disk, pause } from "./vm.mjs";

const PLACE = "/srv/disks/disk1";
/** As the owner does it: when neod says that something else is on at that drive, once more a little later. */
const forget = (vm, slot = "disk1") => {
	for (let tries = 0; ; tries++) {
		const r = vm.ssh(`sudo neo disks forget ${slot} --yes 2>&1`, { ok: true });
		if (tries === 12 || !/Another change to this drive/.test(r.out)) return r;
		pause(5000);
	}
};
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
			const { diskId, encrypted } = waitState(vm, "ready");
			assert.equal(encrypted, image === "encrypted");
			const change = {
				target: { kind: "disk", disk: "disk1", diskId },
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

/** P4 and P5: another disk gets the place of the one Drop and an app have their data on, and the first one comes back. */
export function swap(group) {
	const other = { id: "two", file: disk("swap-two", { gib: 2 }) };
	const { vm, data } = machine(group, "swap", "plain", {
		gib: 4,
		extra: [other],
	});
	let first = "";
	const runs = () =>
		vm.sh(
			"docker inspect own-own-1 --format '{{.State.Running}}' 2>/dev/null || echo gone",
		);
	const start = () => {
		const r = vm.neodTry("mutate", "stacks.action", {
			name: "own",
			action: "up",
			opId: "auto",
		});
		return r.answer?.jobId ? vm.neod("job", r.answer.jobId) : r;
	};
	/** The first disk with its files, the way the page asks for it: once plainly, and with taking it over when neod wants to hear that. */
	const connectAgain = () => {
		const part = `/dev/${vm.dev("one")}1`;
		let job = vm.neod("keep", vm.dev("one"), part, "Data one");
		if (job.state !== "succeeded") {
			group.note(`without taking over: ${job.message}`);
			job = vm.neod("keep", vm.dev("one"), part, "Data one", "takeOver");
		}
		assert.equal(job.state, "succeeded", JSON.stringify(job));
		assert.equal(job.slot, "disk1");
		waitState(vm, "ready");
	};
	const all = () => vm.sh(`cd ${PLACE}; find . -xdev -type f | sort`);

	group.case(
		"P4",
		"another disk is set up at the place of the first: neither the app nor Drop goes on it",
		() => {
			boot(vm);
			waitDocker(vm);
			vm.sh(
				"install -m 0644 /root/release/neo/install/polkit/51-neo-gateway.rules /etc/polkit-1/rules.d/; systemctl restart polkit",
			);
			setUp(vm, "one", "Data one");
			const { diskId } = waitState(vm, "ready");
			vm.neod("mutate", "drop.settings.set", {
				target: { kind: "disk", disk: "disk1", diskId },
				quotaBytes: 1024 * MIB,
				acceptPlain: true,
			});
			first = vm.neod("drop-put", "first.bin", String(5 * MIB));
			stack(
				vm,
				"own",
				`services:
  own:
    image: busybox:1.37
    restart: always
    command: sh -c "echo started >>/data/starts; exec sleep 86400"
    stop_grace_period: 1s
    volumes: ["data:/data"]
volumes: { data: {} }
`,
				{ place: "disk1" },
			);
			vm.sh("docker exec own-own-1 sh -c 'echo mine >/data/mine; sync'");
			vm.unplug("one");
			waitState(vm, "missing");
			const refused = forget(vm);
			group.note(`forget while the app is there: ${refused.out}`);
			assert.notEqual(refused.code, 0);
			// not by neod: for neod it is an app that shall run and waits for its disk
			vm.sh("docker stop own-own-1");
			const gone = forget(vm);
			group.note(`forget: ${gone.out}`);
			assert.equal(gone.code, 0);
			const job = setUp(vm, "two", "Data two");
			assert.equal(job.slot, "disk1", "it got the same place");
			waitState(vm, "ready");
			const before = all();
			pause(60_000);
			group.note(`the app: ${runs()}; Start: ${JSON.stringify(start())}`);
			const put = vm.neodTry("drop-put", "second.bin", String(MIB));
			group.note(`an upload: ${JSON.stringify(put).slice(0, 400)}`);
			vm.reboot();
			vm.waitNeod();
			waitDocker(vm);
			waitState(vm, "ready");
			pause(60_000);
			group.note(
				`after a restart, the app: ${runs()}; Start: ${JSON.stringify(start())}`,
			);
			group.note(`on the other disk: ${all().replaceAll("\n", " ")}`);
			assert.notEqual(runs(), "true");
			assert(put.error);
			assert.equal(all(), before, "nothing new on the other disk");
		},
	);
	group.case(
		"P5",
		"the first disk is back at its place: the app and Drop go on with their data",
		() => {
			vm.neod("mutate", "disk.data.stop", { slot: "disk1" });
			waitState(vm, "stopped");
			vm.ssh("sudo neo disks forget disk1 --yes", { ok: true });
			vm.unplug("two");
			vm.plug(data);
			connectAgain();
			pause(60_000);
			group.note(`the app: ${runs()}`);
			if (runs() !== "true") group.note(`Start: ${JSON.stringify(start())}`);
			group.note(all());
			assert.equal(vm.sh("docker exec own-own-1 cat /data/mine"), "mine");
			// it kept its id: Drop needs no new choice either
			const get = vm.neodTry("drop-get", "first.bin");
			group.note(`Drop: ${JSON.stringify(get).slice(0, 400)}`);
			assert.equal(get.answer, first);
		},
		{ needs: ["P4"] },
	);
	group.case(
		"P8",
		"the same disk is forgotten and connected again, nothing in between: start, deploy and a move back",
		() => {
			const done = (path, input) => {
				const { jobId } = vm.neod("mutate", path, { opId: "auto", ...input });
				const job = vm.neod("job", jobId);
				assert.equal(job.state, "succeeded", `${path}: ${JSON.stringify(job)}`);
			};
			const mine = () => vm.sh("docker exec own-own-1 cat /data/mine");
			const { diskId } = waitState(vm, "ready");
			done("stacks.action", { name: "own", action: "stop" });
			// pulled out, as "Stop using" is refused while Drop keeps its files there
			const refused = vm.neodTry("mutate", "disk.data.stop", { slot: "disk1" });
			group.note(`Stop using: ${JSON.stringify(refused).slice(0, 300)}`);
			assert(refused.error);
			vm.unplug("one");
			waitState(vm, "missing");
			const gone = forget(vm);
			group.note(gone.out);
			assert.equal(gone.code, 0);
			vm.plug(data);
			connectAgain();
			assert.equal(waitState(vm, "ready").diskId, diskId, "it kept its id");
			done("stacks.action", { name: "own", action: "up" });
			assert.equal(mine(), "mine");
			done("stacks.deploy", { name: "own", acknowledge: [] });
			assert.equal(mine(), "mine");
			assert.equal(vm.neod("drop-get", "first.bin"), first);
			vm.sh("docker exec own-own-1 sh -c 'echo later >/data/later; sync'");
			done("stacks.data.move", { name: "own", to: "system", stop: true });
			assert.equal(mine(), "mine");
			assert.equal(vm.sh("docker exec own-own-1 cat /data/later"), "later");
			assert.doesNotMatch(
				vm.sh("docker inspect own-own-1 --format '{{json .Mounts}}'"),
				/disk1\.\d+"/,
			);
		},
		{ needs: ["P5"] },
	);
}

/**
 * P6 and P7 (M2 of the final review): the disk with an app's data breaks, is forgotten, and a new disk gets its place. The copy from before the
 * move is the last one then.
 */
export function swapApp(group) {
	const other = { id: "two", file: disk("swap-app-two", { gib: 2 }) };
	const { vm } = machine(group, "swap-app", "plain", {
		gib: 4,
		extra: [other],
	});
	const all = () => vm.sh(`cd ${PLACE}; find . -xdev | sort`);
	const lastCopy = () =>
		vm.sh(
			"docker volume inspect own_data --format '{{.Mountpoint}}' | while read -r at; do cat \"$at/word\"; done",
		);
	const about = () => vm.neod("query", "stacks.data.get", { name: "own" });
	const runs = () =>
		vm.sh(
			"docker ps -a --filter label=com.docker.compose.project=own --format '{{.Names}} {{.State}} {{.Mounts}}'",
		);
	const ends = (path, input) => {
		const r = vm.neodTry("mutate", path, input);
		const end = r.answer?.jobId ? vm.neod("job", r.answer.jobId) : r;
		group.note(`${path}: ${JSON.stringify(end).slice(0, 1200)}`);
		return end;
	};
	/** The copy is there, neod says that it is the last one and does not delete it. */
	const kept = () => {
		const [one] = about().old;
		group.note(JSON.stringify(about()));
		assert(one, "the old copy is on the list");
		const r = vm.neodTry("mutate", "stacks.data.deleteCopy", { id: one.id });
		const end = r.answer?.jobId ? vm.neod("job", r.answer.jobId) : r;
		group.note(`delete the old copy: ${JSON.stringify(end).slice(0, 600)}`);
		assert.equal(lastCopy(), "before");
		assert(end.error || end.state === "failed", "it is refused");
		assert(one.last, "neod says that it may be the last one");
		assert(one.held, "and why it is not deleted");
	};
	let empty = "";

	group.case(
		"P6",
		"a new disk at the place of a broken one: the app's last copy stays, nothing starts on the new disk",
		() => {
			boot(vm);
			waitDocker(vm);
			setUp(vm, "one", "Data one");
			waitState(vm, "ready");
			stack(
				vm,
				"own",
				`services:
  own:
    image: busybox:1.37
    restart: always
    command: sleep 86400
    stop_grace_period: 1s
    volumes: ["data:/data"]
volumes: { data: {} }
`,
			);
			const write = (word) =>
				vm.sh(`docker exec own-own-1 sh -c 'echo ${word} >/data/word; sync'`);
			write("before");
			const job = ends("stacks.data.move", {
				opId: "auto",
				name: "own",
				to: "disk1",
				stop: true,
			});
			assert.equal(job.state, "succeeded");
			write("newest");
			vm.unplug("one");
			waitState(vm, "missing");
			kept();
			vm.sh("docker stop own-own-1");
			const gone = forget(vm);
			group.note(gone.out);
			assert.equal(gone.code, 0);
			kept();
			assert.equal(setUp(vm, "two", "Data two").slot, "disk1");
			waitState(vm, "ready");
			empty = all();
			pause(60_000);
			kept();
			group.note(runs());
			ends("stacks.action", { name: "own", action: "up", opId: "auto" });
			ends("stacks.deploy", { name: "own", opId: "auto", acknowledge: [] });
			vm.reboot();
			vm.waitNeod();
			waitDocker(vm);
			waitState(vm, "ready");
			pause(60_000);
			group.note(`after a restart: ${runs()}`);
			kept();
			assert.doesNotMatch(runs(), / running /);
			assert.equal(all(), empty, "nothing new on the other disk");
		},
	);
	group.case(
		"P7",
		"the app is deleted with its volumes: the last copy stays",
		() => {
			const { id } = vm.neod("query", "stacks.get", { name: "own" });
			ends("stacks.delete", {
				name: "own",
				id,
				confirm: "own",
				removeVolumes: true,
				removeProjectDir: true,
				opId: "auto",
			});
			assert.equal(lastCopy(), "before");
			assert.equal(all(), empty);
		},
		{ needs: ["P6"] },
	);
}

/** P9 and P10: a disk copied file by file, neod's marker with it. The copy is not the disk an app's data is on, whatever its marker says. */
export function swapCopy(group) {
	const other = { id: "two", file: disk("swap-copy-two", { gib: 4 }) };
	const { vm, data } = machine(group, "swap-copy", "plain", {
		gib: 4,
		extra: [other],
	});
	let firstId = "";
	const act = (action) => {
		const r = vm.neodTry("mutate", "stacks.action", {
			name: "own",
			action,
			opId: "auto",
		});
		return r.answer?.jobId ? vm.neod("job", r.answer.jobId) : r;
	};
	const runs = () =>
		vm.sh(
			"docker inspect own-own-1 --format '{{.State.Running}}' 2>/dev/null || echo gone",
		);
	const marker = (at) => JSON.parse(vm.sh(`cat ${at}/.neod-disk`));
	const stopAndForget = (slot) => {
		vm.neod("mutate", "disk.data.stop", { slot });
		waitState(vm, "stopped", 90, slot);
		const gone = forget(vm, slot);
		group.note(gone.out);
		assert.equal(gone.code, 0);
	};
	/** Set up with its files kept, as the page asks for it. */
	const keep = (id, name) => {
		const at = vm.dev(id);
		const part = `/dev/${at}1`;
		group.note(
			`the page sees on ${id}: ${JSON.stringify(vm.neodTry("peek", at, part))}`,
		);
		let job = vm.neod("keep", at, part, name);
		if (job.state !== "succeeded") {
			group.note(`without taking over: ${job.message}`);
			job = vm.neod("keep", at, part, name, "takeOver");
		}
		assert.equal(job.state, "succeeded", JSON.stringify(job));
		return waitState(vm, "ready", 90, job.slot);
	};
	group.case(
		"P9",
		"a disk copied file by file, the first one forgotten, the copy set up with its files: it is another disk",
		() => {
			boot(vm);
			waitDocker(vm);
			setUp(vm, "one", "Data one");
			firstId = waitState(vm, "ready").diskId;
			stack(
				vm,
				"own",
				`services:
  own:
    image: busybox:1.37
    restart: always
    command: sh -c "echo started >>/data/starts; exec sleep 86400"
    stop_grace_period: 1s
    volumes: ["data:/data"]
volumes: { data: {} }
`,
				{ place: "disk1" },
			);
			vm.sh("docker exec own-own-1 sh -c 'echo mine >/data/mine; sync'");
			assert.equal(act("stop").state, "succeeded");
			const at = vm.dev("two");
			vm.sh(`echo 'type=linux' | sfdisk -q --label gpt /dev/${at}; udevadm settle
mkfs.ext4 -q /dev/${at}1; mkdir -p /mnt/copy; mount /dev/${at}1 /mnt/copy
rsync -aHAX ${PLACE}/ /mnt/copy/; sync`);
			assert.deepEqual(marker("/mnt/copy"), marker(PLACE));
			vm.sh("umount /mnt/copy; udevadm settle");
			stopAndForget("disk1");
			vm.unplug("one");
			const copy = keep("two", "The copy");
			assert.equal(copy.slot, "disk1", "it got the same place");
			assert.notEqual(copy.diskId, firstId, "it is not the known disk");
			const now = marker(PLACE);
			group.note(`its marker now: ${JSON.stringify(now)}`);
			assert.equal(now.diskId, copy.diskId);
			const before = vm.sh(`cd ${PLACE}; find . -xdev -type f | sort`);
			const r = act("up");
			group.note(`Start: ${JSON.stringify(r).slice(0, 600)}`);
			assert.notEqual(r.state, "succeeded");
			pause(60_000);
			assert.notEqual(runs(), "true");
			assert.equal(
				vm.sh(`cd ${PLACE}; find . -xdev -type f | sort`),
				before,
				"nothing new on the copy",
			);
			assert.equal(
				vm.sh(`cat ${PLACE}/neod/apps/own/*/starts | wc -l`),
				"1",
				"the app did not run on the copy",
			);
		},
	);
	group.case(
		"P10",
		"the first disk is connected again, beside the copy and then alone: it is the known one, and the app goes on",
		() => {
			vm.plug(data);
			const beside = keep("one", "Data one");
			group.note(`beside the copy: ${JSON.stringify(beside)}`);
			assert.equal(beside.diskId, firstId, "it kept its id");
			assert.notEqual(beside.slot, "disk1", "the copy is at that place");
			group.note(
				`Start there: ${JSON.stringify(act("up")).slice(0, 600)}; the app: ${runs()}`,
			);
			assert.equal(
				vm.sh(`cat ${PLACE}/neod/apps/own/*/starts | wc -l`),
				"1",
				"the app did not run on the copy",
			);
			if (runs() === "true") act("stop");
			stopAndForget(beside.slot);
			stopAndForget("disk1");
			vm.unplug("two");
			const alone = keep("one", "Data one");
			assert.equal(alone.diskId, firstId, "it kept its id");
			assert.equal(alone.slot, "disk1", "it has its place again");
			const r = act("up");
			assert.equal(r.state, "succeeded", JSON.stringify(r));
			assert.equal(vm.sh("docker exec own-own-1 cat /data/mine"), "mine");
		},
		{ needs: ["P9"] },
	);
}
