import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { recoveryPassphrase } from "../../apps/server/src/statelock/recovery.js";
import {
	ALL,
	args,
	DELETING,
	gapLayout,
	h,
	NEW_SIZE,
	NEW_START,
	NUC,
	neoDb,
	newstate,
	nuc,
	PARTED_AFTER_RESIZE,
	PARTED_BEFORE,
	PW,
	ROOT_END_AFTER,
	ROOT_END_BEFORE,
	ROOT_START,
	rootStillWhole,
	staging,
	VM_UUID,
	visit,
	WINDOW,
} from "./conversion-visit.js";
import { TEST_BASH } from "./test-bash.js";

// install/tools/state-lock/convert.sh (phase 2, the guided run on the live stick), wire-root.sh and rollback.sh against stand-ins for every disk
// command (tests/unit-scripts/bin/conversion/stub). What they prove: the order of the steps (the state leaves the root BEFORE the shrink: review 9, C1),
// that every refusal happens before anything is deleted, that the typed phrases are asked, that the new partition is chosen by its start and
// never by its number (C2), that the password never reaches an argument, what the converted root looks like, and that a failure inside the window
// says where the state is (MUST-PROVE items 90, 92, 94, 95, 98, 99, 106 to 116).

const INSTALL = fileURLToPath(new URL("../../install", import.meta.url));
afterEach(() => h?.cleanup());

describe("convert.sh refuses before anything is changed", () => {
	test("on Darwin, as non-root, and with test overrides in a real run", () => {
		visit();
		h.set("uname", "Darwin");
		expect(h.run("convert.sh", args, ALL).stderr).toContain("only on Linux");
		h.set("uname", "Linux");
		h.set("uid", "1000");
		expect(h.run("convert.sh", args, ALL).stderr).toContain("run as root");
		h.set("uid", "0");
		expect(
			h.run("convert.sh", args, ALL, { NEO_CONV_TESTING: "" }).stderr,
		).toContain("NEO_CONV_");
		expect(h.callsOf("parted")).toEqual([]);
	});

	test.each([
		[
			"a macOS disk node as the root",
			["--root", "/dev/disk1s2", "--usb", "/dev/sdb"],
			"macOS",
		],
		[
			"a whole disk as the root",
			["--root", "/dev/sda", "--usb", "/dev/sdb"],
			"must be a partition",
		],
		[
			"a partition as the USB disk",
			["--root", "/dev/sda2", "--usb", "/dev/sda3"],
			"whole USB disk",
		],
		[
			"the USB disk and the root on the same disk",
			["--root", "/dev/sda2", "--usb", "/dev/sda"],
			"same disk",
		],
	])("%s", (_name, a, text) => {
		visit();
		h.set("lsblk/sda.TRAN", "usb");
		const r = h.run("convert.sh", a, ALL);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain(text);
		expect(
			h
				.callsOf("parted")
				.filter((c) => c.includes("resizepart") || c.includes("mkpart")),
		).toEqual([]);
		expect(rootStillWhole()).toBe(true);
	});

	test("a wrong USB password", () => {
		visit();
		h.set("usb-password", "something else");
		const r = h.run("convert.sh", args, ALL);
		expect(r.stderr).toContain("did not open");
		expect(h.callsOf("resize2fs")).toEqual([]);
		expect(rootStillWhole()).toBe(true);
	});

	test("a root with another UUID than phase 1 recorded", () => {
		visit();
		h.set("lsblk/sda2.UUID", "9999-other");
		const r = h.run("convert.sh", args, ALL);
		expect(r.stderr).toContain("not the NUC's root");
		expect(h.callsOf("resize2fs")).toEqual([]);
	});

	test("a phase 1 that did not record a ready backup repository", () => {
		visit();
		writeFileSync(
			staging("conversion.env"),
			readFileSync(staging("conversion.env"), "utf8").replace(
				"REPO_READY=1",
				"REPO_READY=0",
			),
		);
		const r = h.run("convert.sh", args, ALL);
		expect(r.stderr).toContain("REPO_READY");
		expect(h.callsOf("resize2fs")).toEqual([]);
	});

	test.each([
		[
			"a root that is already converted",
			() => h.put(`${NUC}/etc/neo/state-lock.conf`, "{}"),
			"already has",
		],
		[
			"a root without a kernel",
			() => rmSync(nuc("boot/vmlinuz-6.12.0")),
			"no kernel",
		],
		[
			"a root that e2fsck does not like",
			() => h.set("e2fsck-rc", "4"),
			"e2fsck -fn reports errors",
		],
		[
			"a bind target on its own partition (fstab)",
			() =>
				writeFileSync(
					nuc("etc/fstab"),
					"UUID=1 / ext4 d 0 1\nUUID=2 /var ext4 d 0 2\n",
				),
			"own partition",
		],
		["a GPT-less disk", () => h.set("lsblk/sda.PTTYPE", "dos"), "only GPT"],
		[
			"a root that is not the last partition",
			() =>
				h.set(
					"parted-print",
					`${PARTED_BEFORE}\n3:500106813440B:500107000000B:187000B::x:;`,
				),
			"not the last partition",
		],
		[
			"a disk with too little room behind the root",
			() => h.set("lsblk/sda.SIZE", String(70 * 1024 ** 3)),
			"left for the encrypted volume",
		],
		[
			// 10 GiB behind the shrunk root: enough for a 4 GiB swapfile and 4 GiB of room, not for the 8 GiB swapfile (CONV_SWAP_GIB) and 4 GiB of room
			"a disk with 10 GiB behind the shrunk root, too little for the 8 GiB swapfile",
			() =>
				h.set(
					"lsblk/sda.SIZE",
					String(
						ROOT_START + 64 * 1024 ** 3 + 17 * 1024 * 1024 + 10 * 1024 ** 3,
					),
				),
			"left for the encrypted volume",
		],
		[
			"a root that does not fit 64 GiB",
			() => h.set("df-used", String(60 * 1024 * 1024)),
			"does not fit",
		],
		[
			"a failing lockout check (no ssh key, no certificate)",
			() => rmSync(nuc("etc/ssh/authorized_keys/user")),
			"hard to reach",
		],
		[
			"a swap partition",
			() =>
				writeFileSync(
					nuc("etc/fstab"),
					"UUID=1111-root-uuid / ext4 d 0 1\nUUID=9 none swap sw 0 0\n",
				),
			"not a file",
		],
		[
			"a stack without a recent backup",
			() => neoDb(nuc("var/lib/neo/neo.db"), { stackBackupAt: null }),
			"stack web",
		],
		[
			"a stack whose last backup is 25 hours old",
			() =>
				neoDb(nuc("var/lib/neo/neo.db"), {
					stackBackupAt: Date.now() - 25 * 3_600_000,
				}),
			"stack web",
		],
		[
			"a VM without a recent backup",
			() => neoDb(nuc("var/lib/neo/neo.db"), { vmBackupAt: null }),
			"VM secretvm",
		],
		[
			"a largest file that does not fit the free room of the USB volume",
			() => h.set("df-avail", "0"),
			"final sync could not replace",
		],
	])("%s", (_name, change, text) => {
		visit();
		change();
		const r = h.run("convert.sh", args, ALL);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain(text);
		expect(h.callsOf("resize2fs")).toEqual([]);
		expect(
			h
				.callsOf("parted")
				.filter((c) => c.includes("resizepart") || c.includes("mkpart")),
		).toEqual([]);
		expect(rootStillWhole()).toBe(true);
	});

	// one rule for every new password: 12 to 512 characters, and the one of the USB volume; asked before anything is deleted
	test.each([
		["11 characters", "x".repeat(11), "shorter than 12"],
		["513 characters", "x".repeat(513), "longer than 512"],
		[
			"902 bytes as the lock page sends it (quotes count twice)",
			`${"x".repeat(12)}${'"'.repeat(445)}`,
			"900 bytes",
		],
		[
			"12 letters and a combining mark each (not normal form C)",
			"e\u{301}".repeat(12),
			"normal form C",
		],
		[
			"another password than the one of the USB volume",
			`${PW}-other`,
			"same as the one of the USB volume",
		],
	])("a new password of %s", (_name, pw, text) => {
		visit();
		const r = h.run("convert.sh", args, [PW, pw, pw, "convert sda2"]);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain(text);
		expect(h.callsOf("resize2fs")).toEqual([]);
		expect(h.calls().filter((c) => DELETING.test(c))).toEqual([]);
		expect(rootStillWhole()).toBe(true);
	});

	test("a stick built from other scripts than the release phase 1 ran from", () => {
		visit();
		writeFileSync(join(h.tools, "BUILT"), "BUILT=x\nTOOLS_SHA256=deadbeef\n");
		const r = h.run("convert.sh", args, ALL);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("built from other scripts");
		expect(h.callsOf("resize2fs")).toEqual([]);
		expect(rootStillWhole()).toBe(true);
	});

	// Review final 2, N3: the normal form C check of a non-ASCII password needs perl with Unicode::Normalize on the stick. A stick without it is found
	// out at the tool check, before the password prompt; only a password that needs it is refused, an ASCII one goes on.
	describe("perl with Unicode::Normalize on the stick", () => {
		const brokenPerl = () => {
			const p = join(h.bin, "perl");
			writeFileSync(p, "#!/bin/sh\nexit 2\n");
			chmodSync(p, 0o755);
		};
		test("missing: a warning at the tool check, and an ASCII password goes through the whole conversion", () => {
			visit();
			brokenPerl();
			const r = h.run("convert.sh", args, ALL);
			expect(r.status, r.stderr).toBe(0);
			expect(r.stderr).toContain("perl with Unicode::Normalize");
			expect(r.stderr).toContain("ASCII");
			expect(r.stderr.indexOf("perl with Unicode::Normalize")).toBeLessThan(
				r.stderr.indexOf("New password"),
			);
		});
		test("missing: a password with non-ASCII characters is refused, before anything is deleted", () => {
			visit();
			brokenPerl();
			const nfc = "\u{e9}".repeat(12);
			const r = h.run("convert.sh", args, [PW, nfc, nfc, "convert sda2"]);
			expect(r.status).not.toBe(0);
			expect(r.stderr).toContain("ASCII");
			expect(rootStillWhole()).toBe(true);
		});
		test("working: no warning", () => {
			visit();
			const r = h.run("convert.sh", args, ALL);
			expect(r.status, r.stderr).toBe(0);
			expect(r.stderr).not.toContain("perl with Unicode::Normalize");
		});
	});

	test("a stick built from the same scripts goes on", () => {
		visit();
		const hash = createHash("sha256");
		for (const f of [
			"common.sh",
			"convert.sh",
			"rollback.sh",
			"wire-root.sh",
			"manifest.sh",
		])
			hash.update(readFileSync(join(h.tools, f)));
		const sha = hash.digest("hex");
		// phase 1 recorded the hash of the scripts it ran from
		expect(readFileSync(staging("conversion.env"), "utf8")).toContain(
			`TOOLS_SHA256=${sha}`,
		);
		writeFileSync(
			join(h.tools, "BUILT"),
			`BUILT=x
TOOLS_SHA256=${sha}
`,
		);
		const r = h.run("convert.sh", args, ALL);
		expect(r.status, r.stderr).toBe(0);
	});

	test("a wrong phrase after the checks: the disk is not touched", () => {
		visit();
		const r = h.run("convert.sh", args, [PW, PW, PW, "yes"]);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("confirmation did not match");
		expect(h.callsOf("resize2fs")).toEqual([]);
		expect(h.callsOf("parted").filter((c) => c.includes("resizepart"))).toEqual(
			[],
		);
	});
});

describe("convert.sh, the whole run", () => {
	test("goes through the steps in order: the state leaves the root before the shrink, the volume is verified before the wiring", () => {
		visit();
		const r = h.run("convert.sh", args, ALL);
		expect(r.status, r.stderr).toBe(0);
		const calls = h.calls();
		const at = (re: RegExp, from = 0) =>
			calls.findIndex((c, i) => i >= from && re.test(c));
		const start = at(/^cryptsetup open .*\/dev\/sdb/);
		const sync2 = at(/^rsync .*--delete/);
		const close1 = at(/^cryptsetup close neo-staging/, sync2);
		const reopen = at(/^cryptsetup open .*\/dev\/sdb/, close1);
		const shred = at(/^shred /);
		const trim = at(/^fstrim /);
		const fsck1 = at(/^e2fsck -f -p \/dev\/sda2/, start);
		const resize = at(/^resize2fs \/dev\/sda2 64G/);
		const shrink = at(
			/^parted ---pretend-input-tty \/dev\/sda unit B resizepart 2 /,
		);
		const mkpart = at(/^parted -s \/dev\/sda unit B mkpart neo-state /);
		const discard = at(/^blkdiscard -z -- \/dev\/sda3/);
		const format = at(/^cryptsetup luksFormat .*\/dev\/sda3/);
		const addkey = at(/^cryptsetup luksAddKey .*\/dev\/sda3/);
		const mkfs = at(/^mkfs.ext4 .*neo-state/);
		const copyBack = at(/^rsync /, mkfs);
		const closeNew = at(/^cryptsetup close neo-state/, copyBack);
		const reopenNew = at(/^cryptsetup open .*\/dev\/sda3/, closeNew);
		const setDefault = at(/^systemctl set-default neo-locked.target/);
		for (const [a, b] of [
			[start, sync2],
			[sync2, close1],
			[close1, reopen],
			[reopen, shred],
			[shred, trim],
			[trim, fsck1],
			[fsck1, resize],
			[resize, shrink],
			[shrink, mkpart],
			[mkpart, discard],
			[discard, format],
			[format, addkey],
			[addkey, mkfs],
			[mkfs, copyBack],
			[copyBack, closeNew],
			[closeNew, reopenNew],
			[reopenNew, setDefault],
		]) {
			expect(a).toBeGreaterThanOrEqual(0);
			expect(b).toBeGreaterThan(a as number);
		}
		// the shrink: the partition ends 64 GiB + 16 MiB after its start (538968064 B), the file system is 64G
		expect(calls[shrink]).toContain(`resizepart 2 ${ROOT_END_AFTER}B`);
		// the recovery key goes to keyslot 1 explicitly
		expect(calls[addkey]).toContain("--key-slot 1");
		// nothing destructive reached the USB disk (it was only opened) and nothing forbidden ran
		expect(
			calls
				.slice(start)
				.filter(
					(c) =>
						/\/dev\/sdb/.test(c) &&
						!c.startsWith("cryptsetup open") &&
						!c.startsWith("cryptsetup close") &&
						!c.startsWith("lsblk"),
				),
		).toEqual([]);
		expect(h.forbidden()).toEqual([]);
		expect(r.stderr).toContain("The NUC is converted");
		expect(r.stderr).toContain("power on after AC loss");
		expect(r.stdout).toContain("the USB volume is the second copy again");
	});

	test("the window is named, asked for in words, and the new password is asked before anything is deleted", () => {
		visit();
		const r = h.run("convert.sh", args, ALL);
		expect(r.status, r.stderr).toBe(0);
		expect(r.stderr).toContain("ONLY on the USB volume");
		expect(r.stderr).toContain(WINDOW);
		// the new password was read before the first typed phrase, and nothing was deleted before the window phrase
		const asked = r.stderr.indexOf("New password");
		const phrase = r.stderr.indexOf("Type exactly  convert sda2");
		const window = r.stderr.indexOf(`Type exactly  ${WINDOW}`);
		expect(asked).toBeGreaterThan(-1);
		expect(phrase).toBeGreaterThan(asked);
		expect(window).toBeGreaterThan(phrase);
	});

	test("the new volume: binds copied and verified, binds.created, recovery key, swapfile, NAS units", () => {
		visit();
		const r = h.run("convert.sh", args, ALL);
		expect(r.status, r.stderr).toBe(0);
		// the final sync made the USB copy the root's current state; the volume has the same
		expect(readFileSync(staging("binds/var/lib/neo/neo.db"), "utf8")).toContain(
			"database v2",
		);
		expect(
			readFileSync(newstate("binds/var/lib/neo/neo.db"), "utf8"),
		).toContain("database v2");
		expect(
			readFileSync(newstate("binds.created"), "utf8").trim().split("\n"),
		).toEqual([
			"/var/lib/neo",
			"/etc/libvirt",
			"/home",
			"/etc/neo/neo.env",
			"/var/log",
		]);
		// the recovery key: the passphrase of keyslot 1 as neo shows it, the file root-only
		const addkey = h.stdinCalls().filter((c) => c.startsWith("addkey-new "));
		expect(addkey).toHaveLength(1);
		const passphrase = addkey[0]?.slice("addkey-new ".length) as string;
		expect(passphrase).toMatch(/^[A-Z2-7]{56}$/);
		const dashed = passphrase.match(/.{7}/g)?.join("-");
		expect(readFileSync(newstate("recovery/recovery-key"), "utf8")).toBe(
			`${dashed}\n`,
		);
		expect(statSync(newstate("recovery")).mode & 0o777).toBe(0o700);
		expect(statSync(newstate("recovery/recovery-key")).mode & 0o777).toBe(
			0o600,
		);
		expect(r.stderr).toContain(dashed as string);
		// the swapfile (8 GiB by fallocate), the NAS units in the volume and on the USB volume, with their names nowhere on the root afterwards
		expect(h.callsOf("fallocate").some((c) => c.includes("-l 8G"))).toBe(true);
		expect(existsSync(newstate("swapfile"))).toBe(true);
		expect(
			readFileSync(newstate("systemd/mnt-neo-secretshare.mount"), "utf8"),
		).toContain("secretshare");
		expect(existsSync(staging("nas-units/mnt-neo-secretshare.automount"))).toBe(
			true,
		);
		expect(readFileSync(staging("swap.info"), "utf8")).toBe("/swapfile 8\n");
		// the header backup on the USB volume
		expect(
			readdirSync(staging()).some((f) => f.startsWith("luks-header-")),
		).toBe(true);
		// neither passwords nor the recovery key in any argument
		const argv = h.calls().join("\n");
		expect(argv).not.toContain(PW);
		expect(argv).not.toContain(passphrase);
		expect(h.stdinCalls()).toContain(`luksFormat-stdin ${PW}`);
	});

	test("a bind target the root did not have gets an empty source, so the first unlock does not fail on 'missing source' (review 9, I2)", () => {
		visit();
		rmSync(nuc("home"), { recursive: true });
		rmSync(nuc("etc/libvirt"), { recursive: true });
		const r = h.run("convert.sh", args, ALL);
		expect(r.status, r.stderr).toBe(0);
		expect(statSync(newstate("binds/home")).isDirectory()).toBe(true);
		expect(statSync(newstate("binds/etc/libvirt")).isDirectory()).toBe(true);
		expect(readdirSync(newstate("binds/home"))).toEqual([]);
		// every recorded target has a source in the volume
		for (const t of readFileSync(newstate("binds.created"), "utf8")
			.trim()
			.split("\n"))
			expect(existsSync(newstate(`binds${t}`))).toBe(true);
	});

	test("the chroot of the lockout check and the wiring has a /run with /run/sshd: offline sshd -T needs the privilege separation directory (E3b bug 2)", () => {
		visit();
		const r = h.run("convert.sh", args, ALL);
		expect(r.status, r.stderr).toBe(0);
		const calls = h.calls();
		const tmpfs = calls.findIndex((c) => /^mount -t tmpfs .*\/run$/.test(c));
		const firstSshd = calls.findIndex((c) => / sshd -T /.test(c));
		expect(tmpfs).toBeGreaterThanOrEqual(0);
		expect(firstSshd).toBeGreaterThan(tmpfs);
		expect(calls.some((c) => /^umount .*\/run$/.test(c))).toBe(true);
	});

	test("the root afterwards: configuration, wiring, default target; the plaintext is emptied, the folders stay", () => {
		visit();
		const r = h.run("convert.sh", args, ALL);
		expect(r.status, r.stderr).toBe(0);
		const conf = JSON.parse(
			readFileSync(nuc("etc/neo/state-lock.conf"), "utf8"),
		);
		expect(conf).toEqual({
			version: 1,
			partUuid: "bbbbbbbb-0000-0000-0000-000000000003",
			mapper: "neo-state",
			mountPoint: "/srv/neo-state",
		});
		expect(statSync(nuc("etc/neo/state-lock.conf")).mode & 0o777).toBe(0o640);
		expect(readFileSync(`${h.fx}/default-target`, "utf8").trim()).toBe(
			"neo-locked.target",
		);
		for (const f of [
			"neo-locked.target",
			"neo-unlocked.target",
			"neo-state-binds.service",
			"neo-unlock-open.socket",
			"neo-unlock-web.service",
		]) {
			expect(existsSync(nuc(`etc/systemd/system/${f}`))).toBe(true);
		}
		expect(existsSync(nuc("usr/local/lib/neo/state-lock/binds.sh"))).toBe(true);
		expect(existsSync(nuc("etc/apt/apt.conf.d/53neo-state-lock"))).toBe(true);
		expect(existsSync(nuc("usr/local/sbin/neo-unlock"))).toBe(true);
		// the fstab swap line is out
		expect(readFileSync(nuc("etc/fstab"), "utf8")).toContain(
			"#neo-state: /swapfile none swap",
		);
		// the plaintext: every bind folder is there and empty, the env file is empty, the swapfile and the share units are gone
		for (const d of ["var/lib/neo", "home", "var/log", "etc/libvirt"]) {
			expect(existsSync(nuc(d))).toBe(true);
			expect(readdirSync(nuc(d))).toEqual([]);
		}
		expect(statSync(nuc("etc/neo/neo.env")).size).toBe(0);
		expect(existsSync(nuc("swapfile"))).toBe(false);
		expect(
			existsSync(nuc("etc/systemd/system/mnt-neo-secretshare.mount")),
		).toBe(false);
		// the USB volume is the rollback: it still holds all of it
		expect(readFileSync(staging("binds/home/user/note.txt"), "utf8")).toBe(
			"note\n",
		);
		expect(readFileSync(staging("enabled-units.list"), "utf8")).toBe("");
	});

	test("an on-demand unit that is enabled (Debian enables virtlogd.service) is recorded for the rollback, one that is not enabled is not (E3b bug 6)", () => {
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
		expect(readFileSync(staging("enabled-units.list"), "utf8")).toBe(
			"neo-helper.service\n",
		);
	});

	test("the wiring reads the volume's neo.env: the root's own is empty by then", () => {
		visit();
		writeFileSync(
			nuc("etc/neo/neo.env"),
			"NEO_LOGIN_USER=user\nNEO_BIND=127.0.0.1\nNEO_PORT=4321\n",
		);
		const r = h.run("convert.sh", args, ALL);
		expect(r.status, r.stderr).toBe(0);
		expect(statSync(nuc("etc/neo/neo.env")).size).toBe(0);
		expect(
			readFileSync(
				nuc("etc/systemd/system/neo-unlock-web.service.d/50-neo-health.conf"),
				"utf8",
			),
		).toContain("http://127.0.0.1:4321/healthz");
	});

	// review 13, m-H: the kernel's range is checked before anything is written to the device
	test("a partition the kernel does not see as parted wrote it is never wiped", () => {
		visit();
		rmSync(join(h.root, "sys/class/block/sda3/size"));
		h.set("lsblk/sda3.FSTYPE", "crypto_LUKS");
		h.set("wipefs-keeps-signature", "1");
		const r = h.run("convert.sh", args, ALL);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("the kernel sees");
		expect(h.callsOf("wipefs").filter((c) => c.includes("/dev/sda3"))).toEqual(
			[],
		);
		expect(h.callsOf("luksFormat")).toEqual([]);
	});

	// inside the window: the root is empty, the USB volume holds the state, and the message says so
	test.each([
		[
			"a failing luksFormat",
			() => h.set("cryptsetup-format-rc", "1"),
			"luksFormat failed",
		],
		["a failing mkfs", () => h.set("mkfs-rc", "1"), undefined],
		[
			"a copy to the new volume that does not match the manifest",
			() => h.set("rsync-corrupt-new", "1"),
			"does not match",
		],
		[
			"a resize2fs that fails",
			() => h.set("resize2fs-rc", "1"),
			"resize2fs failed",
		],
		[
			"a partition that the kernel does not see as parted wrote it",
			() => rmSync(join(h.root, "sys/class/block/sda3/size")),
			"the kernel sees",
		],
		[
			"a new partition without the label neo-state",
			() => h.set("lsblk/sda3.PARTLABEL", "something"),
			"does not carry the label neo-state",
		],
		[
			"a new partition whose old signature wipefs cannot clear",
			() => {
				h.set("lsblk/sda3.FSTYPE", "crypto_LUKS");
				h.set("wipefs-keeps-signature", "1");
			},
			"is not clean after wipefs --all",
		],
	])(
		"%s stops inside the window and says the USB holds the state",
		(_name, change, text) => {
			visit();
			change();
			const r = h.run("convert.sh", args, ALL);
			expect(r.status).not.toBe(0);
			if (text) expect(r.stderr).toContain(text);
			expect(r.stderr).toContain("INSIDE THE WINDOW");
			expect(r.stderr).toContain("rollback.sh");
			// the state is gone from the root, and whole on the USB volume
			expect(h.calls().some((c) => DELETING.test(c))).toBe(true);
			expect(existsSync(nuc("var/lib/neo/neo.db"))).toBe(false);
			expect(
				readFileSync(staging("binds/var/lib/neo/neo.db"), "utf8"),
			).toContain("database v2");
			expect(readFileSync(staging("binds/home/user/note.txt"), "utf8")).toBe(
				"note\n",
			);
			// nothing was formatted when the partition was not the one made: the checks come before blkdiscard and luksFormat
			if (
				text === "does not carry the label neo-state" ||
				text === "is not clean after wipefs --all"
			) {
				expect(h.callsOf("blkdiscard")).toEqual([]);
				expect(
					h
						.calls()
						.filter(
							(c) =>
								c.startsWith("cryptsetup luksFormat") && c.includes("/dev/sda"),
						),
				).toEqual([]);
			}
			expect(h.forbidden()).toEqual([]);
		},
	);

	test("a lockout check that fails after the wiring: the volume is verified (not the window), the default target stays", () => {
		visit();
		h.set("sshd-bad-when-configured", "1");
		const r = h.run("convert.sh", args, ALL);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("could not be reached after a locked boot");
		expect(r.stderr).toContain("wiring of the root stopped");
		expect(r.stderr).not.toContain("INSIDE THE WINDOW");
		expect(existsSync(join(h.fx, "default-target"))).toBe(false);
		// the state is in the volume
		expect(
			readFileSync(newstate("binds/var/lib/neo/neo.db"), "utf8"),
		).toContain("database v2");
	});

	test("the window phrase is asked, and a wrong answer deletes nothing", () => {
		visit();
		const r = h.run("convert.sh", args, [
			PW,
			PW,
			PW,
			"convert sda2",
			"",
			"",
			"ok",
		]);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("confirmation did not match");
		expect(h.calls().filter((c) => DELETING.test(c))).toEqual([]);
		expect(h.callsOf("resize2fs")).toEqual([]);
		expect(rootStillWhole()).toBe(true);
	});

	test("a file that rsync's quick check skipped is copied again with a checksum, and the run goes on (review 9, m3)", () => {
		visit();
		h.set("rsync-corrupt-first", "1");
		const r = h.run("convert.sh", args, ALL);
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout).toContain(
			"copying the named files again with a full checksum",
		);
		expect(
			h
				.rsyncCalls()
				.some((c) => c.includes("--checksum") && c.includes("--files-from=")),
		).toBe(true);
		expect(readFileSync(staging("binds/var/lib/neo/neo.db"), "utf8")).toContain(
			"database v2",
		);
	});

	test("a USB copy that does not verify from the device stops before anything is deleted", () => {
		visit();
		h.set("rsync-corrupt", "1");
		const r = h.run("convert.sh", args, ALL);
		expect(r.status).not.toBe(0);
		// rsync-corrupt damages every copy: the first one is the final sync to the USB volume
		expect(r.stderr).toContain("does not match the root after the sync");
		expect(h.calls().filter((c) => DELETING.test(c))).toEqual([]);
		expect(rootStillWhole()).toBe(true);
	});
});

describe("the new partition is chosen by its start, never by its number (review 9, C2)", () => {
	test("with a hole in the numbering the new partition is 2 and is the one that is formatted, never the root", () => {
		const g = gapLayout();
		const r = h.run("convert.sh", g.args, g.stdin);
		expect(r.status, r.stderr).toBe(0);
		const calls = h.calls();
		expect(calls.some((c) => /^blkdiscard -z -- \/dev\/sda2$/.test(c))).toBe(
			true,
		);
		expect(
			calls.some((c) => /^cryptsetup luksFormat .*\/dev\/sda2$/.test(c)),
		).toBe(true);
		expect(
			calls.some((c) =>
				/(blkdiscard|luksFormat|luksAddKey|mkfs).*\/dev\/sda3\b/.test(c),
			),
		).toBe(false);
		// the root's configuration names the new partition's PARTUUID
		const conf = JSON.parse(
			readFileSync(nuc("etc/neo/state-lock.conf"), "utf8"),
		);
		expect(conf.partUuid).toBe("bbbbbbbb-0000-0000-0000-000000000003");
		expect(r.stdout).toContain("the new partition is /dev/sda2 (number 2");
	});

	test("a table in which no new partition starts where it was asked, or two do, formats nothing", () => {
		const g = gapLayout();
		const head = PARTED_BEFORE.split("\n").slice(0, 3);
		h.set(
			"parted-print-after-mkpart",
			[
				...head,
				`2:${NEW_START + 1048576}B:${ROOT_END_BEFORE}B:${NEW_SIZE}B::neo-state:;`,
				`3:${ROOT_START}B:${ROOT_END_AFTER}B:${ROOT_END_AFTER + 1 - ROOT_START}B:ext4::;`,
			].join("\n"),
		);
		const r = h.run("convert.sh", g.args, g.stdin);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("expected exactly one new partition");
		expect(h.callsOf("blkdiscard")).toEqual([]);
		expect(
			h
				.calls()
				.filter(
					(c) =>
						c.startsWith("cryptsetup luksFormat") && c.includes("/dev/sda"),
				),
		).toEqual([]);
	});

	test("parted shows no new partition: nothing is formatted", () => {
		visit();
		// parted answers the old table again after the mkpart: nothing new, so nothing is formatted
		h.set("parted-print-after-mkpart", PARTED_AFTER_RESIZE);
		const r = h.run("convert.sh", args, ALL);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("expected exactly one new partition");
		expect(h.callsOf("blkdiscard")).toEqual([]);
		expect(
			h
				.calls()
				.filter(
					(c) =>
						c.startsWith("cryptsetup luksFormat") && c.includes("/dev/sda"),
				),
		).toEqual([]);
	});
});

describe("the backup records are read from the database (review 9, C1)", () => {
	function check(base: string): { status: number | null; stderr: string } {
		const r = spawnSync(
			TEST_BASH,
			[
				"-c",
				'. "$1"; check_backups "$2"',
				"_",
				join(INSTALL, "tools/state-lock/convert.sh"),
				base,
			],
			{ encoding: "utf8" },
		);
		return { status: r.status, stderr: r.stderr };
	}
	const make = (opts: Parameters<typeof neoDb>[1], withVm = true) => {
		visit();
		neoDb(nuc("var/lib/neo/neo.db"), opts);
		if (!withVm) rmSync(nuc("etc/libvirt"), { recursive: true });
		return nuc("");
	};

	test("a stack and a VM with a backup of the last day pass", () => {
		expect(check(make({})).status).toBe(0);
	});

	test.each([
		[
			"a stack backup 23 hours old passes",
			{ stackBackupAt: Date.now() - 23 * 3_600_000 },
			0,
		],
		[
			"a stack backup 25 hours old does not",
			{ stackBackupAt: Date.now() - 25 * 3_600_000 },
			1,
		],
		[
			"a VM backup 25 hours old does not",
			{ vmBackupAt: Date.now() - 25 * 3_600_000 },
			1,
		],
		["a stack that was never backed up does not", { stackBackupAt: null }, 1],
	])("%s", (_name, opts, status) => {
		expect(check(make(opts)).status).toBe(status);
	});

	test("a failed backup is not a backup, and the message names the stack and the VM", () => {
		visit();
		neoDb(nuc("var/lib/neo/neo.db"), { stackBackupAt: null, vmBackupAt: null });
		const r = check(nuc(""));
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("stack web");
		expect(r.stderr).toContain("VM secretvm");
		expect(VM_UUID).toHaveLength(36);
	});

	test("without a database nothing can be shown, and that is a refusal", () => {
		visit();
		rmSync(nuc("var/lib/neo/neo.db"));
		const r = check(nuc(""));
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("no neo database");
	});
});

describe("the recovery key made in bash is the one neo reads", () => {
	test.each([
		"00".repeat(32),
		"ff".repeat(32),
		"0123456789abcdef".repeat(4),
		"a1b2c3d4e5f60718293a4b5c6d7e8f90112233445566778899aabbccddeeff00",
	])("%s", (hex) => {
		const r = spawnSync(
			TEST_BASH,
			[
				"-c",
				'. "$1"; conv_recovery_passphrase "$2"',
				"_",
				join(INSTALL, "tools/state-lock/convert.sh"),
				hex,
			],
			{ encoding: "utf8" },
		);
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout).toBe(recoveryPassphrase(Buffer.from(hex, "hex")));
	});
});
