// Disks of virtual machines on a data disk, with the real libvirt, its AppArmor profile and a machine that writes (m6 cases M1 to M8).

import assert from "node:assert/strict";
import { join } from "node:path";
import { boot, listed, machine, setUp, waitState } from "./apps-kit.mjs";
import { HERE, pause } from "./vm.mjs";

const HOME = "/var/lib/libvirt/images/neo-vms";
const ON_DISK = "/srv/disks/disk1/neod/machines";
const NAME = "proof";

export const make = (vm, name, file) => {
	vm.put(
		join(HERE, "guest/make-machine.sh"),
		"/root/proof/make-machine.sh",
		"0755",
	);
	vm.sh(
		`mkdir -p "$(dirname ${file})"; /root/proof/make-machine.sh ${name} ${file}`,
		{ timeoutS: 400 },
	);
	vm.until(
		"neod sees the machine",
		`/opt/neo/node/bin/node /root/proof/neod.mjs query machines.list | grep -q '"${name}"'`,
		60,
	);
};
export const fileOf = (vm, name = NAME) =>
	vm.sh(
		`virsh dumpxml --inactive ${name} | sed -n "s/.*<source file='\\([^']*\\)'.*/\\1/p" | head -n 1`,
	);
const liveOf = (vm, name = NAME) =>
	vm.sh(
		`virsh dumpxml ${name} | sed -n "s/.*<source file='\\([^']*\\)'.*/\\1/p" | head -n 1`,
	);
const state = (vm, name = NAME) =>
	vm.sh(`virsh domstate --reason ${name} | head -n 1`);
/** How often the machine was started, as its own disk says. (Debian 13's `qemu-img dd` counts what it skips into `count`; later ones do not.) */
const starts = (vm, file) =>
	Number(
		vm.sh(
			`qemu-img dd -U -f qcow2 -O raw bs=512 skip=2048 count=2049 if=${file} of=/run/proof-n >/dev/null; head -c 512 /run/proof-n | tr -d '\\0'; rm /run/proof-n`,
		) || 0,
	);
/** The 300 MB the machine was made with (from 16 MB on; it writes its counter and the time before that). */
export const content = (vm, file) =>
	vm.sh(
		`qemu-img convert -U -f qcow2 -O raw ${file} /var/tmp/proof.raw; dd if=/var/tmp/proof.raw bs=1M skip=16 count=300 status=none | sha256sum; rm /var/tmp/proof.raw`,
		{ timeoutS: 300 },
	);
export const runsWith = (vm, n, name = NAME, limitS = 150) => {
	const end = Date.now() + limitS * 1000;
	let seen = -1;
	while (Date.now() < end) {
		if (state(vm, name).startsWith("running")) {
			seen = starts(vm, liveOf(vm, name));
			if (seen === n) return;
		}
		pause(3000);
	}
	throw new Error(
		`${name} did not come to start ${n}: ${state(vm, name)}, its disk says ${seen}`,
	);
};
export const stop = (vm, name = NAME) => {
	vm.sh(`virsh -q shutdown ${name}`);
	vm.until("it is off", `virsh domstate ${name} | grep -q 'shut off'`, 60);
};
export function move(vm, to, name = NAME, more = {}) {
	const r = vm.neodTry("mutate", "machines.disks.move", {
		opId: "auto",
		name,
		target: "vda",
		to,
		shutDown: true,
		...more,
	});
	return r.answer
		? vm.neod("job", r.answer.jobId)
		: { state: "refused", message: r.error, log: [] };
}
const facts = (vm, file) =>
	vm.sh(
		`stat -c '%U:%G %a' ${file}; qemu-img info -U ${file} | grep -e 'virtual size' -e 'file format'`,
	);
const denied = (vm) =>
	vm.sh(
		"journalctl -b -k --no-pager | grep 'apparmor=\"DENIED\"' | grep -i libvirt | tail -n 5 || true",
	);

function everyday(group, image) {
	const id = (n) => (image === "plain" ? n : `S2.${n}`);
	const { vm, data } = machine(group, `machines-${image}`, image, {
		memory: 7168,
	});
	let n = 0;
	let has = "";

	group.case(id("M1"), "moved to the data disk and back while it runs", () => {
		boot(vm);
		setUp(vm, "one", "Data one");
		waitState(vm, "ready");
		make(vm, NAME, `${HOME}/proof.qcow2`);
		vm.sh(`virsh -q start ${NAME}`);
		n = 1;
		runsWith(vm, n);
		const before = facts(vm, fileOf(vm));
		has = content(vm, fileOf(vm));
		for (const [to, folder] of [
			["disk1", ON_DISK],
			["system", HOME],
			["disk1", ON_DISK],
		]) {
			const job = move(vm, to);
			group.note(
				`to ${to}: ${job.state}: ${job.message}\n${job.log.join("\n")}`,
			);
			assert.equal(job.state, "succeeded", JSON.stringify(job));
			runsWith(vm, ++n);
			const file = fileOf(vm);
			assert(file.startsWith(`${folder}/`), file);
			group.note(`${file}\n${facts(vm, file)}`);
			assert.equal(content(vm, file), has, "what the machine has");
			assert.equal(
				facts(vm, file).split("\n").slice(1).join(),
				before.split("\n").slice(1).join(),
			);
			group.note(
				vm.sh(
					`virsh vol-dumpxml ${file} | grep -e capacity -e allocation -e "format type" -e mode`,
				),
			);
		}
		assert.equal(denied(vm), "");
		stop(vm);
		group.note(`after the stop: ${facts(vm, fileOf(vm))}`);
		vm.sh(`virsh -q start ${NAME}`);
		runsWith(vm, ++n);
	});

	group.case(
		id("M4"),
		"starts with the host: with the disk, and after the disk was missing",
		() => {
			vm.sh(`virsh -q autostart ${NAME}`);
			vm.reboot();
			vm.waitNeod();
			runsWith(vm, ++n, NAME, 240);
			vm.off();
			vm.disks = vm.disks.filter((d) => d !== data);
			boot(vm);
			waitState(vm, "missing");
			pause(45_000);
			group.note(`virsh domstate --reason without the disk: ${state(vm)}`);
			group.note(
				vm.sh(
					"virsh pool-list --all; journalctl -b --no-pager -u libvirtd -u virtqemud | tail -n 8",
				),
			);
			group.note(
				JSON.stringify(
					vm.neodTry("mutate", "machines.power", {
						name: NAME,
						action: "start",
						opId: "auto",
					}),
				),
			);
			assert.equal(vm.sh("ls -A /srv/disks/disk1"), "");
			vm.plug(data);
			vm.dev("one");
			pause(15_000);
			if (listed(vm).state !== "ready")
				vm.neod("mutate", "disk.data.retry", { slot: "disk1" });
			waitState(vm, "ready");
			runsWith(vm, ++n, NAME, 240);
			assert.equal(content(vm, fileOf(vm)), has, "what the machine has");
		},
		{ needs: [id("M1")] },
	);

	group.case(
		id("M8"),
		"the disk is pulled while the machine runs",
		() => {
			vm.unplug("one");
			waitState(vm, "missing", 120);
			pause(20_000);
			group.note(`${state(vm)}; ${JSON.stringify(listed(vm))}`);
			vm.plug(data);
			vm.dev("one");
			pause(20_000);
			if (listed(vm).state !== "ready")
				group.note(
					`Try again: ${JSON.stringify(vm.neodTry("mutate", "disk.data.retry", { slot: "disk1" }))}`,
				);
			group.note(`with the disk back: ${state(vm)}; ${listed(vm).state}`);
			if (!state(vm).startsWith("shut off")) vm.sh(`virsh -q destroy ${NAME}`);
			if (listed(vm).state !== "ready")
				group.note(
					`Try again, the machine off: ${JSON.stringify(vm.neodTry("mutate", "disk.data.retry", { slot: "disk1" }))}`,
				);
			waitState(vm, "ready");
			if (!state(vm).startsWith("running"))
				vm.neodTry("mutate", "machines.power", {
					name: NAME,
					action: "start",
					opId: "auto",
				});
			runsWith(vm, ++n, NAME, 240);
			assert.equal(content(vm, fileOf(vm)), has, "what the machine has");
		},
		{ needs: [id("M4")] },
	);

	if (image !== "plain") return;

	group.case(
		"M5",
		"a disk outside neod's folders is brought in, by the real helper unit",
		() => {
			for (const [name, file, to, folder] of [
				["out-a", "/srv/old machines/a.qcow2", "disk1", ON_DISK],
				["out-b", "/mnt/old/b.qcow2", "system", HOME],
			]) {
				const at = file.replace(" ", "-");
				make(vm, name, at);
				vm.sh(`virsh -q start ${name}`);
				runsWith(vm, 1, name);
				stop(vm, name);
				const sum = vm.sh(`sha256sum <${at}`);
				const job = move(vm, to, name);
				group.note(`${job.state}: ${job.message}\n${job.log.join("\n")}`);
				assert.equal(job.state, "succeeded", JSON.stringify(job));
				assert(fileOf(vm, name).startsWith(`${folder}/`));
				assert.equal(
					vm.sh(`sha256sum <${at}`),
					sum,
					"the old file is not touched",
				);
				assert.equal(vm.sh(`sha256sum <${fileOf(vm, name)}`), sum);
				group.note(facts(vm, fileOf(vm, name)));
				vm.sh(`virsh -q start ${name}`);
				runsWith(vm, 2, name);
				stop(vm, name);
			}
			assert.equal(denied(vm), "");
		},
		{ needs: ["M1"] },
	);

	group.case(
		"M3",
		"virsh start from outside, again and again, while the disk is moved",
		() => {
			stop(vm);
			let done = 0;
			for (const delayS of [4, 6, 8, 10, 12, 14, 17, 20, 40]) {
				const before = fileOf(vm);
				// a start that wins the race may rightly end a move: the next one goes where the machine is not
				const to = before.startsWith(`${ON_DISK}/`) ? "system" : "disk1";
				const was = starts(vm, fileOf(vm));
				const { jobId } = vm.neod("mutate", "machines.disks.move", {
					opId: "auto",
					name: NAME,
					target: "vda",
					to,
					shutDown: false,
				});
				// later each time, so that it falls before, around and after the switch
				vm.sh(
					`systemd-run --quiet --collect --unit=proof-start bash -c 'sleep ${delayS}; while :; do virsh -q start ${NAME} 2>&1 && echo started && break; done'`,
				);
				const job = vm.neod("job", jobId);
				vm.try("systemctl stop proof-start");
				group.note(
					`to ${to}, started from outside after ${delayS} s: ${job.state} after ${(job.updatedAt - job.createdAt) / 1000} s: ${job.message}`,
				);
				assert.equal(fileOf(vm) !== before, job.state === "succeeded");
				if (job.state === "succeeded") done += 1;
				if (!state(vm).startsWith("running")) vm.sh(`virsh -q start ${NAME}`);
				runsWith(vm, was + 1);
				assert.equal(
					fileOf(vm),
					liveOf(vm),
					"it runs on the file its definition names",
				);
				stop(vm);
				assert.equal(starts(vm, fileOf(vm)), was + 1);
				assert.equal(content(vm, fileOf(vm)), has, "what the machine has");
				group.note(`old disks: ${vm.sh(`ls -la ${HOME} ${ON_DISK}`)}`);
				vm.sh(
					`f="$(virsh dumpxml ${NAME} | sed -n "s/.*<source file='\\([^']*\\)'.*/\\1/p")"; find ${HOME} ${ON_DISK} -name '*proof*' ! -path "$f" -delete; for p in neo-vms neo-disk1; do virsh -q pool-refresh $p; done`,
				);
			}
			group.note(`${done} of 9 moves went through`);
			assert(done > 0 && done < 9, "both ends of the race were seen");
		},
		{ needs: ["M5"] },
	);
}
export const machines = (group) => everyday(group, "plain");
export const machinesEnc = (group) => everyday(group, "encrypted");

/** M2: the power goes at each step, both ways, and from a folder outside neod. */
export function machinesCut(group) {
	const { vm } = machine(group, "machines-cut", "plain", { memory: 5120 });
	let has = "";
	group.case("M2.0", "a machine on the system disk that runs", () => {
		boot(vm);
		setUp(vm, "one", "Data one");
		waitState(vm, "ready");
		make(vm, NAME, `${HOME}/proof.qcow2`);
		vm.sh(`virsh -q start ${NAME}`);
		runsWith(vm, 1);
		has = content(vm, fileOf(vm));
		vm.snap("system");
		assert.equal(move(vm, "disk1").state, "succeeded");
		runsWith(vm, 2);
		vm.sh(`rm -f ${HOME}/proof*; virsh -q pool-refresh neo-vms`);
		vm.snap("disk1");
		stop(vm);
		vm.sh(`virsh -q undefine ${NAME}; mkdir -p /mnt/old; mv ${ON_DISK}/proof* /mnt/old/; f="$(ls /mnt/old/proof*)"
sed "s#<source file='[^']*'/>#<source file='$f'/>#" /root/proof/machine.xml >/root/proof/outside.xml; virsh -q define /root/proof/outside.xml; virsh -q start ${NAME}; virsh -q pool-refresh neo-disk1`);
		runsWith(vm, 3);
		vm.snap("outside");
	});
	const XML = `/etc/libvirt/qemu/${NAME}.xml`;
	const points = (folder) => [
		["in the copy", `bytes_in('${folder}') > 80_000_000`, 0, false],
		[
			"the copy is whole, not switched",
			`bytes_in('${folder}') > 310_000_000`,
			0.2,
			false,
		],
		["the definition is changed", `says('${XML}', '${folder}')`, 0, null],
		[
			"the machine starts",
			// libvirt's new definition may not be on the disk yet: either end is right while nothing was written to the new file
			`says('${XML}', '${folder}') and runs('guest=${NAME}')`,
			0,
			null,
		],
		[
			"the machine has run for 4 s",
			`says('${XML}', '${folder}') and runs('guest=${NAME}')`,
			4,
			null,
		],
		[
			"the machine has run for 20 s",
			`says('${XML}', '${folder}') and runs('guest=${NAME}')`,
			20,
			true,
		],
	];
	let i = 0;
	for (const [from, to, folder, n] of [
		["system", "disk1", ON_DISK, 1],
		["disk1", "system", HOME, 2],
		["outside", "disk1", ON_DISK, 3],
	])
		for (const [what, condition, delayS, moved] of points(folder))
			group.case(
				`M2.${++i}`,
				`power cut from ${from} to ${to}: ${what}`,
				() => {
					vm.back(from);
					vm.waitNeod();
					const old = fileOf(vm);
					const begin = () =>
						vm.neod("mutate", "machines.disks.move", {
							opId: "auto",
							name: NAME,
							target: "vda",
							to,
							shutDown: true,
						});
					assert(
						vm.cutWhen(condition, begin, { delayS }),
						"the moment did not come",
					);
					vm.waitNeod();
					waitState(vm, "ready");
					// the move is over once the machine runs: a machine without autostart is off after a power cut, like every other
					const end = Date.now() + 90_000;
					while (!state(vm).startsWith("running") && Date.now() < end)
						pause(2000);
					const there = () =>
						vm
							.sh(
								`ls ${HOME}/${NAME}* ${ON_DISK}/* /mnt/old/* 2>/dev/null || true`,
							)
							.split("\n")
							.filter(Boolean);
					const by = state(vm).startsWith("running") ? "by itself" : "by hand";
					if (by === "by hand") {
						const files = there();
						group.note(
							`off after the start, defined with ${fileOf(vm)}: ${files.map((f) => `${f} started ${starts(vm, f)} times`).join(", ")}`,
						);
						const newer = files.find(
							(f) => starts(vm, f) > starts(vm, fileOf(vm)),
						);
						if (newer) {
							// the definition was lost and the machine ran on the new file: neod starts nothing, and says that there are two
							const said = vm.sh(
								`sqlite3 -readonly /var/lib/neo/neo.db "select message, result from job where target = '${NAME}' order by created_at desc limit 2"`,
							);
							group.note(`${newer} is newer; neod says: ${said}`);
							assert.match(said, /Look at both files first/);
							return;
						}
						vm.sh(`virsh -q start ${NAME}`);
					}
					pause(25_000);
					const file = fileOf(vm);
					assert.equal(file, liveOf(vm));
					group.note(
						`${by}: ${file}, started ${starts(vm, file)} times; ${vm.sh(`ls ${HOME} ${ON_DISK}`).replaceAll("\n", " ")}`,
					);
					if (moved !== null) assert.equal(file !== old, moved);
					// listed only now: neod removes an unfinished copy in the first seconds after the start
					for (const f of there())
						assert(
							f === file || starts(vm, f) < starts(vm, file),
							`it runs on the newest of its files, not on ${file} while ${f} is newer`,
						);
					// the start before the cut counts too
					if (moved) assert(starts(vm, file) > n + 1, "both starts are there");
					assert(starts(vm, file) > n, "the disk goes on from where it was");
					stop(vm);
					vm.sh(`qemu-img check -q ${file}`);
					assert.equal(content(vm, file), has, "what the machine has");
					if (file === old) {
						const job = move(vm, to);
						assert.equal(job.state, "succeeded", JSON.stringify(job));
					}
				},
				{ needs: ["M2.0"] },
			);
}
