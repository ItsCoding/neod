import { rmSync } from "node:fs";
import { afterEach, describe, expect, test } from "vitest";
import {
	BLOCK_SIZE,
	DISK,
	ESP_DEV,
	InplaceHost,
	neoDb,
	ROOT_DEV,
} from "./preboot-inplace-fixture.js";
import { otherBoxStack } from "./conversion-visit.js";

// `neo-preboot inplace check` (plan T29): read-only, every check one case. The disk is a set of stand-in answers (tests/unit-scripts/bin/preboot-inplace).

let h: InplaceHost;
afterEach(() => h?.cleanup());

const check = (extra: string[] = []) =>
	h.run(["inplace", "check", "--root-part", ROOT_DEV, ...extra]);

function refuses(r: { status: number | null; stderr: string }, text: string) {
	expect(r.status, r.stderr).toBe(1);
	expect(r.stderr).toContain("problem:");
	expect(r.stderr).toContain(text);
}

describe("inplace check", () => {
	test("a healthy host passes, writes nothing and prints the notes", () => {
		h = new InplaceHost();
		const before = h.fingerprint();
		const r = check();
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout).toContain("no problem found");
		expect(r.stdout).toContain("the split is needed");
		expect(r.stderr).toContain("power on after an AC loss");
		expect(r.stderr).toContain("UPS");
		expect(r.stderr).toMatch(/used \/ 150 MB\/s: roughly \d+ minutes/);
		expect(r.stderr).not.toContain("problem:");
		expect(h.fingerprint()).toBe(before);
		// it never calls anything that changes a disk
		const changing = h
			.calls()
			.filter((c) =>
				/^(sfdisk|mkfs|wipefs|resize2fs [^-]|e2fsck|cryptsetup (luks|reencrypt|open)|mount|update-initramfs)/.test(
					c,
				),
			);
		expect(changing).toEqual([]);
	});

	test("without --root-part, or with a name that is no partition, it refuses", () => {
		h = new InplaceHost();
		expect(h.run(["inplace", "check"]).status).toBe(1);
		const r = h.run(["inplace", "check", "--root-part", "/dev/disk/by-uuid/x"]);
		refuses(r, "not a Linux disk partition name");
	});

	describe("1. the layout", () => {
		test("not booted in UEFI mode", () => {
			h = new InplaceHost();
			h.remove("sys/firmware/efi");
			refuses(check(), "did not boot in UEFI mode");
		});
		test("/ is on another partition than the one named", () => {
			h = new InplaceHost();
			h.out("findmnt", "-no SOURCE /", "/dev/sdb2\n");
			refuses(check(), `/ is not on ${ROOT_DEV}`);
		});
		test("/ is not ext4", () => {
			h = new InplaceHost();
			h.out("findmnt", "-no FSTYPE /", "xfs\n");
			refuses(check(), "is xfs, not ext4");
		});
		test("an LVM or RAID root", () => {
			h = new InplaceHost();
			h.out("lsblk", `-dno TYPE ${ROOT_DEV}`, "lvm\n");
			refuses(check(), "not a plain partition of a disk");
		});
		test("a disk that is not a plain disk", () => {
			h = new InplaceHost();
			h.out("lsblk", `-dno TYPE ${DISK}`, "raid1\n");
			refuses(check(), "not a plain disk");
		});
		test("a partition table that is not GPT", () => {
			h = new InplaceHost();
			h.out("lsblk", `-dno PTTYPE ${DISK}`, "dos\n");
			refuses(check(), "only GPT is supported");
		});
		test("a partition without a PARTUUID", () => {
			h = new InplaceHost();
			h.out("lsblk", `-dno PARTUUID ${ROOT_DEV}`, "\n");
			refuses(check(), "no usable PARTUUID");
		});
	});

	describe("2. the ESP", () => {
		test("no ESP at /boot/efi", () => {
			h = new InplaceHost();
			h.rc("findmnt", "-no FSTYPE,SOURCE /boot/efi", 1);
			h.out("findmnt", "-no FSTYPE,SOURCE /boot/efi", "");
			refuses(check(), "no ESP (vfat) mounted at /boot/efi");
		});
		test("an ESP that is not vfat", () => {
			h = new InplaceHost();
			h.out("findmnt", "-no FSTYPE,SOURCE /boot/efi", `ext4 ${ESP_DEV}\n`);
			refuses(check(), "no ESP (vfat)");
		});
		test("an ESP on a partition of a RAID array of this disk alone", () => {
			h = new InplaceHost();
			h.out("findmnt", "-no FSTYPE,SOURCE /boot/efi", "vfat /dev/md0p1\n");
			h.out("lsblk", "-dno TYPE /dev/md0p1", "part\n");
			h.out(
				"lsblk",
				"-nsrpo NAME,TYPE /dev/md0p1",
				`/dev/md0p1 part\n/dev/md0 raid1\n${DISK} disk\n`,
			);
			h.out(
				"lsblk",
				"-dno PARTUUID /dev/md0p1",
				"5b0c2d9e-1111-4222-8333-944455566677\n",
			);
			refuses(check(), "the ESP /dev/md0p1 is not a plain partition of a disk");
		});
		test("an ESP on another disk", () => {
			h = new InplaceHost();
			h.out("findmnt", "-no FSTYPE,SOURCE /boot/efi", "vfat /dev/sdb1\n");
			h.out(
				"lsblk",
				"-nsrpo NAME,TYPE /dev/sdb1",
				"/dev/sdb1 part\n/dev/sdb disk\n",
			);
			h.out(
				"lsblk",
				"-dno PARTUUID /dev/sdb1",
				"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee\n",
			);
			refuses(
				check(),
				"is not on /dev/sda: this path is for a host with one disk",
			);
		});
	});

	describe("3. /boot", () => {
		test("a /boot partition of its own: the split is not needed", () => {
			h = new InplaceHost({ bootSeparate: true });
			const r = check();
			expect(r.status, r.stderr).toBe(0);
			expect(r.stdout).toContain("the split is not needed");
		});
		test("/boot as a folder of / needs 1 GiB + 32 MiB + 10 % of the used space free", () => {
			h = new InplaceHost();
			// 20 GiB used: 1024 + 32 + 2048 = 3104 MiB needed; 3000 MiB free is not enough
			h.out(
				"df",
				"-B1 --output=avail,used /",
				`Avail Used\n ${3000 * 1048576} ${20 * 1024 ** 3}\n`,
			);
			refuses(check(), "the split needs 3104 MiB");
			h.out(
				"df",
				"-B1 --output=avail,used /",
				`Avail Used\n ${3104 * 1048576} ${20 * 1024 ** 3}\n`,
			);
			expect(check().status).toBe(0);
		});
		test("the free space cannot be read", () => {
			h = new InplaceHost();
			h.out("df", "-B1 --output=avail,used /", "");
			refuses(check(), "free space of / could not be read");
		});
	});

	describe("4. the file system fits after the shrink", () => {
		test("the minimum size is too big for the split", () => {
			h = new InplaceHost();
			// 100 GiB partition: after 1 GiB + 32 MiB the file system may be 98.97 GiB
			h.out(
				"resize2fs",
				`-P ${ROOT_DEV}`,
				`Estimated minimum size of the filesystem: ${(99 * 1024 ** 3) / BLOCK_SIZE}\n`,
			);
			refuses(check(), "the data on / need at least");
		});
		test("a minimum that fits only without the split is fine when /boot is separate", () => {
			h = new InplaceHost({ bootSeparate: true });
			h.out(
				"resize2fs",
				`-P ${ROOT_DEV}`,
				`Estimated minimum size of the filesystem: ${(99.5 * 1024 ** 3) / BLOCK_SIZE}\n`,
			);
			const r = check();
			expect(r.status, r.stderr).toBe(0);
		});
		test("a size that cannot be read", () => {
			h = new InplaceHost();
			h.out("resize2fs", `-P ${ROOT_DEV}`, "garbage\n");
			refuses(
				check(),
				"size of the file system on /dev/sda2 could not be read",
			);
		});
	});

	describe("5. swap", () => {
		test("a swap partition on the disk", () => {
			h = new InplaceHost();
			h.out("lsblk", `-nro FSTYPE ${DISK}`, "vfat\next4\nswap\n");
			refuses(check(), "has a swap partition");
		});
		test("a swap partition early in a long list is still seen (pipefail)", () => {
			h = new InplaceHost();
			h.out(
				"lsblk",
				`-nro FSTYPE ${DISK}`,
				`swap\n${"ext4\n".repeat(100_000)}`,
			);
			refuses(check(), "has a swap partition");
		});

		test("an active swap partition", () => {
			h = new InplaceHost();
			h.out(
				"swapon",
				"--noheadings --raw --show=NAME,TYPE",
				"/dev/sda3 partition\n",
			);
			refuses(check(), "a swap partition is active");
		});
		test("a swap partition in fstab", () => {
			h = new InplaceHost();
			h.put(
				"etc/fstab",
				"UUID=x / ext4 defaults 0 1\nUUID=y none swap sw 0 0\n",
			);
			refuses(check(), "not a file");
		});
		test("a swapfile is fine", () => {
			h = new InplaceHost();
			h.out(
				"swapon",
				"--noheadings --raw --show=NAME,TYPE",
				"/swapfile file\n",
			);
			h.put(
				"etc/fstab",
				"UUID=x / ext4 defaults 0 1\n/swapfile none swap sw 0 0\n",
			);
			const r = check();
			expect(r.status, r.stderr).toBe(0);
		});
	});

	describe("6. no earlier configuration", () => {
		test("a preboot.conf", () => {
			h = new InplaceHost();
			h.put("etc/neo/preboot.conf", "{}\n");
			refuses(check(), "/etc/neo/preboot.conf exists");
		});
		test("a state-lock.conf", () => {
			h = new InplaceHost();
			h.put("etc/neo/state-lock.conf", "x\n");
			refuses(check(), "state-lock.conf exists");
		});
		test("a journal of an unfinished run", () => {
			h = new InplaceHost();
			h.putJournal({ version: 1, step: "split-resizing" });
			refuses(
				check(),
				"an earlier in-place run is not finished (step split-resizing",
			);
		});
		test("a refused earlier request may be asked again", () => {
			h = new InplaceHost();
			h.putJournal({ version: 1, step: "split-refused" });
			expect(check().status).toBe(0);
		});
		test("encrypt wants a finished split, or a /boot of its own", () => {
			h = new InplaceHost();
			refuses(check(["--for", "encrypt"]), "run  neo-preboot inplace split");
			h.putJournal({ version: 1, step: "split-done" });
			refuses(check(["--for", "encrypt"]), "the boot split is not finished");
			h.putJournal({ version: 1, step: "split-finished" });
			h.out("findmnt", "-no SOURCE /boot", "/dev/sda3\n");
			expect(check(["--for", "encrypt"]).status).toBe(0);
		});
	});

	describe("7. the unlock inputs", () => {
		test("no ssh keys for the unlock environment", () => {
			h = new InplaceHost();
			h.remove("etc/neo/preboot/authorized_keys");
			refuses(check(), "run  neo-preboot prepare  first");
		});
	});

	describe("8. backups", () => {
		test("a stack without a backup in 24 hours is a hard problem that says why", () => {
			h = new InplaceHost();
			neoDb(h.path("var/lib/neo/neo.db"), {
				stackBackupAt: Date.now() - 30 * 3_600_000,
			});
			const r = check();
			refuses(r, "no successful backup less than 24 hours old");
			expect(r.stderr).toContain("stack web");
			expect(r.stderr).toContain(
				"rewrites every block of this disk; without a fresh backup off this box a power cut in the wrong second can cost everything",
			);
		});
		test("an app on another computer is not asked for, and is named", () => {
			h = new InplaceHost();
			otherBoxStack(h.path("var/lib/neo/neo.db"));
			const r = check();
			expect(r.status, r.stdout + r.stderr).toBe(0);
			expect(r.stdout).toContain("on another computer");
			expect(r.stdout).toContain("shelf");
		});
		test("a VM without a recent backup", () => {
			h = new InplaceHost();
			neoDb(h.path("var/lib/neo/neo.db"), { vmBackupAt: null });
			const r = check();
			refuses(r, "VM vm");
		});
		test("the backup records cannot be read", () => {
			h = new InplaceHost();
			rmSync(h.path("var/lib/neo/neo.db"));
			refuses(check(), "the backups could not be checked");
		});
		test("a repository that is not on a network share", () => {
			h = new InplaceHost();
			h.put(
				"opt/neo/node/bin/node",
				'#!/bin/sh\ncase "$2" in conversion-check) echo "there is no backup target"; exit 1 ;; esac\nexit 0\n',
				0o755,
			);
			const r = check();
			refuses(r, "the backup repository is not ready or not off this box");
			expect(r.stderr).toContain("there is no backup target");
		});
	});

	describe("9. memory", () => {
		test("less than 1 GiB free", () => {
			h = new InplaceHost();
			h.put("proc/meminfo", "MemTotal: 2000000 kB\nMemAvailable: 900000 kB\n");
			refuses(check(), "less than 1024 MiB of memory are free (878 MiB)");
		});
	});

	test("several problems are all printed, and nothing is written", () => {
		h = new InplaceHost();
		h.remove("sys/firmware/efi");
		h.put("etc/neo/preboot.conf", "{}\n");
		h.put("proc/meminfo", "MemAvailable: 1 kB\n");
		const before = h.fingerprint();
		const r = check();
		expect(r.status).toBe(1);
		expect(r.stderr.match(/^problem:/gm)?.length).toBeGreaterThanOrEqual(3);
		expect(h.fingerprint()).toBe(before);
	});
});
