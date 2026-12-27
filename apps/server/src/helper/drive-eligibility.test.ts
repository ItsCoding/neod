import type { DrivePartition, DriveUse } from "@neo/shared";
import { describe, expect, it } from "vitest";
import {
	type DriveFacts,
	type DriveForEligibility,
	eligibility,
	NO_FACTS,
	usesOf,
} from "./drive-eligibility.js";

const partition = (
	use: DriveUse[] = [],
	mountpoints: string[] = [],
): DrivePartition => ({
	path: "/dev/sdb1",
	number: 1,
	start: 1_048_576,
	sizeBytes: 1_000_000_000,
	fsType: "ext4",
	label: null,
	uuid: null,
	mountpoints,
	usedBytes: null,
	use,
});

const drive = (
	over: Partial<DriveForEligibility> = {},
): DriveForEligibility => ({
	path: "/dev/sdb",
	sizeBytes: 2_000_000_000,
	readOnly: false,
	removable: false,
	partitions: [],
	use: [],
	...over,
});

const facts = (over: Partial<DriveFacts> = {}): DriveFacts => ({
	...NO_FACTS,
	...over,
});

describe("eligibility", () => {
	it.each<[string, DriveForEligibility, Partial<DriveFacts>, string | null]>([
		["an empty internal disk", drive(), {}, null],
		[
			"an internal disk with an unused partition",
			drive({ partitions: [partition()] }),
			{},
			null,
		],
		[
			"a removable stick, unused",
			drive({ removable: true, partitions: [partition()] }),
			{},
			null,
		],
		[
			"a removable stick with no partition table",
			drive({ removable: true }),
			{},
			null,
		],
		[
			"the system disk (use)",
			drive({
				use: ["system", "mounted"],
				partitions: [partition(["system", "mounted"], ["/"])],
			}),
			{},
			"Holds the system",
		],
		[
			"the system disk (facts only)",
			drive(),
			{ systemDisks: ["/dev/sdb"] },
			"Holds the system",
		],
		[
			"a removable drive that holds the system",
			drive({ removable: true, use: ["system"] }),
			{},
			"Holds the system",
		],
		[
			"a data disk that is mounted",
			drive({
				use: ["data-disk", "mounted"],
				partitions: [partition(["mounted"], ["/srv/disks/disk1"])],
			}),
			{},
			"A data disk of neod",
		],
		[
			"a removable data disk that is not mounted",
			drive({ removable: true, use: ["data-disk"] }),
			{},
			"A data disk of neod",
		],
		[
			"neod's data (use)",
			drive({ use: ["neo-state"] }),
			{},
			"Holds neod's own data",
		],
		[
			"neod's data (facts only)",
			drive(),
			{ stateDisks: ["/dev/sdb"] },
			"Holds neod's own data",
		],
		[
			"the pool of the machines (use)",
			drive({ use: ["vm-pool"] }),
			{},
			"Holds the disks of the machines",
		],
		[
			"the pool of the machines (facts only)",
			drive(),
			{ poolDisks: ["/dev/sdb"] },
			"Holds the disks of the machines",
		],
		[
			"a partition mounted at /srv",
			drive({ partitions: [partition(["mounted"], ["/srv/data", "/srv"])] }),
			{},
			"A partition is mounted at /srv",
		],
		[
			"a mounted removable stick",
			drive({
				removable: true,
				partitions: [partition(["mounted"], ["/media/neo/STICK"])],
			}),
			{},
			"A partition is mounted at /media/neo/STICK",
		],
		[
			"a mounted use with no mount point listed",
			drive({ use: ["mounted"] }),
			{},
			"A partition of it is mounted",
		],
		["a NAS bind", drive({ use: ["nas"] }), {}, "A partition of it is mounted"],
		[
			"swap",
			drive({ partitions: [partition(["swap"])] }),
			{},
			"A partition is used as swap",
		],
		[
			"an LVM physical volume",
			drive({ partitions: [partition(["lvm"])] }),
			{},
			"Part of an LVM volume group",
		],
		[
			"a RAID member",
			drive({ partitions: [partition(["raid"])] }),
			{},
			"Part of a RAID array",
		],
		[
			"an open LUKS container",
			drive({ partitions: [partition(["luks"])] }),
			{},
			"An encrypted volume of it is open",
		],
		[
			"a drive another device holds",
			drive(),
			{ heldDisks: ["/dev/sdb"] },
			"Another device uses this drive",
		],
		[
			"a write-protected stick",
			drive({ removable: true, readOnly: true }),
			{},
			"The drive is write protected",
		],
		[
			"a drive with no medium",
			drive({ removable: true, sizeBytes: 0 }),
			{},
			"There is no medium in this drive",
		],
		[
			"any drive when the system's drive is unknown",
			drive(),
			{ systemKnown: false },
			"neod cannot tell which drive holds the system",
		],
	])("%s", (_name, d, over, reason) => {
		expect(eligibility(d, facts(over))).toEqual({
			changeable: reason === null,
			lockedReason: reason,
		});
	});

	it("the system outranks every other reason, and a lock is a sentence", () => {
		const d = drive({
			removable: true,
			readOnly: true,
			use: [
				"system",
				"mounted",
				"swap",
				"lvm",
				"raid",
				"luks",
				"neo-state",
				"vm-pool",
				"nas",
			],
		});
		expect(eligibility(d, facts()).lockedReason).toBe("Holds the system");
	});

	it("a fact about another drive changes nothing", () => {
		expect(
			eligibility(
				drive(),
				facts({
					systemDisks: ["/dev/sda"],
					stateDisks: ["/dev/sda"],
					poolDisks: ["/dev/sdc"],
					heldDisks: ["/dev/sdd"],
				}),
			),
		).toEqual({ changeable: true, lockedReason: null });
	});

	it("is a pure function of its two arguments", () => {
		const d = drive({ partitions: [partition(["lvm"])] });
		const before = JSON.stringify(d);
		const a = eligibility(d, facts());
		const b = eligibility(d, facts());
		expect(a).toEqual(b);
		expect(JSON.stringify(d)).toBe(before);
	});

	it("usesOf joins the uses of the drive and of its partitions", () => {
		expect(
			[
				...usesOf(
					drive({
						use: ["lvm"],
						partitions: [partition(["swap"]), partition(["lvm", "raid"])],
					}),
				),
			].sort(),
		).toEqual(["lvm", "raid", "swap"]);
	});
});

describe("eligibility: a system move and an encryption in progress", () => {
	const kept = {
		keptDisks: ["/dev/sdb"],
		keptReason: "The old system disk: the way back until 2026-12-28",
	};
	const target = {
		moveTargetDisks: ["/dev/sdb"],
		moveTargetReason: "Being prepared as the new system disk",
	};

	it("the old system disk is locked with the date of the way back", () => {
		expect(eligibility(drive(), facts(kept))).toEqual({
			changeable: false,
			lockedReason: "The old system disk: the way back until 2026-12-28",
		});
		expect(
			eligibility(drive({ use: ["old-system"] }), facts()).lockedReason,
		).toBe("The old system disk: the way back");
	});

	it("the new system disk is locked while it is prepared and after the way back", () => {
		expect(eligibility(drive(), facts(target)).lockedReason).toBe(
			"Being prepared as the new system disk",
		);
		expect(
			eligibility(
				drive(),
				facts({
					moveTargetDisks: ["/dev/sdb"],
					moveTargetReason:
						"Holds a newer copy of the system (moved 2026-12-21)",
				}),
			).lockedReason,
		).toBe("Holds a newer copy of the system (moved 2026-12-21)");
		expect(
			eligibility(drive({ use: ["move-target"] }), facts()).changeable,
		).toBe(false);
	});

	it("the system comes before the old-system and move-target locks", () => {
		const both = facts({ ...kept, systemDisks: ["/dev/sdb"] });
		expect(eligibility(drive(), both).lockedReason).toBe("Holds the system");
		expect(
			eligibility(drive({ use: ["system", "old-system"] }), facts())
				.lockedReason,
		).toBe("Holds the system");
	});

	it("the state and pool locks come before the move locks", () => {
		expect(
			eligibility(drive(), facts({ ...target, stateDisks: ["/dev/sdb"] }))
				.lockedReason,
		).toBe("Holds neod's own data");
		expect(
			eligibility(drive(), facts({ ...kept, poolDisks: ["/dev/sdb"] }))
				.lockedReason,
		).toBe("Holds the disks of the machines");
	});

	it("another disk is not touched by a kept or target disk elsewhere", () => {
		expect(
			eligibility(drive({ path: "/dev/sdd" }), facts({ ...kept, ...target }))
				.changeable,
		).toBe(true);
	});

	it("a record that cannot be read locks every internal drive, but not a stick", () => {
		const broken = facts({ moveRecordBroken: true });
		expect(eligibility(drive(), broken)).toEqual({
			changeable: false,
			lockedReason:
				"The record of the system move cannot be read (/etc/neo/system-move.json)",
		});
		expect(eligibility(drive({ removable: true }), broken).changeable).toBe(
			true,
		);
		expect(
			eligibility(
				drive(),
				facts({ moveRecordBroken: true, systemDisks: ["/dev/sdb"] }),
			).lockedReason,
		).toBe("Holds the system");
	});

	it("the system disk under an in-place encryption says how far it is", () => {
		const d = drive({ use: ["system", "encrypting"] });
		expect(
			eligibility(
				d,
				facts({ systemDisks: ["/dev/sdb"], encryptingPercent: 42 }),
			).lockedReason,
		).toBe("Being encrypted: 42 %");
		expect(
			eligibility(
				d,
				facts({
					systemDisks: ["/dev/sdb"],
					encryptingPercent: 42,
					encryptingFailed: true,
				}),
			).lockedReason,
		).toBe("Encryption stopped at 42 %");
		// still locked when the percentage is unknown
		expect(eligibility(d, facts({ systemDisks: ["/dev/sdb"] }))).toEqual({
			changeable: false,
			lockedReason: "Holds the system",
		});
	});
});
