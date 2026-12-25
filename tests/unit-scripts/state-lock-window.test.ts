import { spawnSync } from "node:child_process";
import {
	appendFileSync,
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import {
	ALL,
	afterPowerCut,
	args,
	callsWithoutFind,
	DELETING,
	gapLayout,
	h,
	hashTree,
	neoDb,
	newstate,
	nuc,
	PARTED_BEFORE,
	PW,
	phase1,
	RECENT,
	rootStillWhole,
	SERIAL,
	staging,
	testKeys,
	visit,
} from "./conversion-visit.js";
import { TEST_BASH } from "./test-bash.js";

// The window marker (review 10, N1), the way back by position (N2), a retry after a rollback (N3), and the smaller points of the same review: the
// backup check reads neo.db with its -wal (m-B), warns in phase 1 (m-C), exempts a stack with nothing to back up (m-C), the NAS links in *.requires
// (m-D), wire-root.sh by hand (m-E). install/tools/state-lock/{convert,rollback,prepare-usb,copy,wire-root}.sh against the stand-ins.

const INSTALL = fileURLToPath(new URL("../../install", import.meta.url));
afterEach(() => h?.cleanup());

const MARKER_ROOT = "etc/neo/conversion-window";
const MARKER_USB = "window.open";
const ROLLBACK = [PW, "rollback sda2"];
const destructive =
	/^(wipefs|parted (-s|---pretend-input-tty) \/dev\/sda (rm|resizepart|unit B (resizepart|mkpart))|resize2fs|blkdiscard|cryptsetup luksFormat|mkfs)/;

/** Everything on the USB volume that the window protects: the copy, the manifest, the marker. */
const snapshot = () => ({
	tree: hashTree(staging("binds")),
	manifest: readFileSync(staging("manifest.final.tsv"), "utf8"),
	marker: readFileSync(staging(MARKER_USB), "utf8"),
});

/** The rollback takes the lock page's certificate off the root; after a normal boot neo copies it back from Caddy. */
function bootNormally() {
	const k = testKeys();
	mkdirSync(nuc("etc/neo/unlock-tls"), { recursive: true });
	writeFileSync(nuc("etc/neo/unlock-tls/cert.pem"), k.cert);
	writeFileSync(nuc("etc/neo/unlock-tls/key.pem"), k.key);
}

/** A conversion that stops somewhere inside step 3, then a reboot. */
function stopInWindow(inject: () => void) {
	visit();
	inject();
	const r = h.run("convert.sh", args, ALL);
	expect(r.status).not.toBe(0);
	afterPowerCut();
	expect(existsSync(staging(MARKER_USB)), "the USB marker").toBe(true);
	expect(existsSync(nuc(MARKER_ROOT)), "the root marker").toBe(true);
	return r;
}

const POINTS: [string, () => void][] = [
	[
		"right after the marker, before anything is deleted (power cut)",
		() => h.set("find-before-kill", "/var/lib/neo"),
	],
	[
		"half way through the first target with neo.db still there (power cut)",
		() => h.set("find-partial-kill", "/var/lib/neo"),
	],
	[
		"half way through the first target (a failing command)",
		() => h.set("find-partial-fail", "/var/lib/neo"),
	],
	["while the swapfile is wiped (power cut)", () => h.set("kill-on-shred", "")],
	["at the fstrim (power cut)", () => h.set("kill-on-fstrim", "")],
];

describe("a stop inside the window of convert.sh is written down on both disks (review 10, N1)", () => {
	test("the marker is written before the first deletion, on the USB volume and on the root, and a whole run takes it away again", () => {
		visit();
		const r = h.run("convert.sh", args, ALL);
		expect(r.status, r.stderr).toBe(0);
		// gone again at the end, from both
		expect(existsSync(staging(MARKER_USB))).toBe(false);
		expect(existsSync(nuc(MARKER_ROOT))).toBe(false);
		// it was there before the emptying: the order of the calls says so (marker files are written by the script itself, so look at its message)
		expect(r.stdout).toContain("the window marker is written");
		expect(r.stdout.indexOf("the window marker is written")).toBeLessThan(
			r.stdout.indexOf("emptying /var/lib/neo"),
		);
		// between step 5 and step 6 it said STATE=ready
		expect(r.stdout).toContain("STATE=ready");
	});

	test.each(POINTS)(
		"%s: convert.sh again refuses before it writes anything, and the USB copy and manifest are unchanged",
		(_name, inject) => {
			stopInWindow(inject);
			const snap = snapshot();
			const rsyncBefore = h.rsyncCalls().length;
			const before = h.calls().length;
			const r = h.run("convert.sh", args, ALL);
			expect(r.status).not.toBe(0);
			expect(r.stderr).toContain("window marker");
			expect(r.stderr).toContain("rollback.sh");
			expect(r.stderr).toContain("Nothing was changed by this run");
			// not even the new password was asked
			expect(r.stderr).not.toContain("New password");
			expect(h.rsyncCalls().length).toBe(rsyncBefore);
			expect(snapshot()).toEqual(snap);
			expect(
				callsWithoutFind()
					.slice(before)
					.filter((c) => destructive.test(c) || DELETING.test(c)),
			).toEqual([]);
			expect(h.forbidden()).toEqual([]);
		},
	);

	test("a root that carries only the marker, or a USB volume that carries only the marker, is refused alike", () => {
		stopInWindow(POINTS[1][1]);
		const rootMarker = readFileSync(nuc(MARKER_ROOT), "utf8");
		const snap = snapshot();
		// only the USB volume
		rmSync(nuc(MARKER_ROOT));
		let r = h.run("convert.sh", args, ALL);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("the USB volume (window.open: STATE=window)");
		// only the root
		writeFileSync(nuc(MARKER_ROOT), rootMarker);
		rmSync(staging(MARKER_USB));
		r = h.run("convert.sh", args, ALL);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("the root (/etc/neo/conversion-window");
		expect(snap.tree).toBe(hashTree(staging("binds")));
		expect(readFileSync(staging("manifest.final.tsv"), "utf8")).toBe(
			snap.manifest,
		);
	});

	test.each(POINTS)(
		"%s: phase 1 (prepare-usb.sh, refresh or fresh) on the booted disk and copy.sh refuse, and the USB volume is not written",
		(_name, inject) => {
			stopInWindow(inject);
			const snap = snapshot();
			// the NUC boots from its disk: the marker is on the running host's root
			mkdirSync(join(h.root, "etc/neo"), { recursive: true });
			copyFileSync(nuc(MARKER_ROOT), join(h.root, MARKER_ROOT));
			const rsyncBefore = h.rsyncCalls().length;
			const before = h.calls().length;
			let r = h.run("prepare-usb.sh", ["--usb", "/dev/sdb", "--refresh"], [PW]);
			expect(r.status).not.toBe(0);
			expect(r.stderr).toContain("conversion-window");
			r = h.run(
				"prepare-usb.sh",
				["--usb", "/dev/sdb"],
				[SERIAL, PW, PW, "stop neo"],
			);
			expect(r.status).not.toBe(0);
			expect(r.stderr).toContain("conversion-window");
			expect(h.rsyncCalls().length).toBe(rsyncBefore);
			expect(snapshot()).toEqual(snap);
			// nothing was formatted, wiped or opened for writing
			expect(
				callsWithoutFind()
					.slice(before)
					.filter((c) => destructive.test(c)),
			).toEqual([]);
		},
	);

	test("a USB volume with the marker is not written to by prepare-usb.sh --refresh or copy.sh, even when the host root has none", () => {
		stopInWindow(POINTS[1][1]);
		const snap = snapshot();
		const rsyncBefore = h.rsyncCalls().length;
		let r = h.run("prepare-usb.sh", ["--usb", "/dev/sdb", "--refresh"], [PW]);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("window marker");
		// the volume was closed again
		expect(
			h.calls().filter((c) => c.startsWith("cryptsetup close neo-staging"))
				.length,
		).toBeGreaterThan(0);
		// copy.sh on a volume that is open
		appendFileSync(join(h.state, "mounts"), `${staging("")}\n`);
		r = h.run("copy.sh", ["--staging", staging("")], ["stop neo"]);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("window marker");
		expect(h.rsyncCalls().length).toBe(rsyncBefore);
		expect(snapshot()).toEqual(snap);
	});

	test.each(POINTS)(
		"%s: rollback.sh --no-state-part puts the state back from the USB copy and takes both markers away",
		(_name, inject) => {
			stopInWindow(inject);
			const snap = snapshot();
			const r = h.run("rollback.sh", [...args, "--no-state-part"], ROLLBACK);
			expect(r.status, r.stderr).toBe(0);
			expect(readFileSync(nuc("var/lib/neo/neo.db"), "utf8")).toContain(
				"database v2",
			);
			expect(readFileSync(nuc("var/lib/neo/sub/file.txt"), "utf8")).toBe(
				"file\n",
			);
			expect(readFileSync(nuc("home/user/note.txt"), "utf8")).toBe("note\n");
			expect(existsSync(nuc("swapfile"))).toBe(true);
			expect(existsSync(nuc(MARKER_ROOT))).toBe(false);
			expect(existsSync(staging(MARKER_USB))).toBe(false);
			// the USB copy and its manifest are what they were
			expect(hashTree(staging("binds"))).toBe(snap.tree);
			expect(readFileSync(staging("manifest.final.tsv"), "utf8")).toBe(
				snap.manifest,
			);
			expect(r.stdout).toContain("a window marker is present");
		},
	);

	test("after the rollback convert.sh can run again, and runs to the end", () => {
		stopInWindow(POINTS[1][1]);
		rmSync(join(h.fx, "find-partial-kill"));
		const rb = h.run("rollback.sh", [...args, "--no-state-part"], ROLLBACK);
		expect(rb.status, rb.stderr).toBe(0);
		expect(rb.stdout).toContain("rolled back.");
		bootNormally();
		const r = h.run("convert.sh", args, ALL);
		expect(r.status, r.stderr).toBe(0);
		expect(r.stderr).toContain("The NUC is converted");
		expect(existsSync(nuc(MARKER_ROOT))).toBe(false);
		expect(existsSync(staging(MARKER_USB))).toBe(false);
	});

	test("a manifest that changed after the marker was written is not trusted by rollback, and nothing is deleted", () => {
		stopInWindow(POINTS[2][1]);
		appendFileSync(
			staging("manifest.final.tsv"),
			"F\t1\tabc\t/var/lib/neo/x\n",
		);
		const before = h.calls().length;
		const r = h.run("rollback.sh", [...args, "--no-state-part"], ROLLBACK);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("not the one the window marker was written for");
		expect(
			callsWithoutFind()
				.slice(before)
				.filter((c) => destructive.test(c)),
		).toEqual([]);
	});

	test("--from volume is refused while a marker is there: neo never ran on the volume, the USB copy is the state", () => {
		stopInWindow(() => h.set("mkfs-rc", "1"));
		const before = h.calls().length;
		const r = h.run(
			"rollback.sh",
			[...args, "--state-part", "/dev/sda3", "--from", "volume"],
			ROLLBACK,
		);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("--from volume is refused");
		expect(
			callsWithoutFind()
				.slice(before)
				.filter((c) => destructive.test(c)),
		).toEqual([]);
	});
});

describe("a stop between step 5 and the end of step 6 leaves STATE=ready, wire-root.sh by hand needs it (review 10, m-E)", () => {
	const wire = () =>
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
		]);

	test("wire-root.sh refuses a root whose marker says STATE=window, and a volume without binds.created or the recovery key", () => {
		stopInWindow(() => h.set("mkfs-rc", "1"));
		let r = wire();
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("STATE=window");
		// the marker says ready (it was wrongly edited, or an older tool) but the volume is not whole
		writeFileSync(
			nuc(MARKER_ROOT),
			readFileSync(nuc(MARKER_ROOT), "utf8").replace(
				"STATE=window",
				"STATE=ready",
			),
		);
		mkdirSync(newstate(""), { recursive: true });
		r = wire();
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("binds.created");
		expect(existsSync(nuc("etc/neo/state-lock.conf"))).toBe(false);
	});

	test("a stop in step 6 leaves STATE=ready on both disks, convert.sh refuses to go on, and wire-root.sh by hand finishes and clears the root's marker", () => {
		visit();
		h.set("kill-on-systemctl", "enable --quiet neo-unlock");
		let r = h.run("convert.sh", args, ALL);
		expect(r.status).not.toBe(0);
		afterPowerCut();
		expect(readFileSync(nuc(MARKER_ROOT), "utf8")).toContain("STATE=ready");
		expect(readFileSync(staging(MARKER_USB), "utf8")).toContain("STATE=ready");
		// the volume is whole
		expect(existsSync(newstate("binds.created"))).toBe(true);
		expect(existsSync(newstate("recovery/recovery-key"))).toBe(true);
		const snap = snapshot();
		r = h.run("convert.sh", args, ALL);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("made the new volume whole");
		expect(snapshot()).toEqual(snap);
		rmSync(join(h.fx, "kill-on-systemctl"));
		const w = wire();
		expect(w.status, w.stderr).toBe(0);
		expect(existsSync(nuc("etc/neo/state-lock.conf"))).toBe(true);
		expect(existsSync(nuc(MARKER_ROOT))).toBe(false);
		// the USB volume keeps its marker: it was written to
		expect(existsSync(staging(MARKER_USB))).toBe(true);
	});

	test("the rollback after it works from the USB copy and clears both markers", () => {
		visit();
		h.set("kill-on-systemctl", "enable --quiet neo-unlock");
		const r = h.run("convert.sh", args, ALL);
		expect(r.status).not.toBe(0);
		afterPowerCut();
		h.set(
			"lsblk/sda.NAME,PARTUUID",
			"sda bbbb\nsda3 bbbbbbbb-0000-0000-0000-000000000003\n",
		);
		rmSync(join(h.fx, "kill-on-systemctl"));
		const rb = h.run(
			"rollback.sh",
			[...args, "--state-part", "/dev/sda3", "--from", "usb"],
			ROLLBACK,
		);
		expect(rb.status, rb.stderr).toBe(0);
		expect(existsSync(nuc(MARKER_ROOT))).toBe(false);
		expect(existsSync(staging(MARKER_USB))).toBe(false);
		expect(readFileSync(nuc("var/lib/neo/neo.db"), "utf8")).toContain(
			"database v2",
		);
	});
});

describe("rollback finds the state partition by position, not by number (review 10, N2)", () => {
	const gapRollback = (g: { args: string[] }, extra: string[] = []) =>
		h.run(
			"rollback.sh",
			[...g.args, "--from", "usb", ...extra],
			[PW, "rollback sda3"],
		);

	test("after a whole conversion on a disk with a numbering gap the new partition is 2, behind the root 3: rollback deletes it and grows the root", () => {
		const g = gapLayout();
		const r = h.run("convert.sh", g.args, g.stdin);
		expect(r.status, r.stderr).toBe(0);
		h.set(
			"lsblk/sda.NAME,PARTUUID",
			"sda bbbb\nsda2 bbbbbbbb-0000-0000-0000-000000000003\n",
		);
		const before = h.calls().length;
		const rb = gapRollback(g);
		expect(rb.status, rb.stderr).toBe(0);
		const calls = h.calls().slice(before);
		const wipe = calls.findIndex((c) =>
			/^wipefs --all -- \/dev\/sda2$/.test(c),
		);
		const rm = calls.findIndex((c) => /^parted -s \/dev\/sda rm 2$/.test(c));
		const grow = calls.findIndex((c) =>
			/^parted -s \/dev\/sda resizepart 3 100%/.test(c),
		);
		expect(wipe).toBeGreaterThanOrEqual(0);
		expect(rm).toBeGreaterThan(wipe);
		expect(grow).toBeGreaterThan(rm);
		expect(readFileSync(nuc("var/lib/neo/neo.db"), "utf8")).toContain(
			"database v2",
		);
	});

	test.each([
		[
			"after mkpart, before luksFormat",
			() => h.set("cryptsetup-format-rc", "1"),
			true,
		],
		["after luksFormat, before the copy", () => h.set("mkfs-rc", "1"), false],
	])(
		"a stop in step 5 %s: --state-part /dev/sda2 restores the old layout",
		(_name, inject, unformatted) => {
			const g = gapLayout();
			inject();
			const r = h.run("convert.sh", g.args, g.stdin);
			expect(r.status).not.toBe(0);
			afterPowerCut();
			h.set("cryptsetup-format-rc", "0");
			h.set("mkfs-rc", "0");
			if (unformatted) h.set("cryptsetup-isluks-rc", "1");
			const rb = gapRollback(g, ["--state-part", "/dev/sda2"]);
			expect(rb.status, rb.stderr).toBe(0);
			expect(h.calls().some((c) => c === "parted -s /dev/sda rm 2")).toBe(true);
			expect(
				h
					.calls()
					.some((c) => c.startsWith("parted -s /dev/sda resizepart 3 100%")),
			).toBe(true);
			expect(existsSync(nuc(MARKER_ROOT))).toBe(false);
			expect(readFileSync(nuc("var/lib/neo/neo.db"), "utf8")).toContain(
				"database v2",
			);
		},
	);

	test("--no-state-part with a partition behind the root is refused: the root could not grow over it", () => {
		const g = gapLayout();
		h.set("cryptsetup-format-rc", "1");
		const r = h.run("convert.sh", g.args, g.stdin);
		expect(r.status).not.toBe(0);
		afterPowerCut();
		h.set("cryptsetup-format-rc", "0");
		const before = h.calls().length;
		const rb = gapRollback(g, ["--no-state-part"]);
		expect(rb.status).not.toBe(0);
		expect(rb.stderr).toContain("there is a partition behind the root");
		expect(
			callsWithoutFind()
				.slice(before)
				.filter((c) => destructive.test(c)),
		).toEqual([]);
	});

	test.each([
		[
			"a partition in front of the root",
			"/dev/sda1",
			"is not behind the root partition",
		],
	])("%s is refused as the state partition", (_name, part, text) => {
		const g = gapLayout();
		const r = h.run("convert.sh", g.args, g.stdin);
		expect(r.status, r.stderr).toBe(0);
		h.set("lsblk/sda1.TYPE", "part");
		h.set("lsblk/sda1.PKNAME", "sda");
		const before = h.calls().length;
		const rb = gapRollback(g, ["--state-part", part]);
		expect(rb.status).not.toBe(0);
		expect(rb.stderr).toContain(text);
		expect(
			callsWithoutFind()
				.slice(before)
				.filter((c) => destructive.test(c)),
		).toEqual([]);
	});
});

describe("a conversion after a rollback is not stopped by the old LUKS header (review 10, N3)", () => {
	test("rollback wipes the signatures of the state partition before it deletes it, and a failing wipefs deletes nothing", () => {
		visit();
		h.set("luksformat-sets-fstype", "1");
		let r = h.run("convert.sh", args, ALL);
		expect(r.status, r.stderr).toBe(0);
		expect(existsSync(join(h.fx, "lsblk/sda3.FSTYPE"))).toBe(true);
		h.set(
			"lsblk/sda.NAME,PARTUUID",
			"sda bbbb\nsda3 bbbbbbbb-0000-0000-0000-000000000003\n",
		);
		// wipefs fails: the partition stays
		h.set("wipefs-rc", "1");
		let before = h.calls().length;
		r = h.run("rollback.sh", [...args, "--from", "usb"], ROLLBACK);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("wipefs could not clear");
		expect(
			h
				.calls()
				.slice(before)
				.filter((c) => c.startsWith("parted -s /dev/sda rm")),
		).toEqual([]);
		// it works: wipefs, then rm
		h.set("wipefs-rc", "0");
		before = h.calls().length;
		r = h.run("rollback.sh", [...args, "--from", "usb"], ROLLBACK);
		expect(r.status, r.stderr).toBe(0);
		const calls = h.calls().slice(before);
		const wipe = calls.findIndex((c) => c === "wipefs --all -- /dev/sda3");
		const rm = calls.findIndex((c) => c === "parted -s /dev/sda rm 3");
		expect(wipe).toBeGreaterThanOrEqual(0);
		expect(rm).toBeGreaterThan(wipe);
		expect(existsSync(join(h.fx, "lsblk/sda3.FSTYPE"))).toBe(false);
	});

	test("conversion, stop after luksFormat, rollback, conversion again: the second one makes the partition at the same start and completes", () => {
		visit();
		h.set("luksformat-sets-fstype", "1");
		h.set("mkfs-rc", "1");
		let r = h.run("convert.sh", args, ALL);
		expect(r.status).not.toBe(0);
		afterPowerCut();
		expect(readFileSync(join(h.fx, "lsblk/sda3.FSTYPE"), "utf8")).toContain(
			"crypto_LUKS",
		);
		h.set("mkfs-rc", "0");
		h.set(
			"lsblk/sda.NAME,PARTUUID",
			"sda bbbb\nsda3 bbbbbbbb-0000-0000-0000-000000000003\n",
		);
		const rb = h.run(
			"rollback.sh",
			[...args, "--state-part", "/dev/sda3"],
			ROLLBACK,
		);
		expect(rb.status, rb.stderr).toBe(0);
		// the disk is as before the first attempt
		h.set("parted-print", PARTED_BEFORE);
		bootNormally();
		r = h.run("convert.sh", args, ALL);
		expect(r.status, r.stderr).toBe(0);
		expect(r.stderr).not.toContain("holds an old");
		expect(
			h.calls().filter((c) => /^cryptsetup luksFormat .*\/dev\/sda3$/.test(c))
				.length,
		).toBe(2);
		expect(existsSync(nuc(MARKER_ROOT))).toBe(false);
	});

	test("a stale signature on the partition just made (an older rollback, or by hand) is named and wiped, then the conversion goes on", () => {
		visit();
		h.set("lsblk/sda3.FSTYPE", "crypto_LUKS");
		const r = h.run("convert.sh", args, ALL);
		expect(r.status, r.stderr).toBe(0);
		expect(r.stderr).toContain("exit 0, 'crypto_LUKS'");
		const calls = h.calls();
		const wipe = calls.findIndex((c) => c === "wipefs --all -- /dev/sda3");
		const discard = calls.findIndex((c) => c === "blkdiscard -z -- /dev/sda3");
		expect(wipe).toBeGreaterThanOrEqual(0);
		expect(discard).toBeGreaterThan(wipe);
	});

	test("a signature that wipefs cannot clear stops inside the window and says what to do", () => {
		visit();
		h.set("lsblk/sda3.FSTYPE", "crypto_LUKS");
		h.set("wipefs-keeps-signature", "1");
		const r = h.run("convert.sh", args, ALL);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("is not clean after wipefs --all");
		expect(r.stderr).toContain("rollback.sh --state-part /dev/sda3");
		expect(r.stderr).toContain("INSIDE THE WINDOW");
		expect(h.callsOf("blkdiscard")).toEqual([]);
	});
});

describe("the clock of the stick (final review M4)", () => {
	test("a clock earlier than phase 1's CREATED stops the visit before anything is deleted, and names both times", () => {
		visit();
		const created = Number(
			/^CREATED=(\d+)$/m.exec(
				readFileSync(staging("conversion.env"), "utf8"),
			)?.[1],
		);
		const r = h.run("convert.sh", args, ALL, {
			NEO_CONV_NOW: String(created - 3600),
		});
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("the clock of this stick");
		expect(r.stderr).toContain("earlier than");
		expect(r.stderr).toContain("UTC");
		expect(rootStillWhole()).toBe(true);
		expect(h.calls().filter((c) => DELETING.test(c))).toEqual([]);
	});

	test("the window prompt shows the clock in UTC, so the owner can check it against the real time", () => {
		visit();
		const now = Math.floor(Date.now() / 1000) + 120;
		const r = h.run("convert.sh", args, ALL, { NEO_CONV_NOW: String(now) });
		expect(r.status, r.stderr).toBe(0);
		const utc = new Date(now * 1000)
			.toISOString()
			.replace("T", " ")
			.replace(/\.\d+Z$/, " UTC");
		expect(r.stderr).toContain(`The clock of this stick says ${utc}.`);
	});
});

describe("the backup records (review 10, m-B, m-C)", () => {
	const CHECK = (
		base: string,
		live = 0,
		exempt = "",
		env: Record<string, string> = {},
	) =>
		spawnSync(
			TEST_BASH,
			[
				"-c",
				'. "$1"; conv_backup_check "$2" "$3" "$4"; rc=$?; printf "MISSING=%s\\nEXEMPT=%s\\nERROR=%s\\n" "$CONV_BACKUP_MISSING" "$CONV_BACKUP_EXEMPT" "$CONV_BACKUP_ERROR"; exit $rc',
				"_",
				join(INSTALL, "tools/state-lock/common.sh"),
				base,
				String(live),
				exempt,
			],
			{ encoding: "utf8", env: { ...process.env, ...env } },
		);

	// Final review M4: the 24 hour cutoff comes from the clock of the stick, which takes the NUC's RTC as it is. A clock that is behind moves the
	// cutoff back, and a backup that is days old counts as recent. A backup newer than the clock proves the clock is wrong.
	test("a clock earlier than the newest backup in the records refuses the check (exit 2, the clock named)", () => {
		visit();
		const behind = Math.floor((RECENT() - 5 * 3_600_000) / 1000);
		const r = CHECK(nuc(""), 0, "", { NEO_CONV_NOW: String(behind) });
		expect(r.status, r.stdout + r.stderr).toBe(2);
		expect(r.stdout).toContain("ERROR=the clock of this system says");
		expect(r.stdout).toContain("earlier than the newest backup");
		expect(r.stdout).toContain("UTC");
	});

	test("a clock that is later than every backup is the normal case", () => {
		visit();
		const ok = Math.floor(Date.now() / 1000);
		const r = CHECK(nuc(""), 0, "", { NEO_CONV_NOW: String(ok) });
		expect(r.status, r.stdout + r.stderr).toBe(0);
	});

	test("a database without backup rows has no newest backup to compare with", () => {
		visit();
		neoDb(nuc("var/lib/neo/neo.db"), {
			stackBackupAt: null,
			vmBackupAt: null,
		});
		const r = CHECK(nuc(""), 0, "", { NEO_CONV_NOW: "1000000" });
		expect(r.stdout).not.toContain("earlier than the newest backup");
	});
	/** backup-exempt.list as phase 1 writes it from neo's answer (`neo-unlock conversion-exempt`) */
	const exemptList = (lines: string[]) => {
		const f = join(h.base, "backup-exempt.list");
		writeFileSync(f, lines.length > 0 ? `${lines.join("\n")}\n` : "");
		return f;
	};
	const volumeDir = (base: string, name: string) =>
		mkdirSync(join(base, "var/lib/docker/volumes", name, "_data"), {
			recursive: true,
		});
	const nothingToBackUp = (enabled: boolean, projectDir: boolean) =>
		JSON.stringify({
			stack: "web",
			volumes: [{ name: "data", enabled, nfs: !enabled }],
			projectDir,
			stopDuringBackup: false,
		});

	test("the newest backup row lives only in neo.db-wal (neo stopped without a checkpoint): it is seen", () => {
		visit();
		// the database as it was, with an old backup only
		const tmp = mkdtempSync(join(tmpdir(), "neo-wal-"));
		const db = join(tmp, "neo.db");
		neoDb(db, {
			stackBackupAt: Date.now() - 30 * 3_600_000,
			vmBackupAt: Date.now() - 30 * 3_600_000,
		});
		const conn = new DatabaseSync(db);
		conn.exec("PRAGMA journal_mode=WAL");
		conn.exec("PRAGMA wal_autocheckpoint=0");
		conn.exec(
			`insert into docker_backup_run values('r2','s1','backup','succeeded',${RECENT()}); insert into vm_backup values('b2','11111111-2222-3333-4444-555555555555','succeeded',${RECENT()});`,
		);
		// a crash-consistent copy of the live database: the main file and its -wal
		const target = nuc("var/lib/neo/neo.db");
		rmSync(target, { force: true });
		copyFileSync(db, target);
		copyFileSync(`${db}-wal`, `${target}-wal`);
		conn.close();
		rmSync(tmp, { recursive: true, force: true });
		expect(existsSync(`${target}-wal`)).toBe(true);
		// what an immutable open sees: the old state only (the reason for the copy)
		const imm = spawnSync(
			"sqlite3",
			[
				`file:${target}?immutable=1`,
				"select count(*) from docker_backup_run where at > 0",
			],
			{ encoding: "utf8" },
		);
		expect(imm.stdout.trim()).toBe("1");
		const r = CHECK(nuc(""));
		expect(r.status, r.stdout + r.stderr).toBe(0);
		// the original was not touched (no checkpoint, no new -shm beside it)
		expect(existsSync(`${target}-wal`)).toBe(true);
	});

	test("a stack that neo itself said has nothing to back up (phase 1), and whose settings still switch everything off: it is not counted, and named", () => {
		visit();
		neoDb(nuc("var/lib/neo/neo.db"), {
			stackBackupAt: null,
			stackConfig: nothingToBackUp(false, false),
		});
		volumeDir(nuc(""), "web_data");
		const r = CHECK(
			nuc(""),
			0,
			exemptList(["stack web", "volume web_data", "volume other_db"]),
		);
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(r.stdout).toContain("EXEMPT=");
		expect(r.stdout).toContain("stack web");
		expect(r.stdout).toContain("nothing to back up");
	});

	test.each([
		["a volume that is switched on", nothingToBackUp(true, false)],
		["the project folder that is switched on", nothingToBackUp(false, true)],
		[
			"a volume without a name that is switched on (kept by its place, beside the others)",
			JSON.stringify({
				...JSON.parse(nothingToBackUp(false, false)),
				unnamed: [
					{ service: "web", path: "/data", enabled: true, name: "web_anon" },
				],
			}),
		],
		[
			"only a database dump that is switched on",
			JSON.stringify({
				...JSON.parse(nothingToBackUp(false, false)),
				dumps: [{ service: "db", engine: "postgres", enabled: true }],
			}),
		],
		[
			"only a bind folder that is switched on",
			JSON.stringify({
				...JSON.parse(nothingToBackUp(false, false)),
				bindMounts: [{ source: "/srv/media", enabled: true }],
			}),
		],
		[
			"a dump switched on in stored data that is not a list",
			JSON.stringify({
				...JSON.parse(nothingToBackUp(false, false)),
				dumps: { service: "db", enabled: true },
			}),
		],
	])(
		"%s: the stack is not exempt and has no backup, so the check fails (even with neo's list from phase 1)",
		(_name, config) => {
			visit();
			neoDb(nuc("var/lib/neo/neo.db"), {
				stackBackupAt: null,
				stackConfig: config,
			});
			const r = CHECK(nuc(""), 0, exemptList(["stack web"]));
			expect(r.status).toBe(1);
			expect(r.stdout).toContain("MISSING=\n  stack web");
		},
	);

	test("odd stored values where lists belong do not break the query", () => {
		visit();
		neoDb(nuc("var/lib/neo/neo.db"), {
			stackBackupAt: null,
			stackConfig: JSON.stringify({
				stack: "web",
				projectDir: false,
				volumes: "x",
				unnamed: null,
				dumps: "y",
				bindMounts: [null, "z"],
			}),
		});
		const r = CHECK(nuc(""), 0, exemptList(["stack web"]));
		expect(r.status, r.stdout + r.stderr).toBe(0);
	});

	const emptyVolumes = JSON.stringify({
		stack: "web",
		volumes: [],
		projectDir: false,
		stopDuringBackup: false,
	});
	test.each<[string, string, string[] | null, string[]]>([
		[
			"neo did not name it in phase 1 (a volume the stored settings do not list: neo backs it up)",
			nothingToBackUp(false, false),
			["volume web_data", "volume web_newdb"],
			["web_data", "web_newdb"],
		],
		[
			"the stored settings hold no volume at all (volumes: []), and neo did not name it",
			emptyVolumes,
			["volume web_data"],
			["web_data"],
		],
		[
			"no list from phase 1 at all (neo could not be asked)",
			nothingToBackUp(false, false),
			null,
			["web_data"],
		],
		[
			"neo named it, but a volume folder appeared after phase 1 that its list does not know",
			nothingToBackUp(false, false),
			["stack web", "volume web_data"],
			["web_data", "web_newdb"],
		],
	])(
		"settings that switch everything off are not enough (review 11, I2): %s",
		(_name, config, list, dirs) => {
			visit();
			neoDb(nuc("var/lib/neo/neo.db"), {
				stackBackupAt: null,
				stackConfig: config,
			});
			for (const d of dirs) volumeDir(nuc(""), d);
			const r = CHECK(nuc(""), 0, list === null ? "" : exemptList(list));
			expect(r.status, r.stdout).toBe(1);
			expect(r.stdout).toContain("MISSING=\n  stack web");
			expect(r.stdout).toContain("neo did not confirm");
			expect(r.stdout).not.toMatch(/EXEMPT=\s+stack web/);
			if (dirs.includes("web_newdb") && list?.includes("stack web"))
				expect(r.stdout).toContain("volumes made since phase 1: web_newdb");
		},
	);

	test("phase 1 keeps neo's answer on the USB volume, and the typed confirmation of step 3 names the stack with nothing to back up", () => {
		visit({
			beforePhase1: (hh) =>
				hh.set("conversion-exempt", "stack web\nvolume web_data\n"),
		});
		expect(readFileSync(staging("backup-exempt.list"), "utf8")).toBe(
			"stack web\nvolume web_data\n",
		);
		neoDb(nuc("var/lib/neo/neo.db"), {
			stackBackupAt: null,
			stackConfig: nothingToBackUp(false, false),
		});
		const r = h.run("convert.sh", args, ALL);
		expect(r.status, r.stderr).toBe(0);
		expect(r.stderr).toContain(
			"Not covered by a backup because there is nothing to back up",
		);
		expect(r.stderr).toContain("stack web");
		expect(r.stderr).toContain("The NUC is converted");
	});

	test("the same stack without neo's word from phase 1 stops the visit before the window", () => {
		visit();
		expect(readFileSync(staging("backup-exempt.list"), "utf8")).toBe("");
		neoDb(nuc("var/lib/neo/neo.db"), {
			stackBackupAt: null,
			stackConfig: nothingToBackUp(false, false),
		});
		const r = h.run("convert.sh", args, ALL);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("stack web");
		expect(r.stderr).toContain("neo did not confirm");
		expect(existsSync(staging(MARKER_USB))).toBe(false);
		expect(rootStillWhole()).toBe(true);
	});

	test("a failing neo answer in phase 1 leaves the list empty and says so, and phase 1 goes on", () => {
		visit({
			beforePhase1: (hh) => {
				hh.set("conversion-exempt", "stack web\n");
				hh.set("conversion-exempt-rc", "1");
			},
		});
		expect(phase1.stderr).toContain("no stack is exempt");
		expect(readFileSync(staging("backup-exempt.list"), "utf8")).toBe("");
	});

	test("phase 1 prints the missing backups as a warning, and goes on (the visit refuses)", () => {
		visit({
			beforePhase1: (hh) =>
				neoDb(join(hh.root, "var/lib/neo/neo.db"), { stackBackupAt: null }),
		});
		expect(phase1.status).toBe(0);
		expect(phase1.stderr).toContain(
			"no successful backup less than 24 hours old",
		);
		expect(phase1.stderr).toContain("stack web");
		expect(phase1.stderr).toContain("REFUSES");
	});

	test("phase 1 with every stack covered says so, and does not warn", () => {
		visit({
			beforePhase1: (hh) => neoDb(join(hh.root, "var/lib/neo/neo.db")),
		});
		expect(phase1.stderr).not.toContain("REFUSES");
		expect(phase1.stdout).toContain(
			"every stack and VM has a successful backup",
		);
	});
});

describe("the NAS links of the *.requires folders go with the others (review 10, m-D)", () => {
	const lexists = (p: string) => {
		try {
			lstatSync(p);
			return true;
		} catch {
			return false;
		}
	};
	test("a RequiredBy link to a share's unit is removed in step 3 and put back by rollback", () => {
		visit();
		mkdirSync(nuc("etc/systemd/system/multi-user.target.requires"), {
			recursive: true,
		});
		const link = nuc(
			"etc/systemd/system/multi-user.target.requires/mnt-neo-secretshare.mount",
		);
		symlinkSync("/etc/systemd/system/mnt-neo-secretshare.mount", link);
		const r = h.run("convert.sh", args, ALL);
		expect(r.status, r.stderr).toBe(0);
		expect(lexists(link)).toBe(false);
		expect(readFileSync(staging("nas-units/links.list"), "utf8")).toContain(
			"multi-user.target.requires/mnt-neo-secretshare.mount",
		);
		h.set(
			"lsblk/sda.NAME,PARTUUID",
			"sda bbbb\nsda3 bbbbbbbb-0000-0000-0000-000000000003\n",
		);
		const rb = h.run("rollback.sh", [...args, "--from", "usb"], ROLLBACK);
		expect(rb.status, rb.stderr).toBe(0);
		expect(lexists(link)).toBe(true);
	});
});
