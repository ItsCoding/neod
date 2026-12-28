import { describe, expect, test } from "vitest";
import { DATA_SLOTS } from "./data-disks.js";
import { FeatureId } from "./features.js";
import {
	CONSOLE_CLOSE,
	ConsoleTicket,
	CreateMachineInput,
	DomainName,
	ExistingMachineName,
	ExpandDiskInput,
	ExportFileName,
	HardwarePatch,
	ImageRef,
	IsoName,
	isNasPool,
	isVmDiskPool,
	MacAddress,
	MachineName,
	type MachinePlace,
	MachinesEvent,
	PoolName,
	placeOfPool,
	poolOfPlace,
	SnapshotCreateInput,
	slotOfPool,
	TerminalEnrollInput,
	TerminalInstallTmuxInput,
	VM_DISK_POOLS,
	vmFileAt,
	vmPoolDir,
	vmVolumeOfRef,
	vmVolumeRef,
} from "./machines.js";

const OP = "3f2b8c1e-6d3a-4c58-9a57-0d6b1d1c8e11";
const valid =
	(schema: { safeParse(v: unknown): { success: boolean } }) => (v: unknown) =>
		schema.safeParse(v).success;

describe("MachineName", () => {
	const ok = valid(MachineName);
	test.each([
		"dev-debian-01",
		"ab",
		"x".repeat(40),
		"9lives",
		"neo-backups",
		"srv-web",
		"srv-0a1b2c3d-db",
	])("accepts %s", (v) => {
		expect(ok(v)).toBe(true);
	});
	test.each([
		"a",
		"-x",
		"A-b",
		"x".repeat(41),
		"a b",
		"a_b",
		"a.b",
		"",
		"host", // the terminal target of this computer
		"neo-backup-veeamserver1", // the name of a backup's scratch volume (I-3)
		"neo-backup-",
		"srv-0a1b2c3d", // the id of a saved server, which is a terminal target too
	])("rejects %j", (v) => {
		expect(ok(v)).toBe(false);
	});
});

describe("a machine that already exists under a reserved-looking name (m-13)", () => {
	test("terminal enrol and the tmux install still accept it", () => {
		const name = "neo-backup-veeamserver1";
		expect(
			TerminalEnrollInput.safeParse({ name, user: "neo", password: "x" })
				.success,
		).toBe(true);
		expect(
			TerminalInstallTmuxInput.safeParse({ name, password: "x" }).success,
		).toBe(true);
		expect(ExistingMachineName.safeParse("host").success).toBe(false);
	});

	test("a new machine still may not have it", () => {
		expect(MachineName.safeParse("neo-backup-veeamserver1").success).toBe(
			false,
		);
	});
});

describe("DomainName", () => {
	const ok = valid(DomainName);
	test.each(["Foreign VM_1", "dev-debian-01", "x".repeat(200), "ünï"])(
		"accepts %j",
		(v) => {
			expect(ok(v)).toBe(true);
		},
	);
	test.each([
		"-rf",
		"a/b",
		".",
		"..",
		"a\nb",
		"a\0b",
		"a\u0085b",
		"",
		"x".repeat(201),
	])("rejects %j", (v) => {
		expect(ok(v)).toBe(false);
	});
});

describe("IsoName", () => {
	const ok = valid(IsoName);
	test.each([
		"Win11_24H2_English_x64.iso",
		"haos_ova-14.0.qcow2.xz",
		"a+b.iso",
	])("accepts %s", (v) => {
		expect(ok(v)).toBe(true);
	});
	test.each([
		"../x.iso",
		".hidden",
		"a b.iso",
		"a..b.iso",
		"-x.iso",
		"a/b.iso",
		"",
		"x".repeat(201),
	])("rejects %j", (v) => {
		expect(ok(v)).toBe(false);
	});
});

describe("MacAddress", () => {
	const ok = valid(MacAddress);
	test("accepts a locally administered unicast address", () => {
		expect(ok("52:54:00:4a:1c:07")).toBe(true);
	});
	test("rejects a multicast first octet", () => {
		expect(ok("01:00:5e:00:00:01")).toBe(false);
	});
	test.each(["52:54:00:4A:1C:07", "52-54-00-4a-1c-07", "52:54:00:4a:1c", ""])(
		"rejects %j",
		(v) => {
			expect(ok(v)).toBe(false);
		},
	);
});

describe("ImageRef", () => {
	test("accepts the library and the NAS pool, not the VM pool", () => {
		expect(
			ImageRef.safeParse({ pool: "neo-iso", volume: "a.iso" }).success,
		).toBe(true);
		expect(
			ImageRef.safeParse({ pool: "neo-nas", volume: "a.iso" }).success,
		).toBe(true);
		expect(
			ImageRef.safeParse({ pool: "neo-vms", volume: "a.iso" }).success,
		).toBe(false);
	});

	test("accepts a NAS subfolder pool only in its exact form", () => {
		for (const pool of ["neo-nas-0a1b2c3d", "neo-nas-ffffffff"])
			expect(ImageRef.safeParse({ pool, volume: "a.iso" }).success, pool).toBe(
				true,
			);
		for (const pool of [
			"neo-nas-",
			"neo-nas-0A1B2C3D",
			"neo-nas-0a1b2c3",
			"neo-nas-0a1b2c3d4",
			"neo-nas-xyz",
			"neo-nas/../x",
			"neo-nasx",
		])
			expect(ImageRef.safeParse({ pool, volume: "a.iso" }).success, pool).toBe(
				false,
			);
	});
});

describe("PoolName and VM_DISK_POOLS", () => {
	test("NAS pools are pools but never hold VM disks", () => {
		for (const pool of ["neo-vms", "neo-iso", "neo-nas", "neo-nas-0a1b2c3d"])
			expect(PoolName.safeParse(pool).success, pool).toBe(true);
		expect(PoolName.safeParse("neo-other").success).toBe(false);
		expect(VM_DISK_POOLS).toEqual([
			"neo-vms",
			...DATA_SLOTS.map((slot) => `neo-${slot}`),
		]);
		for (const pool of VM_DISK_POOLS) {
			expect(isVmDiskPool(pool), pool).toBe(true);
			expect(PoolName.safeParse(pool).success, pool).toBe(true);
		}
		for (const pool of ["neo-disk0", "neo-disk9", "neo-disk1/..", "disk1"])
			expect(PoolName.safeParse(pool).success, pool).toBe(false);
		for (const pool of ["neo-iso", "neo-nas", "neo-nas-0a1b2c3d", null])
			expect(isVmDiskPool(pool), String(pool)).toBe(false);
		expect(isNasPool("neo-nas-0a1b2c3d")).toBe(true);
		expect(isNasPool("neo-iso")).toBe(false);
	});
});

describe("CreateMachineInput", () => {
	const base = {
		opId: OP,
		name: "dev-box",
		preset: "linux",
		source: { kind: "blank" },
		vcpus: 2,
		memoryMiB: 2048,
		diskGiB: 40,
		diskBus: "virtio",
		network: { kind: "nat" },
		startAfter: false,
	};
	const ok = valid(CreateMachineInput);

	test("accepts a blank machine and an ISO install", () => {
		expect(ok(base)).toBe(true);
		expect(
			ok({
				...base,
				source: { kind: "iso", image: { pool: "neo-iso", volume: "a.iso" } },
				network: { kind: "bridge", bridge: "br0" },
				mac: "52:54:00:4a:1c:07",
			}),
		).toBe(true);
	});
	test("rejects memory that is not a multiple of 256 MiB", () => {
		expect(ok({ ...base, memoryMiB: 300 })).toBe(false);
	});
	test.each([
		["memory below 256", { memoryMiB: 0 }],
		["memory above 1 TiB", { memoryMiB: 1_048_576 + 256 }],
		["no vCPU", { vcpus: 0 }],
		["65 vCPUs", { vcpus: 65 }],
		["disk of 0 GiB", { diskGiB: 0 }],
		["disk above 4096 GiB", { diskGiB: 4097 }],
		["another bridge", { network: { kind: "bridge", bridge: "br1" } }],
		["a hostile name", { name: "-rf" }],
		["an unknown source", { source: { kind: "url" } }],
		["a multicast MAC", { mac: "01:00:5e:00:00:01" }],
		["a bad operation id", { opId: "not-a-uuid" }],
	])("rejects %s", (_label, patch) => {
		expect(ok({ ...base, ...patch })).toBe(false);
	});
	test("accepts a clone of any domain name", () => {
		expect(
			ok({ ...base, source: { kind: "clone", from: "Foreign VM_1" } }),
		).toBe(true);
		expect(ok({ ...base, source: { kind: "clone", from: "-rf" } })).toBe(false);
	});
});

describe("HardwarePatch", () => {
	const ok = valid(HardwarePatch);
	test("rejects an empty patch", () => {
		expect(ok({})).toBe(false);
	});
	test("rejects a duplicate boot device", () => {
		expect(ok({ bootOrder: ["disk", "disk"] })).toBe(false);
	});
	test.each([
		{ vcpus: 4 },
		{ memoryMiB: 1024 },
		{ maxMemoryMiB: 4096 },
		{ autostart: false },
		{ bootOrder: ["cdrom", "disk", "network"] },
		{ keymap: "de-ch" },
		{ video: "vga" },
		{
			network: {
				mac: "52:54:00:4a:1c:07",
				source: { kind: "bridge", bridge: "br0" },
			},
		},
		{ secureBoot: { enabled: true, resetNvram: true } },
	])("accepts %j", (patch) => {
		expect(ok(patch)).toBe(true);
	});
	test.each([
		{ vcpus: 0 },
		{ memoryMiB: 300 },
		{ bootOrder: [] },
		{ bootOrder: ["floppy"] },
		{ keymap: "xx" },
		{ secureBoot: { enabled: true, resetNvram: false } },
		{ network: { mac: "01:00:5e:00:00:01", source: { kind: "nat" } } },
	])("rejects %j", (patch) => {
		expect(ok(patch)).toBe(false);
	});
});

describe("ExpandDiskInput", () => {
	const base = { name: "dev-box", target: "vda", newSizeGiB: 80, opId: OP };
	test("accepts virtio, sata and nvme targets", () => {
		for (const target of ["vda", "sdb", "nvme0n1"]) {
			expect(ExpandDiskInput.safeParse({ ...base, target }).success).toBe(true);
		}
	});
	test.each(["hda", "vd", "vda/../x", "vda;rm", "-vda"])(
		"rejects target %j",
		(target) => {
			expect(ExpandDiskInput.safeParse({ ...base, target }).success).toBe(
				false,
			);
		},
	);
});

describe("SnapshotCreateInput", () => {
	const base = {
		name: "dev-box",
		snapshot: "before",
		description: "",
		memory: false,
		opId: OP,
	};
	const ok = valid(SnapshotCreateInput);
	test("allows newlines in the description, no other control character", () => {
		expect(ok({ ...base, description: "line one\nline two" })).toBe(true);
		expect(ok({ ...base, description: "tab\there" })).toBe(false);
		expect(ok({ ...base, description: "nul\0" })).toBe(false);
		expect(ok({ ...base, description: "x".repeat(501) })).toBe(false);
	});
});

describe("MachinesEvent", () => {
	test("is discriminated on kind", () => {
		expect(MachinesEvent.safeParse({ kind: "remove", name: "x" }).success).toBe(
			true,
		);
		expect(MachinesEvent.safeParse({ kind: "remove" }).success).toBe(false);
		expect(MachinesEvent.safeParse({ kind: "other" }).success).toBe(false);
	});
});

describe("ConsoleTicket and CONSOLE_CLOSE", () => {
	test("a ticket is 43 base64url characters", () => {
		const ticket = "A".repeat(43);
		const base = { expiresAt: 1, url: "/ws/console/x?ticket=a" };
		expect(ConsoleTicket.safeParse({ ...base, ticket }).success).toBe(true);
		expect(
			ConsoleTicket.safeParse({ ...base, ticket: "A".repeat(42) }).success,
		).toBe(false);
		expect(
			ConsoleTicket.safeParse({ ...base, ticket: `${"A".repeat(42)}=` })
				.success,
		).toBe(false);
	});
	test("close codes are fixed", () => {
		expect(CONSOLE_CLOSE).toEqual({
			UNAUTHENTICATED: 4401,
			FORBIDDEN: 4403,
			NO_MACHINE: 4404,
			NOT_RUNNING: 4409,
			ENDED: 4410,
			BUSY: 4429,
		});
	});
});

describe("FeatureId", () => {
	test.each([
		"machines.export",
		"machines.iso-url",
		"machines.iso-nas",
		"machines.memory-snapshots",
		"terminal.vms",
	])("accepts %s", (id) => {
		expect(FeatureId.safeParse(id).success).toBe(true);
	});
});

describe("StorageSettings", () => {
	test("the reserve is a whole percent from 5 to 50, default 10", async () => {
		const { StorageSettings, DEFAULT_STORAGE_SETTINGS } = await import(
			"./machines.js"
		);
		expect(DEFAULT_STORAGE_SETTINGS).toEqual({ reservePercent: 10 });
		for (const reservePercent of [5, 10, 50])
			expect(StorageSettings.safeParse({ reservePercent }).success).toBe(true);
		for (const reservePercent of [4, 51, 0, -1, 10.5, "10", null, Number.NaN])
			expect(StorageSettings.safeParse({ reservePercent }).success).toBe(false);
	});
});

describe("ExportFileName", () => {
	const ok = valid(ExportFileName);
	test("accepts the names an export makes", () => {
		expect(ok("dev-box-vda-20261030-1432.vhdx")).toBe(true);
		expect(ok("a.img")).toBe(true);
		expect(ok("dev-box-vda-20261030-1432-2.qcow2")).toBe(true);
	});
	test("refuses paths, dot files, spaces, a leading dash and long names", () => {
		for (const bad of [
			"../x",
			"a/b",
			"/etc/passwd",
			".hidden",
			"-rf",
			"a b.img",
			"a..b.img",
			"a\nb",
			"A.img",
			"é.img",
			`a${"b".repeat(201)}`,
			"",
		])
			expect(ok(bad), JSON.stringify(bad)).toBe(false);
	});
});

describe("where a machine disk lies", () => {
	test("a place, its pool and its folder belong together", () => {
		expect(poolOfPlace("system")).toBe("neo-vms");
		expect(poolOfPlace("disk2")).toBe("neo-disk2");
		for (const pool of VM_DISK_POOLS)
			expect(poolOfPlace(placeOfPool(pool) as MachinePlace)).toBe(pool);
		expect(slotOfPool("neo-disk2")).toBe("disk2");
		for (const pool of ["neo-vms", "neo-iso", "neo-nas", null])
			expect(slotOfPool(pool), String(pool)).toBeNull();
		expect(placeOfPool("neo-iso")).toBeNull();
		expect(vmPoolDir("neo-vms")).toBe("/var/lib/libvirt/images/neo-vms");
		expect(vmPoolDir("neo-disk1")).toBe("/srv/disks/disk1/neod/machines");
	});

	test("a path is in a pool only when it is a file right in its folder", () => {
		expect(
			vmFileAt("/var/lib/libvirt/images/neo-vms/vm-1-disk0.qcow2"),
		).toEqual({ pool: "neo-vms", volume: "vm-1-disk0.qcow2" });
		expect(vmFileAt("/srv/disks/disk3/neod/machines/vm-1.raw")).toEqual({
			pool: "neo-disk3",
			volume: "vm-1.raw",
		});
		for (const path of [
			"/mnt/ssd/vm-1.qcow2",
			"/srv/disks/disk1/vm-1.qcow2",
			"/srv/disks/disk1/neod/apps/vm-1.qcow2",
			"/srv/disks/disk1/neod/machines/",
			"/srv/disks/disk1/neod/machines/sub/vm-1.qcow2",
			"/srv/disks/disk1/neod/machines/../drop/vm-1.qcow2",
			"/srv/disks/disk9/neod/machines/vm-1.qcow2",
			"/var/lib/libvirt/images/vm-1.qcow2",
			"",
		])
			expect(vmFileAt(path), path).toBeNull();
	});

	test("one string names a file in any pool, and the ones of the system disk keep their bare name", () => {
		expect(vmVolumeRef("neo-vms", "vm-1.qcow2")).toBe("vm-1.qcow2");
		expect(vmVolumeRef("neo-disk2", "vm-1.qcow2")).toBe("neo-disk2/vm-1.qcow2");
		for (const pool of VM_DISK_POOLS)
			expect(vmVolumeOfRef(vmVolumeRef(pool, "vm-1.qcow2"))).toEqual({
				pool,
				volume: "vm-1.qcow2",
			});
	});
});
