import { describe, expect, it } from "vitest";
import {
	DataDiskEraseArgs,
	DataDiskName,
	DataDiskUnlockArgs,
	DataFsUuid,
	DataSlot,
	dataDiskBindProblem,
	dataDiskPath,
	dataDiskUnit,
	erasePhrase,
} from "./data-disks.js";
import { HELPER_OPS } from "./helper.js";

describe("data disk shapes", () => {
	it("has eight slots and nothing else", () => {
		expect(DataSlot.safeParse("disk8").success).toBe(true);
		for (const bad of ["disk0", "disk9", "disk1/..", "disk10", ""])
			expect(DataSlot.safeParse(bad).success, bad).toBe(false);
		expect(dataDiskPath("disk2")).toBe("/srv/disks/disk2");
		expect(dataDiskUnit("disk2")).toBe("srv-disks-disk2.mount");
	});

	it("takes only the file system id ext4 and xfs write", () => {
		expect(
			DataFsUuid.safeParse("0f0e0d0c-1111-2222-3333-444455556666").success,
		).toBe(true);
		for (const bad of [
			"5E2A-1B7C",
			"0f0e0d0c-1111-2222-3333-444455556666\n",
			"../0f0e0d0c-1111-2222-3333-444455556666",
		])
			expect(DataFsUuid.safeParse(bad).success, bad).toBe(false);
	});

	it("takes a plain name of at most 32 characters", () => {
		expect(DataDiskName.parse(" Photos (2019) ")).toBe("Photos (2019)");
		expect(DataDiskName.safeParse("Büro Daten").success).toBe(true);
		for (const bad of ["", "   ", "a/b", "a\nb", "x".repeat(33), "<b>"])
			expect(DataDiskName.safeParse(bad).success, JSON.stringify(bad)).toBe(
				false,
			);
	});

	it("asks for the word erase for every drive that is not blank", () => {
		const table = { path: "/dev/sdb", table: "gpt", partitions: [] };
		expect(erasePhrase(table)).toBe("erase sdb");
		expect(
			erasePhrase({ path: "/dev/sdb", table: null, partitions: [{}] }),
		).toBe("erase sdb");
		expect(
			erasePhrase({ path: "/dev/nvme1n1", table: null, partitions: [] }),
		).toBe("nvme1n1");
	});
});

describe("the folders of a data disk an app may have", () => {
	it("a folder of the owner's, also one whose name only begins like neod's", () => {
		for (const path of [
			"/srv/disks/disk1/films",
			"/srv/disks/disk8/a/neod/b",
			"/srv/disks/disk1/neod-old",
			"/srv/disksy",
			"/srv/data",
		])
			expect(dataDiskBindProblem(path), path).toBeNull();
	});

	it("never the whole disk, the folder of the disks, the marker or what neod keeps there", () => {
		for (const path of [
			"/srv/disks",
			"/srv/disks/",
			"/srv/disks/disk1",
			"/srv/disks/disk1/",
			"/srv/disks/disk1/films/..",
			"//srv//disks/./disk2",
		])
			expect(dataDiskBindProblem(path), path).toMatch(/not the whole disk/);
		for (const path of [
			"/srv/disks/disk1/neod",
			"/srv/disks/disk1/neod/apps/blog/vol-db-01234567.1",
			"/srv/disks/disk3/films/../neod/drop",
			"/srv/disks/disk1/.neod-disk",
		])
			expect(dataDiskBindProblem(path), path).toMatch(/keeps its own things/);
		for (const path of ["/srv/disks/disk9/x", "/srv/disks/other"])
			expect(dataDiskBindProblem(path), path).toMatch(/no data disk/);
	});
});

describe("an encrypted data disk", () => {
	const at = {
		driveId: "ATA_ST4000-ZW60",
		expect: "0".repeat(32),
		slot: "disk1",
	};

	it("is not something the caller can ask for or against", () => {
		const args = { ...at, holdsFiles: true, label: "" };
		expect(DataDiskEraseArgs.safeParse(args).success).toBe(true);
		for (const encrypted of [true, false])
			expect(DataDiskEraseArgs.safeParse({ ...args, encrypted }).success).toBe(
				false,
			);
	});

	it("is unlocked without a key in the request, and with which file system may be in it", () => {
		const args = { ...at, partition: "/dev/sdb1", fits: { not: [] } };
		expect(DataDiskUnlockArgs.safeParse(args).success).toBe(true);
		for (const fits of [undefined, {}, { only: null }, { only: "x" }])
			expect(DataDiskUnlockArgs.safeParse({ ...args, fits }).success).toBe(
				false,
			);
		for (const more of [{ key: "x" }, { recoveryKey: "x" }])
			expect(DataDiskUnlockArgs.safeParse({ ...args, ...more }).success).toBe(
				false,
			);
	});
});

describe("the time an attach may take", () => {
	it("is longer than its steps together", () => {
		const minute = 60_000;
		// An xfs disk with a log left: the check, the mount that replays and the check again, and the mount of the slot.
		const longest = (30 + 10 + 30 + 3) * minute;
		expect(HELPER_OPS["datadisk.attach"].timeoutMs).toBeGreaterThanOrEqual(
			longest + 15 * minute,
		);
	});
});
