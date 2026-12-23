import { describe, expect, test } from "vitest";
import {
	BackupFolder,
	BackupManifest,
	BackupRunInput,
	BackupSchedule,
	DEFAULT_RETENTION,
	FirmwareFile,
	RestoreInput,
	RetentionPolicy,
} from "./backups.js";
import { HELPER_OPS, helperLargeOps, helperRequestMaxBytes } from "./helper.js";

const UUID = "6f1d1c52-0f0b-4c35-8f0e-4d7d2f6a0a02";
const SHA = "a".repeat(64);

const manifest = () => ({
	v: 1,
	machine: {
		uuid: UUID,
		name: "win11",
		title: null,
		preset: "windows11",
		arch: "x86_64",
		firmware: "uefi-secure",
		tpm: true,
	},
	createdAt: 1,
	neoVersion: "1",
	consistent: "stopped",
	disks: [
		{
			target: "vda",
			file: "vda.qcow2",
			format: "qcow2",
			pool: "neo-vms",
			virtualSize: 1,
			bytes: 1,
			sha256: SHA,
		},
	],
	excluded: [{ target: "vdb", pool: "neo-vms", virtualSize: 5 }],
	domainXml: { file: "domain.xml", sha256: SHA },
	nvram: { file: "nvram.qcow2", sha256: SHA },
	tpm: {
		files: [
			{ name: "tpm2-00.permall", file: "tpm/tpm2-00.permall", sha256: SHA },
		],
	},
	firmwareEncrypted: false,
	keyFingerprint: null,
});

describe("backup schemas", () => {
	test("a manifest round-trips and records each disk's pool and the excluded disks", () => {
		const parsed = BackupManifest.parse(manifest());
		expect(parsed.disks[0]?.pool).toBe("neo-vms");
		expect(parsed.excluded[0]).toEqual({
			target: "vdb",
			pool: "neo-vms",
			virtualSize: 5,
		});
	});

	test("a manifest with an unknown field, a path out of the folder or a short hash is refused", () => {
		expect(BackupManifest.safeParse({ ...manifest(), key: "x" }).success).toBe(
			false,
		);
		const bad = manifest();
		bad.disks[0] = {
			...(bad.disks[0] as object),
			file: "../vda.qcow2",
		} as never;
		expect(BackupManifest.safeParse(bad).success).toBe(false);
		const short = manifest();
		short.domainXml.sha256 = "abc";
		expect(BackupManifest.safeParse(short).success).toBe(false);
	});

	test("a disk target of a manifest is a guest device name: the volume names a restore makes never carry anything else (review, could not verify)", () => {
		for (const target of [
			"../x",
			"vda/../../etc",
			"vd a",
			"vda.qcow2",
			"",
			"VDA",
			"vda;rm",
			"a".repeat(40),
		]) {
			const bad = manifest();
			bad.disks[0] = { ...(bad.disks[0] as object), target } as never;
			expect(BackupManifest.safeParse(bad).success, target).toBe(false);
			const excluded = manifest();
			excluded.excluded[0] = {
				...(excluded.excluded[0] as object),
				target,
			} as never;
			expect(BackupManifest.safeParse(excluded).success, target).toBe(false);
		}
	});

	test("a backup folder is never the share itself or a path that leaves it", () => {
		for (const bad of ["", "..", "a/../b", "/x", "a//b", "a;b"])
			expect(BackupFolder.safeParse(bad).success, bad).toBe(false);
		expect(BackupFolder.safeParse("neo-backups/vms").success).toBe(true);
	});

	test("schedules and retention have bounds", () => {
		const target = { mount: "nas", folder: "neo-backups/vms" };
		const ok = {
			enabled: true,
			at: "03:30",
			days: [],
			target,
			encryptFirmware: false,
			excludeDisks: [],
		};
		expect(BackupSchedule.safeParse(ok).success).toBe(true);
		for (const at of ["3:30", "24:00", "03:60", "03:30:00"])
			expect(BackupSchedule.safeParse({ ...ok, at }).success, at).toBe(false);
		expect(
			BackupSchedule.safeParse({ ...ok, days: ["mon", "noday"] }).success,
		).toBe(false);
		expect(RetentionPolicy.safeParse(DEFAULT_RETENTION).success).toBe(true);
		expect(
			RetentionPolicy.safeParse({ daily: 61, weekly: 0, monthly: 0 }).success,
		).toBe(false);
		expect(
			RetentionPolicy.safeParse({ daily: -1, weekly: 0, monthly: 0 }).success,
		).toBe(false);
	});

	test("a run names disks to leave out", () => {
		expect(
			BackupRunInput.safeParse({ name: "vm", excludeDisks: ["vdb"] }).success,
		).toBe(true);
		expect(
			BackupRunInput.safeParse({ name: "vm", excludeDisks: ["../x"] }).success,
		).toBe(false);
	});

	test("restore as new names a valid machine, over the machine needs the typed name", () => {
		const base = { backupId: "abcdefghijkl", opId: crypto.randomUUID() };
		expect(
			RestoreInput.safeParse({
				...base,
				mode: "new",
				name: "restored",
				startAfter: false,
			}).success,
		).toBe(true);
		expect(
			RestoreInput.safeParse({
				...base,
				mode: "new",
				name: "Bad Name",
				startAfter: false,
			}).success,
		).toBe(false);
		expect(
			RestoreInput.safeParse({
				...base,
				mode: "overwrite",
				safetySnapshot: true,
			}).success,
		).toBe(false);
		const parsed = RestoreInput.parse({
			...base,
			mode: "overwrite",
			confirmName: "x",
			safetySnapshot: true,
		});
		expect(parsed.firmware).toBe("restore");
	});

	test("firmware file names are plain and data is base64", () => {
		for (const name of ["../x", "a/b", ".hidden", "a b", "", "x".repeat(65)])
			expect(FirmwareFile.safeParse({ name, data: "AA==" }).success, name).toBe(
				false,
			);
		expect(
			FirmwareFile.safeParse({ name: "tpm2-00.permall", data: "not base64!" })
				.success,
		).toBe(false);
	});

	test("only the firmware write may exceed the common request size", () => {
		expect(helperLargeOps()).toEqual(["vm.firmware.write"]);
		expect(helperRequestMaxBytes("vm.firmware.write")).toBeGreaterThan(
			helperRequestMaxBytes("helper.ping"),
		);
		expect(Object.keys(HELPER_OPS)).toContain("vm.firmware.read");
	});
});
