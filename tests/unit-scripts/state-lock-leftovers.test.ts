import { spawnSync } from "node:child_process";
import {
	appendFileSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
	ALL,
	afterPowerCut,
	args,
	callsWithoutFind,
	converted,
	h,
	hashTree,
	newstate,
	nuc,
	PW,
	SERIAL,
	staging,
	testKeys,
	UNITS_IN_TEST,
	visit,
} from "./conversion-visit.js";
import { TEST_BASH } from "./test-bash.js";

// What the window markers leave behind after a hand-finish or a power cut, and what every tool makes of it (review 11):
//   C1   a wired root with a leftover marker: rollback.sh --from volume works and keeps what neo wrote since
//   m-1  a root that does not mount: the USB volume's marker decides first
//   m-2  a marker without a readable STATE counts as the window
//   m-3  the signature of the new partition is probed on the device after udev settled
//   m-4  a rollback that stopped at its very end is not run again over a NUC that ran since
//   m-5  NVMe names in the layout messages
//   m-6  the hold-back: nothing that uses the state starts on a root that carries the marker, whatever the order of binds.list

afterEach(() => h?.cleanup());

const MARKER_ROOT = "etc/neo/conversion-window";
const MARKER_USB = "window.open";
const HOLDBACK = "48-neo-conversion-window.conf";
const ROLLBACK = [PW, "rollback sda2"];
const U = "$NEO_CONV_ROOT/mnt/neo-staging/window.open";
const R = "$NEO_CONV_ROOT/mnt/neo-root/etc/neo/conversion-window";
const destructive =
	/^(wipefs|parted (-s|---pretend-input-tty) \/dev\/sda (rm|resizepart|unit B (resizepart|mkpart))|resize2fs|blkdiscard|cryptsetup luksFormat|mkfs|shred|fstrim)/;
const NEO_WROTE = "neo wrote this after the conversion\n";

const marker = (state: string) =>
	`NEO_CONVERSION_WINDOW=1\nSTATE=${state}\nROOT_FS_UUID=1111-root-uuid\nMANIFEST_SHA256=0000\nOPENED=1700000000\n`;

const wireByHand = (extra: string[] = []) =>
	h.run("wire-root.sh", [
		"--root",
		nuc(""),
		"--install-dir",
		h.install,
		"--partuuid",
		"bbbbbbbb-0000-0000-0000-000000000003",
		"--login",
		"user",
		"--state-dir",
		newstate(),
		"--env-file",
		newstate("binds/etc/neo/neo.env"),
		...extra,
	]);

/** The hold-back drop-ins on the NUC's root. */
const holdbacks = () => {
	const dir = nuc("etc/systemd/system");
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.filter((d) => d.endsWith(".d") && existsSync(join(dir, d, HOLDBACK)))
		.map((d) => d.slice(0, -2))
		.sort();
};

/** A stop in step 6 (the wiring): both markers say STATE=ready, the volume is whole. Then a reboot. */
function stopInStep6() {
	visit();
	h.set("kill-on-systemctl", "enable --quiet neo-unlock");
	const r = h.run("convert.sh", args, ALL);
	expect(r.status).not.toBe(0);
	afterPowerCut();
	rmSync(join(h.fx, "kill-on-systemctl"));
	h.set(
		"lsblk/sda.NAME,PARTUUID",
		"sda bbbb\nsda3 bbbbbbbb-0000-0000-0000-000000000003\n",
	);
	expect(readFileSync(nuc(MARKER_ROOT), "utf8")).toContain("STATE=ready");
	expect(readFileSync(staging(MARKER_USB), "utf8")).toContain("STATE=ready");
}

/** neo ran on the converted NUC for a while: a file of the state changed on the encrypted volume. */
function neoRan() {
	writeFileSync(newstate("binds/var/lib/neo/sub/file.txt"), NEO_WROTE);
}

const rollbackFromVolume = () =>
	h.run("rollback.sh", [...args, "--from", "volume"], ROLLBACK);

describe("a wired root with a leftover marker: rollback --from volume keeps what neo wrote (review 11, C1)", () => {
	test("hand-finish without --staging (the old visit doc), the NUC runs, then rollback.sh --from volume: accepted, the change is on the root, the USB marker goes", () => {
		stopInStep6();
		const w = wireByHand();
		expect(w.status, w.stderr).toBe(0);
		expect(existsSync(nuc(MARKER_ROOT))).toBe(false);
		expect(holdbacks()).toEqual([]);
		// the USB volume keeps STATE=ready, and says how to remove it
		expect(readFileSync(staging(MARKER_USB), "utf8")).toContain("STATE=ready");
		expect(w.stdout).toContain("keeps its window marker");
		neoRan();
		const r = rollbackFromVolume();
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout).toContain("the root is wired");
		expect(r.stdout).not.toContain("neo never ran");
		expect(r.stderr).not.toContain("--from volume is refused");
		expect(r.stdout).toContain("rolled back.");
		expect(readFileSync(nuc("var/lib/neo/sub/file.txt"), "utf8")).toBe(
			NEO_WROTE,
		);
		expect(existsSync(staging(MARKER_USB))).toBe(false);
		expect(existsSync(nuc(MARKER_ROOT))).toBe(false);
	});

	test("the same with --from usb (given explicitly: a wired root has no default, review 12, m-E) warns that what neo wrote is lost, and says so in the confirmation", () => {
		stopInStep6();
		expect(wireByHand().status).toBe(0);
		neoRan();
		const before = h.calls().length;
		const r = h.run("rollback.sh", [...args, "--from", "usb"], [PW, "no"]);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("is LOST. Use --from volume to keep it");
		expect(r.stderr).toContain("THE ROOT WAS WIRED");
		// the answer was not the phrase: nothing destructive ran
		expect(
			h
				.calls()
				.slice(before)
				.filter((c) => destructive.test(c)),
		).toEqual([]);
	});

	test("hand-finish with --staging takes both markers away, the USB volume's first", () => {
		stopInStep6();
		const w = wireByHand(["--staging", staging("")]);
		expect(w.status, w.stderr).toBe(0);
		expect(existsSync(staging(MARKER_USB))).toBe(false);
		expect(existsSync(nuc(MARKER_ROOT))).toBe(false);
		expect(holdbacks()).toEqual([]);
	});

	test("a power cut in step 6 between the two deletions (USB gone, root left): neo stays held back, convert.sh says finish by hand, wire-root.sh again finishes; rollback --from volume works on that state too", () => {
		visit();
		h.set("kill-on-sync-if", `[ ! -e "${U}" ] && [ -e "${R}" ]`);
		const r = h.run("convert.sh", args, ALL);
		expect(r.status).not.toBe(0);
		afterPowerCut();
		rmSync(join(h.fx, "kill-on-sync-if"));
		h.set(
			"lsblk/sda.NAME,PARTUUID",
			"sda bbbb\nsda3 bbbbbbbb-0000-0000-0000-000000000003\n",
		);
		// the leftover: the root's marker (with its hold-back) on a wired root, none on the USB volume
		expect(existsSync(staging(MARKER_USB))).toBe(false);
		expect(readFileSync(nuc(MARKER_ROOT), "utf8")).toContain("STATE=ready");
		expect(existsSync(nuc("etc/neo/state-lock.conf"))).toBe(true);
		expect(holdbacks()).toEqual(UNITS_IN_TEST);
		const snap = hashTree(staging("binds"));
		const c = h.run("convert.sh", args, ALL);
		expect(c.status).not.toBe(0);
		expect(c.stderr).toContain("made the new volume whole");
		expect(hashTree(staging("binds"))).toBe(snap);
		const w = wireByHand(["--staging", staging("")]);
		expect(w.status, w.stderr).toBe(0);
		expect(existsSync(nuc(MARKER_ROOT))).toBe(false);
		expect(holdbacks()).toEqual([]);
	});

	test.each<[string, string | null, string | null]>([
		["USB ready, root none (hand-finish without --staging)", "ready", null],
		["USB none, root ready (a cut between the deletions)", null, "ready"],
		["USB ready, root ready (a cut before the deletions)", "ready", "ready"],
		["USB window from a damaged marker, root none (m-2)", "", null],
		["USB with an unknown STATE, root none (m-2)", "bogus", null],
	])(
		"after a whole conversion, leftover %s: rollback --from volume restores what neo wrote, and both markers go",
		(_name, usb, root) => {
			converted();
			if (usb !== null)
				writeFileSync(staging(MARKER_USB), usb === "" ? "" : marker(usb));
			if (root !== null) {
				mkdirSync(nuc("etc/neo"), { recursive: true });
				writeFileSync(nuc(MARKER_ROOT), marker(root));
			}
			neoRan();
			const r = rollbackFromVolume();
			expect(r.status, r.stderr).toBe(0);
			expect(r.stdout).toContain("rolled back.");
			expect(readFileSync(nuc("var/lib/neo/sub/file.txt"), "utf8")).toBe(
				NEO_WROTE,
			);
			expect(existsSync(staging(MARKER_USB))).toBe(false);
			expect(existsSync(nuc(MARKER_ROOT))).toBe(false);
		},
	);

	test("a cut between the two flips of step 5 (USB ready, root window): wire-root.sh by hand refuses, rollback --from volume refuses, --from usb restores", () => {
		stopInStep6();
		writeFileSync(nuc(MARKER_ROOT), marker("window"));
		rmSync(nuc("etc/neo/state-lock.conf"), { force: true });
		const w = wireByHand(["--staging", staging("")]);
		expect(w.status).not.toBe(0);
		expect(w.stderr).toContain("STATE=window");
		// convert.sh reads only the USB volume's marker (ready) here: its message names the way out when wire-root.sh refuses (review 12, m-D)
		const c = h.run("convert.sh", args, ALL);
		expect(c.status).not.toBe(0);
		expect(c.stderr).toContain(
			"If wire-root.sh refuses (the root's marker still says STATE=window",
		);
		let r = rollbackFromVolume();
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("--from volume is refused");
		r = h.run("rollback.sh", [...args, "--state-part", "/dev/sda3"], ROLLBACK);
		expect(r.status, r.stderr).toBe(0);
		expect(readFileSync(nuc("var/lib/neo/neo.db"), "utf8")).toContain(
			"database v2",
		);
	});

	test("step 5 flips the USB volume's marker before the root's", () => {
		visit();
		// a cut right after the first flip: the USB says ready, the root still says window
		h.set(
			"kill-on-sync-if",
			`grep -q STATE=ready "${U}" 2>/dev/null && grep -q STATE=window "${R}" 2>/dev/null`,
		);
		h.run("convert.sh", args, ALL);
		afterPowerCut();
		expect(readFileSync(staging(MARKER_USB), "utf8")).toContain("STATE=ready");
		expect(readFileSync(nuc(MARKER_ROOT), "utf8")).toContain("STATE=window");
	});
});

describe("a rollback that stopped at its very end is not run again (review 11, m-4)", () => {
	/** A stop inside the window, then a rollback that is killed at the given moment of its end. */
	function rollbackCutAt(condition: string) {
		visit();
		h.set("find-partial-kill", "/var/lib/neo");
		expect(h.run("convert.sh", args, ALL).status).not.toBe(0);
		afterPowerCut();
		rmSync(join(h.fx, "find-partial-kill"));
		h.set("kill-on-sync-if", condition);
		const r = h.run("rollback.sh", [...args, "--no-state-part"], ROLLBACK);
		expect(r.status).not.toBe(0);
		afterPowerCut();
		rmSync(join(h.fx, "kill-on-sync-if"));
	}

	test.each([
		[
			"after the USB volume said STATE=restored, before the root's marker went",
			`grep -q STATE=restored "${U}" 2>/dev/null`,
			true,
		],
		[
			"after the root's marker went, before the USB volume's",
			`[ ! -e "${R}" ] && grep -q STATE=restored "${U}" 2>/dev/null`,
			false,
		],
	])(
		"%s: the next rollback only clears the leftovers, restores nothing and deletes nothing",
		(_name, condition, rootMarkerLeft) => {
			rollbackCutAt(condition);
			expect(readFileSync(staging(MARKER_USB), "utf8")).toContain(
				"STATE=restored",
			);
			expect(existsSync(nuc(MARKER_ROOT))).toBe(rootMarkerLeft);
			// while the root's marker is there, its hold-back is too
			if (rootMarkerLeft) expect(holdbacks().length).toBeGreaterThan(0);
			// the NUC runs on the restored root, neo writes
			writeFileSync(nuc("var/lib/neo/sub/file.txt"), NEO_WROTE);
			const rsyncBefore = h.rsyncCalls().length;
			const before = h.calls().length;
			const r = h.run("rollback.sh", [...args, "--no-state-part"], ROLLBACK);
			expect(r.status, r.stderr).toBe(0);
			expect(r.stdout).toContain("only its leftover markers were removed");
			expect(h.rsyncCalls().length).toBe(rsyncBefore);
			expect(
				callsWithoutFind()
					.slice(before)
					.filter((c) => destructive.test(c) || c.startsWith("e2fsck")),
			).toEqual([]);
			expect(readFileSync(nuc("var/lib/neo/sub/file.txt"), "utf8")).toBe(
				NEO_WROTE,
			);
			expect(existsSync(staging(MARKER_USB))).toBe(false);
			expect(existsSync(nuc(MARKER_ROOT))).toBe(false);
			expect(holdbacks()).toEqual([]);
		},
	);

	test("STATE=restored next to the window of another conversion (another OPENED): refused, the root keeps its marker and hold-back (review 12, m-A)", () => {
		rollbackCutAt(`grep -q STATE=restored "${U}" 2>/dev/null`);
		// a later conversion with another USB disk stopped in its window: the root's marker is its own (another OPENED)
		writeFileSync(nuc(MARKER_ROOT), marker("window"));
		expect(readFileSync(staging(MARKER_USB), "utf8")).not.toContain(
			"OPENED=1700000000",
		);
		const held = holdbacks();
		expect(held.length).toBeGreaterThan(0);
		const before = h.calls().length;
		const r = h.run("rollback.sh", [...args, "--no-state-part"], ROLLBACK);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain(
			"this USB disk holds the record of an earlier, finished rollback",
		);
		expect(r.stderr).toContain("belongs to another conversion");
		expect(readFileSync(nuc(MARKER_ROOT), "utf8")).toContain("STATE=window");
		expect(holdbacks()).toEqual(held);
		expect(readFileSync(staging(MARKER_USB), "utf8")).toContain(
			"STATE=restored",
		);
		expect(
			callsWithoutFind()
				.slice(before)
				.filter((c) => destructive.test(c) || c.startsWith("rsync")),
		).toEqual([]);
	});

	test("STATE=restored does not stop phase 1: copy.sh removes the record and copies; convert.sh before that sends the owner to phase 1", () => {
		rollbackCutAt(
			`[ ! -e "${R}" ] && grep -q STATE=restored "${U}" 2>/dev/null`,
		);
		let r = h.run("convert.sh", args, ALL);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("record of a finished rollback");
		expect(r.stderr).toContain("prepare-usb.sh --refresh");
		// the NUC booted normally: neo put the certificate back; phase 1 again (the host is the NUC: it has the VM the visit's copy holds)
		const k = testKeys();
		mkdirSync(join(h.root, "etc/neo/unlock-tls"), { recursive: true });
		writeFileSync(join(h.root, "etc/neo/unlock-tls/cert.pem"), k.cert);
		mkdirSync(join(h.root, "etc/libvirt/qemu"), { recursive: true });
		copyFileSync(
			nuc("etc/libvirt/qemu/secretvm.xml"),
			join(h.root, "etc/libvirt/qemu/secretvm.xml"),
		);
		// the note of an earlier rollback --from volume: that run did not finish, phase 1 refuses and writes nothing (review 13, m-I)
		writeFileSync(staging("volume-copy.done"), "COPIED=x\n");
		const usbBefore = hashTree(staging("binds"));
		r = h.run(
			"prepare-usb.sh",
			["--usb", "/dev/sdb", "--refresh"],
			[PW, "stop neo"],
		);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("volume-copy.done");
		expect(r.stderr).toContain("did not finish");
		expect(hashTree(staging("binds"))).toBe(usbBefore);
		expect(existsSync(staging("volume-copy.done"))).toBe(true);
		// only a finished rollback removes the note: with it gone phase 1 goes on
		rmSync(staging("volume-copy.done"));
		r = h.run(
			"prepare-usb.sh",
			["--usb", "/dev/sdb", "--refresh"],
			[PW, "stop neo"],
		);
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout).toContain("record of a finished rollback");
		expect(existsSync(staging(MARKER_USB))).toBe(false);
	});
});

describe("a unit of units.list that is not installed on the NUC (review 12, I-A)", () => {
	const MISSING = "unattended-upgrades.service";
	/** units.list names a unit this NUC does not have (no unit file on its root), as on a host without automatic security updates. */
	const withMissingUnit = () =>
		visit({
			beforePhase1: (hh) =>
				appendFileSync(
					join(hh.install, "state-lock/units.list"),
					`${MISSING}\n`,
				),
		});

	test("the hold-back writes no drop-in for it: a unit that is not installed cannot start", () => {
		withMissingUnit();
		h.set("find-before-kill", "/var/lib/neo");
		expect(h.run("convert.sh", args, ALL).status).not.toBe(0);
		afterPowerCut();
		expect(holdbacks()).toEqual(UNITS_IN_TEST);
		expect(existsSync(nuc(`etc/systemd/system/${MISSING}.d`))).toBe(false);
	});

	test("the whole conversion goes through step 6: the wiring skips the unit, and no hold-back is left", () => {
		withMissingUnit();
		const r = h.run("convert.sh", args, ALL);
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout).toContain(
			`${MISSING} is not installed on this host, skipped`,
		);
		expect(r.stderr).toContain("The NUC is converted");
		expect(holdbacks()).toEqual([]);
		expect(existsSync(nuc(`etc/systemd/system/${MISSING}.d`))).toBe(false);
		// the installed ones are behind the unlock
		for (const unit of ["docker.service", "neo.service"])
			expect(h.calls()).toContain(
				`systemctl add-wants neo-unlocked.target ${unit}`,
			);
	});

	test("a folder of drop-ins without a unit file (a removed package, our own 50-neo-state.conf left behind) does not make the wiring think the unit is installed", () => {
		withMissingUnit();
		mkdirSync(nuc(`etc/systemd/system/${MISSING}.d`), { recursive: true });
		writeFileSync(
			nuc(`etc/systemd/system/${MISSING}.d/50-neo-state.conf`),
			"[Unit]\nRequires=neo-state-binds.service\n",
		);
		const r = h.run("convert.sh", args, ALL);
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout).toContain(
			`${MISSING} is not installed on this host, skipped`,
		);
		expect(
			h
				.calls()
				.filter((c) => c.includes(`add-wants neo-unlocked.target ${MISSING}`)),
		).toEqual([]);
		expect(holdbacks()).toEqual([]);
	});

	test("rollback after it leaves no hold-back either", () => {
		withMissingUnit();
		expect(h.run("convert.sh", args, ALL).status).toBe(0);
		h.set(
			"lsblk/sda.NAME,PARTUUID",
			"sda bbbb\nsda3 bbbbbbbb-0000-0000-0000-000000000003\n",
		);
		const r = h.run("rollback.sh", [...args, "--from", "usb"], ROLLBACK);
		expect(r.status, r.stderr).toBe(0);
		expect(holdbacks()).toEqual([]);
	});
});

describe("the hold-back (review 11, m-6)", () => {
	test("from the marker on, every unit of units.list has a drop-in on the root that keeps it from starting while the marker is there", () => {
		visit();
		h.set("find-before-kill", "/var/lib/neo");
		expect(h.run("convert.sh", args, ALL).status).not.toBe(0);
		afterPowerCut();
		expect(holdbacks()).toEqual(UNITS_IN_TEST);
		expect(
			readFileSync(nuc(`etc/systemd/system/neo.service.d/${HOLDBACK}`), "utf8"),
		).toContain("ConditionPathExists=!/etc/neo/conversion-window");
	});

	test("it does not rest on the order of binds.list: with /var/lib/neo last, a stop after the first target still holds neo back", () => {
		visit({
			beforePhase1: (hh) =>
				writeFileSync(
					join(hh.install, "state-lock/binds.list"),
					"dir /var/log\ndir /home\ndir /etc/libvirt\nfile /etc/neo/neo.env\ndir /var/lib/neo\n",
				),
		});
		h.set("find-partial-kill", "/var/log");
		expect(h.run("convert.sh", args, ALL).status).not.toBe(0);
		afterPowerCut();
		// neo's database is still on the root, the logs are half gone: neo, Docker and libvirt would not start
		expect(existsSync(nuc("var/lib/neo/neo.db"))).toBe(true);
		for (const unit of ["neo.service", "docker.service"])
			expect(holdbacks()).toContain(unit);
	});

	test("a whole conversion and a rollback leave no hold-back behind", () => {
		converted();
		expect(holdbacks()).toEqual([]);
		const r = h.run("rollback.sh", [...args, "--from", "usb"], ROLLBACK);
		expect(r.status, r.stderr).toBe(0);
		expect(holdbacks()).toEqual([]);
	});
});

describe("a marker without a readable STATE is the window (review 11, m-2)", () => {
	test.each([
		["an empty file", ""],
		["no STATE line", "NEO_CONVERSION_WINDOW=1\n"],
		["an unknown word", marker("halfway")],
	])(
		"%s on the USB volume: convert.sh, prepare-usb.sh --refresh and copy.sh refuse, rollback --from volume too",
		(_name, content) => {
			visit();
			writeFileSync(staging(MARKER_USB), content);
			let r = h.run("convert.sh", args, ALL);
			expect(r.status).not.toBe(0);
			expect(r.stderr).toContain("STATE=window");
			r = h.run("prepare-usb.sh", ["--usb", "/dev/sdb", "--refresh"], [PW]);
			expect(r.status).not.toBe(0);
			expect(r.stderr).toContain("window marker");
			mkdirSync(join(h.root, "mnt/neo-staging"), { recursive: true });
			writeFileSync(
				join(h.state, "mounts"),
				`${join(h.root, "mnt/neo-staging")}\n`,
			);
			r = h.run("copy.sh", ["--staging", staging("")], ["stop neo"]);
			expect(r.status).not.toBe(0);
			expect(r.stderr).toContain("window marker");
		},
	);
});

describe("a root that does not mount (review 11, m-1)", () => {
	test("convert.sh with the USB volume's marker refuses on that alone, without mounting the root", () => {
		visit();
		h.set("find-partial-kill", "/var/lib/neo");
		expect(h.run("convert.sh", args, ALL).status).not.toBe(0);
		afterPowerCut();
		rmSync(join(h.fx, "find-partial-kill"));
		h.set("mount-fail-on", "/dev/sda2");
		const before = h.calls().length;
		const r = h.run("convert.sh", args, ALL);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("STATE=window");
		expect(r.stderr).toContain("rollback.sh");
		expect(
			h
				.calls()
				.slice(before)
				.filter((c) => c.includes("/dev/sda2") && c.startsWith("mount")),
		).toEqual([]);
	});

	test("convert.sh without a USB marker and a root that does not mount stops, and does not say the root is complete", () => {
		visit();
		h.set("mount-fail-on", "/dev/sda2");
		const r = h.run("convert.sh", args, ALL);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("does not mount");
		expect(r.stderr).toContain("this run deleted nothing");
		expect(r.stderr).not.toContain("The state on the root is complete");
	});

	test("a stick of another build inside the window is told to roll back, not to run phase 1 again", () => {
		visit();
		h.set("find-partial-kill", "/var/lib/neo");
		expect(h.run("convert.sh", args, ALL).status).not.toBe(0);
		afterPowerCut();
		writeFileSync(join(h.tools, "BUILT"), "TOOLS_SHA256=another\n");
		const r = h.run("convert.sh", args, ALL);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("window marker");
		expect(r.stderr).not.toContain("Build the stick again");
	});

	test.each([
		["e2fsck repairs it", true],
		["e2fsck cannot repair it by itself", false],
	])(
		"rollback.sh inside the window with a root that does not mount (a cut during resize2fs): %s",
		(_name, repairs) => {
			visit();
			h.set("kill-on-resize2fs", "");
			expect(h.run("convert.sh", args, ALL).status).not.toBe(0);
			afterPowerCut();
			rmSync(join(h.fx, "kill-on-resize2fs"));
			h.set("mount-fail-on", "/dev/sda2");
			if (repairs) h.set("e2fsck-repairs", "");
			else h.set("e2fsck-rc", "4");
			const before = h.calls().length;
			const r = h.run("rollback.sh", [...args, "--no-state-part"], ROLLBACK);
			const calls = h.calls().slice(before);
			const fsck = calls.findIndex((c) =>
				c.startsWith("e2fsck -f -p /dev/sda2"),
			);
			const firstDestructive = calls.findIndex((c) => destructive.test(c));
			expect(fsck).toBeGreaterThanOrEqual(0);
			if (repairs) {
				expect(r.status, r.stderr).toBe(0);
				expect(firstDestructive).toBeGreaterThan(fsck);
				expect(readFileSync(nuc("var/lib/neo/neo.db"), "utf8")).toContain(
					"database v2",
				);
			} else {
				expect(r.status).not.toBe(0);
				expect(r.stderr).toContain("e2fsck -f /dev/sda2");
				expect(firstDestructive).toBe(-1);
				expect(r.stderr).not.toContain("The state on the root is complete");
			}
		},
	);

	test("rollback.sh with a root that does not mount and no window on the USB volume names e2fsck and changes nothing", () => {
		converted();
		h.set("mount-fail-on", "/dev/sda2");
		const before = h.calls().length;
		const r = h.run("rollback.sh", args, ROLLBACK);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("e2fsck -f /dev/sda2");
		expect(
			h
				.calls()
				.slice(before)
				.filter((c) => destructive.test(c)),
		).toEqual([]);
	});
});

describe("the signature of the new partition is probed on the device (review 11, m-3)", () => {
	test("udev's database still names the old LUKS header after the wipe, the device is clean: the conversion goes on", () => {
		visit();
		h.set("lsblk/sda3.FSTYPE", "crypto_LUKS");
		h.set("wipefs-lsblk-stale", "");
		const r = h.run("convert.sh", args, ALL);
		expect(r.status, r.stderr).toBe(0);
		expect(r.stderr).toContain("holds an old signature");
		expect(r.stderr).toContain("exit 0, 'crypto_LUKS'");
		const calls = h.calls();
		const wipe = calls.indexOf("wipefs --all -- /dev/sda3");
		const settle = calls.findIndex(
			(c, i) => i > wipe && c === "udevadm settle",
		);
		const probe = calls.findIndex(
			(c, i) => i > settle && c.startsWith("blkid -p"),
		);
		const discard = calls.indexOf("blkdiscard -z -- /dev/sda3");
		expect(wipe).toBeGreaterThanOrEqual(0);
		expect(settle).toBeGreaterThan(wipe);
		expect(probe).toBeGreaterThan(settle);
		expect(discard).toBeGreaterThan(probe);
	});

	test("a partition without a signature probes exit 0 with only its own PART_ENTRY tags (util-linux 2.41 on Debian 13): clean, nothing is wiped (E3b bug 4)", () => {
		visit();
		const r = h.run("convert.sh", args, ALL);
		expect(r.status, r.stderr).toBe(0);
		expect(r.stderr).not.toContain("holds an old signature");
		expect(h.calls()).not.toContain("wipefs --all -- /dev/sda3");
		expect(h.callsOf("blkdiscard")).toContain("blkdiscard -z -- /dev/sda3");
	});

	test("blkid exit 2 (nothing found at all) is clean too", () => {
		visit();
		h.set("blkid-nothing", "");
		const r = h.run("convert.sh", args, ALL);
		expect(r.status, r.stderr).toBe(0);
		expect(h.calls()).not.toContain("wipefs --all -- /dev/sda3");
	});

	test("an unclear probe (blkid exit 8) is wiped and probed again: clean then, the conversion goes on (review 12, m-C)", () => {
		visit();
		h.set("blkid-rc-before-wipe", "8");
		const r = h.run("convert.sh", args, ALL);
		expect(r.status, r.stderr).toBe(0);
		expect(r.stderr).toContain("blkid -p: exit 8");
		const calls = h.calls();
		const wipe = calls.indexOf("wipefs --all -- /dev/sda3");
		expect(wipe).toBeGreaterThanOrEqual(0);
		expect(calls.indexOf("blkdiscard -z -- /dev/sda3")).toBeGreaterThan(wipe);
	});

	test("a device that still probes unclear after the wipe stops inside the window before anything is formatted", () => {
		visit();
		h.set("blkid-rc", "8");
		const r = h.run("convert.sh", args, ALL);
		expect(r.status).not.toBe(0);
		expect(h.calls()).toContain("wipefs --all -- /dev/sda3");
		expect(r.stderr).toContain(
			"/dev/sda3 is not clean after wipefs --all (blkid -p: exit 8",
		);
		expect(r.stderr).toContain("INSIDE THE WINDOW");
		expect(h.callsOf("blkdiscard")).toEqual([]);
		expect(
			h.calls().filter((c) => /^cryptsetup luksFormat .*\/dev\/sda3$/.test(c)),
		).toEqual([]);
	});
});

describe("NVMe names in the layout messages (review 11, m-5)", () => {
	test("another partition behind the root on /dev/nvme0n1 is named /dev/nvme0n1p4", () => {
		visit();
		h.set(
			"parted-print",
			[
				"BYTES",
				"/dev/nvme0n1:500107862016B:nvme:512:512:gpt:Model:;",
				"1:1048576B:538968063B:537919488B:fat32::boot, esp;",
				"2:538968064B:68736253951B:68197285888B:ext4::;",
				"4:68736253952B:500106813439B:431370559488B::other:;",
			].join("\n"),
		);
		const r = spawnSync(
			TEST_BASH,
			[
				"-c",
				'. "$1"; DISK=/dev/nvme0n1; ROOT_NUM=2; STATE_PART=; check_layout',
				"_",
				join(h.tools, "rollback.sh"),
			],
			{
				encoding: "utf8",
				env: {
					PATH: `${h.bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
					NEO_CONV_TESTING: "1",
					NEO_CONV_ROOT: h.root,
					STUB_STATE: h.state,
				},
			},
		);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("/dev/nvme0n1p4");
		expect(r.stderr).not.toContain("nvme0n14");
	});
});

describe("a fresh phase 1 looks at the USB disk before it formats anything (review 11, I1)", () => {
	/** A stop inside the window: the USB volume holds the only full copy. The host that runs phase 1 now has no marker of its own. */
	function windowOnUsb(state = "window") {
		visit();
		h.set("find-partial-kill", "/var/lib/neo");
		expect(h.run("convert.sh", args, ALL).status).not.toBe(0);
		afterPowerCut();
		rmSync(join(h.fx, "find-partial-kill"));
		if (state !== "window")
			writeFileSync(
				staging(MARKER_USB),
				readFileSync(staging(MARKER_USB), "utf8").replace(
					"STATE=window",
					`STATE=${state}`,
				),
			);
		expect(existsSync(join(h.root, MARKER_ROOT))).toBe(false);
	}
	const usbSnapshot = () => ({
		tree: hashTree(staging("")),
		marker: readFileSync(staging(MARKER_USB), "utf8"),
		manifest: readFileSync(staging("manifest.final.tsv"), "utf8"),
	});
	const writes = (before: number) =>
		h
			.calls()
			.slice(before)
			.filter((c) =>
				/^(wipefs|cryptsetup luksFormat|mkfs|blkdiscard|dd)|^cryptsetup open .*--allow-discards/.test(
					c,
				),
			);

	test("a plain run on a LUKS disk refuses before any password, and the USB volume is byte-identical", () => {
		windowOnUsb();
		const snap = usbSnapshot();
		const before = h.calls().length;
		const r = h.run(
			"prepare-usb.sh",
			["--usb", "/dev/sdb"],
			[SERIAL, PW, PW, "stop neo"],
		);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("already a LUKS volume");
		expect(r.stderr).toContain("--erase-old-copy");
		expect(r.stderr).not.toContain("Password");
		expect(writes(before)).toEqual([]);
		expect(usbSnapshot()).toEqual(snap);
	});

	test.each(["window", "ready"])(
		"--erase-old-copy opens it read-only, finds STATE=%s and refuses: nothing is formatted, the USB volume is byte-identical",
		(state) => {
			windowOnUsb(state);
			const snap = usbSnapshot();
			const before = h.calls().length;
			const r = h.run(
				"prepare-usb.sh",
				["--usb", "/dev/sdb", "--erase-old-copy"],
				[PW, SERIAL, "erase the old copy", PW, PW, "stop neo"],
			);
			expect(r.status).not.toBe(0);
			expect(r.stderr).toContain(`window marker window.open (STATE=${state})`);
			const calls = h.calls().slice(before);
			expect(calls.some((c) => /^cryptsetup open .*--readonly/.test(c))).toBe(
				true,
			);
			expect(calls).toContain(
				`mount -o ro ${join(h.root, "dev/mapper/neo-staging")} ${staging("")}`,
			);
			expect(writes(before)).toEqual([]);
			expect(usbSnapshot()).toEqual(snap);
			// the look inside was closed again
			expect(existsSync(join(h.root, "dev/mapper/neo-staging"))).toBe(false);
		},
	);

	test("--refresh reads the marker read-only too, before any read-write open", () => {
		windowOnUsb();
		const snap = usbSnapshot();
		const before = h.calls().length;
		const r = h.run("prepare-usb.sh", ["--usb", "/dev/sdb", "--refresh"], [PW]);
		expect(r.status).not.toBe(0);
		expect(writes(before)).toEqual([]);
		expect(usbSnapshot()).toEqual(snap);
	});

	test("a neo copy without a marker is erased with --erase-old-copy only after the serial AND the second phrase", () => {
		visit();
		const before = h.calls().length;
		let r = h.run(
			"prepare-usb.sh",
			["--usb", "/dev/sdb", "--erase-old-copy"],
			[PW, SERIAL, "no"],
		);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("copy of an earlier phase 1");
		expect(writes(before)).toEqual([]);
		r = h.run(
			"prepare-usb.sh",
			["--usb", "/dev/sdb", "--erase-old-copy"],
			[PW, SERIAL, "erase the old copy", PW, PW, "stop neo"],
		);
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout).toContain("done. The USB disk is closed");
		expect(h.calls().slice(before)).toContain("wipefs --all -- /dev/sdb");
	});

	test("a LUKS disk that does not open with the password given is not formatted", () => {
		visit();
		h.set("usb-password", PW);
		const before = h.calls().length;
		const r = h.run(
			"prepare-usb.sh",
			["--usb", "/dev/sdb", "--erase-old-copy"],
			["not the password", SERIAL, "erase the old copy", PW, PW],
		);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("cannot be checked for the window marker");
		expect(writes(before)).toEqual([]);
	});

	test("--refresh and --erase-old-copy exclude each other", () => {
		visit();
		const r = h.run(
			"prepare-usb.sh",
			["--usb", "/dev/sdb", "--refresh", "--erase-old-copy"],
			[PW],
		);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("exclude each other");
	});

	test("the root of the host is checked first, in every mode (a marker on it refuses even --erase-old-copy)", () => {
		windowOnUsb();
		mkdirSync(join(h.root, "etc/neo"), { recursive: true });
		copyFileSync(staging(MARKER_USB), join(h.root, MARKER_ROOT));
		const before = h.calls().length;
		const r = h.run(
			"prepare-usb.sh",
			["--usb", "/dev/sdb", "--erase-old-copy"],
			[PW, SERIAL, "erase the old copy", PW, PW],
		);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("conversion-window");
		expect(
			h
				.calls()
				.slice(before)
				.filter((c) => c.startsWith("cryptsetup open")),
		).toEqual([]);
	});
});
