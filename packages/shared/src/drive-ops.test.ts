import { describe, expect, test } from "vitest";
import {
	DRIVE_PART_MIN_BYTES,
	DriveEjectArgs,
	DriveFormatArgs,
	DriveFormatInput,
	DriveMountArgs,
	DrivePartitionArgs,
	DrivePartitionInput,
	driveLabelAllowed,
	driveLabelFits,
	driveLabelProblem,
	driveLayoutDigest,
	partitionFit,
} from "./drives.js";
import { HELPER_OPS, helperOpTimeoutMs } from "./helper.js";

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
/** Any digest: 32 lower-case hex characters. */
const DIGEST = "0123456789abcdef0123456789abcdef";

describe("the layout digest the owner's page pins", () => {
	const stick = () => ({
		id: "SanDisk_Ultra_Fit-4C530001-34359738368",
		path: "/dev/sdc",
		sizeBytes: 32 * GIB,
		model: "Ultra Fit",
		vendor: "SanDisk",
		serial: "4C530001",
		table: "gpt" as const,
		tableId: "1111-aaaa",
		partitions: [
			{
				path: "/dev/sdc1",
				number: 1,
				start: MIB,
				sizeBytes: 16 * GIB,
				uuid: "5E2A-1B7C",
				label: "TRAVEL",
				fsType: "exfat",
				mountpoints: [] as string[],
				usedBytes: null as number | null,
				use: [] as string[],
			},
			{
				path: "/dev/sdc2",
				number: 2,
				start: 17 * GIB,
				sizeBytes: 15 * GIB,
				uuid: "aaaa-bbbb",
				label: "notes",
				fsType: "ext4",
				mountpoints: [] as string[],
				usedBytes: null as number | null,
				use: [] as string[],
			},
		],
	});

	test("is 32 hex characters and the same for the same facts", () => {
		expect(driveLayoutDigest(stick())).toMatch(/^[0-9a-f]{32}$/);
		expect(driveLayoutDigest(stick())).toBe(driveLayoutDigest(stick()));
	});

	test("a drive of the same size and name with another partition table id is another digest", () => {
		const other = { ...stick(), tableId: "2222-bbbb" };
		expect(driveLayoutDigest(other)).not.toBe(driveLayoutDigest(stick()));
	});

	test("every fact the owner looked at pins the medium", () => {
		const base = driveLayoutDigest(stick());
		const changed: Record<string, ReturnType<typeof stick>> = {};
		const make = (
			name: string,
			edit: (d: ReturnType<typeof stick>) => void,
		) => {
			const d = stick();
			edit(d);
			changed[name] = d;
		};
		make("size", (d) => {
			d.sizeBytes += MIB;
		});
		make("serial", (d) => {
			d.serial = "4C530002";
		});
		make("model", (d) => {
			d.model = "Other";
		});
		make("path", (d) => {
			d.path = "/dev/sdd";
		});
		make("no table id", (d) => {
			d.tableId = null as never;
		});
		make("partition uuid", (d) => {
			(d.partitions[1] as { uuid: string }).uuid = "cccc-dddd";
		});
		make("partition start", (d) => {
			(d.partitions[1] as { start: number }).start += MIB;
		});
		make("partition size", (d) => {
			(d.partitions[1] as { sizeBytes: number }).sizeBytes -= MIB;
		});
		make("partition path", (d) => {
			(d.partitions[1] as { path: string }).path = "/dev/sdc3";
		});
		make("partition removed", (d) => {
			d.partitions.pop();
		});
		for (const [name, drive] of Object.entries(changed))
			expect(driveLayoutDigest(drive), name).not.toBe(base);
	});

	test("what changes without the medium changing does not (mounts, usage, label)", () => {
		const base = driveLayoutDigest(stick());
		const d = stick();
		for (const p of d.partitions) {
			p.mountpoints = ["/media/neo/TRAVEL"];
			p.usedBytes = 123;
			p.use = ["mounted"];
		}
		(d.partitions[0] as { label: string }).label = "RENAMED";
		expect(driveLayoutDigest(d)).toBe(base);
	});

	test("an older answer without a table id still has a digest", () => {
		const { tableId: _drop, ...older } = stick();
		expect(driveLayoutDigest(older)).toMatch(/^[0-9a-f]{32}$/);
	});

	test("a drive's operations take the digest as `expect`, in the same shape and nothing else", () => {
		const m = { partition: "/dev/sdb1", driveId: "d1" };
		expect(DriveMountArgs.safeParse(m).success).toBe(false);
		expect(DriveMountArgs.safeParse({ ...m, expect: "xyz" }).success).toBe(
			false,
		);
		expect(
			DriveMountArgs.safeParse({ ...m, expect: DIGEST.toUpperCase() }).success,
		).toBe(false);
		expect(DriveMountArgs.safeParse({ ...m, expect: DIGEST }).success).toBe(
			true,
		);
		expect(DriveEjectArgs.safeParse({ driveId: "d1" }).success).toBe(false);
		expect(
			DriveFormatInput.safeParse({
				target: "/dev/sdb",
				driveId: "d1",
				fs: "ext4",
				label: "",
				confirm: "sdb",
			}).success,
		).toBe(false);
		expect(
			DrivePartitionInput.safeParse({
				driveId: "d1",
				table: "gpt",
				parts: [{ sizeBytes: "rest", fs: "ext4", label: "" }],
				confirm: "sdb",
			}).success,
		).toBe(false);
	});
});

describe("drive operation arguments", () => {
	test("a partition path is /dev/<name> only", () => {
		for (const partition of ["/dev/sdb1", "/dev/nvme0n1p2", "/dev/mmcblk0p1"])
			expect(
				DriveMountArgs.safeParse({
					partition,
					driveId: "wwn-abc",
					expect: DIGEST,
				}).success,
				partition,
			).toBe(true);
		for (const partition of [
			"sdb1",
			"/dev/",
			"/dev/../etc/passwd",
			"/dev/..",
			"/dev/.hidden",
			"/dev/mapper/x",
			"/dev/sdb1 ",
			"/dev/sdb1\n",
			"/dev/sdb1;ls",
			"/etc/passwd",
			"/dev/-rf",
			`/dev/${"a".repeat(65)}`,
		])
			expect(
				DriveMountArgs.safeParse({
					partition,
					driveId: "wwn-abc",
					expect: DIGEST,
				}).success,
				partition,
			).toBe(false);
	});

	test("the drive id keeps the DriveId alphabet and unknown keys are refused", () => {
		expect(
			DriveEjectArgs.safeParse({ driveId: "a b", expect: DIGEST }).success,
		).toBe(false);
		expect(
			DriveEjectArgs.safeParse({ driveId: "../x", expect: DIGEST }).success,
		).toBe(false);
		expect(
			DriveEjectArgs.safeParse({ driveId: "ok-1", expect: DIGEST, extra: 1 })
				.success,
		).toBe(false);
		expect(
			DriveEjectArgs.safeParse({ driveId: "ok-1", expect: DIGEST }).success,
		).toBe(true);
	});

	test("a label is plain text of the right length for its file system", () => {
		const base = { target: "/dev/sdb", driveId: "d1", expect: DIGEST };
		expect(
			DriveFormatArgs.safeParse({ ...base, fs: "ext4", label: "backup-1" })
				.success,
		).toBe(true);
		expect(
			DriveFormatArgs.safeParse({ ...base, fs: "ext4", label: "" }).success,
		).toBe(true);
		for (const label of [
			"a\nb",
			"a\u0000b",
			"-rf",
			"a b",
			"é",
			"a‮b",
			"x".repeat(17),
		])
			expect(
				DriveFormatArgs.safeParse({ ...base, fs: "ext4", label }).success,
				JSON.stringify(label),
			).toBe(false);
		expect(driveLabelFits("ext4", "x".repeat(16))).toBe(true);
		// exfatprogs (Debian 13) holds 11 UTF-16 characters and dies on a longer label after wipefs has cleared the drive
		expect(driveLabelFits("exfat", "x".repeat(11))).toBe(true);
		expect(driveLabelFits("exfat", "x".repeat(12))).toBe(false);
		expect(
			DriveFormatArgs.safeParse({
				...base,
				fs: "exfat",
				label: "HOLIDAY-2026",
			}).success,
		).toBe(false);
		expect(driveLabelFits("vfat", "x".repeat(11))).toBe(true);
		expect(driveLabelFits("vfat", "x".repeat(12))).toBe(false);
		expect(
			DriveFormatArgs.safeParse({ ...base, fs: "vfat", label: "x".repeat(12) })
				.success,
		).toBe(false);
	});

	test("a FAT32 label has no dot (or anything else mkfs.fat refuses), the other file systems keep the dot", () => {
		const base = { target: "/dev/sdb", driveId: "d1", expect: DIGEST };
		for (const label of ["MY.DISK", "A.", "a.b.c"]) {
			expect(driveLabelAllowed("vfat", label), label).toBe(false);
			expect(
				DriveFormatArgs.safeParse({ ...base, fs: "vfat", label }).success,
				label,
			).toBe(false);
			expect(
				DriveFormatInput.safeParse({
					...base,
					fs: "vfat",
					label,
					confirm: "sdb",
				}).success,
				label,
			).toBe(false);
			expect(
				DrivePartitionArgs.safeParse({
					driveId: "d1",
					expect: DIGEST,
					table: "gpt",
					parts: [{ sizeBytes: "rest", fs: "vfat", label }],
				}).success,
				label,
			).toBe(false);
			for (const fs of ["ext4", "exfat"] as const) {
				expect(driveLabelAllowed(fs, label), `${fs} ${label}`).toBe(true);
				expect(
					DriveFormatArgs.safeParse({ ...base, fs, label }).success,
					`${fs} ${label}`,
				).toBe(true);
			}
		}
		for (const label of ["", "MY_DISK", "my-disk", "DISK1"]) {
			expect(driveLabelAllowed("vfat", label), label).toBe(true);
			expect(
				DriveFormatArgs.safeParse({ ...base, fs: "vfat", label }).success,
				label,
			).toBe(true);
		}
		expect(driveLabelProblem("vfat", "MY.DISK")).toMatch(/dot/i);
		expect(driveLabelProblem("vfat", "x".repeat(12))).toMatch(/at most 11/);
		expect(driveLabelProblem("vfat", "MY_DISK")).toBeNull();
	});

	test("only ext4, exfat and vfat", () => {
		const base = {
			target: "/dev/sdb",
			driveId: "d1",
			expect: DIGEST,
			label: "",
		};
		for (const fs of ["ntfs", "xfs", "btrfs", "swap", "ext3", ""])
			expect(DriveFormatArgs.safeParse({ ...base, fs }).success, fs).toBe(
				false,
			);
	});

	test("the typed device name is part of the input of the server, not of the helper", () => {
		const base = {
			target: "/dev/sdb",
			driveId: "d1",
			expect: DIGEST,
			fs: "ext4",
			label: "",
		};
		expect(
			DriveFormatInput.safeParse({ ...base, confirm: "sdb" }).success,
		).toBe(true);
		expect(DriveFormatInput.safeParse(base).success).toBe(false);
		expect(DriveFormatArgs.safeParse({ ...base, confirm: "sdb" }).success).toBe(
			false,
		);
	});
});

describe("partition arguments", () => {
	const part = (sizeBytes: number | "rest", fs = "ext4", label = "") => ({
		sizeBytes,
		fs,
		label,
	});
	const ok = (parts: unknown[]) =>
		DrivePartitionArgs.safeParse({
			driveId: "d1",
			expect: DIGEST,
			table: "gpt",
			parts,
		});

	test("one to four partitions, gpt only", () => {
		expect(ok([part("rest")]).success).toBe(true);
		expect(ok([part(GIB), part(GIB), part(GIB), part("rest")]).success).toBe(
			true,
		);
		expect(ok([]).success).toBe(false);
		expect(ok(Array.from({ length: 5 }, () => part(GIB))).success).toBe(false);
		expect(
			DrivePartitionArgs.safeParse({
				driveId: "d1",
				expect: DIGEST,
				table: "dos",
				parts: [part("rest")],
			}).success,
		).toBe(false);
	});

	test("sizes are whole MiB, at least the minimum, and only the last may be the rest", () => {
		expect(ok([part(GIB + 1), part("rest")]).success).toBe(false);
		expect(ok([part(DRIVE_PART_MIN_BYTES - MIB), part("rest")]).success).toBe(
			false,
		);
		expect(ok([part(DRIVE_PART_MIN_BYTES), part("rest")]).success).toBe(true);
		expect(ok([part("rest"), part(GIB)]).success).toBe(false);
		expect(ok([part(-MIB)]).success).toBe(false);
		expect(ok([part(1.5 * MIB)]).success).toBe(false);
	});

	test("labels and file systems are checked per partition", () => {
		expect(ok([part(GIB, "vfat", "x".repeat(12)), part("rest")]).success).toBe(
			false,
		);
		expect(ok([part(GIB, "ntfs"), part("rest")]).success).toBe(false);
		expect(ok([part(GIB, "exfat", "TRAVEL"), part("rest")]).success).toBe(true);
	});

	test("the server input adds the typed name", () => {
		expect(
			DrivePartitionInput.safeParse({
				driveId: "d1",
				expect: DIGEST,
				table: "gpt",
				parts: [part("rest")],
				confirm: "sdb",
			}).success,
		).toBe(true);
		expect(
			DrivePartitionInput.safeParse({
				driveId: "d1",
				expect: DIGEST,
				table: "gpt",
				parts: [part("rest")],
			}).success,
		).toBe(false);
	});
});

describe("partitionFit", () => {
	test("sizes sum below the disk, less 1 MiB at both ends", () => {
		const total = 100 * GIB;
		const fit = partitionFit(total, [
			{ sizeBytes: 10 * GIB },
			{ sizeBytes: "rest" },
		]);
		expect(fit).toEqual({
			ok: true,
			sizes: [10 * GIB, total - 2 * MIB - 10 * GIB],
		});
	});

	test("refuses a sum that is larger than the disk", () => {
		const total = 10 * GIB;
		expect(
			partitionFit(total, [{ sizeBytes: 6 * GIB }, { sizeBytes: 6 * GIB }]).ok,
		).toBe(false);
		expect(partitionFit(total, [{ sizeBytes: total }]).ok).toBe(false);
		expect(partitionFit(total, [{ sizeBytes: total - 2 * MIB }]).ok).toBe(true);
	});

	test("refuses a rest that is smaller than the minimum", () => {
		const total = 10 * GIB;
		expect(
			partitionFit(total, [
				{ sizeBytes: total - 2 * MIB - MIB },
				{ sizeBytes: "rest" },
			]).ok,
		).toBe(false);
	});

	test("the drive operations are in the allow-list with their own timers", () => {
		for (const op of [
			"drive.mount",
			"drive.unmount",
			"drive.eject",
			"drive.format",
			"drive.partition",
		] as const) {
			expect(HELPER_OPS[op], op).toBeDefined();
			expect(helperOpTimeoutMs(op), op).toBeGreaterThan(30_000);
		}
	});
});
