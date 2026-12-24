import { readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
	type Move,
	moveHost,
	NEW,
	NEW_BYTES,
	NEW_PARTUUID,
	NEW_SERIAL,
	OLD,
	PW,
} from "./system-move-fixture.js";

// install/tools/system-move/prepare.sh: `move.sh prepare --plain|--encrypted` on the stand-ins, with the power cut at each step.

let m: Move;
afterEach(() => m?.cleanup());

const plain = (extra: string[] = [], typed = [NEW_SERIAL]) =>
	m.run(["prepare", "--from", OLD, "--to", NEW, "--plain", ...extra], typed);
const ENC_TYPED = [NEW_SERIAL, "encrypt the new disk", PW, PW];
const enc = (
	extra: string[] = [],
	typed = ENC_TYPED,
	env: Record<string, string | undefined> = {},
) =>
	m.run(
		["prepare", "--from", OLD, "--to", NEW, "--encrypted", ...extra],
		typed,
		env,
	);
const DESTROYING =
	/^(sfdisk|mkfs|wipefs|cryptsetup (luks|open|close)|blkdiscard|dd |shred)/;
const touchingOld = () =>
	m.writes().filter((c) => DESTROYING.test(c) && /\/dev\/sda/.test(c));
const noWrites = () => m.writes().filter((c) => DESTROYING.test(c));
const layoutEnv = () => m.file("var/lib/neo-move/layout.env");
const stateFile = (name: string) => readFileSync(join(m.h.state, name), "utf8");

describe("the partition UUIDs (m6)", () => {
	test("a new partition without a PARTUUID stops prepare before the layout and the record are finished, not the cut-over in the downtime", () => {
		m = moveHost();
		m.h.set("no-partuuid", "1");
		const r = plain();
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("lsblk reports no partition UUID");
		expect(r.stderr).toContain("prepare --redo");
		// the layout that copy and cutover read is never written, so they cannot go on
		expect(m.exists("var/lib/neo-move/layout.env")).toBe(false);
		expect(m.record("state")).toBe("preparing");
		expect(touchingOld()).toEqual([]);
	});
});

describe("prepare --plain", () => {
	test("makes the three partitions, the file systems, the layout and the record; nothing is written to the old disk", () => {
		m = moveHost();
		const r = plain();
		expect(r.status, r.stdout + r.stderr).toBe(0);
		// the exact sfdisk script
		expect(stateFile("sfdisk-script")).toBe(
			[
				"label: gpt",
				'start=2048, size=2097152, type=C12A7328-F81F-11D2-BA4B-00A0C93EC93B, name="neo-efi"',
				'start=2099200, size=4194304, type=0FC63DAF-8483-4772-8E79-3D69D8477DE4, name="neo-boot"',
				'start=6293504, size=1893451776, type=0FC63DAF-8483-4772-8E79-3D69D8477DE4, name="neo-root"',
				"",
			].join("\n"),
		);
		const calls = m.h.calls();
		// never with -f: that would take the kernel's refusal of a disk in use away
		expect(calls).toContain(`blkdiscard ${NEW}`);
		expect(calls).toContain("mkfs.vfat -F 32 -n NEO-EFI /dev/nvme0n1p1");
		expect(calls).toContain("mkfs.ext4 -q -L neo-boot /dev/nvme0n1p2");
		expect(calls).toContain("mkfs.ext4 -q -L neo-root /dev/nvme0n1p3");
		expect(calls.some((c) => c.startsWith("cryptsetup"))).toBe(false);
		expect(touchingOld()).toEqual([]);
		expect(m.h.forbidden()).toEqual([]);
		// the record and the layout
		expect(m.record("role")).toBe("source");
		expect(m.record("state")).toBe("preparing");
		expect(m.record("mode")).toBe("plain");
		expect(m.record("target.tableId")).toBe(NEW_PARTUUID(1, 0));
		expect(m.record("target.partUuids")).toBe(
			[1, 2, 3].map((i) => NEW_PARTUUID(1, i)).join(","),
		);
		expect(m.record("target.sizeBytes")).toBe(String(NEW_BYTES));
		const env = layoutEnv();
		expect(env).toContain("MODE=plain");
		expect(env).toContain("ESP_PART=/dev/nvme0n1p1");
		expect(env).toContain("BOOT_PART=/dev/nvme0n1p2");
		expect(env).toContain("ROOT_PART=/dev/nvme0n1p3");
		expect(env).toMatch(/ROOT_UUID=5afe0003-aaaa-4bbb-8ccc-000000000003/);
		expect(env).toContain(`ROOT_PARTUUID=${NEW_PARTUUID(1, 3)}`);
		expect(env).toContain("TAILSCALE=off");
	});

	test("a wrong typed serial writes nothing at all (not even the record)", () => {
		m = moveHost();
		const r = plain([], ["NEOSSD000001"]);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("the confirmation did not match");
		expect(noWrites()).toEqual([]);
		expect(m.hasRecord()).toBe(false);
	});

	test("the typed prompt names the new disk by device, model and serial", () => {
		m = moveHost();
		const r = plain([], ["wrong"]);
		expect(r.stderr).toContain(`${NEW}  NVMe SSD  serial ${NEW_SERIAL}`);
		expect(r.stderr).toContain("Nothing is written to the old disk");
	});

	test("a disk with foreign data is refused", () => {
		m = moveHost();
		m.h.set("lsblk/nvme0n1.PTTYPE", "gpt");
		m.h.set("lsblk/nvme0n1.FSTYPE", "ext4");
		const r = plain();
		expect(r.status).toBe(1);
		expect(r.stdout).toContain("holds data");
		expect(noWrites()).toEqual([]);
	});

	test("a partition table that is not what sfdisk was told is refused before any mkfs", () => {
		m = moveHost();
		m.h.set("sfdisk-shifts", "1");
		const r = plain();
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("no partition at 1 MiB");
		expect(m.h.calls().filter((c) => c.startsWith("mkfs"))).toEqual([]);
	});

	test("a power cut at mkfs.ext4: the next prepare refuses and names --redo", () => {
		m = moveHost();
		m.h.set("kill-on-mkfs.ext4", "neo-boot");
		const first = plain();
		expect(first.status).not.toBe(0);
		// the new disk now has our partitions, and the pre-record names it
		expect(m.hasRecord()).toBe(true);
		expect(m.record("target.tableId")).toBe("");
		rmSync(join(m.h.fx, "kill-on-mkfs.ext4"));
		const second = plain();
		expect(second.status).toBe(1);
		expect(second.stderr).toContain("prepare --redo");
		expect(m.h.calls().filter((c) => c.startsWith("sfdisk")).length).toBe(1);
	});

	test("--redo wipes the earlier copy first (after the second typed phrase) and then succeeds", () => {
		m = moveHost();
		m.h.set("kill-on-mkfs.ext4", "neo-boot");
		plain();
		rmSync(join(m.h.fx, "kill-on-mkfs.ext4"));
		const redo = plain(["--redo"], [NEW_SERIAL, "erase the earlier move copy"]);
		expect(redo.status, redo.stdout + redo.stderr).toBe(0);
		const calls = m.h.calls();
		const wipe = calls.findIndex((c) => c === "wipefs --all /dev/nvme0n1p1");
		const del = calls.findIndex((c) => c === `sfdisk --delete ${NEW}`);
		const make = calls
			.map((c, i) => (c.startsWith("sfdisk --quiet") ? i : -1))
			.filter((i) => i >= 0);
		expect(wipe).toBeGreaterThan(-1);
		expect(del).toBeGreaterThan(wipe);
		expect(make[make.length - 1]).toBeGreaterThan(del);
		expect(m.record("target.tableId")).toBe(NEW_PARTUUID(2, 0));
	});

	test("--redo without the typed phrase writes nothing", () => {
		m = moveHost();
		m.h.set("kill-on-mkfs.ext4", "neo-boot");
		plain();
		rmSync(join(m.h.fx, "kill-on-mkfs.ext4"));
		const before = m.h.calls().length;
		const r = plain(["--redo"], [NEW_SERIAL, "yes"]);
		expect(r.status).toBe(1);
		expect(
			m.h
				.calls()
				.slice(before)
				.filter((c) => DESTROYING.test(c)),
		).toEqual([]);
	});

	test("a record that says the old disk is held back refuses every prepare", () => {
		m = moveHost();
		plain();
		m.call(
			`move_record_write "$NEO_CONV_ROOT" source superseded plain "${OLD}|$(move_disk_identity ${OLD})" "${NEW}|$(move_disk_identity ${NEW})"`,
		);
		const before = m.h.calls().length;
		const r = plain(["--redo"], [NEW_SERIAL, "erase the earlier move copy"]);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("held back");
		expect(
			m.h
				.calls()
				.slice(before)
				.filter((c) => DESTROYING.test(c)),
		).toEqual([]);
	});

	describe.each(["kept", "trial"])(
		"a record that says this system is the result of an earlier move (target/%s)",
		(state) => {
			const asTarget = () => {
				m = moveHost();
				m.call(
					`move_record_write "$NEO_CONV_ROOT" target ${state} plain "${OLD}|$(move_disk_identity ${OLD})" "${NEW}|$(move_disk_identity ${NEW})"`,
				);
				expect(m.record("role")).toBe("target");
			};

			test("is not replaced by a new prepare: nothing is written and the record stays", () => {
				asTarget();
				const r = plain();
				expect(r.status).toBe(1);
				expect(r.stderr).toContain("earlier move");
				expect(r.stderr).toContain("prepare --redo");
				expect(noWrites()).toEqual([]);
				expect(m.record("role")).toBe("target");
				expect(m.record("state")).toBe(state);
			});

			test("--redo alone does not replace it either without the typed phrase", () => {
				asTarget();
				const r = plain(["--redo"], [NEW_SERIAL, "yes"]);
				expect(r.status).toBe(1);
				expect(noWrites()).toEqual([]);
				expect(m.record("role")).toBe("target");
				expect(m.record("state")).toBe(state);
			});

			test("--redo and the typed phrase say so: the new record replaces it", () => {
				asTarget();
				const r = plain(["--redo"], [NEW_SERIAL, "forget the last move"]);
				expect(r.status, r.stdout + r.stderr).toBe(0);
				expect(m.record("role")).toBe("source");
				expect(m.record("state")).toBe("preparing");
			});
		},
	);

	test("a finished copy needs --redo", () => {
		m = moveHost();
		plain();
		m.call(
			`move_record_write "$NEO_CONV_ROOT" source copied plain "${OLD}|$(move_disk_identity ${OLD})" "${NEW}|$(move_disk_identity ${NEW})"`,
		);
		const r = plain();
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("prepare --redo");
	});
});

describe("prepare --encrypted", () => {
	// review of the merge fix, n4: the password prompts lie between the check of the disk and the first write
	test("a new disk that is mounted while the questions are open is not written", () => {
		m = moveHost();
		m.h.set("mounted-late", NEW.replace("/dev/", ""));
		const r = enc();
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("is mounted");
		expect(noWrites()).toEqual([]);
	});

	// review of the merge, m6: a disk that was used before, and a TRIM that does not work
	test("a new disk that cannot be trimmed is overwritten with zeros before anything is put on it, and says so", () => {
		m = moveHost();
		m.h.set("blkdiscard-rc", "1");
		const r = enc();
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(r.stderr).toContain("overwritten with zeros now");
		const calls = m.h.calls();
		const zeros = calls.indexOf(`blkdiscard -z ${NEW}`);
		expect(zeros).toBeGreaterThan(calls.indexOf(`blkdiscard ${NEW}`));
		expect(calls.some((c) => /^blkdiscard .*(-f|--force)/.test(c))).toBe(false);
		expect(calls.findIndex((c) => c.startsWith("mkfs"))).toBeGreaterThan(zeros);
	});

	test("a new disk that can be neither trimmed nor overwritten is not used", () => {
		m = moveHost();
		m.h.set("blkdiscard-rc", "1");
		m.h.set("blkdiscard-z-rc", "1");
		const r = enc();
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("could not be overwritten with zeros either");
		// what the program said is shown: busy, an I/O error and an unsupported request are not the same
		expect(r.stderr).toContain("Device or resource busy");
		expect(m.h.calls().filter((c) => c.startsWith("mkfs"))).toEqual([]);
		expect(m.record("state")).toBe("preparing");
	});

	test("LUKS2 with exactly the conversion's parameters, keyslot 1 proven, ext4 inside, the recovery key on the tmpfs", () => {
		m = moveHost();
		const r = enc();
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(stateFile("calls.luksformat").trim()).toBe(
			"luksFormat --type luks2 --pbkdf argon2id --pbkdf-memory 524288 --iter-time 2000 --batch-mode --key-file=- -- /dev/nvme0n1p3",
		);
		const calls = m.h.calls();
		const add = calls.find((c) => c.startsWith("cryptsetup luksAddKey"));
		expect(add).toContain("--key-slot 1");
		expect(calls.some((c) => c.includes("--test-passphrase"))).toBe(true);
		expect(
			calls.find(
				(c) =>
					c.startsWith("cryptsetup open") &&
					c.endsWith("/dev/nvme0n1p3 neo-move-root"),
			),
		).toContain("--allow-discards");
		expect(calls).toContain(
			`mkfs.ext4 -q -L neo-root ${m.h.root}/dev/mapper/neo-move-root`,
		);
		expect(calls).toContain("cryptsetup close neo-move-root");
		// the recovery key: 8 groups of 7, 0600 in a 0700 folder on the tmpfs
		const key = m.file("run/neo-move/recovery-key").trim();
		expect(key.split("-")).toHaveLength(8);
		expect(
			statSync(join(m.h.root, "run/neo-move/recovery-key")).mode & 0o777,
		).toBe(0o600);
		expect(statSync(join(m.h.root, "run/neo-move")).mode & 0o777).toBe(0o700);
		// the inner file system's UUID is in layout.env, and the root partition's id
		expect(layoutEnv()).toContain("MODE=encrypted");
		expect(layoutEnv()).toContain("ROOT_UUID=5afe0003");
		expect(m.record("mode")).toBe("encrypted");
		expect(touchingOld()).toEqual([]);
	});

	test("neither the password nor the recovery key is ever in an argument", () => {
		m = moveHost();
		const r = enc();
		expect(r.status, r.stdout + r.stderr).toBe(0);
		const key = m.file("run/neo-move/recovery-key").trim();
		const passphrase = key.replaceAll("-", "");
		expect(passphrase).toHaveLength(56);
		for (const c of m.h.calls()) {
			expect(c).not.toContain(PW);
			expect(c).not.toContain(passphrase);
			expect(c).not.toContain(key);
		}
		// they did go in on stdin: the password to luksFormat and luksAddKey, the new key to luksAddKey
		const stdin = m.h.stdinCalls();
		expect(stdin).toContain(`luksFormat-stdin ${PW}`);
		expect(stdin).toContain(`addkey-stdin ${PW}`);
		expect(stdin).toContain(`addkey-new ${passphrase}`);
		// nothing but the tmpfs file holds the key
		expect(r.stdout + r.stderr).not.toContain(passphrase);
		expect(r.stdout + r.stderr).not.toContain(key);
	});

	test("the second password that differs is refused before anything is written", () => {
		m = moveHost();
		const r = enc([], [NEW_SERIAL, "encrypt the new disk", PW, `${PW}x`]);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("the two entries differ");
		expect(noWrites()).toEqual([]);
		expect(m.hasRecord()).toBe(false);
	});

	test("without the typed phrase there is no luksFormat and no partition table", () => {
		m = moveHost();
		const r = enc([], [NEW_SERIAL, "no"]);
		expect(r.status).toBe(1);
		expect(noWrites()).toEqual([]);
	});

	test("a password that is too short is refused before anything is written", () => {
		m = moveHost();
		const r = enc([], [NEW_SERIAL, "encrypt the new disk", "short", "short"]);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("shorter than");
		expect(noWrites()).toEqual([]);
	});

	test("without cryptsetup it is refused before anything is written", () => {
		m = moveHost();
		rmSync(join(m.h.bin, "cryptsetup"));
		// no /usr/sbin: a CI runner has the real cryptsetup there
		const r = enc([], ENC_TYPED, { PATH: `${m.h.bin}:/usr/bin:/bin` });
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("cryptsetup is not installed");
		expect(noWrites()).toEqual([]);
	});

	// review m4: /run may be swapped out to the old, unencrypted disk, and the key waits there for days
	test("the recovery key waits on a tmpfs of its own that is never swapped, mounted before the key is written", () => {
		m = moveHost();
		const r = enc();
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(m.h.calls()).toContain(
			`mount -t tmpfs -o noswap,mode=0700,size=1m tmpfs ${join(m.h.root, "run/neo-move")}`,
		);
	});

	test("when that mount fails nothing is written", () => {
		m = moveHost();
		m.h.set("mount-fail-on", "noswap");
		const r = enc();
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("never swapped");
		expect(m.exists("run/neo-move/recovery-key")).toBe(false);
	});

	test("a /run that is not a tmpfs refuses: the recovery key must never touch a disk", () => {
		m = moveHost();
		m.h.set("findmnt-T/FSTYPE_run_neo-move", "ext4");
		const r = enc();
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("not on a tmpfs");
		expect(noWrites()).toEqual([]);
		expect(m.exists("run/neo-move/recovery-key")).toBe(false);
	});

	test("a power cut at the file system inside the volume: --redo closes the mapper, wipes the LUKS header first and succeeds", () => {
		m = moveHost();
		m.h.set("kill-on-mkfs.ext4", "neo-move-root");
		const first = enc();
		expect(first.status).not.toBe(0);
		expect(m.exists("dev/mapper/neo-move-root")).toBe(true);
		rmSync(join(m.h.fx, "kill-on-mkfs.ext4"));
		const before = m.h.calls().length;
		const redo = enc(
			["--redo"],
			[
				NEW_SERIAL,
				"erase the earlier move copy",
				"encrypt the new disk",
				PW,
				PW,
			],
		);
		expect(redo.status, redo.stdout + redo.stderr).toBe(0);
		const calls = m.h.calls().slice(before);
		const close = calls.indexOf("cryptsetup close neo-move-root");
		const wipe = calls.indexOf("wipefs --all /dev/nvme0n1p3");
		const format = calls.findIndex((c) =>
			c.startsWith("cryptsetup luksFormat"),
		);
		expect(close).toBeGreaterThan(-1);
		expect(wipe).toBeGreaterThan(close);
		expect(format).toBeGreaterThan(wipe);
		expect(m.record("target.tableId")).toBe(NEW_PARTUUID(2, 0));
	});
});
