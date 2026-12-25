import {
	appendFileSync,
	chmodSync,
	existsSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { Harness } from "./conversion-fixture.js";

// install/tools/state-lock/prepare-usb.sh and copy.sh (phase 1 of the conversion) against stand-ins for every command that touches a disk
// (tests/unit-scripts/bin/conversion/stub): the refusals (MUST-PROVE item 90), the order of the destructive steps, the rsync flags, the
// typed confirmations, the password path and the files the copy leaves (item 91). Nothing here touches a device.

let h: Harness;
afterEach(() => h?.cleanup());

const PW = "correct horse battery";
const SERIAL = "USB-SERIAL-1";
const staging = () => join(h.root, "mnt/neo-staging");
const mapperKey = () =>
	`SOURCE${join(h.root, "mnt/neo-staging").replaceAll("/", "_")}`;

function ready(opts: ConstructorParameters<typeof Harness>[0] = {}) {
	h = new Harness(opts);
	h.set(`findmnt/${mapperKey()}`, join(h.root, "dev/mapper/neo-staging"));
	h.set("active", "neo.service\ndocker.service\n");
	return h;
}

/** A perl in front of the real one (the normal form C check of a non-ASCII password runs it); `body` is what it does. */
function installPerl(harness: Harness, body: string) {
	const p = join(harness.bin, "perl");
	writeFileSync(p, `#!/bin/sh\ncat >/dev/null\n${body}\n`);
	chmodSync(p, 0o755);
}

const happy = [SERIAL, PW, PW, "stop neo"];
const usb = ["--usb", "/dev/sdb"];

/** The destructive commands: none of them may have run when a check refuses. */
const DESTRUCTIVE =
	/^(cryptsetup luks|cryptsetup open|wipefs|mkfs|rsync|mount |systemctl stop|virsh shutdown)/;
const nothingDestructive = () => h.calls().filter((c) => DESTRUCTIVE.test(c));

describe("prepare-usb.sh refuses, and changes nothing", () => {
	test("on Darwin: before it looks at any device", () => {
		ready();
		h.set("uname", "Darwin");
		const r = h.run("prepare-usb.sh", usb, happy);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("only on Linux");
		expect(h.calls().filter((c) => c.startsWith("lsblk"))).toEqual([]);
		expect(nothingDestructive()).toEqual([]);
	});

	test("as anyone but root", () => {
		ready();
		h.set("uid", "1000");
		const r = h.run("prepare-usb.sh", usb, happy);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("run as root");
	});

	test("with a NEO_CONV_ variable in the environment of a real run", () => {
		ready();
		const r = h.run("prepare-usb.sh", usb, happy, { NEO_CONV_TESTING: "" });
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("NEO_CONV_");
		expect(nothingDestructive()).toEqual([]);
	});

	test.each([
		["no device", [], "usage"],
		["a macOS disk node", ["--usb", "/dev/disk2"], "macOS"],
		[
			"a device name of no known kind",
			["--usb", "/tmp/usb.img"],
			"Linux block device",
		],
		["a partition, not a disk", ["--usb", "/dev/sdb1"], "whole disk"],
		["a name lsblk does not know", ["--usb", "/dev/sdz"], "not a block device"],
	])("%s", (_name, args, text) => {
		ready();
		h.set("lsblk/sdb1.TYPE", "part");
		const r = h.run("prepare-usb.sh", args, happy);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain(text);
		expect(nothingDestructive()).toEqual([]);
	});

	test("a disk that is not on the USB bus", () => {
		ready();
		h.set("lsblk/sdb.TRAN", "sata");
		const r = h.run("prepare-usb.sh", usb, happy);
		expect(r.stderr).toContain("not on the USB bus");
		expect(nothingDestructive()).toEqual([]);
	});

	test("a mounted USB disk", () => {
		ready();
		h.set("lsblk/sdb.MOUNTPOINT", "/media/x");
		const r = h.run("prepare-usb.sh", usb, happy);
		expect(r.stderr).toContain("mounted");
		expect(nothingDestructive()).toEqual([]);
	});

	test("the disk that holds the root file system, even when it says usb", () => {
		ready();
		h.setUsbDisk("/dev/sda");
		const r = h.run("prepare-usb.sh", ["--usb", "/dev/sda"], happy);
		expect(r.stderr).toContain("root file system");
		expect(nothingDestructive()).toEqual([]);
	});

	test("a host whose backup repository is not ready", () => {
		ready();
		h.set("conversion-check-rc", "3");
		h.set(
			"conversion-check-msg",
			"not ready: the backup share /mnt/neo/x is not mounted",
		);
		const r = h.run("prepare-usb.sh", usb, happy);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("not ready");
		expect(r.stderr).toContain("Nothing was changed");
		expect(nothingDestructive()).toEqual([]);
	});

	// Final review M2: `! cryptsetup isLuks` with the command missing (exit 127) used to count as "not a LUKS disk", and the run went on to
	// the serial prompt and wipefs. Without the command nothing is looked at; an isLuks that cannot run is no answer.
	test("a system without cryptsetup: refused before any device is looked at", () => {
		ready();
		rmSync(join(h.bin, "cryptsetup"));
		const r = h.run("prepare-usb.sh", usb, happy, {
			PATH: `${h.bin}:/usr/bin:/bin`,
		});
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("cryptsetup is not installed");
		expect(h.calls().filter((c) => c.startsWith("lsblk"))).toEqual([]);
		expect(nothingDestructive()).toEqual([]);
	});

	test("cryptsetup isLuks that cannot run (exit 127) is no answer: not 'not LUKS', no wipefs", () => {
		ready();
		h.set("cryptsetup-isluks-rc-sdb", "127");
		const r = h.run("prepare-usb.sh", usb, happy);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("cryptsetup cannot be run");
		expect(nothingDestructive()).toEqual([]);
	});

	// Review final 2, N1: only exit 0 (LUKS) and 1 (not LUKS) of isLuks are answers; 2 (permission), 3 (memory), 4 (no such device), 5 (busy) are not.
	test.each(["2", "3", "4", "5"])(
		"cryptsetup isLuks exits %s (a transient error): no answer, the disk is not formatted",
		(rc) => {
			ready();
			h.set("cryptsetup-isluks-rc-sdb", rc);
			const r = h.run("prepare-usb.sh", usb, happy);
			expect(r.status).not.toBe(0);
			expect(r.stderr).toContain(`exit ${rc}`);
			expect(r.stderr).toContain("Nothing was changed");
			expect(nothingDestructive()).toEqual([]);
		},
	);

	test("a disk whose lsblk FSTYPE is crypto_LUKS is a LUKS volume even when isLuks says no: the look-inside rule applies, nothing is formatted", () => {
		ready();
		h.set("cryptsetup-isluks-rc-sdb", "1");
		h.set("lsblk/sdb.FSTYPE", "crypto_LUKS");
		const r = h.run("prepare-usb.sh", usb, happy);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("already a LUKS volume");
		expect(nothingDestructive()).toEqual([]);
	});

	test("a disk whose blkid TYPE is crypto_LUKS likewise (lsblk shows nothing)", () => {
		ready();
		h.set("cryptsetup-isluks-rc-sdb", "1");
		h.set("blkid/sdb.TYPE", "crypto_LUKS");
		const r = h.run("prepare-usb.sh", usb, happy);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("already a LUKS volume");
		expect(nothingDestructive()).toEqual([]);
	});

	test("a host whose lockout check fails (ssh keys, the lock page's certificate)", () => {
		ready();
		h.set("lockout-problems", "the lock page has no certificate yet");
		const r = h.run("prepare-usb.sh", usb, happy);
		expect(r.stderr).toContain("no certificate");
		expect(nothingDestructive()).toEqual([]);
	});

	test("a bind target on its own file system", () => {
		ready();
		h.set(
			`findmnt-T/${join(h.root, "var/lib/neo").replaceAll("/", "_")}`,
			"/var",
		);
		const r = h.run("prepare-usb.sh", usb, happy);
		expect(r.stderr).toContain("own file system");
		expect(r.stderr).toContain("/var/lib/neo");
		expect(nothingDestructive()).toEqual([]);
	});

	// the visit must not be the first place these are found (review 9, C1, m6)
	test.each([
		[
			"a root that does not fit the target once its state has moved out",
			() => h.set("df-used", String(60 * 1024 * 1024)),
			"does not fit",
		],
		[
			"a disk with too little room behind the shrunk root",
			() => h.set("lsblk/sda.SIZE", String(70 * 1024 ** 3)),
			"left for the encrypted volume",
		],
		[
			// the root starts at 538968064 B (sda2 at 1052672 sectors) and the 64 GiB root with its 17 MiB margin ends before the 10 GiB left for the volume:
			// that room fits a 4 GiB swapfile and 4 GiB of room, but not the 8 GiB swapfile (CONV_SWAP_GIB) and 4 GiB of room
			"a disk with 10 GiB behind the shrunk root, too little for the 8 GiB swapfile",
			() =>
				h.set(
					"lsblk/sda.SIZE",
					String(
						538968064 + 64 * 1024 ** 3 + 17 * 1024 * 1024 + 10 * 1024 ** 3,
					),
				),
			"left for the encrypted volume",
		],
		[
			"a disk that is not GPT",
			() => h.set("lsblk/sda.PTTYPE", "dos"),
			"only GPT",
		],
		[
			"a root that is not the last partition",
			() =>
				h.set(
					"lsblk-parts/sda",
					"sda disk 500107862016\nsda1 part 2048 536870912\nsda2 part 1052672 499567845376\nsda3 part 975000000 1000000\n",
				),
			"not the last partition",
		],
		[
			"a root that is not on a plain partition",
			() => h.set("lsblk/sda2.TYPE", "lvm"),
			"not on a plain partition",
		],
		[
			"a root that is a partition of a RAID array on one disk",
			() => {
				h.set("findmnt/SOURCE_", "/dev/md0p1");
				h.set("lsblk/md0p1.TYPE", "part");
				h.set("lsblk/md0p1.PKNAME", "md0");
				h.set("lsblk/md0.TYPE", "raid1");
				h.set("lsblk/md0.PKNAME", "sda");
			},
			"not on a plain partition",
		],
		[
			"a swap partition",
			() =>
				h.put("etc/fstab", "UUID=1 / ext4 d 0 1\nUUID=9 none swap sw 0 0\n"),
			"not a file",
		],
	])("%s", (_name, change, text) => {
		ready();
		change();
		const r = h.run("prepare-usb.sh", usb, happy);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain(text);
		expect(nothingDestructive()).toEqual([]);
	});

	test("a USB disk that is too small", () => {
		ready();
		h.set("lsblk/sdb.SIZE", "1000");
		const r = h.run("prepare-usb.sh", usb, happy);
		expect(r.stderr).toContain("too small");
		expect(nothingDestructive()).toEqual([]);
	});

	test("a wrong serial typed: nothing is erased", () => {
		ready();
		const r = h.run("prepare-usb.sh", usb, [
			"USB-SERIAL-2",
			PW,
			PW,
			"stop neo",
		]);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("confirmation did not match");
		expect(nothingDestructive()).toEqual([]);
	});

	test("a password of 11 or 513 characters (one rule: 12 to 512)", () => {
		ready();
		let r = h.run("prepare-usb.sh", usb, [
			SERIAL,
			"x".repeat(11),
			"x".repeat(11),
		]);
		expect(r.stderr).toContain("shorter than 12");
		r = h.run("prepare-usb.sh", usb, [
			SERIAL,
			"x".repeat(513),
			"x".repeat(513),
		]);
		expect(r.stderr).toContain("longer than 512");
		expect(nothingDestructive()).toEqual([]);
	});

	// the lock page counts UTF-16 units: 257 emoji are 514 of them (the C.UTF-8 locale is on every Debian; a Mac may not have it)
	test.runIf(process.platform === "linux")(
		"257 emoji are 514 units and refused, 256 are 512 and accepted",
		() => {
			ready();
			const emoji = (n: number) => "\u{1F600}".repeat(n);
			let r = h.run("prepare-usb.sh", usb, [SERIAL, emoji(257), emoji(257)]);
			expect(r.stderr).toContain("longer than 512");
			// 256 emoji are 512 units and still too much for the page and the socket: 1024 bytes (final review M3)
			r = h.run("prepare-usb.sh", usb, [SERIAL, emoji(256), emoji(256)]);
			expect(r.stderr).not.toContain("longer than 512");
			expect(r.stderr).toContain("900 bytes");
			r = h.run("prepare-usb.sh", usb, [
				SERIAL,
				emoji(225),
				emoji(225),
				"stop neo",
			]);
			expect(r.stderr).not.toContain("900 bytes");
			expect(r.stderr).not.toContain("longer than 512");
		},
	);

	// Final review M3: the lock page's body limit and the socket's request limit are 1 KiB. What counts is the JSON-escaped UTF-8 (the same 900 bytes as
	// newSecretProblem of apps/server/src/statelock/cli.ts), and the page and `neo-unlock passwd` take only Unicode normal form C.
	describe("a password the lock page and the socket cannot carry", () => {
		const nfd = "e\u{301}".repeat(12);
		const nfc = "\u{e9}".repeat(12);
		test("445 quotes after 12 letters are 902 bytes escaped: refused; 444 are 900: accepted", () => {
			ready();
			const pw = (n: number) => `${"x".repeat(12)}${'"'.repeat(n)}`;
			let r = h.run("prepare-usb.sh", usb, [SERIAL, pw(445), pw(445)]);
			expect(r.status).not.toBe(0);
			expect(r.stderr).toContain("900 bytes");
			expect(nothingDestructive()).toEqual([]);
			r = h.run("prepare-usb.sh", usb, [SERIAL, pw(444), pw(444), "stop neo"]);
			expect(r.stderr).not.toContain("900 bytes");
		});
		test("backslashes count twice, and a control character six bytes", () => {
			ready();
			let r = h.run("prepare-usb.sh", usb, [
				SERIAL,
				`x${"\\".repeat(450)}`,
				`x${"\\".repeat(450)}`,
			]);
			expect(r.stderr).toContain("900 bytes");
			const ctl = `${"x".repeat(12)}${"\t".repeat(450)}`;
			r = h.run("prepare-usb.sh", usb, [SERIAL, ctl, ctl]);
			expect(r.stderr).toContain("900 bytes");
		});
		test.runIf(process.platform === "linux")(
			"451 umlauts are 902 bytes: refused; 450 are 900: accepted",
			() => {
				ready();
				const pw = (n: number) => "\u{e4}".repeat(n);
				let r = h.run("prepare-usb.sh", usb, [SERIAL, pw(451), pw(451)]);
				expect(r.stderr).toContain("900 bytes");
				r = h.run("prepare-usb.sh", usb, [
					SERIAL,
					pw(450),
					pw(450),
					"stop neo",
				]);
				expect(r.stderr).not.toContain("900 bytes");
			},
		);
		test("a password that is not in normal form C (a letter and a combining mark) is refused", () => {
			ready();
			const r = h.run("prepare-usb.sh", usb, [SERIAL, nfd, nfd]);
			expect(r.status).not.toBe(0);
			expect(r.stderr).toContain("normal form C");
			expect(nothingDestructive()).toEqual([]);
		});
		test("the same letters as single characters are taken", () => {
			ready();
			const r = h.run("prepare-usb.sh", usb, [SERIAL, nfc, nfc, "stop neo"]);
			expect(r.stderr).not.toContain("normal form C");
			expect(r.stderr).not.toContain("900 bytes");
		});
		test("bytes that are not UTF-8 are refused (the exit 10 of the check)", () => {
			ready();
			// the harness pipes text as UTF-8: a stand-in for the check says what it would say about invalid bytes
			installPerl(h, "exit 10");
			const r = h.run("prepare-usb.sh", usb, [SERIAL, nfc, nfc]);
			expect(r.status).not.toBe(0);
			expect(r.stderr).toContain("not valid UTF-8");
		});
		test("without perl a non-ASCII password cannot be proved to be normal form C: refused, an ASCII one is not asked about it", () => {
			ready();
			installPerl(h, "exit 127");
			let r = h.run("prepare-usb.sh", usb, [SERIAL, nfc, nfc]);
			expect(r.status).not.toBe(0);
			expect(r.stderr).toContain("ASCII");
			expect(nothingDestructive()).toEqual([]);
			r = h.run("prepare-usb.sh", usb, [SERIAL, PW, PW, "stop neo"]);
			expect(r.stderr).not.toContain("normal form C");
			expect(r.stderr).not.toContain("ASCII");
		});
	});

	test("a short password and two different ones", () => {
		ready();
		let r = h.run("prepare-usb.sh", usb, [SERIAL, "short", "short"]);
		expect(r.stderr).toContain("shorter than 12");
		expect(nothingDestructive()).toEqual([]);
		r = h.run("prepare-usb.sh", usb, [SERIAL, PW, `${PW}x`]);
		expect(r.stderr).toContain("differ");
		expect(nothingDestructive()).toEqual([]);
	});

	test("a non-empty USB disk is described as such before the serial is asked", () => {
		ready();
		h.set("lsblk/sdb.FSTYPE", "ntfs");
		const r = h.run("prepare-usb.sh", usb, ["USB-SERIAL-2"]);
		expect(r.stdout).toContain("NOT EMPTY");
		expect(nothingDestructive()).toEqual([]);
	});
});

describe("prepare-usb.sh and copy.sh, the happy path", () => {
	test("formats, copies in two passes, stops and restarts the services, verifies and closes", () => {
		ready();
		h.set("vms", "secretvm\n");
		const r = h.run("prepare-usb.sh", usb, happy);
		expect(r.status, r.stderr).toBe(0);
		const calls = h.calls();
		const idx = (prefix: string) =>
			calls.findIndex((c) => c.startsWith(prefix));
		// the order: wipe and format before the mount, the mount before the copy, the stop between the two passes, the close last
		expect(idx("wipefs --all")).toBeGreaterThanOrEqual(0);
		expect(idx("wipefs")).toBeLessThan(idx("cryptsetup luksFormat"));
		expect(idx("cryptsetup luksFormat")).toBeLessThan(idx("cryptsetup open"));
		expect(idx("cryptsetup open")).toBeLessThan(idx("mkfs.ext4"));
		expect(idx("mkfs.ext4")).toBeLessThan(idx("mount "));
		const first = idx("rsync");
		const shut = idx("virsh shutdown");
		const stop = idx("systemctl stop");
		const lastRsync = calls
			.map((c, i) => (c.startsWith("rsync") ? i : -1))
			.reduce((a, b) => Math.max(a, b));
		expect(first).toBeLessThan(shut);
		expect(shut).toBeLessThan(stop);
		expect(stop).toBeLessThan(lastRsync);
		expect(idx("cryptsetup close")).toBeGreaterThan(lastRsync);
		// units stop last-first (units.list: docker, neo, neo-helper) and start again first-first
		const stops = calls
			.filter((c) => c.startsWith("systemctl stop"))
			.map((c) => c.split(" ").pop());
		expect(stops).toEqual(["neo.service", "docker.service"]);
		const starts = calls
			.filter((c) => c.startsWith("systemctl start"))
			.map((c) => c.split(" ").pop());
		expect(starts).toEqual(["docker.service", "neo.service"]);
		expect(calls.filter((c) => c.startsWith("virsh start"))).toEqual([
			"virsh start secretvm",
		]);
		expect(h.forbidden()).toEqual([]);
	});

	test("the rsync flags are the planned ones; --delete only in the second pass; one-file-system for folders", () => {
		ready();
		h.run("prepare-usb.sh", usb, happy);
		const r = h.rsyncCalls();
		expect(r.length).toBe(8); // four targets, two passes
		const folders = r.filter((c) => c.includes("/var/lib/neo/ "));
		expect(folders).toHaveLength(2);
		expect(folders[0]).toContain("-aHAX --numeric-ids --sparse -x");
		expect(folders[0]).not.toContain("--delete");
		expect(folders[1]).toContain("--delete");
		// a single file target: no -x, no --delete in pass 1
		const file = r.filter(
			(c) =>
				c.trimEnd().endsWith("binds/etc/neo/neo.env") ||
				c.includes("/etc/neo/neo.env "),
		);
		expect(file.length).toBe(2);
		expect(file[0]).not.toContain(" -x");
		// every destination is inside the staging volume
		for (const c of r) expect(c).toContain(`${staging()}/binds`);
	});

	test("the password reaches luksFormat on stdin, byte for byte, and appears in no argument", () => {
		ready();
		h.run("prepare-usb.sh", usb, happy);
		expect(h.stdinCalls()).toContain(`luksFormat-stdin ${PW}`);
		expect(h.stdinCalls()).toContain(`open-stdin ${PW}`);
		const format =
			h.calls().find((c) => c.startsWith("cryptsetup luksFormat")) ?? "";
		expect(format).toContain(
			"--type luks2 --pbkdf argon2id --pbkdf-memory 524288 --iter-time 2000",
		);
		expect(format).toContain("--key-file=-");
		expect(format.endsWith("/dev/sdb")).toBe(true);
		expect(h.calls().join("\n")).not.toContain(PW);
		const open = h.calls().find((c) => c.startsWith("cryptsetup open")) ?? "";
		expect(open).toContain("--allow-discards");
	});

	test("leaves the manifest, conversion.env, the bind list and the release's install folder on the volume", () => {
		ready();
		h.run("prepare-usb.sh", usb, happy);
		const s = staging();
		expect(readFileSync(join(s, "binds/var/lib/neo/neo.db"), "utf8")).toBe(
			"database\n",
		);
		expect(readFileSync(join(s, "binds/etc/neo/neo.env"), "utf8")).toContain(
			"NEO_LOGIN_USER=user",
		);
		const manifest = readFileSync(join(s, "manifest.tsv"), "utf8");
		expect(manifest).toMatch(/^#neo-manifest v2/);
		expect(manifest).toMatch(/F\t9\t[0-9a-f]{64}\t\/var\/lib\/neo\/neo\.db/);
		// the volatile log is not hashed
		expect(manifest).not.toContain("syslog");
		const env = readFileSync(join(s, "conversion.env"), "utf8");
		for (const key of [
			"NEO_CONVERSION=1",
			"ROOT_FS_UUID=1111-root-uuid",
			"ROOT_PARTUUID=aaaaaaaa-0000-0000-0000-000000000002",
			"TARGET_ROOT_GIB=64",
			"LOGIN_USER=user",
			"REPO_READY=1",
			"BIND_COUNT=5",
			"TOOLS_SHA256=",
		]) {
			expect(env).toContain(key);
		}
		expect(existsSync(join(s, "neo-install/lib.sh"))).toBe(true);
		expect(existsSync(join(s, "neo-install/state-lock/units.list"))).toBe(true);
		expect(readFileSync(join(s, "binds.list"), "utf8")).toContain(
			"dir /var/lib/neo",
		);
		expect(existsSync(join(s, ".neo-staging"))).toBe(true);
	});
});

describe("copy.sh keeps the host whole", () => {
	/** A prepared staging volume, as prepare-usb.sh leaves it open. */
	function prepared() {
		ready();
		const s = staging();
		h.run("prepare-usb.sh", usb, happy);
		// the volume is "open" again, as after a failed copy
		appendFileSync(join(h.state, "mounts"), `${s}\n`);
		h.set("active", "neo.service\ndocker.service\n");
		return s;
	}
	const copy = (extra: string[] = [], stdin = ["stop neo"]) =>
		h.run("copy.sh", ["--staging", staging(), ...extra], stdin);

	test("refuses a folder that is not the staging volume", () => {
		ready();
		const r = h.run(
			"copy.sh",
			["--staging", join(h.root, "var/lib/neo")],
			["stop neo"],
		);
		expect(r.stderr).toContain("not the staging volume");
		expect(h.rsyncCalls()).toEqual([]);
	});

	test("refuses to stop anything while a job runs, and says which", () => {
		prepared();
		h.set("jobs", "neo-job-abc123.service loaded active running\n");
		const before = h.calls().length;
		const r = copy();
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("neo-job-abc123.service");
		expect(
			h
				.calls()
				.slice(before)
				.filter((c) => c.startsWith("systemctl stop")),
		).toEqual([]);
	});

	test("a wrong confirmation stops nothing", () => {
		prepared();
		const before = h.calls().length;
		const r = copy([], ["go"]);
		expect(r.status).not.toBe(0);
		expect(
			h
				.calls()
				.slice(before)
				.filter(
					(c) =>
						c.startsWith("systemctl stop") || c.startsWith("virsh shutdown"),
				),
		).toEqual([]);
	});

	test("a VM that does not shut down stops the run with everything else still running", () => {
		prepared();
		h.set("vms", "stubborn\n");
		h.set("vm-stubborn", "1");
		const before = h.calls().length;
		const r = copy();
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("did not shut down");
		expect(
			h
				.calls()
				.slice(before)
				.filter((c) => c.startsWith("systemctl stop")),
		).toEqual([]);
	});

	test("a failed final pass starts the services again", () => {
		prepared();
		const before = h.calls().length;
		// the final pass fails on the home folder
		h.set("rsync-fail-second-on", `${h.root}/home/`);
		h.set("rsync-fail-at", "4"); // prepared() copied twice already; this run's pass 2 is the fourth
		const r = copy();
		expect(r.status).not.toBe(0);
		const after = h.calls().slice(before);
		expect(
			after.filter((c) => c.startsWith("systemctl stop")).length,
		).toBeGreaterThan(0);
		expect(
			after.filter((c) => c.startsWith("systemctl start")).length,
		).toBeGreaterThan(0);
	});

	test("--ready-for-visit leaves the host stopped", () => {
		prepared();
		const before = h.calls().length;
		const r = copy(["--ready-for-visit"]);
		expect(r.status).toBe(0);
		const after = h.calls().slice(before);
		expect(after.filter((c) => c.startsWith("systemctl stop")).length).toBe(2);
		expect(after.filter((c) => c.startsWith("systemctl start"))).toEqual([]);
		expect(r.stdout).toContain("left stopped");
	});

	test("a USB copy that differs from the source is refused, the services run again, no conversion.env", () => {
		prepared();
		rmSync(join(staging(), "conversion.env"));
		h.set("rsync-corrupt", "1");
		const before = h.calls().length;
		const r = copy();
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("differs from the source");
		expect(r.stderr).toContain("neo.db");
		expect(existsSync(join(staging(), "conversion.env"))).toBe(false);
		expect(
			h
				.calls()
				.slice(before)
				.filter((c) => c.startsWith("systemctl start")).length,
		).toBeGreaterThan(0);
	});
});
