import {
	existsSync,
	mkdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { afterEach, describe, expect, test } from "vitest";
import {
	ALL,
	args,
	converted,
	h,
	hashTree,
	newstate,
	nuc,
	PARTED_AFTER_RESIZE,
	PW,
	staging,
	visit,
} from "./conversion-visit.js";

// install/tools/state-lock/rollback.sh against stand-ins: after a complete conversion (convert.sh on the same stand-ins) the old single-partition
// layout comes back from the USB volume, the USB volume is not changed, and every refusal happens before the partition is deleted (MUST-PROVE 98, 99).

afterEach(() => h?.cleanup());

const ROLLBACK = [PW, "rollback sda2"];

// a wired root needs an explicit --from (review 12, m-E): --from usb unless the test names one
const rollback = (extra: string[] = [], stdin = ROLLBACK) =>
	h.run(
		"rollback.sh",
		[...args, ...(extra.includes("--from") ? [] : ["--from", "usb"]), ...extra],
		stdin,
	);
const destructive =
	/^(parted -s \/dev\/sda rm|parted -s \/dev\/sda resizepart|resize2fs)/;
const lastIndex = (re: RegExp, from = 0) =>
	h.calls().findIndex((c, i) => i >= from && re.test(c));

describe("rollback.sh puts the old layout back", () => {
	test("deletes the encrypted partition, grows the root, copies the state back and takes the lock off", () => {
		converted();
		const before = h.calls().length;
		const usbBefore = hashTree(staging("binds"));
		const r = rollback();
		expect(r.status, r.stderr).toBe(0);
		const calls = h.calls();
		const idx = (re: RegExp) => lastIndex(re, before);
		const rm = idx(/^parted -s \/dev\/sda rm 3/);
		const grow = idx(/^parted -s \/dev\/sda resizepart 2 100%/);
		const fsck = idx(/^e2fsck -f -p \/dev\/sda2/);
		const resize = idx(/^resize2fs \/dev\/sda2$/);
		const sync = idx(/^rsync .*mnt\/neo-staging\/binds\/var\/lib\/neo\//);
		const setDefault = idx(/^systemctl set-default multi-user.target/);
		for (const [a, b] of [
			[rm, grow],
			[grow, fsck],
			[fsck, resize],
			[resize, sync],
			[sync, setDefault],
		]) {
			expect(a).toBeGreaterThanOrEqual(0);
			expect(b).toBeGreaterThan(a as number);
		}
		expect(
			calls
				.slice(before)
				.filter((c) => c.startsWith("rsync") && c.includes("--delete")).length,
		).toBeGreaterThan(0);
		expect(h.forbidden()).toEqual([]);
		// the root: state, swapfile, fstab, NAS units and their links, the enabled unit
		expect(readFileSync(nuc("var/lib/neo/neo.db"), "utf8")).toContain(
			"database v2",
		);
		expect(readFileSync(nuc("home/user/note.txt"), "utf8")).toBe("note\n");
		expect(readFileSync(nuc("etc/neo/neo.env"), "utf8")).toContain(
			"NEO_LOGIN_USER=user",
		);
		expect(existsSync(nuc("swapfile"))).toBe(true);
		expect(readFileSync(nuc("etc/fstab"), "utf8")).toContain(
			"\n/swapfile none swap sw 0 0",
		);
		expect(readFileSync(nuc("etc/fstab"), "utf8")).not.toContain("#neo-state");
		expect(
			readFileSync(nuc("etc/systemd/system/mnt-neo-secretshare.mount"), "utf8"),
		).toContain("secretshare");
		expect(
			readlinkSync(
				nuc(
					"etc/systemd/system/multi-user.target.wants/mnt-neo-secretshare.automount",
				),
			),
		).toBe("/etc/systemd/system/mnt-neo-secretshare.automount");
		expect(
			calls
				.slice(before)
				.some((c) => c === "systemctl enable --quiet neo.service"),
		).toBe(true);
		// the lock is off
		for (const gone of [
			"etc/neo/state-lock.conf",
			"etc/apt/apt.conf.d/53neo-state-lock",
			"usr/local/sbin/neo-unlock",
			"usr/local/lib/neo/state-lock",
			"etc/systemd/system/neo-locked.target",
			"etc/systemd/system/neo-unlocked.target",
			"etc/systemd/system/neo.service.d/61-neo-unlock-dns.conf",
			"etc/neo/unlock-tls",
		]) {
			expect(existsSync(nuc(gone)), gone).toBe(false);
		}
		// the USB volume is the same as before
		expect(hashTree(staging("binds"))).toBe(usbBefore);
		expect(readFileSync(`${h.fx}/default-target`, "utf8").trim()).toBe(
			"multi-user.target",
		);
	});

	test("the password never reaches an argument", () => {
		converted();
		rollback();
		expect(h.calls().join("\n")).not.toContain(PW);
	});

	test("--from volume first brings the newer state from the encrypted volume to the USB volume", () => {
		converted();
		// neo wrote after the conversion: only the volume has it
		writeFileSync(
			newstate("binds/var/lib/neo/neo.db"),
			"database v3 written after the conversion\n",
		);
		const r = rollback(["--from", "volume"]);
		expect(r.status, r.stderr).toBe(0);
		expect(readFileSync(nuc("var/lib/neo/neo.db"), "utf8")).toContain(
			"database v3",
		);
		expect(readFileSync(staging("binds/var/lib/neo/neo.db"), "utf8")).toContain(
			"database v3",
		);
		// the volume was opened with the password and closed again before its partition went
		const calls = h.calls();
		const open = calls.findIndex((c) =>
			/^cryptsetup open .*\/dev\/sda3/.test(c),
		);
		const rm = calls.findIndex((c) => /^parted -s \/dev\/sda rm 3/.test(c));
		expect(open).toBeGreaterThanOrEqual(0);
		expect(rm).toBeGreaterThan(open);
		expect(
			calls
				.slice(open, rm)
				.some((c) => c.startsWith("cryptsetup close neo-state")),
		).toBe(true);
	});

	test("--no-state-part only grows the root (the conversion stopped before step 4)", () => {
		converted();
		// the table has no partition behind the root (as after a stop before step 5)
		h.set("parted-print", PARTED_AFTER_RESIZE);
		const before = h.calls().length;
		const r = rollback(["--no-state-part"]);
		expect(r.status, r.stderr).toBe(0);
		expect(
			h
				.calls()
				.slice(before)
				.filter((c) => c.startsWith("parted -s /dev/sda rm")),
		).toEqual([]);
		expect(
			h
				.calls()
				.slice(before)
				.some((c) => c.startsWith("parted -s /dev/sda resizepart 2 100%")),
		).toBe(true);
	});
});

describe("rollback.sh after a conversion that stopped inside the window (review 9, C1, m5)", () => {
	const stopped = (change: () => void) => {
		visit();
		change();
		const r = h.run("convert.sh", args, ALL);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("INSIDE THE WINDOW");
		// the state is off the root
		expect(existsSync(nuc("var/lib/neo/neo.db"))).toBe(false);
	};

	test("stopped before the new partition: --no-state-part restores the state on the root from the USB volume", () => {
		stopped(() => h.set("resize2fs-rc", "1"));
		h.set("resize2fs-rc", "0");
		const r = rollback(["--no-state-part"]);
		expect(r.status, r.stderr).toBe(0);
		expect(readFileSync(nuc("var/lib/neo/neo.db"), "utf8")).toContain(
			"database v2",
		);
		expect(readFileSync(nuc("home/user/note.txt"), "utf8")).toBe("note\n");
		expect(existsSync(nuc("swapfile"))).toBe(true);
		expect(
			readFileSync(nuc("etc/systemd/system/mnt-neo-secretshare.mount"), "utf8"),
		).toContain("secretshare");
		expect(h.calls().some((c) => c.startsWith("parted -s /dev/sda rm"))).toBe(
			false,
		);
	});

	test("stopped with a partition that was made and never formatted: --state-part names it, the label neo-state is the proof", () => {
		stopped(() => h.set("cryptsetup-format-rc", "1"));
		h.set("cryptsetup-format-rc", "0");
		h.set("cryptsetup-isluks-rc", "1");
		const r = rollback(["--state-part", "/dev/sda3"]);
		expect(r.status, r.stderr).toBe(0);
		expect(h.calls().some((c) => c.startsWith("parted -s /dev/sda rm 3"))).toBe(
			true,
		);
		expect(readFileSync(nuc("var/lib/neo/neo.db"), "utf8")).toContain(
			"database v2",
		);
	});

	// Final review M6: convert.sh says `rollback.sh --state-part <partition>` wipes the signatures, deletes it and puts the state back, also when the
	// wipe of the new partition failed and left a signature. While a marker says STATE=window the volume was never verified, so what the partition
	// holds is on the USB volume too: its label neo-state is the proof, whatever the signature.
	test("a window marker and a partition labelled neo-state that still carries another signature (the wipe failed): --state-part takes it, wipes it and deletes it", () => {
		stopped(() => h.set("cryptsetup-format-rc", "1"));
		h.set("cryptsetup-format-rc", "0");
		h.set("cryptsetup-isluks-rc", "1");
		h.set("lsblk/sda3.FSTYPE", "ext4");
		const before = h.calls().length;
		const r = rollback(["--state-part", "/dev/sda3"]);
		expect(r.status, r.stderr).toBe(0);
		const calls = h.calls().slice(before);
		const wipe = calls.findIndex((c) =>
			c.startsWith("wipefs --all -- /dev/sda3"),
		);
		const rm = calls.findIndex((c) => c.startsWith("parted -s /dev/sda rm 3"));
		expect(wipe).toBeGreaterThanOrEqual(0);
		expect(rm).toBeGreaterThan(wipe);
		expect(readFileSync(nuc("var/lib/neo/neo.db"), "utf8")).toContain(
			"database v2",
		);
	});

	test("the same signature on a partition that is NOT labelled neo-state is still refused, window or not", () => {
		stopped(() => h.set("cryptsetup-format-rc", "1"));
		h.set("cryptsetup-format-rc", "0");
		h.set("cryptsetup-isluks-rc", "1");
		h.set("lsblk/sda3.FSTYPE", "ext4");
		h.set("lsblk/sda3.PARTLABEL", "something-else");
		const r = rollback(["--state-part", "/dev/sda3"]);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("not the one neo made");
		expect(h.calls().some((c) => c.startsWith("parted -s /dev/sda rm"))).toBe(
			false,
		);
	});

	test("--from volume on a partition that was never formatted is refused", () => {
		stopped(() => h.set("cryptsetup-format-rc", "1"));
		h.set("cryptsetup-format-rc", "0");
		h.set("cryptsetup-isluks-rc", "1");
		const r = rollback(["--state-part", "/dev/sda3", "--from", "volume"]);
		expect(r.status).not.toBe(0);
		// the window marker refuses it first (review 11, C1: STATE=window means the volume was never whole)
		expect(r.stderr).toMatch(/--from volume is refused|never formatted/);
		expect(h.calls().some((c) => c.startsWith("parted -s /dev/sda rm"))).toBe(
			false,
		);
	});
});

describe("rollback.sh and a cryptsetup that cannot run (final review M2)", () => {
	test("an isLuks that exits 127 is no answer: not read as 'not a LUKS volume', nothing is changed", () => {
		converted();
		const before = h.calls().length;
		h.set("cryptsetup-isluks-rc", "127");
		const r = rollback();
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("cryptsetup cannot be run");
		expect(
			h
				.calls()
				.slice(before)
				.filter((c) => destructive.test(c)),
		).toEqual([]);
	});
});

describe("rollback.sh and an isLuks without an answer (review final 2, N1)", () => {
	test.each(["2", "3", "4", "5"])(
		"isLuks exit %s is no answer: nothing is changed",
		(rc) => {
			converted();
			const before = h.calls().length;
			h.set("cryptsetup-isluks-rc", rc);
			const r = rollback();
			expect(r.status).not.toBe(0);
			expect(r.stderr).toContain(`exit ${rc}`);
			expect(
				h
					.calls()
					.slice(before)
					.filter((c) => destructive.test(c)),
			).toEqual([]);
		},
	);
});

describe("rollback.sh --from volume keeps the USB copy usable until the new one verified (review 9, I3)", () => {
	test("a USB volume without the room refuses before writing, and the USB copy is as it was", () => {
		converted();
		const usbBefore = hashTree(staging("binds"));
		h.set("df-avail", "0");
		const before = h.calls().length;
		const r = rollback(["--from", "volume"]);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("free");
		expect(hashTree(staging("binds"))).toBe(usbBefore);
		expect(
			h
				.calls()
				.slice(before)
				.filter((c) => destructive.test(c)),
		).toEqual([]);
	});

	test("a copy that does not verify keeps the old manifest, deletes no partition, and says to repeat --from volume", () => {
		converted();
		const manifestBefore = readFileSync(staging("manifest.final.tsv"), "utf8");
		h.set("rsync-corrupt", "1");
		const before = h.calls().length;
		const r = rollback(["--from", "volume"]);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("--from volume");
		expect(readFileSync(staging("manifest.final.tsv"), "utf8")).toBe(
			manifestBefore,
		);
		expect(
			h
				.calls()
				.slice(before)
				.filter((c) => destructive.test(c)),
		).toEqual([]);
	});

	test("after a good copy the old manifest stays as manifest.final.prev.tsv", () => {
		converted();
		const manifestBefore = readFileSync(staging("manifest.final.tsv"), "utf8");
		writeFileSync(
			newstate("binds/var/lib/neo/neo.db"),
			"database v3 written after the conversion\n",
		);
		const r = rollback(["--from", "volume"]);
		expect(r.status, r.stderr).toBe(0);
		expect(readFileSync(staging("manifest.final.prev.tsv"), "utf8")).toBe(
			manifestBefore,
		);
		expect(readFileSync(staging("manifest.final.tsv"), "utf8")).not.toBe(
			manifestBefore,
		);
		expect(existsSync(staging("volume-copy.done"))).toBe(false);
	});

	test("a run cut after its copy, once the partition is gone, goes on with --no-state-part --from usb and keeps the newer state, with no LOST warning (review 12, m-B)", () => {
		converted();
		writeFileSync(
			newstate("binds/var/lib/neo/neo.db"),
			"database v3 written after the conversion\n",
		);
		// the cut: the copy to the USB volume verified, then the run stops at the partition
		h.set("wipefs-rc", "1");
		let r = rollback(["--from", "volume"]);
		expect(r.status).not.toBe(0);
		expect(readFileSync(staging("volume-copy.done"), "utf8")).toContain(
			"STATE_PART=/dev/sda3",
		);
		// the partition is gone now (the rest of the cut), the root still wired
		h.set("wipefs-rc", "0");
		h.set("parted-print", PARTED_AFTER_RESIZE);
		r = rollback(["--no-state-part", "--from", "usb"]);
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout + r.stderr).toContain("volume-copy.done");
		expect(r.stderr).not.toContain("LOST");
		expect(r.stdout).not.toContain("THE ROOT WAS WIRED");
		expect(readFileSync(nuc("var/lib/neo/neo.db"), "utf8")).toContain(
			"database v3",
		);
		expect(existsSync(staging("volume-copy.done"))).toBe(false);
	});

	test("a note next to a partition that still exists is not trusted: --from usb says LOST (review 13, m-F)", () => {
		converted();
		writeFileSync(
			newstate("binds/var/lib/neo/neo.db"),
			"database v3 written after the conversion\n",
		);
		h.set("wipefs-rc", "1");
		let r = rollback(["--from", "volume"]);
		expect(r.status).not.toBe(0);
		expect(existsSync(staging("volume-copy.done"))).toBe(true);
		// the owner booted normally instead of running it again: the partition is still there
		h.set("wipefs-rc", "0");
		r = rollback(["--from", "usb"]);
		expect(r.stderr).toContain("LOST");
		expect(r.stderr).toContain("did not finish");
		expect(r.stdout + r.stderr).toContain("THE ROOT WAS WIRED");
		expect(r.stdout + r.stderr).not.toContain("restores that newer state");
	});
});

describe("a wired root needs an explicit --from (review 12, m-E)", () => {
	test("without --from the rollback refuses before anything is opened or deleted", () => {
		converted();
		const before = h.calls().length;
		const r = h.run("rollback.sh", args, ROLLBACK);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("the root is wired");
		expect(r.stderr).toContain("--from volume keeps what neo wrote since");
		const calls = h.calls().slice(before);
		expect(calls.filter((c) => destructive.test(c))).toEqual([]);
		expect(
			calls.filter((c) => /^cryptsetup open .*\/dev\/sda3/.test(c)),
		).toEqual([]);
		expect(calls.filter((c) => /^(wipefs|rsync)/.test(c))).toEqual([]);
	});

	test("a root that is not wired keeps --from usb as the default", () => {
		converted();
		rmSync(nuc("etc/neo/state-lock.conf"));
		const r = h.run(
			"rollback.sh",
			[...args, "--state-part", "/dev/sda3"],
			ROLLBACK,
		);
		expect(r.status, r.stderr).toBe(0);
		expect(r.stderr).not.toContain("the root is wired");
	});
});

describe("rollback.sh refuses before it deletes the partition", () => {
	const nothingDeleted = (before: number) =>
		h
			.calls()
			.slice(before)
			.filter((c) => destructive.test(c));

	test.each([
		["a wrong phrase", () => {}, [PW, "yes"], [], "confirmation did not match"],
		[
			"the wrong password",
			() => h.set("usb-password", "x"),
			ROLLBACK,
			[],
			"did not open",
		],
		[
			"another file system UUID on the root",
			() => h.set("lsblk/sda2.UUID", "9999-other"),
			ROLLBACK,
			[],
			"not the NUC's root",
		],
		[
			"a state partition that is not LUKS and not an empty one labelled neo-state",
			() => {
				h.set("cryptsetup-isluks-rc", "1");
				h.set("lsblk/sda3.FSTYPE", "ext4");
			},
			ROLLBACK,
			[],
			"not a LUKS volume",
		],
		[
			"another partition UUID on the root",
			() =>
				h.set("lsblk/sda2.PARTUUID", "cccccccc-0000-0000-0000-000000000009"),
			ROLLBACK,
			[],
			"another partition UUID",
		],
		[
			"a USB copy that was changed since the visit (checked before the partition is deleted)",
			() => writeFileSync(staging("binds/home/user/note.txt"), "tampered\n"),
			ROLLBACK,
			[],
			"does not match its manifest",
		],
		[
			"a state partition named before the root",
			() => {},
			ROLLBACK,
			["--state-part", "/dev/sda1"],
			"not behind the root partition",
		],
		[
			"a state partition on another disk",
			() => h.set("lsblk/sdc3.PKNAME", "sdc"),
			ROLLBACK,
			["--state-part", "/dev/sdc3"],
			"same disk",
		],
		[
			"a mounted state partition",
			() => h.set("lsblk/sda3.MOUNTPOINT", "/mnt/x"),
			ROLLBACK,
			[],
			"mounted",
		],
		[
			"both --state-part and --no-state-part",
			() => {},
			ROLLBACK,
			["--state-part", "/dev/sda3", "--no-state-part"],
			"exclude each other",
		],
		["an unknown --from", () => {}, ROLLBACK, ["--from", "tape"], "usage"],
	])("%s", (_name, change, stdin, extra, text) => {
		converted();
		h.set("lsblk/sda1.TYPE", "part");
		h.set("lsblk/sda1.PKNAME", "sda");
		h.set("lsblk/sdc3.TYPE", "part");
		change();
		const before = h.calls().length;
		const r = rollback(extra, stdin);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain(text);
		expect(nothingDeleted(before)).toEqual([]);
	});

	test("a root without a state-lock.conf and no partition named: it asks for --state-part", () => {
		converted();
		const before = h.calls().length;
		writeFileSync(nuc("etc/neo/state-lock.conf"), "{}\n");
		const r = rollback();
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("pass --state-part");
		expect(nothingDeleted(before)).toEqual([]);
	});

	test("on Darwin and as non-root", () => {
		converted();
		h.set("uname", "Darwin");
		expect(rollback().stderr).toContain("only on Linux");
		h.set("uname", "Linux");
		h.set("uid", "1000");
		expect(rollback().stderr).toContain("run as root");
	});

	test("a USB volume without a final manifest (the visit never got to step 2)", () => {
		converted();
		const before = h.calls().length;
		writeFileSync(staging("manifest.final.tsv"), "");
		const r = rollback();
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("no final manifest");
		expect(nothingDeleted(before)).toEqual([]);
	});

	test("a copy back that does not match the manifest stops the rollback with the USB volume unchanged", () => {
		converted();
		const usbBefore = hashTree(staging("binds"));
		h.set("rsync-corrupt", "1");
		const r = rollback();
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain(
			"does not match the manifest after the copy back",
		);
		expect(hashTree(staging("binds"))).toBe(usbBefore);
	});
});

// E3b review 14, m4: the two rollback behaviours of bug 6b had only their recording tested (convert.sh writes enabled-units.list)
describe("rollback.sh gives back what rewire.sh took out (E3b bug 6b, review 14 m4)", () => {
	test("an on-demand unit that was enabled before the conversion is enabled again, one that was not is left alone", () => {
		visit();
		mkdirSync(nuc("etc/systemd/system/multi-user.target.wants"), {
			recursive: true,
		});
		symlinkSync(
			"/usr/lib/systemd/system/neo-helper.service",
			nuc("etc/systemd/system/multi-user.target.wants/neo-helper.service"),
		);
		const r = h.run("convert.sh", args, ALL);
		expect(r.status, r.stderr).toBe(0);
		h.set(
			"lsblk/sda.NAME,PARTUUID",
			"sda bbbb\nsda3 bbbbbbbb-0000-0000-0000-000000000003\n",
		);
		const before = h.calls().length;
		const rb = rollback();
		expect(rb.status, rb.stderr).toBe(0);
		const enables = h
			.calls()
			.slice(before)
			.filter((c) => c.startsWith("systemctl enable --quiet "));
		expect(enables).toEqual(["systemctl enable --quiet neo-helper.service"]);
	});

	test("the empty mount point of the volume is removed", () => {
		converted();
		mkdirSync(nuc("srv/neo-state"), { recursive: true });
		expect(rollback().status).toBe(0);
		expect(existsSync(nuc("srv/neo-state"))).toBe(false);
	}, 120_000);

	test("a mount point that holds something stays", () => {
		converted();
		mkdirSync(nuc("srv/neo-state"), { recursive: true });
		writeFileSync(nuc("srv/neo-state/keep"), "x");
		expect(rollback().status).toBe(0);
		expect(existsSync(nuc("srv/neo-state/keep"))).toBe(true);
	}, 120_000);
});

describe("the LLMNR switches of the lock (E3b review 14, m7)", () => {
	const RESOLVED = "etc/systemd/resolved.conf.d/50-neo-no-llmnr.conf";
	const NM = "etc/NetworkManager/conf.d/50-neo-no-llmnr.conf";

	test("the conversion writes them into a root that has systemd-resolved and NetworkManager, the rollback takes them away", () => {
		visit();
		mkdirSync(nuc("usr/lib/systemd/system"), { recursive: true });
		writeFileSync(nuc("usr/lib/systemd/system/systemd-resolved.service"), "");
		mkdirSync(nuc("etc/NetworkManager"), { recursive: true });
		const r = h.run("convert.sh", args, ALL);
		expect(r.status, r.stderr).toBe(0);
		expect(readFileSync(nuc(RESOLVED), "utf8")).toContain("LLMNR=no");
		expect(readFileSync(nuc(NM), "utf8")).toContain("connection.llmnr=no");
		h.set(
			"lsblk/sda.NAME,PARTUUID",
			"sda bbbb\nsda3 bbbbbbbb-0000-0000-0000-000000000003\n",
		);
		const rb = rollback();
		expect(rb.status, rb.stderr).toBe(0);
		expect(existsSync(nuc(RESOLVED))).toBe(false);
		expect(existsSync(nuc(NM))).toBe(false);
	});

	test("a root without them gets no file", () => {
		converted();
		expect(existsSync(nuc(RESOLVED))).toBe(false);
		expect(existsSync(nuc(NM))).toBe(false);
	});
});
