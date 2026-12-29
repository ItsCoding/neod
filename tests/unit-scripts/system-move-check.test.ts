import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { hashTree, neoDb, otherBoxStack } from "./conversion-visit.js";
import {
	type Move,
	moveHost,
	NEW,
	OLD,
	OLD_ESP_UUID,
	OLD_ROOT_UUID,
	OLD_SERIAL,
} from "./system-move-fixture.js";

// install/tools/system-move/checks.sh: `move.sh check` is read only and says ok:/note:/problem: for every check of the plan.

let m: Move;
afterEach(() => m?.cleanup());

const check = (mode = "--plain", extra: string[] = []) =>
	m.run(["check", "--from", OLD, "--to", NEW, mode, ...extra]);
const problems = (out: string) =>
	out
		.split("\n")
		.filter((l) => l.startsWith("problem:"))
		.join("\n");
const WRITING =
	/^(sfdisk|mkfs|wipefs|cryptsetup luks|cryptsetup open|efibootmgr -[cnoNB]|rsync|blkdiscard|mount |dd |fallocate|shred|grub-install|update-)/;

describe("the happy path", () => {
	test("plain: no problem, exit 0, and nothing is written (no write command, the fake root unchanged)", () => {
		m = moveHost();
		const before = hashTree(m.h.root);
		const r = check();
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(r.stdout).toContain("no problems.");
		expect(problems(r.stdout)).toBe("");
		expect(m.writes().filter((c) => WRITING.test(c))).toEqual([]);
		expect(m.h.forbidden()).toEqual([]);
		expect(hashTree(m.h.root)).toBe(before);
	});

	test("encrypted: the same, plus the unlock inputs", () => {
		m = moveHost();
		const before = hashTree(m.h.root);
		const r = check("--encrypted");
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(r.stdout).toContain("neo-preboot prepare --check");
		expect(r.stdout).toContain("neo-unlock conversion-check");
		expect(r.stdout).toContain("dropbear-initramfs is installed");
		expect(m.writes().filter((c) => WRITING.test(c))).toEqual([]);
		expect(hashTree(m.h.root)).toBe(before);
	});

	test("it prints the boot entries and says the Windows entry is left alone", () => {
		m = moveHost();
		const r = check();
		expect(r.stdout).toContain("boot entry: Boot0001* debian");
		expect(r.stdout).toContain("Windows Boot Manager is left alone");
	});
});

describe("1: the disks", () => {
	test("--from that is a partition, and the same disk twice", () => {
		m = moveHost();
		m.h.set("lsblk/sda.TYPE", "part");
		expect(problems(check().stdout)).toContain("not a whole disk");
		m.h.set("lsblk/sda.TYPE", "disk");
		const same = m.run(["check", "--from", OLD, "--to", OLD, "--plain"]);
		expect(problems(same.stdout)).toContain("the same disk");
	});

	test("a disk without a serial", () => {
		m = moveHost();
		m.h.set("lsblk/nvme0n1.SERIAL", "");
		expect(problems(check().stdout)).toContain("reports no serial");
	});

	test("a device name that is not a Linux disk", () => {
		m = moveHost();
		const r = m.run(["check", "--from", OLD, "--to", "/dev/disk4", "--plain"]);
		expect(problems(r.stdout)).toContain("not the name of a Linux disk");
	});

	test("/ is not on --from, not on a partition, not ext4", () => {
		m = moveHost();
		m.h.set("findmnt/SOURCE_", "/dev/nvme0n1p9");
		m.h.set("lsblk/nvme0n1p9.PKNAME", "nvme0n1");
		expect(problems(check().stdout)).toContain("not on a partition of --from");
		m = moveHost();
		m.h.set("lsblk/sda2.TYPE", "lvm");
		expect(problems(check().stdout)).toContain("not on a plain partition");
		m = moveHost();
		m.h.set("findmnt/FSTYPE_", "btrfs");
		expect(problems(check().stdout)).toContain("not ext4");
	});

	// review of n1 to n7, m1: lsblk says `part` for a partition of an array, and with every member on --from the disk under it is --from
	test.each([
		[
			"/",
			"findmnt/SOURCE_",
			"/ is on /dev/md0p1 (part), not on a plain partition",
		],
		[
			"the ESP",
			"findmnt/SOURCE_boot_efi",
			"/boot/efi is on /dev/md0p1 of /dev/sda, not on a plain partition of --from",
		],
		[
			"/boot",
			"findmnt/SOURCE_boot",
			"/boot is /dev/md0p1 that is not on a plain partition of --from",
		],
	])(
		"%s on a partition of a RAID array of --from alone is refused",
		(_what, key, text) => {
			m = moveHost();
			if (key === "findmnt/SOURCE_boot")
				m.h.set("findmnt-T/TARGET_boot", "/boot");
			m.h.set(key, "/dev/md0p1");
			m.h.set("lsblk/md0p1.TYPE", "part");
			m.h.set(
				"lsblk-inverse/md0p1",
				"/dev/md0p1 part\n/dev/md0 raid1\n/dev/sda2 part\n/dev/sda disk\n",
			);
			expect(problems(check().stdout)).toContain(text);
		},
	);

	test("/boot/efi is not mounted", () => {
		m = moveHost();
		rmSync(join(m.h.fx, "findmnt/SOURCE_boot_efi"));
		expect(problems(check().stdout)).toContain("/boot/efi is not mounted");
	});

	test("the new disk is mounted, used as swap or held by a device-mapper device", () => {
		m = moveHost();
		m.h.set("lsblk/nvme0n1.MOUNTPOINT", "/mnt/x");
		expect(problems(check().stdout)).toContain("is mounted");
		m = moveHost();
		m.put(
			"proc/swaps",
			"Filename Type Size Used Priority\n/dev/nvme0n1p2 partition 1 0 -2\n",
		);
		expect(problems(check().stdout)).toContain("used as swap");
		m = moveHost();
		m.h.set(
			"lsblk-parts/nvme0n1",
			"nvme0n1 disk 0 1\nnvme0n1p1 part 2048 1\ncryptx crypt 0 1\n",
		);
		m.h.set("lsblk/cryptx.TYPE", "crypt");
		m.h.set("lsblk/nvme0n1p1.TYPE", "part");
		m.h.set("lsblk/nvme0n1.TYPE", "disk");
		expect(problems(check().stdout)).toContain("something holds");
	});
});

describe("2: the new disk is empty", () => {
	test("a disk with a partition table and a file system is refused: nothing will be written to it", () => {
		m = moveHost();
		m.h.set("lsblk/nvme0n1.PTTYPE", "gpt");
		m.h.set("lsblk/nvme0n1.FSTYPE", "ext4");
		const r = check();
		expect(r.status).toBe(1);
		expect(problems(r.stdout)).toContain("holds data");
		expect(problems(r.stdout)).toContain("nothing will be written to it");
	});

	test("a probe that fails is not an empty disk (m7): the next step is a wipe", () => {
		m = moveHost();
		// blkid -p exits 2 when it finds nothing (the disk is empty); any other code is a probe that did not work
		m.h.set("blkid-rc", "4");
		const r = check();
		expect(r.status).toBe(1);
		expect(problems(r.stdout)).toContain("blkid could not probe");
		expect(problems(r.stdout)).toContain("exit 4");
		expect(r.stdout).not.toContain("is empty (no partition table");
		// the same disk with a probe that works and finds nothing (exit 2) is empty
		m.h.set("blkid-rc", "0");
		expect(problems(check().stdout)).toBe("");
	});

	test("a lsblk that fails is not 'no partitions' either (review minor 5)", () => {
		m = moveHost();
		m.h.set("lsblk-rc", "32");
		const r = check();
		expect(r.status).toBe(1);
		expect(problems(r.stdout)).toContain("lsblk could not list the partitions");
		expect(r.stdout).not.toContain("is empty (no partition table");
		m.h.set("lsblk-rc", "0");
		expect(problems(check().stdout)).toBe("");
	});

	test("our own earlier run, named by the record: a note that points to prepare --redo, not a problem", () => {
		m = moveHost();
		// a record that names the new disk (serial + table id) and a table with our labels
		m.h.set("lsblk/nvme0n1.PTTYPE", "gpt");
		m.h.set("lsblk/nvme0n1.PTUUID", "f00d0001-0000-4000-8000-000000000000");
		m.h.set(
			"lsblk-parts/nvme0n1",
			"nvme0n1 disk 0 1\nnvme0n1p1 part 2048 1\nnvme0n1p2 part 2099200 1\nnvme0n1p3 part 6293504 1\n",
		);
		for (const [i, l] of [
			[1, "neo-efi"],
			[2, "neo-boot"],
			[3, "neo-root"],
		] as const) {
			m.h.set(`lsblk/nvme0n1p${i}.TYPE`, "part");
			m.h.set(`lsblk/nvme0n1p${i}.PARTLABEL`, l);
		}
		const w = m.call(
			`move_record_write "$NEO_CONV_ROOT" source preparing plain "${OLD}|$(move_disk_identity ${OLD})" "${NEW}|$(move_disk_identity ${NEW})"`,
		);
		expect(w.status, w.stderr).toBe(0);
		// the record is written to the fake root by the tool's own prefix rule
		expect(m.hasRecord()).toBe(true);
		const r = check();
		expect(problems(r.stdout)).toBe("");
		expect(r.stdout).toContain("prepare --redo makes it again");
	});

	test("copy and cutover need the record's disks, and name 'run prepare first' without it", () => {
		m = moveHost();
		const r = m.call(`move_check ${OLD} ${NEW} plain copy`);
		expect(r.status).toBe(1);
		expect(r.stdout).toContain("run prepare first");
	});
});

describe("3: UEFI and the boot entries", () => {
	test("a system that did not boot with UEFI", () => {
		m = moveHost();
		rmSync(join(m.h.root, "sys/firmware/efi"), { recursive: true });
		expect(problems(check().stdout)).toContain("did not boot with UEFI");
	});

	test("efibootmgr that does not work", () => {
		m = moveHost();
		rmSync(join(m.h.fx, "efi"));
		expect(problems(check().stdout)).toContain("efibootmgr -v does not work");
	});

	test("BootCurrent that points to another ESP", () => {
		m = moveHost();
		m.h.set(
			"efi",
			"BootCurrent: 0001\nBootOrder: 0001\nBoot0001* debian\tHD(1,GPT,deadbeef-0000-4000-8000-000000000009,0x800,0x1)/File(\\EFI\\debian\\shimx64.efi)\n",
		);
		expect(problems(check().stdout)).toContain(
			"does not point to the ESP of --from",
		);
	});
});

describe("4: Secure Boot", () => {
	test("on, with shim-signed missing", () => {
		m = moveHost();
		m.h.set("sb-state", "SecureBoot enabled");
		m.h.set("dpkg-installed", "dropbear-initramfs\n");
		const r = check();
		expect(r.stdout).toContain("note: Secure Boot: SecureBoot enabled");
		expect(problems(r.stdout)).toContain("shim-signed is not installed");
	});

	test("off is a note only", () => {
		m = moveHost();
		const r = check();
		expect(r.stdout).toContain("note: Secure Boot: SecureBoot disabled");
	});
});

describe("5: the tools", () => {
	test("mkfs.vfat and smartctl missing name their packages; cryptsetup only matters when encrypted", () => {
		m = moveHost();
		rmSync(join(m.h.bin, "mkfs.vfat"));
		rmSync(join(m.h.bin, "smartctl"));
		// no /usr/sbin: a CI runner has the real tools there
		const r = m.run(["check", "--from", OLD, "--to", NEW, "--plain"], [], {
			PATH: `${m.h.bin}:/usr/bin:/bin`,
		});
		expect(problems(r.stdout)).toContain("apt install dosfstools");
		expect(problems(r.stdout)).toContain("apt install smartmontools");
		expect(problems(r.stdout)).not.toContain("cryptsetup");
	});

	test("every tool the move runs after its first write is checked (m8)", () => {
		m = moveHost();
		// chk_tools only asks `command -v`: with an empty folder as PATH every tool is missing, and the stand-ins' names are not special
		const empty = join(m.h.base, "no-tools");
		mkdirSync(empty, { recursive: true });
		// the script is sourced with the real PATH; only the call of chk_tools sees the empty one
		const r = m.call(`PATH="${empty}"; chk_tools plain`);
		for (const t of [
			"openssl",
			"od",
			"partprobe",
			"udevadm",
			"blkdiscard",
			"mount",
			"umount",
			"dd",
			"sync",
			"shred",
			"mkswap",
			"fallocate",
		])
			expect(r.stdout, `${t}: ${r.stderr}`).toContain(
				`problem: ${t} is missing`,
			);
		// getfattr is needed for the manifest of the verify; only the tests' switch lets manifest.sh do without it
		expect(r.stdout).not.toContain("getfattr");
		const real = m.call(
			`unset NEO_CONV_TESTING; PATH="${empty}"; chk_tools plain`,
		);
		expect(real.stdout).toContain("problem: getfattr is missing");
		expect(real.stdout).toContain("apt install attr");
	});

	test("encrypted without cryptsetup", () => {
		m = moveHost();
		rmSync(join(m.h.bin, "cryptsetup"));
		const r = m.run(["check", "--from", OLD, "--to", NEW, "--encrypted"], [], {
			PATH: `${m.h.bin}:/usr/bin:/bin`,
		});
		// move.sh refuses an encrypted command without cryptsetup before the checks run
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("cryptsetup is not installed");
	});
});

describe("6: the boot and swap settings", () => {
	test("MODULES=dep", () => {
		m = moveHost();
		m.put("etc/initramfs-tools/conf.d/neo-preboot.conf", "MODULES=dep\n");
		expect(problems(check().stdout)).toContain("MODULES=dep");
	});

	test("an fstab that names a disk by its device name", () => {
		m = moveHost();
		m.put(
			"etc/fstab",
			"/dev/sda2 / ext4 defaults 0 1\nUUID=AAAA-0001 /boot/efi vfat umask=0077 0 1\n",
		);
		expect(problems(check().stdout)).toContain(
			"names a disk by its device name",
		);
	});

	test("a swap partition", () => {
		m = moveHost();
		m.put(
			"etc/fstab",
			"UUID=11111111-aaaa-4bbb-8ccc-000000000001 / ext4 defaults 0 1\nUUID=AAAA-0001 /boot/efi vfat umask=0077 0 1\nUUID=5ba9 none swap sw 0 0\n",
		);
		expect(problems(check().stdout)).toContain("not a file");
	});

	test("a swap file is fine", () => {
		m = moveHost();
		m.put(
			"etc/fstab",
			"UUID=11111111-aaaa-4bbb-8ccc-000000000001 / ext4 defaults 0 1\nUUID=AAAA-0001 /boot/efi vfat umask=0077 0 1\n/swapfile none swap sw 0 0\n",
		);
		expect(problems(check().stdout)).toBe("");
	});

	test("a grub.cfg that names the root by PARTUUID is a problem now, not a refusal after the copy (found by the QEMU proof P1)", () => {
		m = moveHost();
		m.put(
			"boot/grub/grub.cfg",
			"menuentry 'Debian' {\n\tlinux\t/vmlinuz-6.12 root=PARTUUID=fa6159d0-1def-4585-9286-ac4187b0fdcd ro quiet\n}\n",
		);
		const r = check();
		expect(problems(r.stdout)).toContain("root=PARTUUID=");
		expect(problems(r.stdout)).toContain("GRUB_DISABLE_LINUX_PARTUUID=true");
		m.put(
			"boot/grub/grub.cfg",
			"menuentry 'Debian' {\n\tlinux\t/vmlinuz-6.12 root=UUID=11111111-aaaa-4bbb-8ccc-000000000001 ro quiet\n}\n",
		);
		expect(problems(check().stdout)).toBe("");
	});

	test("resume= in /etc/default/grub is a problem, RESUME in conf.d a note", () => {
		m = moveHost();
		m.put(
			"etc/default/grub",
			'GRUB_CMDLINE_LINUX_DEFAULT="quiet resume=UUID=1234"\n',
		);
		m.put("etc/initramfs-tools/conf.d/resume", "RESUME=UUID=1234\n");
		const r = check();
		expect(problems(r.stdout)).toContain("resume=");
		expect(r.stdout).toContain(
			"note: /etc/initramfs-tools/conf.d/resume names a RESUME device",
		);
	});
});

describe("6b: what /etc/fstab names (m6)", () => {
	const fstab = (extra: string[]) =>
		[
			`UUID=${OLD_ROOT_UUID} / ext4 errors=remount-ro 0 1`,
			`UUID=${OLD_ESP_UUID} /boot/efi vfat umask=0077 0 1`,
			"192.168.1.5:/export /mnt/neo/share nfs defaults 0 0",
			...extra,
			"",
		].join("\n");

	test("the fixture's fstab is fine, and so are lines of other disks and of the network", () => {
		m = moveHost();
		m.h.set("lsblk/sdb1.UUID", "99999999-AAAA-4bbb-8ccc-0000000000ff");
		m.h.set("lsblk/sdc1.PARTUUID", "bbbbbbbb-0000-4000-8000-000000000002");
		m.h.set("lsblk/sdc2.LABEL", "my\\x20films");
		m.put(
			"etc/fstab",
			fstab([
				"UUID=99999999-aaaa-4bbb-8ccc-0000000000ff /mnt/other ext4 defaults 0 2",
				"PARTUUID=bbbbbbbb-0000-4000-8000-000000000002 /mnt/usb ext4 defaults 0 2",
				"LABEL=my\\040films /mnt/films ext4 defaults 0 2",
				"tmpfs /tmp tmpfs defaults 0 0",
			]),
		);
		const r = check();
		expect(problems(r.stdout)).toBe("");
		expect(r.stdout).toContain("the cut-over can rewrite it");
	});

	test.each([
		[
			"a PARTUUID of the old disk",
			"PARTUUID=aaaaaaaa-0000-4000-8000-000000000002 /data ext4 defaults 0 2",
			"/data (PARTUUID=",
		],
		[
			"the UUID of a partition of the old disk that is not mounted at its own line",
			`UUID=${OLD_ESP_UUID} /mnt/efi2 vfat defaults 0 2`,
			"/mnt/efi2 (UUID=",
		],
		[
			"a LABEL of the old disk",
			"LABEL=olddata /srv ext4 defaults 0 2",
			"/srv (LABEL=olddata)",
		],
		[
			"a PARTLABEL of the old disk",
			"PARTLABEL=old-home /home ext4 defaults 0 2",
			"/home (PARTLABEL=old-home)",
		],
		[
			"a by-id path of the old disk",
			`/dev/disk/by-id/ata-M.2_SSD_${OLD_SERIAL}-part3 /data ext4 defaults 0 2`,
			"/data (/dev/disk/by-id/",
		],
	])("%s is a problem and names the line", (_n, line, shown) => {
		m = moveHost();
		m.h.set("lsblk/sda2.LABEL", "olddata");
		m.h.set("lsblk/sda1.PARTLABEL", "old-home");
		m.put("etc/fstab", fstab([line]));
		const r = check();
		expect(r.status).toBe(1);
		expect(problems(r.stdout)).toContain("partitions of the old disk");
		expect(problems(r.stdout)).toContain(shown);
	});

	const GONE = "UUID=99999999-aaaa-4bbb-8ccc-0000000000ff";
	test.each([
		["the UUID an emptied disk had", `${GONE} /mnt/ssd ext4 defaults 0 2`],
		["in quotes", 'UUID="99999999-aaaa-4bbb-8ccc-0000000000ff" /mnt/ssd ext4'],
		["a label", "LABEL=films /mnt/ssd ext4 defaults,noatime 0 2"],
		["a volume that is not open", "/dev/mapper/films /mnt/ssd ext4 defaults"],
	])("a line for a disk that is gone is a problem: %s", (_n, line) => {
		m = moveHost();
		m.put("etc/fstab", fstab([line]));
		const r = check();
		expect(r.status).toBe(1);
		expect(problems(r.stdout)).toContain(
			"for a disk that is not here: /mnt/ssd",
		);
		expect(problems(r.stdout)).toContain("systemctl daemon-reload");
	});

	test.each(["nofail", "defaults,noauto", "x-systemd.automount,ro"])(
		"a line for a disk that is gone that no start waits for (%s) is fine",
		(options) => {
			m = moveHost();
			m.put("etc/fstab", fstab([`${GONE} /mnt/ssd ext4 ${options} 0 2`]));
			expect(problems(check().stdout)).toBe("");
		},
	);

	test.each([
		[`${GONE} /mnt/ssd ext4 defaults 0 2`],
		[`${GONE} /mnt/ssd ext4 nofail 0 2`],
		["LABEL=fast /mnt/ssd ext4 nofail 0 2"],
	])("a line for the new disk is a problem, also with nofail: %s", (line) => {
		m = moveHost();
		m.h.set("lsblk/nvme0n1.UUID", "99999999-aaaa-4bbb-8ccc-0000000000ff");
		m.h.set("lsblk/nvme0n1.LABEL", "fast");
		m.put("etc/fstab", fstab([line]));
		const r = check();
		expect(r.status).toBe(1);
		expect(problems(r.stdout)).toMatch(
			/lines for the new disk \S*nvme0n1: \/mnt\/ssd/,
		);
	});

	test("a by-id path of the new disk is a problem: after the move it is another partition", () => {
		m = moveHost();
		const serial = readFileSync(join(m.h.fx, "lsblk/nvme0n1.SERIAL"), "utf8");
		m.put(
			"etc/fstab",
			fstab([
				`/dev/disk/by-id/nvme-SSD_${serial.trim()}-part1 /mnt/ssd ext4 nofail`,
			]),
		);
		expect(problems(check().stdout)).toContain("lines for the new disk");
	});

	test("a / line that is not UUID= of the old root is found by check, not in the downtime", () => {
		m = moveHost();
		m.put(
			"etc/fstab",
			[
				"PARTUUID=aaaaaaaa-0000-4000-8000-000000000002 / ext4 errors=remount-ro 0 1",
				`UUID=${OLD_ESP_UUID} /boot/efi vfat umask=0077 0 1`,
				"",
			].join("\n"),
		);
		const r = check();
		expect(r.status).toBe(1);
		expect(problems(r.stdout)).toContain(
			"cannot be rewritten for the new disk",
		);
		expect(problems(r.stdout)).toContain("not in /etc/fstab exactly once as /");
	});

	test("an empty partition UUID in the layout is a problem for copy and cutover", () => {
		m = moveHost();
		m.prepare("plain");
		const layout = join(m.h.root, "var/lib/neo-move/layout.env");
		expect(m.call(`move_check ${OLD} ${NEW} plain copy`).stdout).toContain(
			"the partition UUIDs of the new disk are in the layout",
		);
		writeFileSync(
			layout,
			readFileSync(layout, "utf8").replace(
				/^ROOT_PARTUUID=.*$/m,
				"ROOT_PARTUUID=",
			),
		);
		const r = m.call(`move_check ${OLD} ${NEW} plain cutover`);
		expect(r.status).toBe(1);
		expect(r.stdout).toContain("problem: ");
		expect(r.stdout).toContain("no valid partition UUID for: ROOT_PARTUUID");
	});
});

describe("7: SMART", () => {
	test("health that is not PASSED on either disk", () => {
		m = moveHost();
		m.h.set("smart/nvme0n1.json", '{"smart_status":{"passed":false}}');
		expect(problems(check().stdout)).toContain(
			"not report health PASSED for the new disk",
		);
		m = moveHost();
		m.h.set("smart/sda.json", '{"smart_status":{"passed":false}}');
		expect(problems(check().stdout)).toContain(
			"not report health PASSED for the old disk",
		);
	});

	test("hours and wear are printed", () => {
		m = moveHost();
		m.h.set(
			"smart/sda.json",
			'{"smart_status":{"passed":true},"power_on_time":{"hours":4321},"nvme_smart_health_information_log":{"percentage_used":17}}',
		);
		const r = check();
		expect(r.stdout).toContain("4321 power-on hours");
		expect(r.stdout).toContain("17 % of its rated wear used");
	});

	test("the self-test runs only with --self-test", () => {
		m = moveHost();
		check();
		expect(m.h.calls().some((c) => c.startsWith("smartctl -t"))).toBe(false);
		const r = check("--plain", ["--self-test"]);
		expect(r.status, r.stdout).toBe(0);
		expect(
			m.h.calls().some((c) => c.startsWith("smartctl -t short /dev/nvme0n1")),
		).toBe(true);
	});
});

describe("8: hosts that are encrypted or in a conversion", () => {
	test.each([
		["etc/neo/state-lock.conf", "state-lock.conf exists"],
		["etc/neo/preboot.conf", "preboot.conf exists"],
		["etc/neo/conversion-window", "conversion marker"],
	])("%s", (file, text) => {
		m = moveHost();
		m.put(file, "x\n");
		expect(problems(check().stdout)).toContain(text);
	});
});

describe("9: backups", () => {
	test("a stack without a recent backup is a note for check and a problem for cutover", () => {
		m = moveHost();
		neoDb(join(m.h.root, "var/lib/neo/neo.db"), { stackBackupAt: null });
		const c = check();
		expect(c.status, c.stdout).toBe(0);
		expect(c.stdout).toContain("note: these have no successful backup");
		const cut = m.call(`move_check ${OLD} ${NEW} plain cutover`);
		expect(problems(cut.stdout)).toContain("no successful backup");
	});

	// review I2: an app on a second computer is never backed up, so it blocked every cut-over
	test("an app on another computer is not asked for, and is named", () => {
		m = moveHost();
		otherBoxStack(join(m.h.root, "var/lib/neo/neo.db"));
		const cut = m.call(`move_check ${OLD} ${NEW} plain cutover`);
		expect(problems(cut.stdout)).not.toContain("no successful backup");
		expect(cut.stdout).toContain(
			"not checked, these apps are on another computer (their data is not on this disk): shelf",
		);
	});

	test("backup records that cannot be read are a note, and a problem for cutover", () => {
		m = moveHost();
		m.put("var/lib/neo/neo.db", "not a database\n");
		expect(check().stdout).toContain("cannot be checked yet");
		const cut = m.call(`move_check ${OLD} ${NEW} plain cutover`);
		expect(problems(cut.stdout)).toContain("cannot be checked");
	});
});

describe("10: the fit", () => {
	test("a system that does not fit the root of the new disk", () => {
		m = moveHost();
		m.h.set("df/_", "9999999999 950000000 49000000");
		expect(problems(check().stdout)).toContain("the root of the new disk has");
	});

	test("/boot larger than 1.5 GiB", () => {
		m = moveHost();
		m.h.set("du/_boot", "2000000");
		expect(problems(check().stdout)).toContain("/boot uses 2000000 KiB");
	});

	test("an old root that is full", () => {
		m = moveHost();
		m.h.set("df/_", "100000000 99500000 100000");
		const r = check();
		expect(problems(r.stdout)).toContain(
			"the old root is full: free 1 GiB first; nothing was written",
		);
	});
});

describe("11: encrypted, the unlock inputs", () => {
	const enc = () => m.run(["check", "--from", OLD, "--to", NEW, "--encrypted"]);
	test("neo-preboot prepare --check that fails", () => {
		m = moveHost();
		m.h.set("neo-preboot-prepare-rc", "1");
		expect(problems(enc().stdout)).toContain(
			"the unlock environment would be incomplete",
		);
	});

	test("conversion-check that fails", () => {
		m = moveHost();
		m.h.set("conversion-check-rc", "1");
		m.h.set("conversion-check-msg", "no backup repository");
		expect(problems(enc().stdout)).toContain(
			"conversion-check fails: no backup repository",
		);
	});

	test("dropbear-initramfs: installed, installable (a note) or neither (a problem)", () => {
		m = moveHost();
		m.h.set("dpkg-installed", "shim-signed\ngrub-efi-amd64-signed\n");
		m.h.set("apt-candidate", "1");
		const note = enc();
		expect(note.stdout).toContain(
			"note: dropbear-initramfs is not installed here",
		);
		expect(problems(note.stdout)).toBe("");
		rmSync(join(m.h.fx, "apt-candidate"));
		const bad = problems(enc().stdout);
		expect(bad).toContain("neither installed nor available");
		// the problem says what apt said and what to do about empty package lists (QEMU E1: the cause had to be guessed)
		expect(bad).toContain("apt-cache policy says:");
		expect(bad).toContain("Candidate: (none)");
		expect(bad).toContain("sudo apt-get update");
	});

	test("a plain check does not ask about the unlock environment", () => {
		m = moveHost();
		m.h.set("neo-preboot-prepare-rc", "1");
		expect(check().status).toBe(0);
	});
});

describe("15: other local file systems below / (I6)", () => {
	// findmnt -rno TARGET,SOURCE,FSTYPE of a host with the system and a data disk
	const MOUNTS = [
		"/ /dev/sda2 ext4",
		"/boot/efi /dev/sda1 vfat",
		"/proc proc proc",
		"/sys sysfs sysfs",
		"/dev udev devtmpfs",
		"/run tmpfs tmpfs",
		"/mnt/neo/share 192.168.1.5:/export nfs4",
		"/mnt/neo/media //192.168.1.5/media cifs",
		// Docker's own mounts and a bind of a folder of the root file system are not other file systems
		"/var/lib/docker/overlay2/abc/merged overlay overlay",
		"/var/lib/docker/containers/abc/mounts/shm shm tmpfs",
		"/srv/bind /dev/sda2[/data] ext4",
	];

	test("the system's own mounts and the network shares are fine", () => {
		m = moveHost();
		m.h.set("findmnt-all", `${MOUNTS.join("\n")}\n`);
		const r = check();
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(r.stdout).toContain("no other local file system");
	});

	test("a separate /var/lib/docker, /srv or /home is refused and named; nothing is copied", () => {
		m = moveHost();
		m.h.set(
			"findmnt-all",
			`${[...MOUNTS, "/var/lib/docker /dev/sdb1 ext4", "/srv /dev/mapper/vg-srv ext4", "/home /dev/nvme1n1p1 xfs"].join("\n")}\n`,
		);
		const r = check();
		expect(r.status).toBe(1);
		const p = problems(r.stdout);
		expect(p).toContain("/var/lib/docker (/dev/sdb1)");
		expect(p).toContain("/srv (/dev/mapper/vg-srv)");
		expect(p).toContain("/home (/dev/nvme1n1p1)");
		expect(p).toContain("single root file system");
		expect(p).not.toContain("/srv/bind");
		expect(p).not.toContain("/mnt/neo");
		expect(p).not.toContain("overlay2");
		expect(m.writes().filter((c) => WRITING.test(c))).toEqual([]);
	});

	test("a data disk of neod that is connected is named, with what to do", () => {
		m = moveHost();
		const units = join(m.h.root, "etc/systemd/system");
		mkdirSync(units, { recursive: true });
		for (const n of [1, 2])
			writeFileSync(join(units, `srv-disks-disk${n}.mount`), "");
		const disks = [
			"/srv/disks/disk1 /dev/mapper/neo-disk1 ext4",
			"/srv/disks/disk2 /dev/sdb1 ext4",
		];
		m.h.set("findmnt-all", `${[...MOUNTS, ...disks].join("\n")}\n`);
		const r = check();
		expect(r.status).toBe(1);
		const p = problems(r.stdout);
		expect(p).toContain(
			"these data disks of neod are connected: /srv/disks/disk1, /srv/disks/disk2",
		);
		expect(p).toContain("Stop each one in neod");
		expect(p).not.toContain("single root file system");
		// without neod's unit it is any other mount
		m.h.set(
			"findmnt-all",
			`${[...MOUNTS, "/srv/disks/disk3 /dev/sdc1 ext4"].join("\n")}\n`,
		);
		expect(problems(check().stdout)).toContain("/srv/disks/disk3 (/dev/sdc1)");
	});

	test("a data disk that is stopped is no problem", () => {
		m = moveHost();
		const units = join(m.h.root, "etc/systemd/system");
		mkdirSync(units, { recursive: true });
		writeFileSync(join(units, "srv-disks-disk1.mount"), "");
		m.h.set("findmnt-all", `${MOUNTS.join("\n")}\n`);
		expect(check().status).toBe(0);
	});

	test.each([
		["plain", "What=/dev/disk/by-uuid/"],
		["encrypted", "# encrypted volume "],
	])("a stopped data disk (%s) is never the new disk", (_kind, line) => {
		m = moveHost();
		const id = "dddddddd-0000-4000-8000-00000000000A";
		const units = join(m.h.root, "etc/systemd/system");
		mkdirSync(units, { recursive: true });
		writeFileSync(
			join(units, "srv-disks-disk2.mount"),
			`[Mount]\n${line}${id.toLowerCase()}\n`,
		);
		m.h.set("findmnt-all", `${MOUNTS.join("\n")}\n`);
		m.h.set(
			"lsblk-parts/nvme0n1",
			`nvme0n1 disk 0 ${1e12}\nnvme0n1p1 part 2048 ${1e11}\n`,
		);
		m.h.set("lsblk/nvme0n1p1.TYPE", "part");
		m.h.set("lsblk/nvme0n1p1.PKNAME", "nvme0n1");
		m.h.set("lsblk/nvme0n1p1.UUID", id);
		const r = check();
		expect(r.status).toBe(1);
		expect(problems(r.stdout)).toContain(
			"is a data disk of neod (/srv/disks/disk2), also while it is stopped",
		);
		expect(m.writes().filter((c) => WRITING.test(c))).toEqual([]);
		// another disk with files on it is refused as before, and is not called one
		m.h.set("lsblk/nvme0n1p1.UUID", "eeeeeeee-0000-4000-8000-000000000001");
		const other = check();
		expect(other.status).toBe(1);
		expect(problems(other.stdout)).not.toContain("data disk of neod");
	});

	test("Docker's images on a data disk are named first, connected or not", () => {
		m = moveHost();
		const units = join(m.h.root, "etc/systemd/system");
		mkdirSync(join(units, "containerd.service.d"), { recursive: true });
		writeFileSync(join(units, "neo-docker-store.service"), "");
		// the unit alone is what a cut on the way back leaves
		m.h.set("findmnt-all", `${MOUNTS.join("\n")}\n`);
		expect(check().status).toBe(0);
		writeFileSync(
			join(units, "containerd.service.d/60-neo-docker-store.conf"),
			"",
		);
		m.h.set(
			"findmnt-all",
			`${[...MOUNTS, "/var/lib/containerd /dev/sdb1[/neod/docker/containerd] ext4"].join("\n")}\n`,
		);
		const r = check();
		expect(r.status).toBe(1);
		const p = problems(r.stdout);
		expect(p).toContain("Docker's images are on a data disk of neod");
		expect(p).toContain("Move them back to the system disk first");
		expect(p).not.toContain("single root file system");
	});

	test("copy and cutover refuse it too, before anything is written or stopped", () => {
		m = moveHost();
		m.prepare("plain");
		// a finished copy first (cutover needs one), then the data disk appears
		const done = m.run(["copy"]);
		expect(done.status, done.stdout + done.stderr).toBe(0);
		m.h.set("findmnt-all", `${MOUNTS.join("\n")}\n/srv /dev/sdb1 ext4\n`);
		const before = m.h.calls().length;
		for (const cmd of ["copy", "cutover"]) {
			const r = m.run([cmd], ["stop neod and move"]);
			expect(r.status, `${cmd}: ${r.stdout}${r.stderr}`).toBe(1);
			expect(r.stdout + r.stderr, cmd).toContain("/srv (/dev/sdb1)");
		}
		expect(
			m.h
				.calls()
				.slice(before)
				.filter((c) => /^(rsync|systemctl stop|virsh shutdown|mount )/.test(c)),
		).toEqual([]);
	});
});

describe("12 to 14: jobs, the estimate and /boot", () => {
	test("a running job is a note for check and a problem for cutover", () => {
		m = moveHost();
		m.h.set("jobs", "neo-job-1.service loaded active running x\n");
		expect(check().stdout).toContain("note: these neod jobs are running");
		const cut = m.call(`move_check ${OLD} ${NEW} plain cutover`);
		expect(problems(cut.stdout)).toContain("neod jobs are running");
	});

	test("/boot as a partition of another disk is a problem; as a folder or a partition of --from it is fine", () => {
		m = moveHost();
		m.h.set("findmnt-T/TARGET_boot", "/boot");
		m.h.set("findmnt/SOURCE_boot", "/dev/nvme0n1p9");
		m.h.set("lsblk/nvme0n1p9.PKNAME", "nvme0n1");
		expect(problems(check().stdout)).toContain(
			"that is not on a plain partition of --from",
		);
		m = moveHost();
		m.h.set("findmnt-T/TARGET_boot", "/boot");
		m.h.set("findmnt/SOURCE_boot", "/dev/sda1");
		m.h.set("lsblk/sda1.PKNAME", "sda");
		expect(check().stdout).toContain(
			"/boot is the partition /dev/sda1 of the old disk",
		);
		m = moveHost();
		expect(check().stdout).toContain("/boot is a folder on /");
	});
});
