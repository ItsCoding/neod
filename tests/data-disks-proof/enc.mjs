// Encrypted data disks on a system with an encrypted root: real cryptsetup, real systemd, restarts and power cuts.
// m6 cases E1 to E15. The group "enc" is the everyday life of a disk, "enc-again" and "enc-setup" are the cuts.

import assert from "node:assert/strict";
import { join } from "node:path";
import { disk, IMAGES, pause, Vm } from "./vm.mjs";

const KEYS = "/etc/neo/disk-keys";
const PLACE = "/srv/disks/disk1";

export function encryptedVm(group, name, disks = [], more = {}) {
	const vm = new Vm(name, {
		disks: [
			{
				id: "sys",
				file: disk(`${name}-sys`, { on: join(IMAGES, "encrypted.qcow2") }),
			},
			...disks,
		],
		...more,
	});
	group.vms.push(vm);
	return vm;
}
export function boot(vm) {
	vm.start();
	const s = vm.waitSsh(400);
	vm.waitNeod();
	return s;
}

export const listed = (vm, slot = "disk1") =>
	vm.neod("query", "disk.data.list").disks.find((d) => d.slot === slot);
export function waitState(vm, state, limitS = 90, slot = "disk1") {
	const end = Date.now() + limitS * 1000;
	for (;;) {
		const now = listed(vm, slot);
		if (now?.state === state) return now;
		if (Date.now() > end)
			throw new Error(
				`${slot} is not ${state} after ${limitS} s: ${JSON.stringify(now)}`,
			);
		pause(2000);
	}
}

/** Erases a drive and makes it a data disk in the panel; the job has to succeed. */
export function setUp(vm, id, name) {
	const job = vm.neod("erase", vm.dev(id), name);
	assert.equal(job.state, "succeeded", JSON.stringify(job, null, 1));
	return job;
}

const keyslots = (vm, part) =>
	JSON.parse(vm.sh(`cryptsetup luksDump --dump-json-metadata ${part}`))
		.keyslots;
/** Whether a secret opens the volume in that keyslot. `secret`: a shell command that prints it. */
const opens = (vm, part, slot, secret) =>
	vm.try(
		`${secret} | cryptsetup open --test-passphrase --type luks2 --key-slot ${slot} --key-file=- -- ${part}`,
	).code === 0;
const NEW_KEY = `cat ${KEYS}/disk1.key`;
const RECOVERY = `tr -d '\\n-' <${KEYS}/recovery/disk1`;

/** What has to be true of a whole encrypted disk at disk1, however it came about. */
function whole(vm, part, { recovery = RECOVERY, file } = {}) {
	const slots = keyslots(vm, part);
	assert.deepEqual(Object.keys(slots).sort(), ["0", "1"], "keyslots in use");
	assert.equal(slots[0].kdf.type, "pbkdf2");
	assert.equal(slots[1].kdf.type, "argon2id");
	assert(opens(vm, part, 0, NEW_KEY), "the key of the system opens keyslot 0");
	assert(opens(vm, part, 1, recovery), "the recovery key opens keyslot 1");
	assert.equal(
		vm.sh(`cryptsetup luksUUID ${KEYS}/disk1.header`),
		vm.sh(`cryptsetup luksUUID ${part}`),
		"the copy of the header is of this volume",
	);
	assert.equal(
		vm.try(
			`${NEW_KEY} | cryptsetup open --test-passphrase --type luks2 --key-slot 0 --key-file=- --header ${KEYS}/disk1.header -- ${part}`,
		).code,
		0,
		"the copy of the header opens with the key of now",
	);
	assert.equal(
		vm.sh(`findmnt -no SOURCE,FSTYPE ${PLACE}`).replace(/ +/, " "),
		"/dev/mapper/neo-disk1 ext4",
	);
	if (!file) return;
	assert.equal(vm.sh(`cat ${PLACE}/proof.txt`), file);
	// a file of some size too, read from the disk itself
	vm.sh(
		`sync; echo 3 >/proc/sys/vm/drop_caches; cd ${PLACE} && sha256sum -c --quiet big.sum`,
	);
}
/** What the owner has on the disk. */
const OWNERS = `echo 'of the owner' >${PLACE}/proof.txt; (cd ${PLACE}; head -c 64M /dev/urandom >big; sha256sum big >big.sum); sync`;

const bootTimes = (vm) =>
	vm.sh(
		`systemd-analyze time | head -n 2; systemctl show neo.service ssh.service docker.service -p Id,ActiveEnterTimestampMonotonic --value | paste -sd' '`,
	);
const emptyPlace = (vm, slot = "disk1") => {
	assert.equal(
		vm.sh(`ls -A /srv/disks/${slot}`),
		"",
		"the empty folder stays empty",
	);
	assert.match(
		vm.sh(`lsattr -d /srv/disks/${slot}`),
		/^\S*i/,
		"it is immutable",
	);
	assert.notEqual(
		vm.try(`touch /srv/disks/${slot}/x`).code,
		0,
		"root cannot write into it",
	);
};

export function enc(group) {
	const data = { id: "one", file: disk("enc-one", { gib: 4 }) };
	const vm = encryptedVm(group, "enc", [data]);
	let part = "";
	let recovery = "";

	group.case("E1", "set up with Debian 13's cryptsetup", () => {
		boot(vm);
		group.note(vm.sh("cryptsetup --version; findmnt -no SOURCE /"));
		const dev = vm.dev("one");
		const job = setUp(vm, "one", "Data one");
		group.note(job.log.join("\n"));
		part = `/dev/${dev}1`;
		assert.equal(vm.sh(`lsblk -dnro FSTYPE ${part}`), "crypto_LUKS");
		const view = waitState(vm, "ready");
		assert.equal(view.encrypted, true);
		assert.deepEqual(view.headerCopies, { here: true, share: false });
		vm.sh(OWNERS);
		whole(vm, part, { file: "of the owner" });
		assert(!opens(vm, part, 1, NEW_KEY) && !opens(vm, part, 0, RECOVERY));
		assert.equal(
			vm.sh(
				`stat -c '%a %U' ${KEYS} ${KEYS}/disk1.key ${KEYS}/recovery/disk1 ${KEYS}/disk1.header | paste -sd,`,
			),
			"700 root,600 root,600 root,400 root",
		);
		assert.equal(vm.sh(`stat -c %s ${KEYS}/disk1.header`), "16777216");
	});

	group.case(
		"E5",
		"the recovery key opens the disk by hand",
		() => {
			recovery = vm.sh(`cat ${KEYS}/recovery/disk1`);
			assert.match(recovery, /^[A-Z2-7]{7}(-[A-Z2-7]{7}){7}$/);
			const asShown = opens(vm, part, 1, `printf %s '${recovery}'`);
			const without = opens(
				vm,
				part,
				1,
				`printf %s '${recovery.replaceAll("-", "")}'`,
			);
			group.note(
				`typed as shown, with dashes: ${asShown}; without the dashes: ${without}`,
			);
			assert(without, "without the dashes cryptsetup takes it");
		},
		{ needs: ["E1"] },
	);

	group.case(
		"E3",
		"opens by itself after a restart",
		() => {
			group.note(`ssh after ${vm.reboot()} s`);
			vm.waitNeod();
			waitState(vm, "ready");
			// the names of the disks can change places at a start
			part = `/dev/${vm.dev("one")}1`;
			whole(vm, part, { file: "of the owner" });
			group.note(bootTimes(vm));
			group.note(
				vm.sh(`systemctl show neo-data-disk-open@disk1.service -p ExecMainStartTimestampMonotonic,ExecMainExitTimestampMonotonic
journalctl -b --no-pager | grep -i 'ordering cycle' || echo 'no ordering cycle'`),
			);
			assert.equal(
				vm.sh("journalctl -b --no-pager | grep -ci 'ordering cycle' || true"),
				"0",
			);
		},
		{ needs: ["E1"] },
	);

	group.case(
		"E16",
		"at a shutdown the disk is taken off, then closed",
		() => {
			const said = vm.sh(
				"journalctl -b -1 --no-pager -o short-monotonic -u srv-disks-disk1.mount -u neo-data-disk-open@disk1.service | tail -n 8",
			);
			group.note(said);
			const at = (what) => said.split("\n").findIndex((l) => what.test(l));
			assert(
				at(/Unmounted/) >= 0 && at(/Stopped/) > at(/Unmounted/),
				"unmounted, then stopped",
			);
			assert.doesNotMatch(said, /[Ff]ailed|still in use/);
		},
		{ needs: ["E3"] },
	);

	group.case(
		"E4",
		"a start without the disk",
		() => {
			vm.off();
			vm.disks = vm.disks.filter((d) => d !== data);
			group.note(`ssh after ${boot(vm)} s`);
			group.note(bootTimes(vm));
			const userspace = Number(
				vm.sh(
					"systemctl show neo.service -p ActiveEnterTimestampMonotonic --value",
				),
			);
			assert(
				userspace < 75_000_000,
				`neod ran ${userspace / 1e6} s after the kernel started`,
			);
			waitState(vm, "missing");
			emptyPlace(vm);
			assert.equal(vm.sh("ls /dev/mapper"), "control\nneo-root");
			vm.plug(data);
			vm.dev("one");
			pause(45_000);
			group.note(`45 s after it was plugged in: ${JSON.stringify(listed(vm))}`);
			if (listed(vm).state !== "ready") {
				vm.neod("mutate", "disk.data.retry", { slot: "disk1" });
				waitState(vm, "ready");
				group.note("connected by 'Try again'");
			}
			whole(vm, `/dev/${vm.dev("one")}1`, { file: "of the owner" });
		},
		{ needs: ["E1"] },
	);

	group.case(
		"E15",
		"pulled while in use, and back",
		() => {
			vm.sh(
				`systemd-run --quiet --unit=proof-writer bash -c 'while echo x >>${PLACE}/busy.txt; do sleep 0.2; done'`,
			);
			vm.unplug("one");
			pause(5000);
			group.note(
				vm.sh(`ls /sys/class/block/ | grep dm- | while read -r d; do echo "$d $(cat /sys/class/block/$d/dm/name): slaves $(ls /sys/class/block/$d/slaves | paste -sd,)"; done
findmnt ${PLACE} || echo 'nothing is mounted'; systemctl is-active proof-writer || true`),
			);
			waitState(vm, "missing");
			vm.sh(
				"systemctl stop proof-writer 2>/dev/null || true; systemctl reset-failed proof-writer 2>/dev/null || true",
			);
			vm.plug(data);
			vm.dev("one");
			pause(45_000);
			group.note(`45 s after it is back: ${JSON.stringify(listed(vm))}`);
			if (listed(vm).state !== "ready") {
				const r = vm.neodTry("mutate", "disk.data.retry", { slot: "disk1" });
				group.note(`Try again: ${JSON.stringify(r)}`);
			}
			waitState(vm, "ready");
			whole(vm, `/dev/${vm.dev("one")}1`, { file: "of the owner" });
			vm.sh(`echo again >${PLACE}/again.txt; sync -f ${PLACE}/again.txt`);
		},
		{ needs: ["E4"] },
	);

	group.case(
		"E10",
		"a damaged header is put back from the local copy, as docs/disk.md says",
		() => {
			vm.neod("mutate", "disk.data.stop", { slot: "disk1" });
			part = `/dev/${vm.dev("one")}1`;
			const id = vm.sh(`cryptsetup luksUUID ${part}`);
			vm.sh(
				`dd if=/dev/urandom of=${part} bs=1M count=16 conv=fsync,notrunc status=none; udevadm trigger --settle ${part}`,
			);
			assert.notEqual(
				vm.try(`cryptsetup luksUUID ${part}`).code,
				0,
				"the header is gone",
			);
			const r = vm.neodTry("mutate", "disk.data.retry", { slot: "disk1" });
			group.note(
				`with the damaged header: ${JSON.stringify(r)} ${JSON.stringify(listed(vm))}`,
			);
			emptyPlace(vm);
			// "Stop using" of a disk that does not open: neod leaves it alone while its header is put back
			vm.neod("mutate", "disk.data.stop", { slot: "disk1" });
			waitState(vm, "stopped");
			assert.equal(vm.sh(`cryptsetup luksUUID ${KEYS}/disk1.header`), id);
			vm.sh(`systemctl stop srv-disks-disk1.mount neo-data-disk-open@disk1.service
cryptsetup luksHeaderRestore --batch-mode ${part} --header-backup-file ${KEYS}/disk1.header`);
			vm.neod("mutate", "disk.data.retry", { slot: "disk1" });
			waitState(vm, "ready");
			whole(vm, part, { file: "of the owner" });
			// and it stays: the mark of "Stop using" is gone
			vm.reboot();
			vm.waitNeod();
			waitState(vm, "ready");
			part = `/dev/${vm.dev("one")}1`;
			whole(vm, part, { file: "of the owner" });
		},
		{ needs: ["E1"] },
	);

	const second = { id: "two", file: disk("enc-two", { gib: 4 }) };
	group.case(
		"E6",
		"use-again on a new system, with the recovery key alone",
		() => {
			part = `/dev/${vm.dev("one")}1`;
			const old = vm.sh(`base64 -w0 ${KEYS}/disk1.key`);
			vm.off();
			const other = encryptedVm(group, "enc-new", [data, second], {
				port: 2223,
			});
			boot(other);
			const at = `/dev/${other.dev("one")}1`;
			assert.equal(other.sh(`ls ${KEYS} 2>/dev/null || true`), "");
			const peek = other.neodTry("peek", other.dev("one"));
			group.note(`what the page sees: ${JSON.stringify(peek).slice(0, 600)}`);
			const wrong = other.ssh(
				`printf 'AAAAAAA-AAAAAAA\\n' | sudo neo disks use-again disk1 ${at}`,
				{ ok: true },
			);
			group.note(`a wrong key: exit ${wrong.code} ${wrong.err.trim()}`);
			assert.notEqual(wrong.code, 0);
			const r = other.ssh(
				`printf '%s\\n' '${recovery}' | sudo neo disks use-again disk1 ${at}`,
				{ ok: true },
			);
			group.note(`exit ${r.code}\n${r.out}${r.err}`);
			assert.equal(r.code, 0);
			waitState(other, "ready");
			whole(other, at, { file: "of the owner" });
			assert(
				!opens(other, at, 0, `echo '${old}' | base64 -d`),
				"the key of the old system opens nothing now",
			);
			group.note(`ssh after ${other.reboot()} s`);
			other.waitNeod();
			waitState(other, "ready");
			whole(other, `/dev/${other.dev("one")}1`, { file: "of the owner" });
		},
		{ needs: ["E5", "E10"] },
	);

	group.case(
		"E7",
		"a stranger's encrypted disk and an old system disk stay byte for byte as they are",
		() => {
			const other = group.vms.find((v) => v.name === "enc-new");
			const dev = other.dev("two");
			// a real recovery key in keyslot 1, as an encrypted system disk of neod has it: only what is inside can tell
			const key = other.sh(
				`cd /opt/neo/current/app/dist && /opt/neo/node/bin/node -e 'import("/opt/neo/current/app/dist/statelock/recovery.js").then((r) => console.log(r.formatRecoveryKey(r.newRecoveryKey())))'`,
			);
			const make = (inside) =>
				other.sh(`wipefs -qa /dev/${dev}1 2>/dev/null || true; wipefs -qa /dev/${dev}; echo 'type=CA7D7CCB-63ED-4C53-861C-1742536059CC' | sfdisk -q --label gpt /dev/${dev}; udevadm settle
head -c 64 /dev/urandom >/run/k0
cryptsetup luksFormat --batch-mode --type luks2 --pbkdf pbkdf2 --pbkdf-force-iterations 1000 --key-file /run/k0 /dev/${dev}1
printf %s '${key.replaceAll("-", "")}' | cryptsetup luksAddKey --batch-mode --key-slot 1 --key-file /run/k0 --pbkdf pbkdf2 --pbkdf-force-iterations 1000 -- /dev/${dev}1 -
cryptsetup open --type luks2 --key-file /run/k0 /dev/${dev}1 proof-made
mkfs.ext4 -q /dev/mapper/proof-made; mkdir -p /mnt/made; mount /dev/mapper/proof-made /mnt/made
${inside}
umount /mnt/made; cryptsetup close proof-made; sync; udevadm settle`);
			const sum = () =>
				other.sh(`blockdev --flushbufs /dev/${dev}; sha256sum </dev/${dev}`, {
					timeoutS: 300,
				});
			for (const [what, inside] of [
				["a stranger's disk", "echo hello >/mnt/made/file"],
				[
					"an old system disk",
					"mkdir -p /mnt/made/etc/neo /mnt/made/var/lib/neo; echo '{}' >/mnt/made/etc/neo/preboot.conf; cp /etc/os-release /mnt/made/etc/",
				],
				[
					"a marker copied along with files of another disk",
					`mkdir -p /mnt/made/neod; cp -a ${PLACE}/.neod-disk /mnt/made/`,
				],
			]) {
				make(inside);
				const before = sum();
				for (const typed of [key, recovery]) {
					const r = other.ssh(
						`printf '%s\\n' '${typed}' | sudo neo disks use-again disk2 /dev/${dev}1`,
						{ ok: true },
					);
					group.note(
						`${what}, ${typed === key ? "its own key" : "another key"}: exit ${r.code} ${r.err.trim()}`,
					);
					assert.notEqual(r.code, 0);
				}
				group.note(
					`peek: ${JSON.stringify(other.neodTry("peek", dev)).slice(0, 400)}`,
				);
				const kept = other.neodTry("keep", dev, `/dev/${dev}1`, "Stranger");
				group.note(`keep: ${JSON.stringify(kept).slice(0, 400)}`);
				assert.equal(sum(), before, what);
				assert.equal(
					other.sh("ls /dev/mapper | paste -sd' '"),
					"control neo-disk1 neo-root",
				);
				assert.equal(
					other.sh(`ls ${KEYS} | grep disk2 || true`),
					"",
					"no key files are left",
				);
				assert.equal(
					other.sh("ls -A /run/neo-disk-unlock 2>/dev/null || true"),
					"",
					"the typed key is gone",
				);
			}
		},
		{ needs: ["E6"] },
	);

	group.case(
		"E12",
		"the helper is killed in the middle of use-again, the same command at once",
		() => {
			const other = group.vms.find((v) => v.name === "enc-new");
			const at = `/dev/${other.dev("one")}1`;
			other.ssh("sudo neo disks forget disk1");
			other.sh(`rm -rf ${KEYS}; printf '%s\\n' '${recovery}' >/root/proof/key`);
			other.standInFor("/usr/sbin/cryptsetup");
			const again = () =>
				other.begin(`neo disks use-again disk1 ${at}`, {
					input: "/root/proof/key",
				});
			// once through, to see which call adds the new key: after that one the helper dies, its child goes on for a while
			other.sh(
				"rm -rf /run/neo-proof; mkdir -m 0777 /run/neo-proof; echo 0 >/run/neo-proof/at",
			);
			again();
			group.note(other.ended());
			const adds = other.calls().filter((c) => c.includes("luksAddKey"));
			group.note(other.calls().join("\n"));
			other.ssh("sudo neo disks forget disk1");
			other.sh(
				`rm -rf ${KEYS} /run/neo-proof; mkdir -m 0777 /run/neo-proof; echo 0 >/run/neo-proof/at`,
			);
			again();
			other.until(
				"the new key goes in",
				`grep -q luksAddKey /run/neo-proof/calls`,
				60,
				100,
			);
			other.sh("systemctl kill -s KILL neo-helper.service");
			const first = other.ended();
			again();
			const then = other.ended();
			group.note(
				`the killed one:\n${first}\nthe next:\n${then}\n(${adds.length} keys are added in a run)`,
			);
			assert.match(then, /^exit 0/);
			waitState(other, "ready");
			whole(other, at, { file: "of the owner" });
		},
		{ needs: ["E7"] },
	);
}

/** E8: the power goes at every call of cryptsetup in `use-again`; the same command after the restart has to end well. */
export function encAgain(group) {
	const data = { id: "one", file: disk("again-one", { gib: 2 }) };
	const maker = encryptedVm(group, "again-old", [data]);
	const vm = encryptedVm(group, "again-new", [data], {
		port: 2223,
		memory: 4096,
	});
	let recovery = "";
	let calls = [];
	const again = () =>
		vm.begin(`neo disks use-again disk1 /dev/${vm.dev("one")}1`, {
			input: "/root/proof/key",
		});

	group.case(
		"E8.0",
		"a disk of the old system, and one whole use-again on the new",
		() => {
			boot(maker);
			setUp(maker, "one", "Data one");
			maker.sh(OWNERS);
			recovery = maker.sh(`cat ${KEYS}/recovery/disk1`);
			maker.off();
			boot(vm);
			vm.standInFor("/usr/sbin/cryptsetup");
			vm.sh(`printf '%s\\n' '${recovery}' >/root/proof/key`);
			vm.dev("one");
			vm.snap("before");
			vm.sh("mkdir -m 0777 /run/neo-proof; echo 0 >/run/neo-proof/at");
			again();
			const said = vm.ended();
			group.note(said);
			assert.match(said, /^exit 0/);
			calls = vm.calls();
			group.note(calls.join("\n"));
			whole(vm, `/dev/${vm.dev("one")}1`, { file: "of the owner" });
		},
	);

	const RECOVERY_FILE = "tr -d '\\n-' </root/proof/key";
	const cuts = () =>
		calls.flatMap((call, i) =>
			/luksAddKey|luksKillSlot/.test(call)
				? ["before", "during", "after"].map((when) => [i + 1, when, call])
				: [[i + 1, "before", call]],
		);
	group.case(
		"E8",
		"a power cut at each call, then the same command",
		() => {
			const bad = [];
			for (const [n, when, call] of [
				...cuts(),
				[calls.length, "after", calls.at(-1)],
			]) {
				const what = `${when} ${call.replace(/--.*? -- /, "... ").slice(0, 110)}`;
				try {
					vm.back("before");
					vm.waitNeod();
					if (!vm.cutAt(n, when, again)) {
						bad.push(`${what}: the call did not come`);
						continue;
					}
					vm.waitNeod();
					const part = `/dev/${vm.dev("one")}1`;
					const left = Object.keys(keyslots(vm, part)).join(",");
					assert(
						opens(vm, part, 1, RECOVERY_FILE),
						"the recovery key still opens it",
					);
					again();
					const said = vm.ended();
					// connected, and the power went before neod wrote it down: that is what it says, and its way out has to work
					const unrecorded = said.includes("neod has no record of");
					const connected = said.includes("is connected there already");
					if (unrecorded) vm.sh("neo disks repair");
					else if (!connected) assert.match(said, /^exit 0/, said);
					waitState(vm, "ready");
					whole(vm, part, { file: "of the owner" });
					group.note(
						`ok   ${what} (keyslots after the cut: ${left}${unrecorded ? "; taken back with repair" : connected ? "; it was all done" : ""})`,
					);
				} catch (error) {
					bad.push(`${what}: ${error.message.slice(0, 700)}`);
					group.note(`BAD  ${bad.at(-1)}`);
					if (bad.length === 1) group.evidence("E8-first");
				}
			}
			assert.equal(
				bad.length,
				0,
				`${bad.length} cuts ended badly:\n${bad.join("\n")}`,
			);
		},
		{ needs: ["E8.0"] },
	);
}

/** E9: the power goes in the set-up, at every program that changes the disk; "set up again" has to work, keys of nothing are not left in use. */
export function encSetup(group) {
	const data = { id: "one", file: disk("setup-one", { gib: 2 }) };
	const vm = encryptedVm(group, "setup", [data]);
	let calls = [];
	const start = () =>
		vm.begin(
			`cd /root/proof; /opt/neo/node/bin/node neod.mjs erase ${vm.dev("one")} 'Data one'`,
		);

	group.case("E9.0", "one whole set-up, with the calls it makes", () => {
		boot(vm);
		vm.standInFor(
			"/usr/sbin/cryptsetup",
			"/usr/sbin/mkfs.ext4",
			"/usr/sbin/wipefs",
			"/usr/sbin/sfdisk",
		);
		vm.dev("one");
		vm.snap("before");
		vm.sh("mkdir -m 0777 /run/neo-proof; echo 0 >/run/neo-proof/at");
		start();
		const said = vm.ended();
		assert.match(said, /^exit 0/, said);
		assert.match(said, /"state":"succeeded"/, said);
		calls = vm.calls();
		group.note(calls.join("\n"));
		whole(vm, `/dev/${vm.dev("one")}1`);
	});

	group.case(
		"E9",
		"a power cut at each call, then set up again",
		() => {
			const bad = [];
			const points = calls.flatMap((call, i) =>
				/--test-passphrase|--no-act/.test(call)
					? []
					: (/luksFormat|luksAddKey|mkfs|sfdisk|wipefs/.test(call)
							? ["before", "during", "after"]
							: ["before"]
						).map((when) => [i + 1, when, call]),
			);
			for (const [n, when, call] of [
				...points,
				[calls.length, "after", calls.at(-1)],
			]) {
				const what = `${when} ${call.slice(0, 110)}`;
				try {
					vm.back("before");
					vm.waitNeod();
					if (!vm.cutAt(n, when, start)) {
						bad.push(`${what}: the call did not come`);
						continue;
					}
					vm.waitNeod();
					pause(3000);
					const after = vm.neod("query", "disk.data.list");
					const state = `${after.disks.map((d) => d.state)}${after.leftovers.length ? ` leftover takeBack=${after.leftovers[0].takeBack}` : ""}`;
					if (after.disks[0]?.state !== "ready") {
						const job = vm.neod("erase", vm.dev("one"), "Data one");
						assert.equal(job.state, "succeeded", JSON.stringify(job));
					}
					waitState(vm, "ready");
					whole(vm, `/dev/${vm.dev("one")}1`);
					assert.equal(
						vm.neod("query", "disk.data.list").disks.length,
						1,
						"one place in use",
					);
					group.note(`ok   ${what} (after the start: ${state || "no disk"})`);
				} catch (error) {
					bad.push(`${what}: ${error.message.slice(0, 700)}`);
					group.note(`BAD  ${bad.at(-1)}`);
					if (bad.length === 1) group.evidence("E9-first");
				}
			}
			assert.equal(
				bad.length,
				0,
				`${bad.length} cuts ended badly:\n${bad.join("\n")}`,
			);
		},
		{ needs: ["E9.0"] },
	);

	group.case(
		"E13",
		"the helper is killed with the volume open; the drive can be looked at and erased without a restart",
		() => {
			vm.back("before");
			vm.waitNeod();
			vm.sh(
				`mkdir -m 0777 /run/neo-proof; echo '${calls.findIndex((c) => /mkfs\.ext4/.test(c)) + 1} before' >/run/neo-proof/at`,
			);
			start();
			vm.until("mkfs is reached", "[ -e /run/neo-proof/hit ]", 120, 300);
			vm.sh(
				`systemctl kill -s KILL neo-helper.service; pkill -KILL -f mkfs.ext4 || true; rm -rf /run/neo-proof`,
			);
			group.note(vm.sh("ls /dev/mapper"));
			group.note(vm.ended());
			const dev = vm.dev("one");
			group.note(JSON.stringify(vm.neodTry("peek", dev)).slice(0, 400));
			const job = vm.neod("erase", dev, "Data one");
			assert.equal(job.state, "succeeded", JSON.stringify(job));
			waitState(vm, "ready");
			whole(vm, `/dev/${dev}1`);
		},
		{ needs: ["E9.0"] },
	);
}

/** E11 and E14: the copy of the header on a NAS, and disks that answer slowly at a start. */
export function encSlow(group) {
	const data = { id: "one", file: disk("slow-one", { gib: 4 }) };
	const vm = encryptedVm(group, "slow", [data]);
	let part = "";

	group.case(
		"E11",
		"the copy of the header on an NFS share with root squash, and the way back from it",
		() => {
			boot(vm);
			vm.sh(`mkdir -p /export && chown nobody:nogroup /export && chmod 0777 /export
echo '/export 10.0.2.15(rw,sync,root_squash,no_subtree_check)' >/etc/exports; systemctl enable --now nfs-server; exportfs -ra`);
			vm.neod("mutate", "storage.mounts.add", {
				spec: {
					name: "nas",
					server: "10.0.2.15",
					export: "/export",
					version: "4.2",
					readOnly: false,
				},
				purposes: ["backups"],
			});
			vm.until(
				"the share is there",
				"ls /mnt/neo/nas >/dev/null && findmnt -t nfs4 /mnt/neo/nas",
				60,
			);
			vm.neod("mutate", "backups.docker.update", {
				target: { mount: "nas", folder: "neo-backups/docker" },
			});
			const job = setUp(vm, "one", "Data one");
			group.note(job.log.join("\n"));
			part = `/dev/${vm.dev("one")}1`;
			group.note(vm.sh("ls -lanR /export | grep -v '^total'"));
			assert.deepEqual(waitState(vm, "ready").headerCopies, {
				here: true,
				share: true,
			});
			// made later, by hand
			vm.sh("rm -rf /export/*/neo-disk-headers/* /export/neo-disk-headers/*");
			const made = vm.ssh("sudo neo disks header-backup disk1", { ok: true });
			group.note(`${made.code} ${made.out}${made.err}`);
			assert.equal(made.code, 0);
			vm.sh(OWNERS);
			const recovery = vm.sh(`cat ${KEYS}/recovery/disk1`);
			const copy = vm.sh(
				"cd /; sudo -u neo find /mnt/neo/nas -path '*neo-disk-headers/*' -type f",
			);
			assert.equal(copy.split("\n").length, 1, copy);
			// what every header of LUKS2 holds in the clear, seen in the copy on this system and not in the one on the share
			const clear = (file) =>
				vm.sh(`grep -ac '"keyslots"' ${file} || true`) !== "0";
			assert(clear(`${KEYS}/disk1.header`));
			assert(
				!clear(copy.replace("/mnt/neo/nas/", "/export/")),
				"the copy on the share is encrypted",
			);
			// docs/disk.md, "Putting the header of a disk back", with nothing left on this system
			// this disk still opens, so neod would connect it again under the stop by hand: it is told first
			vm.neod("mutate", "disk.data.stop", { slot: "disk1" });
			waitState(vm, "stopped");
			vm.sh(`systemctl stop srv-disks-disk1.mount neo-data-disk-open@disk1.service
dd if=/dev/urandom of=${part} bs=1M count=16 conv=fsync,notrunc status=none
rm ${KEYS}/disk1.header; sudo -u neo cp '${copy}' /tmp/copy`);
			const read = vm.ssh(
				`printf '%s\\n' '${recovery}' | sudo neo disks read-header /tmp/copy /root/disk1.header`,
				{ ok: true },
			);
			group.note(`${read.code} ${read.out}${read.err}`);
			assert.equal(read.code, 0);
			vm.sh(
				`cryptsetup luksHeaderRestore --batch-mode ${part} --header-backup-file /root/disk1.header`,
			);
			vm.neod("mutate", "disk.data.retry", { slot: "disk1" });
			waitState(vm, "ready");
			assert.equal(vm.sh(`cat ${PLACE}/proof.txt`), "of the owner");
			const again = vm.ssh("sudo neo disks header-backup disk1", { ok: true });
			assert.equal(again.code, 0, again.err);
			whole(vm, part, { file: "of the owner" });
		},
	);

	for (const [id, iops, what] of [
		["E14a", 12, "a slow disk with a journal to finish"],
		["E14b", 1, "a disk that hardly answers"],
	])
		group.case(
			id,
			`${what} (${iops} requests a second) does not hold up the start longer than docs/disk.md says`,
			() => {
				if (!vm.running()) boot(vm);
				waitState(vm, "ready");
				vm.sh(
					`cd ${PLACE}; rm -rf j; mkdir j; cd j; for i in $(seq 1 3000); do echo $i >f$i; done; sync; for i in $(seq 1 3000); do mv f$i g$i; done; sync -f . ; for i in $(seq 1 500); do echo x >>g$i; done`,
				);
				vm.cutPower();
				data.iops = iops;
				vm.start();
				const ssh = vm.waitSsh(600);
				vm.waitNeod();
				const at = Number(
					vm.sh(
						"systemctl show neo.service -p ActiveEnterTimestampMonotonic --value",
					),
				);
				group.note(
					`ssh after ${ssh} s, neod ${at / 1e6} s after the kernel\n${bootTimes(vm)}`,
				);
				group.note(
					vm.sh(
						"journalctl -b --no-pager -o short-monotonic -u srv-disks-disk1.mount -u neo-data-disk-open@disk1.service | tail -n 12",
					),
				);
				group.note(JSON.stringify(listed(vm)));
				// half a minute to open, up to 20 s to give up, a minute to mount; and some 25 s of an ordinary start
				assert(
					at < 135_000_000,
					`neod ran ${at / 1e6} s after the kernel started`,
				);
				if (listed(vm).state !== "ready" && iops > 1) {
					waitState(vm, "ready", 400);
					group.note("mounted after the wait of the start had ended");
				}
				if (listed(vm).state !== "ready") emptyPlace(vm);
				vm.cutPower();
				delete data.iops;
				boot(vm);
				waitState(vm, "ready");
				whole(vm, `/dev/${vm.dev("one")}1`, { file: "of the owner" });
			},
			{ needs: ["E11"] },
		);
}
