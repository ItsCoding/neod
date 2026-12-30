import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
	DATA_SLOTS,
	DataDiskFolderArgs,
	type DataDiskStatus,
	DOCKER_STORE_UNIT,
	NeoError,
} from "@neo/shared";
import { describe, expect, it } from "vitest";
import { dropInName, readDataDiskUuids } from "./data-disk-units.js";
import { DATA_DISK_BINS } from "./data-disks.js";
import {
	base,
	blank,
	type ChildRequest,
	DISK_ID,
	dev,
	digestOf,
	GIB,
	type N,
	photos,
	refused,
	rig,
	rigAs,
	root,
	SDB,
	system,
	U_NEW,
	U_PHOTOS,
	UID,
	unitDir,
	type World,
} from "./data-disks-world.js";
import {
	CONTAINERD_DROP_IN,
	createDockerStoreUnits,
	deviceOf,
	readDockerStoreSlot,
	renderDropIn,
	renderStoreUnit,
} from "./docker-store-units.js";
import { copyKey } from "./drive-kit.js";

// The root operations of data disks, on the host of data-disks-world.ts.

const unitFile = (slot = "disk1") => join(unitDir, `srv-disks-${slot}.mount`);
const nothingMade = () => {
	expect(readdirSync(unitDir)).toEqual([]);
	expect(readdirSync(root)).toEqual([...DATA_SLOTS]);
	for (const slot of DATA_SLOTS)
		expect(readdirSync(join(root, slot))).toEqual([]);
};

const sdbId = (world: World) => digestOf(world, SDB);

describe("datadisk.peek", () => {
	const peek = (r: ReturnType<typeof rig>, id = SDB, partition = null) =>
		r.drive("datadisk.peek", id, { partition });

	it("reads an ext4 disk through a read only mount nobody else sees", async () => {
		const r = rig();
		expect(await peek(r)).toEqual({
			blank: false,
			partitions: ["/dev/sdb1"],
			partition: "/dev/sdb1",
			fsType: "ext4",
			label: "photos",
			uuid: U_PHOTOS,
			sizeBytes: 3999 * GIB,
			usedBytes: 2000,
			entries: ["Movies", "Photos"],
			more: 3,
			empty: false,
			marker: null,
			neod: null,
			cannotKeep: null,
			encrypts: false,
		});
		const child = r.world.cmds.find((c) => c.file === DATA_DISK_BINS.node);
		expect(child?.props).toContain("PrivateMounts=yes");
		expect(child?.props).toContain("ProtectSystem=strict");
		expect(child?.props.some((p) => p.startsWith("ReadWritePaths"))).toBe(
			false,
		);
		expect(r.world.childCalls).toEqual([
			{ action: "peek", device: "/dev/sdb1", fsType: "ext4" },
		]);
		expect(r.world.wrote).toEqual([]);
	});

	it("does not look into a disk whose file system says it has errors", async () => {
		const r = rig();
		r.world.ext4State = "clean with errors";
		expect(await peek(r)).toMatchObject({
			cannotKeep: "errors",
			entries: [],
		});
		expect(r.world.childCalls).toEqual([]);
	});

	it.each([
		["mount", DATA_DISK_BINS.node],
		["read the superblock of", DATA_DISK_BINS.dumpe2fs],
	])("says that it could not check a disk it cannot %s", async (_, bin) => {
		const r = rig();
		r.world.exit.set(bin, 2);
		expect(await peek(r)).toMatchObject({ cannotKeep: "unchecked" });
	});

	it("does not mount a file system it cannot keep", async () => {
		const r = rig(system(), photos({}, { fstype: "exfat", uuid: "5E2A-1B7C" }));
		expect(await peek(r)).toMatchObject({
			fsType: "exfat",
			cannotKeep: "type",
		});
		expect(r.world.childCalls).toEqual([]);
	});

	it("says a blank disk is blank", async () => {
		const r = rig();
		expect(await peek(r, `Elements-WX12-${1000 * GIB}`)).toMatchObject({
			blank: true,
			partitions: [],
			partition: null,
		});
		expect(r.world.childCalls).toEqual([]);
	});

	it("asks which partition when there are several", async () => {
		const two = photos();
		(two.children as N[]).push(
			dev({
				kname: "sdb2",
				"maj:min": "8:18",
				type: "part",
				size: GIB,
				partn: 2,
				start: 9_000_000_000,
				fstype: "xfs",
				uuid: U_NEW,
			}),
		);
		const r = rig(system(), two);
		expect(await peek(r)).toMatchObject({
			partitions: ["/dev/sdb1", "/dev/sdb2"],
			partition: null,
			fsType: null,
		});
		expect(r.world.childCalls).toEqual([]);
	});

	it("says whose marker is on it, and for which file system that was written", async () => {
		const r = rig();
		const marker = { diskId: DISK_ID, slot: "disk1", fsUuid: U_NEW };
		r.world.child.set("peek", {
			ok: true,
			entries: [],
			more: 0,
			empty: true,
			marker,
			neodTaken: false,
			neod: null,
			totalBytes: 1,
			freeBytes: 1,
		});
		expect(await peek(r)).toMatchObject({ uuid: U_PHOTOS, marker });
	});

	it("says by kind what neod kept on it, also without a marker", async () => {
		const r = rig();
		r.world.child.set("peek", {
			ok: true,
			entries: [],
			more: 0,
			empty: true,
			marker: null,
			neodTaken: false,
			neod: ["apps", "drop"],
			totalBytes: 1,
			freeBytes: 1,
		});
		expect(await peek(r)).toMatchObject({
			empty: true,
			neod: ["apps", "drop"],
			cannotKeep: null,
		});
	});

	it("says when something called neod is already on the disk", async () => {
		const r = rig();
		r.world.child.set("peek", {
			ok: true,
			entries: [],
			more: 0,
			empty: true,
			marker: null,
			neodTaken: true,
			neod: null,
			totalBytes: 1,
			freeBytes: 1,
		});
		expect(await peek(r)).toMatchObject({ cannotKeep: "folder" });
	});

	it("refuses the system disk, a mounted disk and a data disk before reading them", async () => {
		const r = rig();
		await refused(
			r.drive("datadisk.peek", `Samsung_SSD_980-S6B1-${500 * GIB}`, {
				partition: null,
			}),
			"CONFLICT",
			/Holds the system/,
		);
		const mounted = rig(
			system(),
			photos({}, { mountpoints: ["/media/neo/photos"] }),
		);
		await refused(peek(mounted), "CONFLICT", /mounted/);
		const taken = rig();
		await taken.attach();
		(taken.world.lsblk[1] as N).children = [
			{
				...((taken.world.lsblk[1] as N).children as N[])[0],
				mountpoints: [null],
			},
		];
		await refused(peek(taken), "CONFLICT", /data disk/);
		expect(r.world.childCalls).toEqual([]);
	});

	it("refuses a drive that changed since it was looked at, and a partition of another drive", async () => {
		const r = rig();
		await refused(
			r.call("datadisk.peek", {
				driveId: SDB,
				expect: "0".repeat(32),
				partition: null,
			}),
			"CONFLICT",
			/changed/,
		);
		await refused(
			r.drive("datadisk.peek", SDB, { partition: "/dev/nvme0n1p1" }),
			"INVALID",
		);
	});
});

describe("datadisk.erase", () => {
	const erase = (r: ReturnType<typeof rig>, id = SDB, over: object = {}) =>
		r.drive("datadisk.erase", id, {
			slot: "disk1",
			holdsFiles: true,
			label: "photos",
			...over,
		});

	it("wipes, writes one partition and an ext4 file system, in that order", async () => {
		const r = rig();
		const out = await erase(r);
		expect(out).toEqual({
			partition: "/dev/sdb1",
			uuid: U_NEW,
			driveId: SDB,
			expect: sdbId(r.world),
			encrypted: false,
			headerMissed: false,
		});
		expect(r.world.wrote).toEqual([
			DATA_DISK_BINS.wipefs,
			DATA_DISK_BINS.wipefs,
			DATA_DISK_BINS.sfdisk,
			DATA_DISK_BINS.mkfs,
		]);
		expect(
			r.world.cmds.find((c) => c.file === DATA_DISK_BINS.mkfs)?.args,
		).toEqual([
			"-F",
			"-q",
			"-m",
			"1",
			"-L",
			"photos",
			"-E",
			"lazy_itable_init=1,lazy_journal_init=1,root_owner=0:1001,root_perms=01775",
			"--",
			"/dev/sdb1",
		]);
		expect(r.world.progress).toEqual(["erase", "format"]);
	});

	it("refuses a drive with files unless the owner was told it holds files", async () => {
		const r = rig();
		await refused(
			erase(r, SDB, { holdsFiles: false }),
			"CONFLICT",
			/not empty/,
		);
		expect(r.world.wrote).toEqual([]);
	});

	it("gives the table an id of its own and formats only the disk that has it", async () => {
		const r = rig();
		await erase(r);
		expect(r.world.sfdiskInput).toMatch(
			/^label: gpt\nlabel-id: [0-9a-f-]{36}\ntype=/,
		);
		const other = rig();
		other.world.tableOnDrive = "3333-cccc";
		await refused(erase(other), "UNAVAILABLE", /could not be erased/);
		expect(other.world.wrote).not.toContain(DATA_DISK_BINS.mkfs);
	});

	it("reads the new table's id from the drive itself", async () => {
		// Where nothing updates the list of devices, `lsblk` still shows the old id.
		const r = rig();
		r.world.onRun = (file) => {
			if (file !== DATA_DISK_BINS.udevadm) return;
			r.world.tableOnDrive = /^label-id: (\S+)$/m.exec(
				r.world.sfdiskInput,
			)?.[1] as string;
			(r.world.lsblk[1] as N).ptuuid = "1111-aaaa";
		};
		await erase(r);
		expect(r.world.wrote).toContain(DATA_DISK_BINS.mkfs);
	});

	it.each([
		["between clearing the partition and the drive", DATA_DISK_BINS.wipefs, 1],
		["after the old contents were cleared", DATA_DISK_BINS.sfdisk, 3],
		["right before the file system", DATA_DISK_BINS.test, 3],
	])(
		"writes nothing more once another medium is in the drive, %s",
		async (_, at, writes) => {
			const r = rig();
			r.world.onRun = (file) => {
				if (file === at) r.world.diskseq = "8";
			};
			await refused(erase(r), "CONFLICT", /drive changed/);
			expect(r.world.wrote).toHaveLength(writes);
		},
	);

	it("writes nothing when the drive's count of media cannot be read", async () => {
		const r = rig();
		r.world.diskseq = "";
		await refused(erase(r), "UNAVAILABLE");
		expect(r.world.wrote).toEqual([]);
	});

	it.each([
		[
			"a partition neod cannot read",
			{
				pttype: "gpt",
				children: [
					dev({
						kname: "sdc1",
						"maj:min": "8:33",
						type: "part",
						size: 10 * GIB,
						partn: 1,
						start: 2048,
					}),
				],
			},
		],
		["a partition table with nothing in it", { pttype: "dos" }],
	])("does not take a drive with %s for an empty one", async (_, over) => {
		const r = rig(system(), { ...blank(), ...over });
		await refused(
			erase(r, `Elements-WX12-${1000 * GIB}`, { holdsFiles: false }),
			"CONFLICT",
			/not empty/,
		);
		expect(r.world.wrote).toEqual([]);
	});

	it.each([
		[
			"is taken",
			(_: World) => writeFileSync(unitFile(), "# written by neo-helper\n"),
			/changed by hand|taken/,
		],
		[
			"has no protected folder",
			(world: World) => world.unprotected.add(join(root, "disk1")),
			/not protected/,
		],
		[
			"has something mounted on it",
			(world: World) => world.foreignAt.add(join(root, "disk1")),
			/Something else is mounted/,
		],
	])(
		"erases nothing when the place the disk would get %s",
		async (_, spoil, sentence) => {
			const r = rig();
			spoil(r.world);
			await expect(erase(r)).rejects.toThrow(sentence);
			expect(r.world.wrote).toEqual([]);
		},
	);

	it("opens the whole drive for itself before the first write", async () => {
		const r = rig();
		await erase(r);
		expect(r.world.cmds.find((c) => c.args.includes("--no-act"))?.args).toEqual(
			["--all", "--no-act", "--", "/dev/sdb"],
		);
		expect(r.world.order.indexOf("wipefs look")).toBeLessThan(
			r.world.order.indexOf("wipefs /dev/sdb1"),
		);
		const held = rig();
		held.world.held = true;
		await refused(erase(held), "CONFLICT", /Something is using this drive/);
		expect(held.world.wrote).toEqual([]);
	});

	it("erases a btrfs disk on its own and not one of a pool", async () => {
		const btrfs = () => rig(system(), photos({}, { fstype: "btrfs" }));
		const pool = btrfs();
		pool.world.btrfsDevices = "2";
		await refused(
			erase(pool),
			"CONFLICT",
			/btrfs file system over several disks/,
		);
		expect(pool.world.wrote).toEqual([]);
		expect(
			pool.world.cmds.find((c) => c.file === DATA_DISK_BINS.od)?.args,
		).toEqual([
			"-A",
			"n",
			"-t",
			"u8",
			"-j",
			"65672",
			"-N",
			"8",
			"--",
			"/dev/sdb1",
		]);
		const alone = btrfs();
		await erase(alone);
		expect(alone.world.wrote).toContain(DATA_DISK_BINS.mkfs);
	});

	it.each([
		["a virtual machine has", ["/dev/sdb"], /A virtual machine uses this disk/],
		["neod cannot rule out a machine for", null, /cannot tell which disks/],
	])("writes nothing to a disk %s", async (_, machines, sentence) => {
		const r = rig();
		r.world.machineDisks = machines;
		await refused(erase(r), "CONFLICT", sentence);
		await refused(r.attach(), "CONFLICT", sentence);
		expect(r.world.wrote).toEqual([]);
	});

	it("refuses the system disk and a mounted disk and writes nothing", async () => {
		const r = rig();
		await refused(
			erase(r, `Samsung_SSD_980-S6B1-${500 * GIB}`),
			"CONFLICT",
			/system/,
		);
		const mounted = rig(system(), photos({}, { mountpoints: ["/mnt/x"] }));
		await refused(erase(mounted), "CONFLICT", /mounted/);
		expect([...r.world.wrote, ...mounted.world.wrote]).toEqual([]);
	});

	it("does not write when the drive was swapped after the first look", async () => {
		const r = rig();
		const expect1 = sdbId(r.world);
		r.world.onLsblk = (runs) => {
			if (runs === 2) (r.world.lsblk[1] as N).ptuuid = "9999-cccc";
		};
		await refused(
			r.call("datadisk.erase", {
				driveId: SDB,
				expect: expect1,
				slot: "disk1",
				holdsFiles: true,
				label: "",
			}),
			"CONFLICT",
			/changed/,
		);
		expect(r.world.wrote).toEqual([]);
	});

	it("does not make the file system when the drive changed after the table was written", async () => {
		const r = rig();
		r.world.onLsblk = () => {
			const d = r.world.lsblk[1] as N;
			if (d.ptuuid !== "1111-aaaa") d.ro = true;
		};
		await refused(erase(r), "CONFLICT");
		expect(r.world.wrote).not.toContain(DATA_DISK_BINS.mkfs);
	});

	it("refuses when a device appears on the drive between the two looks", async () => {
		const r = rig();
		r.world.onLsblk = (runs) => {
			if (runs === 2) r.world.holders.set("sdb1", ["dm-0"]);
		};
		await refused(erase(r), "CONFLICT", /Another device uses this drive/);
		expect(r.world.wrote).toEqual([]);
	});

	it("asks the kernel for holders, also of a partition lsblk does not list", async () => {
		const r = rig();
		r.world.kernelOnly = ["sdb2"];
		r.world.holders.set("sdb2", ["md0"]);
		await refused(erase(r), "CONFLICT", /Another device uses this drive/);
		expect(r.world.wrote).toEqual([]);
	});

	it("does not erase when the kernel cannot be asked", async () => {
		const r = rig();
		r.world.noSysfs = true;
		await refused(erase(r), "UNAVAILABLE");
		expect(r.world.wrote).toEqual([]);
	});

	it("does not make the file system when a device appears after the table was written", async () => {
		const r = rig();
		r.world.onLsblk = () => {
			if ((r.world.lsblk[1] as N).ptuuid !== "1111-aaaa")
				r.world.holders.set("sdb1", ["dm-1"]);
		};
		await refused(erase(r), "CONFLICT");
		expect(r.world.wrote).not.toContain(DATA_DISK_BINS.mkfs);
	});

	it("refuses while an update runs on the host", async () => {
		const r = rig();
		r.world.busy = true;
		await refused(erase(r), "CONFLICT", /update/);
		expect(r.world.cmds).toEqual([]);
	});
});

describe("datadisk.attach", () => {
	it("keeps the files: check, look, guard the folder, unit, mount, neod's own things", async () => {
		const r = rig();
		expect(await r.attach()).toEqual({
			fsType: "ext4",
			removable: false,
			encrypted: false,
		});
		expect(r.world.order.filter((s) => s !== "child status")).toEqual([
			"lsattr",
			"child peek",
			"e2fsck /dev/sdb1",
			"lsattr",
			"systemctl daemon-reload",
			"systemctl daemon-reload",
			"systemctl enable",
			"child prepare",
		]);
		expect(readFileSync(unitFile(), "utf8")).toBe(
			[
				"# written by neo-helper",
				"# neod data disk (change it in Disk > Drives)",
				"[Unit]",
				"Description=neod data disk disk1",
				// how long the start of the host waits for it; the mount itself goes on
				"JobRunningTimeoutSec=60s",
				"[Mount]",
				`What=/dev/disk/by-uuid/${U_PHOTOS}`,
				`Where=${join(root, "disk1")}`,
				"Type=ext4",
				"Options=noatime,nosuid,nodev,errors=remount-ro",
				"TimeoutSec=120",
				"[Install]",
				"WantedBy=local-fs.target",
				"",
			].join("\n"),
		);
		expect(readFileSync(join(unitDir, dropInName(U_PHOTOS)), "utf8")).toBe(
			"# written by neo-helper\n[Unit]\nJobRunningTimeoutSec=10s\n",
		);
		const written = r.world.childCalls.filter((c) => c.action !== "status");
		expect(written[1]).toEqual({
			action: "prepare",
			root: join(root, "disk1"),
			device: "8:17",
			marker: {
				format: "neod-disk",
				v: 1,
				diskId: DISK_ID,
				slot: "disk1",
				fsUuid: U_PHOTOS,
				createdAt: 1_800_000_000_000,
			},
			takeOver: false,
		});
		const child = r.world.cmds.filter((c) => c.file === DATA_DISK_BINS.node);
		expect(child.at(-1)?.props).toContain(
			`ReadWritePaths=${join(root, "disk1")}`,
		);
		expect(r.world.progress).toEqual([
			"check-files",
			"protect",
			"connect",
			"folder",
		]);
		expect(r.world.wrote).toEqual([]);
	});

	it("mounts a removable disk again when it is plugged in", async () => {
		const r = rig(system(), photos({ tran: "usb", rm: true }));
		expect(await r.attach()).toEqual({
			fsType: "ext4",
			removable: true,
			encrypted: false,
		});
		expect(readFileSync(unitFile(), "utf8")).toContain(
			`WantedBy=dev-disk-by\\x2duuid-${U_PHOTOS.replaceAll("-", "\\x2d")}.device`,
		);
	});

	// The owner's group gets the top folder while the file system is made: an attach, also after a restart of the helper,
	// changes nothing on it.
	it("keeps an erased disk like any other one", async () => {
		const r = rig();
		await r.drive("datadisk.erase", SDB, {
			slot: "disk1",
			holdsFiles: true,
			label: "",
		});
		await r.attach({ uuid: U_NEW });
		expect(r.world.order.some((s) => s.startsWith("e2fsck"))).toBe(true);
		expect(r.world.childCalls.at(-1)).not.toHaveProperty("ownerGid");
	});

	it("refuses when the file system has errors, and makes nothing", async () => {
		const r = rig();
		r.world.exit.set(DATA_DISK_BINS.e2fsck, 4);
		await refused(r.attach(), "CONFLICT", /has errors/);
		nothingMade();
		expect(r.world.childCalls.map((c) => c.action)).not.toContain("prepare");
	});

	// A failure of neod's own is never told as damage, and never offers to erase.
	it.each([
		["the check cannot run", DATA_DISK_BINS.e2fsck, 8],
		["the check is killed", DATA_DISK_BINS.e2fsck, 137],
		["the superblock cannot be read", DATA_DISK_BINS.dumpe2fs, 1],
	])("says only that it could not check when %s", async (_, bin, code) => {
		const r = rig();
		r.world.exit.set(bin, code);
		await expect(r.attach()).rejects.toThrow(
			/^neod could not check this disk\. Nothing was changed\.$/,
		);
		nothingMade();
	});

	it("says what was done when the check fails after a replay", async () => {
		const r = rig();
		r.world.ext4Open = true;
		r.world.exit.set(DATA_DISK_BINS.e2fsck, 8);
		await expect(r.attach()).rejects.toThrow(
			/^neod could not check this disk\. Only what was left open on it has been finished\.$/,
		);
		nothingMade();
	});

	it("checks an xfs disk with xfs_repair and refuses its errors", async () => {
		const r = rig(system(), photos({}, { fstype: "xfs" }));
		r.world.exit.set(DATA_DISK_BINS.xfsRepair, 1);
		await refused(r.attach(), "CONFLICT", /errors/);
		expect(
			r.world.cmds.find((c) => c.file === DATA_DISK_BINS.xfsRepair)?.args,
		).toEqual(["-n", "--", "/dev/sdb1"]);
		nothingMade();
	});

	it("says only that it could not check when xfs_repair prints more than neod reads", async () => {
		const r = rig(system(), photos({}, { fstype: "xfs" }));
		r.world.onRun = (file) => {
			if (file === DATA_DISK_BINS.xfsRepair)
				throw new NeoError("INVALID", "xfs_repair printed too much");
		};
		await refused(
			r.attach(),
			"UNAVAILABLE",
			/could not check this disk\. Nothing was changed/,
		);
		nothingMade();
	});

	it("refuses another file system than the one that was shown, and one neod cannot keep", async () => {
		const r = rig();
		await refused(r.attach({ uuid: U_NEW }), "CONFLICT", /changed/);
		const fat = rig(system(), photos({}, { fstype: "vfat" }));
		await refused(fat.attach(), "INVALID");
		nothingMade();
	});

	it("refuses when two devices have the same file system id", async () => {
		const r = rig();
		r.world.byUuid = ["/dev/sdb1", "/dev/sdd1"];
		await refused(r.attach(), "CONFLICT", /same file system id/);
		nothingMade();
		expect(r.world.cmds.find((c) => c.args.includes("-t"))?.args).toEqual([
			"-c",
			"/dev/null",
			"-t",
			`UUID=${U_PHOTOS}`,
			"-o",
			"device",
		]);
	});

	it("looks for a copy of the disk again right before the unit is written", async () => {
		const r = rig();
		r.world.onLsblk = (runs) => {
			if (runs === 2) r.world.byUuid = ["/dev/sdb1", "/dev/sdd1"];
		};
		await refused(r.attach(), "CONFLICT", /same file system id/);
		nothingMade();
	});

	it("writes nothing when another drive with that file system id is what got mounted", async () => {
		const r = rig(
			system(),
			photos({ kname: "sdd", serial: "Q" }, { kname: "sdd1" }),
			photos(),
		);
		// The copy shows up too late to be seen as a second one.
		r.world.byUuid = ["/dev/sdb1"];
		await refused(r.attach(), "UNAVAILABLE", /did not mount/);
		expect(r.world.childCalls.map((c) => c.action)).not.toContain("prepare");
		nothingMade();
	});

	it("refuses when something called neod is there, and makes nothing", async () => {
		const r = rig();
		r.world.child.set("peek", {
			ok: true,
			entries: [],
			more: 0,
			empty: true,
			marker: null,
			neodTaken: true,
			neod: null,
			totalBytes: 1,
			freeBytes: 1,
		});
		await refused(r.attach(), "CONFLICT", /neod is already on this disk/);
		nothingMade();
	});

	it("takes the disk of another data disk only when asked to", async () => {
		const r = rig();
		r.world.child.set("peek", {
			ok: true,
			entries: [],
			more: 0,
			empty: true,
			marker: { diskId: "d".repeat(32), slot: "disk1", fsUuid: U_PHOTOS },
			neodTaken: false,
			neod: null,
			totalBytes: 1,
			freeBytes: 1,
		});
		await refused(r.attach(), "CONFLICT", /another/);
		nothingMade();
		await r.attach({ takeOver: true });
		expect(r.world.childCalls.at(-1)).toMatchObject({ takeOver: true });
	});

	it("refuses a slot that is taken and leaves a unit that is not neod's", async () => {
		const r = rig();
		writeFileSync(unitFile(), "[Mount]\nWhat=/dev/sdz1\n");
		await refused(r.attach(), "CONFLICT");
		expect(readFileSync(unitFile(), "utf8")).toBe("[Mount]\nWhat=/dev/sdz1\n");
		expect(r.world.order).toEqual([]);
		const second = rig(
			system(),
			photos(),
			photos({ kname: "sdd", serial: "Q" }, { kname: "sdd1", uuid: U_NEW }),
		);
		await second.attach();
		await refused(
			second.drive("datadisk.attach", `ATA_ST4000-Q-${4000 * GIB}`, {
				partition: "/dev/sdd1",
				uuid: U_NEW,
				slot: "disk1",
				diskId: DISK_ID,
				takeOver: false,
			}),
			"CONFLICT",
			/taken/,
		);
	});

	it.each([
		[
			"holds something",
			(_: World) => writeFileSync(join(root, "disk1", "x"), ""),
			/not empty/,
		],
		[
			"is missing",
			(_: World) => rmSync(join(root, "disk1"), { recursive: true }),
			/missing or not protected\. Run the neod installer again/,
		],
		[
			"is a file",
			(_: World) => {
				rmSync(join(root, "disk1"), { recursive: true });
				writeFileSync(join(root, "disk1"), "");
			},
			/not a folder of neod/,
		],
		[
			"is not immutable",
			(world: World) => world.unprotected.add(join(root, "disk1")),
			/missing or not protected\. Run the neod installer again/,
		],
		[
			"is on a file system that cannot protect it",
			(world: World) => {
				world.noFlags = true;
			},
			/The system disk cannot protect the folder for a data disk/,
		],
		[
			"has something else mounted on it",
			(world: World) => world.foreignAt.add(join(root, "disk1")),
			/Something else is mounted/,
		],
	])(
		"refuses before anything is written to the disk when the slot folder %s",
		async (_, spoil, sentence) => {
			const r = rig();
			r.world.ext4Open = true;
			spoil(r.world);
			await expect(r.attach()).rejects.toThrow(sentence);
			expect(r.world.childCalls.map((c) => c.action)).not.toContain("replay");
			expect(readdirSync(unitDir)).toEqual([]);
		},
	);

	it("looks at the slot folder again right before the unit is written", async () => {
		const r = rig();
		r.world.onLsblk = (runs) => {
			if (runs === 3) r.world.unprotected.add(join(root, "disk1"));
		};
		await refused(r.attach(), "UNAVAILABLE", /not protected/);
		nothingMade();
	});

	it("reads the drive once more after the checks and writes nothing when it changed", async () => {
		const r = rig();
		r.world.onLsblk = (runs) => {
			if (runs === 2) (r.world.lsblk[1] as N).ptuuid = "9999-cccc";
		};
		await refused(r.attach(), "CONFLICT", /changed/);
		nothingMade();
	});

	it("reads the drive once more after the check as well", async () => {
		const r = rig();
		r.world.onLsblk = (runs) => {
			if (runs === 3) (r.world.lsblk[1] as N).ptuuid = "9999-cccc";
		};
		await refused(r.attach(), "CONFLICT", /changed/);
		nothingMade();
	});

	it("refuses when another device sits on the drive, and writes nothing", async () => {
		const r = rig();
		r.world.kernelOnly = ["sdb2"];
		r.world.holders.set("sdb2", ["md0"]);
		await refused(r.attach(), "CONFLICT", /Another device uses this drive/);
		nothingMade();
		expect(r.world.order.some((s) => s.startsWith("e2fsck"))).toBe(false);
	});

	it("takes everything back when the disk does not mount", async () => {
		const r = rig();
		r.world.systemctlExit.set("enable", 1);
		await refused(r.attach(), "UNAVAILABLE", /did not mount/);
		nothingMade();
		expect(r.world.childCalls.map((c) => c.action)).not.toContain("prepare");
	});

	it("takes everything back when neod's folder cannot be made", async () => {
		const r = rig();
		r.world.child.set("prepare", { ok: false, refusal: "neod-taken" });
		await refused(r.attach(), "CONFLICT", /neod is already on this disk/);
		nothingMade();
		expect(r.world.systemctl.map((a) => a[0])).toContain("stop");
	});
});

describe("the check of a disk whose files are kept", () => {
	const e2fsck = (r: ReturnType<typeof rig>) =>
		r.world.cmds
			.filter((c) => c.file === DATA_DISK_BINS.e2fsck)
			.map((c) => c.args);
	const ALERT =
		"ALERT: The filesystem has valuable metadata changes in a log which is being\nignored because the -n option was used.";
	const xfs = () => rig(system(), photos({}, { fstype: "xfs" }));

	it("only reads a disk that was shut down cleanly", async () => {
		const r = rig();
		await r.attach();
		expect(e2fsck(r)).toEqual([["-fn", "--", "/dev/sdb1"]]);
		expect(r.world.childCalls.map((c) => c.action)).not.toContain("replay");
	});

	it("has a disk that was pulled out mounted once first, after all else was looked at", async () => {
		const r = rig();
		r.world.ext4Open = true;
		await r.attach();
		expect(r.world.childCalls).toContainEqual({
			action: "replay",
			device: "/dev/sdb1",
			fsType: "ext4",
		});
		const order = r.world.order;
		expect(order.indexOf("child peek")).toBeLessThan(
			order.indexOf("child replay"),
		);
		expect(order.indexOf("child replay")).toBeLessThan(
			order.indexOf("e2fsck /dev/sdb1"),
		);
		const unit = r.world.cmds.find((c) => c.args.at(-1)?.includes("replay"));
		expect(unit?.props).toContain("PrivateMounts=yes");
		// A long journal on a slow disk takes minutes.
		expect(unit?.props).toContain("RuntimeMaxSec=600");
	});

	// A mount that did not work may have written a part of what was left open: nothing is said about the disk being as before.
	const NOT_MOUNTED =
		/^neod could not check this disk\. neod did not delete any of its files\.$/;
	const noMount = { ok: false, refusal: "not-mounted" };

	it("says after a mount that failed only that it could not check and that it deleted nothing", async () => {
		const r = rig();
		r.world.ext4Open = true;
		r.world.child.set("replay", noMount);
		await refused(r.attach(), "UNAVAILABLE", NOT_MOUNTED);
		expect(e2fsck(r)).toEqual([]);
		nothingMade();
	});

	it.each([
		["with the warning of a log", ALERT],
		["with no warning", "bad"],
	])("says the same for an xfs disk, %s", async (_, stderr) => {
		const r = xfs();
		r.world.queued.set(DATA_DISK_BINS.xfsRepair, [{ code: 1, stderr }]);
		r.world.child.set("replay", noMount);
		await refused(r.attach(), "UNAVAILABLE", NOT_MOUNTED);
		nothingMade();
	});

	it("says the same when the disk cannot be looked into", async () => {
		const r = rig();
		r.world.child.set("peek", {});
		await refused(r.attach(), "UNAVAILABLE", NOT_MOUNTED);
		nothingMade();
	});

	it("keeps the names the check prints out of the journal", async () => {
		const r = rig();
		await r.attach();
		const units = r.world.cmds.filter((c) => c.file === DATA_DISK_BINS.e2fsck);
		expect(units).toHaveLength(1);
		for (const unit of units) {
			expect(unit.props).toContain("StandardOutput=null");
			expect(unit.props).toContain("StandardError=null");
		}
	});

	it("writes nothing to a disk it will refuse", async () => {
		const r = rig();
		r.world.ext4Open = true;
		r.world.ext4State = "clean with errors";
		await refused(r.attach(), "CONFLICT", /errors/);
		r.world.ext4State = "clean";
		r.world.child.set("peek", {
			ok: true,
			entries: [],
			more: 0,
			empty: true,
			marker: null,
			neodTaken: true,
			neod: null,
			totalBytes: 1,
			freeBytes: 1,
		});
		await refused(r.attach(), "CONFLICT", /neod is already on this disk/);
		expect(e2fsck(r)).toEqual([]);
		expect(r.world.childCalls.map((c) => c.action)).not.toContain("replay");
		nothingMade();
	});

	// Never e2fsck without -n on a disk that is kept: it can delete names of a disk with a damaged journal.
	it.each([
		["a clean disk", (_: World) => {}],
		["a disk that was pulled out", (w: World) => (w.ext4Open = true)],
		[
			"a disk whose mount the kernel refuses",
			(w: World) => {
				w.ext4Open = true;
				w.child.set("replay", { ok: false, refusal: "not-mounted" });
			},
		],
		[
			"a disk with errors found",
			(w: World) => w.queued.set(DATA_DISK_BINS.e2fsck, [{ code: 4 }]),
		],
		[
			"a disk that does not mount afterwards",
			(w: World) => w.systemctlExit.set("enable", 1),
		],
	])("runs every e2fsck with -n: %s", async (_, prepare) => {
		const r = rig();
		prepare(r.world);
		await r.drive("datadisk.peek", SDB, { partition: null });
		await r.attach().catch(() => {});
		await r.call("datadisk.start", { slot: "disk1" }).catch(() => {});
		for (const args of e2fsck(r)) {
			expect(args[0]).toMatch(/^-f?n$/);
			expect(args.filter((a) => /^-[a-z]*[pya]|^-E/.test(a))).toEqual([]);
		}
	});

	it("refuses when the check finds errors", async () => {
		const r = rig();
		r.world.queued.set(DATA_DISK_BINS.e2fsck, [{ code: 4 }]);
		await refused(r.attach(), "CONFLICT", /errors/);
		nothingMade();
	});

	it("mounts an xfs disk once where nobody sees it to replay its log, and checks again", async () => {
		const r = xfs();
		r.world.queued.set(DATA_DISK_BINS.xfsRepair, [
			{ code: 1, stderr: ALERT },
			{ code: 0 },
		]);
		await r.attach();
		expect(r.world.childCalls).toContainEqual({
			action: "replay",
			device: "/dev/sdb1",
			fsType: "xfs",
		});
	});

	it("refuses an xfs disk with errors left after the replay", async () => {
		const r = xfs();
		r.world.queued.set(DATA_DISK_BINS.xfsRepair, [
			{ code: 1, stderr: ALERT },
			{ code: 1, stderr: "bad" },
		]);
		await refused(r.attach(), "CONFLICT", /errors/);
		nothingMade();
	});

	it("mounts an xfs disk once before it says it has errors, also with no log to replay", async () => {
		const r = xfs();
		r.world.queued.set(DATA_DISK_BINS.xfsRepair, [
			{ code: 1, stderr: "bad" },
			{ code: 1, stderr: "bad" },
		]);
		await refused(r.attach(), "CONFLICT", /errors/);
		expect(r.world.childCalls.map((c) => c.action)).toContain("replay");
		nothingMade();
	});
});

describe("the units that read what is on a disk", () => {
	const closed = [
		"ProtectSystem=strict",
		"DevicePolicy=closed",
		"MemoryMax=50%",
		"CapabilityBoundingSet=",
	];
	const units = (r: ReturnType<typeof rig>, file: string) =>
		r.world.cmds.filter((c) => c.file === file);

	it.each([
		["ext4", DATA_DISK_BINS.dumpe2fs],
		["ext4", DATA_DISK_BINS.e2fsck],
		["xfs", DATA_DISK_BINS.xfsRepair],
		["ext4", DATA_DISK_BINS.blkid],
		["btrfs", DATA_DISK_BINS.od],
	])(
		"may only read one device and keeps no capability (%s, %s)",
		async (fstype, file) => {
			const r = rig(system(), photos({}, { fstype }));
			await (fstype === "btrfs"
				? r.drive("datadisk.peek", SDB, { partition: null })
				: r.attach());
			const found = units(r, file).filter(
				(c) => !c.args.includes("-t") || file === DATA_DISK_BINS.od,
			);
			expect(found.length).toBeGreaterThan(0);
			for (const unit of found) {
				for (const prop of closed) expect(unit.props).toContain(prop);
				const allowed = unit.props.filter((p) => p.startsWith("DeviceAllow="));
				expect(allowed).toHaveLength(1);
				expect(allowed[0]).toBe(`DeviceAllow=${unit.args.at(-1)} r`);
			}
		},
	);

	it("may read every block device to find a file system id, and nothing else", async () => {
		const r = rig();
		await r.attach();
		const search = units(r, DATA_DISK_BINS.blkid).find((c) =>
			c.args.includes("-t"),
		);
		for (const prop of closed) expect(search?.props).toContain(prop);
		expect(search?.props).toContain("DeviceAllow=block-* r");
	});

	const childProps = (r: ReturnType<typeof rig>, action: string) =>
		r.world.cmds.find(
			(c) =>
				c.file === DATA_DISK_BINS.node &&
				(JSON.parse(c.args.at(-1) ?? "{}") as ChildRequest).action === action,
		)?.props;

	it("give the child only what its action needs", async () => {
		const r = rig();
		r.world.ext4Open = true;
		await r.attach();
		await r.call("datadisk.folder", { slot: "disk1", folder: "apps" });
		const of = (action: string) =>
			(childProps(r, action) ?? []).filter((p) =>
				/^(Device|CapabilityBoundingSet)/.test(p),
			);
		expect(of("peek")).toEqual([
			"CapabilityBoundingSet=CAP_SYS_ADMIN CAP_DAC_READ_SEARCH",
			"DevicePolicy=closed",
			"DeviceAllow=/dev/sdb1 r",
			"DeviceAllow=/dev/loop-control rw",
			"DeviceAllow=block-loop rw",
		]);
		// The rule for loop devices holds only where their driver is loaded when the unit starts.
		for (const prop of [
			"Wants=modprobe@loop.service",
			"After=modprobe@loop.service",
		])
			expect(childProps(r, "peek")).toContain(prop);
		expect(of("replay")).toEqual([
			"CapabilityBoundingSet=CAP_SYS_ADMIN",
			"DevicePolicy=closed",
			"DeviceAllow=/dev/sdb1 rw",
		]);
		for (const action of ["prepare", "folder"])
			expect(of(action)).toEqual([
				"CapabilityBoundingSet=CAP_CHOWN CAP_FOWNER CAP_DAC_OVERRIDE CAP_FSETID",
				"DevicePolicy=closed",
			]);
		expect(of("status")).toEqual([
			"CapabilityBoundingSet=CAP_DAC_READ_SEARCH",
			"DevicePolicy=closed",
		]);
	});
});

describe("refusals of attach", () => {
	const sentence = async (
		r: ReturnType<typeof rig>,
		attempt: Promise<unknown>,
		message: RegExp,
	) => {
		await expect(attempt).rejects.toThrow(message);
		// Refused at the first look: the disk was not even looked into.
		expect(r.world.childCalls.filter((c) => c.action !== "status")).toEqual([]);
		expect(r.world.wrote).toEqual([]);
		expect(readdirSync(unitDir)).toEqual([]);
	};

	it.each([
		["mounted somewhere", { mountpoints: ["/mnt/x"] }, /mounted|in use/i],
		["swap", { fstype: "ext4", mountpoints: ["[SWAP]"] }, /swap|mounted/i],
	])("refuses a drive that is %s", async (_, part, message) => {
		const r = rig(system(), photos({}, part));
		await sentence(r, r.attach(), message);
	});

	it("refuses the system disk", async () => {
		const r = rig();
		await sentence(
			r,
			r.drive("datadisk.attach", `Samsung_SSD_980-S6B1-${500 * GIB}`, {
				partition: "/dev/nvme0n1p1",
				uuid: "11111111-1111-2222-3333-444455556666",
				slot: "disk1",
				diskId: DISK_ID,
				takeOver: false,
			}),
			/system/,
		);
	});

	it("refuses a partition that is not on the drive", async () => {
		const r = rig();
		await sentence(
			r,
			r.attach({ partition: "/dev/nvme0n1p1" }),
			/not on that drive/,
		);
	});

	it("refuses while an update runs on the host", async () => {
		const r = rig();
		r.world.busy = true;
		await sentence(r, r.attach(), /update/);
		expect(r.world.cmds).toEqual([]);
	});

	it("refuses a slot folder that is not root's", async () => {
		const r = rigAs(UID + 1);
		await refused(r.attach(), "CONFLICT", /not a folder of neod/);
		nothingMade();
	});

	it("writes nothing when another file system than the one of the unit got mounted", async () => {
		const r = rig();
		r.world.onSystemctl = (verb) => {
			if (verb === "enable")
				(((r.world.lsblk[1] as N).children as N[])[0] as N).uuid = U_NEW;
		};
		// What is there now is not the disk of the unit: it is left, and the owner is told.
		await refused(r.attach(), "CONFLICT", /its place is still taken/);
		expect(r.world.childCalls.map((c) => c.action)).not.toContain("prepare");
	});

	it("looks for something on the slot again right before the unit is written", async () => {
		const r = rig();
		r.world.onLsblk = (runs) => {
			if (runs === 3) r.world.foreignAt.add(join(root, "disk1"));
		};
		await refused(r.attach(), "CONFLICT", /Something else is mounted/);
		expect(r.world.systemctl).toEqual([]);
		expect(readdirSync(unitDir)).toEqual([]);
	});

	it("writes nothing when the same partition belongs to another drive once it is mounted", async () => {
		const r = rig();
		r.world.onSystemctl = (verb) => {
			if (verb === "enable") (r.world.lsblk[1] as N).serial = "OTHER";
		};
		await refused(r.attach(), "UNAVAILABLE", /did not mount/);
		expect(r.world.childCalls.map((c) => c.action)).not.toContain("prepare");
		nothingMade();
	});

	it("writes nothing when another partition of the drive is what got mounted", async () => {
		const second = dev({
			kname: "sdb2",
			"maj:min": "8:18",
			type: "part",
			size: GIB,
			partn: 2,
			start: 4096,
			fstype: "ext4",
			uuid: U_PHOTOS,
		});
		const disk = photos();
		// Listed first, so it is the one a mount by the file system id takes.
		(disk.children as N[]).unshift(second);
		const r = rig(system(), disk);
		r.world.byUuid = ["/dev/sdb1"];
		await refused(r.attach(), "UNAVAILABLE", /did not mount/);
		expect(r.world.childCalls.map((c) => c.action)).not.toContain("prepare");
		nothingMade();
	});

	it("says that the installer cannot help where the folder cannot be protected", async () => {
		const r = rig();
		r.world.unprotected.add(join(root, "disk1"));
		await expect(r.attach()).rejects.toThrow(
			/Run the neod installer again\. If it stays, the system disk cannot protect it and neod cannot use data disks on this server\./,
		);
	});

	it("gives a mount and a stop more time than the unit takes", async () => {
		const r = rig();
		await r.attach();
		await r.call("datadisk.stop", { slot: "disk1" });
		await r.call("datadisk.start", { slot: "disk1" });
		for (const verb of ["enable", "stop", "start"])
			expect(r.world.systemctlTimeouts.get(verb)).toBeGreaterThan(120_000);
	});

	it("says that the place is still taken when a failed attach cannot be taken back", async () => {
		const r = rig();
		r.world.systemctlExit.set("enable", 1);
		r.world.systemctlExit.set("stop", 1);
		await refused(r.attach(), "CONFLICT", /its place is still taken/);
		expect(existsSync(unitFile())).toBe(true);
	});
});

describe("the top folder of an erased disk", () => {
	const made = async (r: ReturnType<typeof rig>) => {
		await r.drive("datadisk.erase", SDB, {
			slot: "disk1",
			holdsFiles: true,
			label: "",
		});
		return r.world.cmds.find((c) => c.file === DATA_DISK_BINS.mkfs)?.args ?? [];
	};

	it("is made for the owner's group, with nothing in it removable by them", async () => {
		expect(await made(rig())).toContain(
			"lazy_itable_init=1,lazy_journal_init=1,root_owner=0:1001,root_perms=01775",
		);
	});

	it("stays root's where the installer names no login user", async () => {
		const r = rig();
		r.world.noLoginUser = true;
		expect(await made(r)).toContain("lazy_itable_init=1,lazy_journal_init=1");
	});

	it.skipIf(!existsSync("/usr/sbin/debugfs"))(
		"comes out that way from the real mkfs.ext4",
		async () => {
			const args = await made(rig());
			const image = join(base, "made.img");
			writeFileSync(image, "");
			truncateSync(image, 64 * 1024 * 1024);
			const run = (file: string, over: string[]) =>
				spawnSync(file, over, { encoding: "utf8" });
			expect(
				run("/usr/sbin/mkfs.ext4", [...args.slice(0, -1), image]).status,
			).toBe(0);
			const top = run("/usr/sbin/debugfs", ["-R", "stat <2>", image]).stdout;
			expect(top).toMatch(/Mode:\s+01775/);
			expect(top).toMatch(/User:\s+0\s+Group:\s+1001/);
		},
	);
});

describe("what is left behind", () => {
	it.each([
		["nothing is gone yet", [0, 1], /^The old contents could not be cleared$/],
		["a part is gone already", [0, 0, 1], /only be cleared in part/],
	])("says so when clearing fails and %s", async (_, codes, sentence) => {
		const r = rig();
		r.world.queued.set(
			DATA_DISK_BINS.wipefs,
			codes.map((code) => ({ code })),
		);
		await expect(
			r.drive("datadisk.erase", SDB, {
				slot: "disk1",
				holdsFiles: true,
				label: "",
			}),
		).rejects.toThrow(sentence);
		expect(r.world.wrote).not.toContain(DATA_DISK_BINS.sfdisk);
	});

	it("keeps the lock of a disk whose unit was changed by hand", async () => {
		const r = rig();
		await r.attach();
		writeFileSync(
			unitFile(),
			`[Mount]\nWhat=/dev/disk/by-uuid/${U_PHOTOS}\nWhere=/mnt/mine\n`,
		);
		expect([...(await readDataDiskUuids(unitDir))]).toEqual([U_PHOTOS]);
		rmSync(unitFile());
		symlinkSync("/dev/null", unitFile());
		expect([...(await readDataDiskUuids(unitDir))]).toEqual([]);
	});

	it("writes the unit before its drop-in, so that no drop-in is left alone", async () => {
		const r = rig();
		const written: string[] = [];
		r.world.onSystemctl = (verb) => {
			if (verb === "daemon-reload")
				written.push(readdirSync(unitDir).sort().join(" "));
		};
		await r.attach();
		expect(written[0]).toBe("srv-disks-disk1.mount");
	});
});

describe("refusals of erase after the table was written", () => {
	const erase = (r: ReturnType<typeof rig>) =>
		r.drive("datadisk.erase", SDB, {
			slot: "disk1",
			holdsFiles: true,
			label: "",
		});

	it("asks for the count of media once more right before the new table", async () => {
		const r = rig();
		// Another medium once the last old content is cleared.
		r.world.onRun = (file) => {
			if (
				file === DATA_DISK_BINS.wipefs &&
				r.world.cmds.at(-1)?.args.at(-1) === "/dev/sdb"
			)
				r.world.diskseq = "8";
		};
		await refused(erase(r), "CONFLICT", /drive changed/);
		expect(r.world.wrote).toEqual([
			DATA_DISK_BINS.wipefs,
			DATA_DISK_BINS.wipefs,
		]);
	});

	it("needs exactly one partition", async () => {
		const r = rig();
		r.world.twoPartitions = true;
		await refused(erase(r), "UNAVAILABLE", /could not be erased/);
		expect(r.world.wrote).not.toContain(DATA_DISK_BINS.mkfs);
	});

	it("needs the same drive right before the file system", async () => {
		const r = rig();
		r.world.onRun = (file) => {
			if (file === DATA_DISK_BINS.test)
				(((r.world.lsblk[1] as N).children as N[])[0] as N).size = 10 * GIB;
		};
		await refused(erase(r), "CONFLICT", /changed/);
		expect(r.world.wrote).not.toContain(DATA_DISK_BINS.mkfs);
	});

	it("asks the kernel for holders once more right before the file system", async () => {
		const r = rig();
		r.world.onRun = (file) => {
			if (file !== DATA_DISK_BINS.test) return;
			// A partition that only the kernel knows.
			r.world.kernelOnly = ["sdb2"];
			r.world.holders.set("sdb2", ["md0"]);
		};
		await refused(erase(r), "CONFLICT", /Another device uses this drive/);
		expect(r.world.wrote).not.toContain(DATA_DISK_BINS.mkfs);
	});

	it("takes holders that cannot be read for taken", async () => {
		const r = rig();
		r.world.onLsblk = (runs) => {
			// After the list was read: only the second look at the holders fails.
			if (runs === 2) r.world.noHolders = true;
		};
		await refused(erase(r), "UNAVAILABLE", /could not look at that drive/);
		expect(r.world.wrote).toEqual([]);
	});
});

describe("datadisk.start, stop and eject", () => {
	const attached = async (...devices: N[]) => {
		const r = rig(...devices);
		await r.attach();
		r.world.order = [];
		r.world.cmds = [];
		return r;
	};

	it("mounts nothing while two disks carry the file system id", async () => {
		const r = await attached();
		await r.call("datadisk.stop", { slot: "disk1" });
		r.world.order = [];
		r.world.byUuid = ["/dev/sdb1", "/dev/sdd1"];
		await refused(
			r.call("datadisk.start", { slot: "disk1" }),
			"CONFLICT",
			/same file system id/,
		);
		expect(r.world.order).not.toContain("systemctl start");
	});

	it("looks at the folder's protection again before it mounts", async () => {
		const r = await attached();
		await r.call("datadisk.stop", { slot: "disk1" });
		r.world.order = [];
		await r.call("datadisk.start", { slot: "disk1" });
		expect(r.world.order).toContain("lsattr");
		expect(r.world.order.indexOf("lsattr")).toBeLessThan(
			r.world.order.indexOf("systemctl start"),
		);
	});

	describe("a stopped disk that does not mount", () => {
		const unit = async (r: ReturnType<typeof rig>) =>
			((await r.call("datadisk.status", {})) as DataDiskStatus).slots[0];
		const stopped = async () => {
			const r = await attached();
			await r.call("datadisk.stop", { slot: "disk1" });
			expect(await unit(r)).toMatchObject({ comesBack: false });
			r.world.systemctlExit.set("start", 1);
			return r;
		};
		const start = (r: ReturnType<typeof rig>) =>
			r.call("datadisk.start", { slot: "disk1" });

		it("is connected by the next start of the host when it is there", async () => {
			const r = await stopped();
			r.world.unitStates.set("srv-disks-disk1.mount", "failed");
			await refused(
				start(r),
				"UNAVAILABLE",
				/did not mount, although it is there/,
			);
			expect(await unit(r)).toMatchObject({ comesBack: true, mounted: false });
			r.world.systemctlExit.clear();
			await r.world.restart();
			expect(await unit(r)).toMatchObject({ mounted: true, ours: true });
		});

		it("does not promise that when it could not be switched on for it", async () => {
			const r = await stopped();
			r.world.systemctlExit.set("enable", 1);
			const said = await start(r).then(
				() => "",
				(e: Error) => e.message,
			);
			expect(said).toContain("did not mount, although it is there");
			expect(said).not.toMatch(/next start|restart/i);
			expect(await unit(r)).toMatchObject({ comesBack: false });
			r.world.systemctlExit.delete("enable");
			await refused(start(r), "UNAVAILABLE", /next start of the server/);
		});

		it("can be put aside again", async () => {
			const r = await stopped();
			await refused(start(r), "UNAVAILABLE");
			expect(await unit(r)).toMatchObject({ comesBack: true, mounted: false });
			await r.call("datadisk.stop", { slot: "disk1" });
			expect(await unit(r)).toMatchObject({ comesBack: false });
			r.world.systemctlExit.clear();
			await r.world.restart();
			expect(await unit(r)).toMatchObject({ mounted: false });
		});

		it("also when its first part cannot be read any more and only its name is left", async () => {
			const r = await stopped();
			r.world.byUuid = [];
			await refused(start(r), "UNAVAILABLE");
			expect(await unit(r)).toMatchObject({ comesBack: true });
		});

		it("also when its mount only takes longer than neod waits", async () => {
			const r = await stopped();
			r.world.unitStates.set("srv-disks-disk1.mount", "activating");
			await refused(start(r), "UNAVAILABLE", /still being checked/);
			expect(await unit(r)).toMatchObject({ comesBack: true });
		});

		it("stays stopped when it is not there", async () => {
			const r = await stopped();
			r.world.lsblk = [system()];
			await refused(
				start(r),
				"UNAVAILABLE",
				/did not mount. Check that it is connected/,
			);
			expect(await unit(r)).toMatchObject({ comesBack: false, present: false });
		});

		it("stays stopped while two disks have its id: a start of the host could take either", async () => {
			const r = await stopped();
			r.world.byUuid = ["/dev/sdb1", "/dev/sdd1"];
			await refused(start(r), "CONFLICT");
			expect(await unit(r)).toMatchObject({ comesBack: false });
		});
	});

	it("leaves the folder alone while the disk is mounted there", async () => {
		const r = await attached();
		await r.call("datadisk.start", { slot: "disk1" });
		expect(r.world.order).not.toContain("lsattr");
		expect(r.world.order.some((s) => s.startsWith("umount"))).toBe(false);
	});

	it("lets go of a mount whose device is gone, and only then", async () => {
		const r = await attached();
		const d = ((r.world.lsblk[1] as N).children as N[])[0] as N;
		d.mountpoints = [null];
		r.world.staleAt.add(join(root, "disk1"));
		await r.call("datadisk.start", { slot: "disk1" });
		expect(
			r.world.cmds.find((c) => c.file === DATA_DISK_BINS.umount)?.args,
		).toEqual(["-l", "--", join(root, "disk1")]);
	});

	it("does not mount over something else, nor take it away", async () => {
		const r = await attached();
		await r.call("datadisk.stop", { slot: "disk1" });
		r.world.order = [];
		r.world.foreignAt.add(join(root, "disk1"));
		await refused(
			r.call("datadisk.start", { slot: "disk1" }),
			"CONFLICT",
			/Something else is mounted/,
		);
		await refused(r.call("datadisk.detach", { slot: "disk1" }), "CONFLICT");
		// Nothing of it was unmounted by force either.
		expect(r.world.order.some((s) => s.startsWith("umount"))).toBe(false);
		expect(existsSync(unitFile())).toBe(true);
	});

	it("says there is no such data disk for a slot without a unit", async () => {
		const r = rig();
		await refused(r.call("datadisk.start", { slot: "disk2" }), "NOT_FOUND");
		await refused(r.call("datadisk.stop", { slot: "disk2" }), "NOT_FOUND");
		expect(r.world.systemctl).toEqual([]);
	});

	it("says a disk in use cannot be stopped", async () => {
		const r = await attached();
		r.world.systemctlExit.set("stop", 1);
		await refused(
			r.call("datadisk.stop", { slot: "disk1" }),
			"CONFLICT",
			/using/,
		);
	});

	it("ejects only a removable drive that holds that slot's disk", async () => {
		const internal = await attached();
		await refused(
			internal.drive("datadisk.eject", SDB, { slot: "disk1" }),
			"CONFLICT",
			/removable/,
		);
		const usb = await attached(
			system(),
			photos({ tran: "usb", rm: true }),
			blank(),
		);
		await refused(
			usb.drive("datadisk.eject", `Elements-WX12-${1000 * GIB}`, {
				slot: "disk1",
			}),
			"CONFLICT",
		);
		expect(usb.world.wrote).toEqual([]);
		expect(await usb.drive("datadisk.eject", SDB, { slot: "disk1" })).toEqual({
			poweredOff: true,
		});
		expect(usb.world.wrote).toEqual([DATA_DISK_BINS.tee]);
		// The unit stays: plugging it in mounts it again.
		expect(existsSync(unitFile())).toBe(true);
	});

	it("does not eject a drive while another part of it is mounted", async () => {
		const usb = await attached(system(), photos({ tran: "usb", rm: true }));
		((usb.world.lsblk[1] as N).children as N[]).push(
			dev({
				kname: "sdb2",
				"maj:min": "8:18",
				type: "part",
				size: GIB,
				partn: 2,
				start: 4096,
				mountpoints: ["/mnt/y"],
			}),
		);
		await refused(
			usb.drive("datadisk.eject", SDB, { slot: "disk1" }),
			"CONFLICT",
			/Another part of this drive is in use/,
		);
		expect(usb.world.systemctl.map((a) => a[0])).not.toContain("stop");
		expect(usb.world.wrote).toEqual([]);
	});

	const second = (over: object): N =>
		dev({
			kname: "sdb2",
			"maj:min": "8:18",
			type: "part",
			size: GIB,
			partn: 2,
			start: 4096,
			...over,
		});

	it.each([
		["active swap", { fstype: "swap", mountpoints: ["[SWAP]"] }, /in use|swap/],
		["an LVM member", { fstype: "LVM2_member" }, /LVM volume group/],
		["a machine's disk", {}, /virtual machine uses this disk/],
	])(
		"does not eject a drive whose other part is %s",
		async (name, part, message) => {
			const usb = await attached(system(), photos({ tran: "usb", rm: true }));
			((usb.world.lsblk[1] as N).children as N[]).push(second(part));
			if (name === "a machine's disk") usb.world.machineDisks = ["/dev/sdb2"];
			await refused(
				usb.drive("datadisk.eject", SDB, { slot: "disk1" }),
				"CONFLICT",
				message,
			);
			expect(usb.world.systemctl.map((a) => a[0])).not.toContain("stop");
			expect(usb.world.wrote).toEqual([]);
		},
	);

	it("ejects while neod cannot tell which disks the machines use, and when the drive is write protected", async () => {
		const usb = await attached(system(), photos({ tran: "usb", rm: true }));
		usb.world.machineDisks = null;
		(usb.world.lsblk[1] as N).ro = true;
		expect(await usb.drive("datadisk.eject", SDB, { slot: "disk1" })).toEqual({
			poweredOff: true,
		});
	});

	it("does not power off a drive in use", async () => {
		const usb = await attached(system(), photos({ tran: "usb", rm: true }));
		usb.world.systemctlExit.set("stop", 1);
		await refused(
			usb.drive("datadisk.eject", SDB, { slot: "disk1" }),
			"CONFLICT",
			/using/,
		);
		expect(usb.world.wrote).toEqual([]);
	});
});

describe("what lies on a slot, for start, stop, eject and detach", () => {
	const OPS = ["start", "stop", "eject", "detach"] as const;
	const at = () => join(root, "disk1");

	const attachedUsb = async () => {
		const r = rig(system(), photos({ tran: "usb", rm: true }), blank());
		await r.attach();
		r.world.order = [];
		r.world.cmds = [];
		r.world.systemctl = [];
		return r;
	};
	const run = (
		r: Awaited<ReturnType<typeof attachedUsb>>,
		op: (typeof OPS)[number],
	) =>
		op === "eject"
			? r.drive("datadisk.eject", SDB, { slot: "disk1" })
			: r.call(`datadisk.${op}`, { slot: "disk1" });
	const umounts = (r: Awaited<ReturnType<typeof attachedUsb>>) =>
		r.world.cmds
			.filter((c) => c.file === DATA_DISK_BINS.umount)
			.map((c) => c.args);
	const partition = (r: Awaited<ReturnType<typeof attachedUsb>>) =>
		((r.world.lsblk[1] as N).children as N[])[0] as N;

	it.each(OPS)(
		"%s lets go of a mount whose disk the host no longer has",
		async (op) => {
			const r = await attachedUsb();
			partition(r).mountpoints = [null];
			r.world.staleAt.add(at());
			await run(r, op);
			expect(umounts(r)).toEqual([["-l", "--", at()]]);
		},
	);

	const untouched = async (
		r: Awaited<ReturnType<typeof attachedUsb>>,
		op: (typeof OPS)[number],
	) => {
		await refused(
			run(r, op),
			"CONFLICT",
			/Something else is mounted at .*disk1\. Unmount it first/,
		);
		expect(umounts(r)).toEqual([]);
		expect(r.world.systemctl).toEqual([]);
		expect(r.world.wrote).toEqual([]);
		expect(existsSync(unitFile())).toBe(true);
	};

	describe.each([
		[
			"a memory file system on the empty folder",
			(r: Awaited<ReturnType<typeof attachedUsb>>) => {
				partition(r).mountpoints = [null];
				r.world.foreignAt.add(at());
			},
		],
		[
			"another disk on the folder",
			(r: Awaited<ReturnType<typeof attachedUsb>>) => {
				partition(r).mountpoints = [null];
				r.world.over.push([at(), "8:32"]);
			},
		],
		[
			"something over the data disk",
			(r: Awaited<ReturnType<typeof attachedUsb>>) =>
				r.world.over.push([at(), "0:44"]),
		],
		[
			"something mounted inside the data disk",
			(r: Awaited<ReturnType<typeof attachedUsb>>) =>
				r.world.over.push([`${at()}/in`, "0:44"]),
		],
		[
			"a table that cannot be read",
			(r: Awaited<ReturnType<typeof attachedUsb>>) => {
				r.world.noTable = true;
			},
		],
	])("with %s", (_, spoil) => {
		it.each(OPS)("%s leaves it and says so", async (op) => {
			const r = await attachedUsb();
			spoil(r);
			await untouched(r, op);
		});
	});

	it.each(["stop", "detach"] as const)(
		"%s takes the disk off what lies under it, and leaves that",
		async (op) => {
			const r = await attachedUsb();
			r.world.under.push([at(), "0:44"]);
			await refused(run(r, op), "CONFLICT", /Something else is mounted/);
			// Only the top: a stop of the unit would go on to what is under it.
			expect(umounts(r)).toEqual([["--", at()]]);
			expect(r.world.systemctl).toEqual([]);
			expect(partition(r).mountpoints).toEqual([null]);
			expect(r.world.under).toHaveLength(1);
		},
	);

	it("looks again after each mount it lets go of", async () => {
		const r = await attachedUsb();
		partition(r).mountpoints = [null];
		r.world.over.push([at(), "8:98"], [at(), "8:97"]);
		// Two disks that are gone, one on the other.
		await run(r, "stop");
		expect(umounts(r)).toEqual([
			["-l", "--", at()],
			["-l", "--", at()],
		]);
	});
});

describe("datadisk.detach", () => {
	it("stops and removes the units, and never touches the disk or the slot folder", async () => {
		const r = rig();
		await r.attach();
		r.world.order = [];
		r.world.childCalls = [];
		await r.call("datadisk.detach", { slot: "disk1" });
		nothingMade();
		expect(r.world.childCalls.filter((c) => c.action !== "status")).toEqual([]);
		expect(r.world.wrote).toEqual([]);
	});

	it("keeps the unit while the disk is still mounted", async () => {
		const r = rig();
		await r.attach();
		r.world.systemctlExit.set("stop", 1);
		await refused(r.call("datadisk.detach", { slot: "disk1" }), "CONFLICT");
		expect(existsSync(unitFile())).toBe(true);
	});

	it("leaves what a slot folder holds", async () => {
		const r = rig();
		await r.attach();
		writeFileSync(join(root, "disk1", "x"), "");
		await r.call("datadisk.detach", { slot: "disk1" });
		expect(existsSync(join(root, "disk1", "x"))).toBe(true);
		expect(readdirSync(unitDir)).toEqual([]);
	});

	it("leaves a unit that is not neod's", async () => {
		const r = rig();
		writeFileSync(unitFile(), "[Mount]\n");
		await refused(r.call("datadisk.detach", { slot: "disk1" }), "CONFLICT");
		expect(readFileSync(unitFile(), "utf8")).toBe("[Mount]\n");
		expect(r.world.systemctl).toEqual([]);
	});
});

describe("datadisk.restore", () => {
	const restore = (r: ReturnType<typeof rig>, over: object = {}) =>
		r.call("datadisk.restore", {
			slot: "disk1",
			uuid: U_PHOTOS,
			fsType: "ext4",
			removable: false,
			encrypted: false,
			...over,
		});

	it("writes the unit of a disk that is mounted at its own slot", async () => {
		const r = rig();
		await r.attach();
		expect(await restore(r)).toEqual({ ok: true, mounted: true });
		expect(await restore(r)).toEqual({ ok: true, mounted: true });
	});

	it("says when the unit is written and the disk did not connect", async () => {
		const r = rig();
		r.world.systemctlExit.set("enable", 1);
		expect(await restore(r)).toEqual({ ok: true, mounted: false });
		expect(existsSync(unitFile())).toBe(true);
	});

	it("needs the slot folder protected while nothing is mounted there", async () => {
		const r = rig();
		r.world.unprotected.add(join(root, "disk1"));
		await refused(restore(r), "UNAVAILABLE", /not protected/);
		nothingMade();
	});

	it("writes nothing while two disks carry the id", async () => {
		const r = rig();
		r.world.byUuid = ["/dev/sdb1", "/dev/sdd1"];
		await refused(restore(r), "CONFLICT", /same file system id/);
		nothingMade();
	});

	it("judges the drive by the rule of every other operation", async () => {
		const r = rig(system(), photos({ ro: true }));
		await refused(restore(r), "CONFLICT", /protected/i);
		const machine = rig();
		machine.world.machineDisks = ["/dev/sdb"];
		await refused(restore(machine), "CONFLICT", /virtual machine/);
		nothingMade();
	});

	it("does not work on a drive that something else changes", async () => {
		const r = rig();
		await r.kit.exclusive(SDB, async () => {
			await refused(restore(r), "CONFLICT", /Another change to this drive/);
		});
		nothingMade();
	});

	it("writes a unit for a disk that is away only where the same unit is", async () => {
		const r = rig(system());
		await refused(restore(r), "CONFLICT", /Connect the disk first/);
		nothingMade();
		const there = rig();
		await restore(there);
		there.world.lsblk = [system()];
		expect(await restore(there)).toMatchObject({ ok: true });
		await refused(
			restore(there, { removable: true }),
			"CONFLICT",
			/Connect the disk first/,
		);
	});

	it("writes the unit and the folder again without touching the disk", async () => {
		const r = rig();
		await restore(r);
		expect(readFileSync(unitFile(), "utf8")).toContain(U_PHOTOS);
		expect(existsSync(join(root, "disk1"))).toBe(true);
		expect(r.world.childCalls.filter((c) => c.action !== "status")).toEqual([]);
		expect(r.world.wrote).toEqual([]);
	});

	it("never writes a unit for a file system of the system disk or one that is mounted elsewhere", async () => {
		const r = rig();
		await refused(
			restore(r, { uuid: "11111111-1111-2222-3333-444455556666" }),
			"CONFLICT",
			/Holds the system/,
		);
		const busy = rig(system(), photos({}, { mountpoints: ["/mnt/x"] }));
		await refused(restore(busy), "CONFLICT", /is mounted at \/mnt\/x/);
		nothingMade();
	});

	it("refuses another unit at the slot, an id another slot has, and another file system", async () => {
		const r = rig();
		await restore(r);
		await refused(restore(r, { uuid: U_NEW }), "CONFLICT", /taken/);
		await refused(restore(r, { slot: "disk2" }), "CONFLICT", /already/);
		rmSync(unitFile());
		rmSync(join(unitDir, dropInName(U_PHOTOS), ".."), { recursive: true });
		await refused(restore(r, { fsType: "xfs" }), "CONFLICT");
		expect(existsSync(unitFile())).toBe(false);
	});
});

describe("datadisk.folder", () => {
	it("makes the folder only on the disk that is mounted there", async () => {
		const r = rig();
		await r.attach();
		r.world.cmds = [];
		await r.call("datadisk.folder", { slot: "disk1", folder: "apps" });
		expect(r.world.childCalls.at(-1)).toEqual({
			action: "folder",
			root: join(root, "disk1"),
			device: "8:17",
			folder: "apps",
			uid: UID,
			gid: 990,
		});
		await r.call("datadisk.folder", { slot: "disk1", folder: "drop" });
		expect(r.world.childCalls.at(-1)).toMatchObject({ uid: 995, gid: 994 });
	});

	it("passes on which app and which part of its data, and nothing that is not such a name", async () => {
		const r = rig();
		await r.attach();
		const app = { stack: "demo", data: "vol-pgdata-0a1b2c3d.1" };
		await r.call("datadisk.folder", { slot: "disk1", folder: "apps", app });
		expect(r.world.childCalls.at(-1)).toMatchObject({ folder: "apps", app });
		// what the helper's door lets in, before any of this runs
		for (const bad of [
			{ folder: "drop", app },
			{ folder: "apps", app: { ...app, stack: "../x" } },
			{ folder: "apps", app: { ...app, data: "/etc" } },
			{ folder: "apps", app: { ...app, path: "/etc" } },
		])
			expect(
				DataDiskFolderArgs.safeParse({ slot: "disk1", ...bad }).success,
			).toBe(false);
		r.world.child.set("folder", { ok: false, refusal: "there" });
		await refused(
			r.call("datadisk.folder", { slot: "disk1", folder: "apps", app }),
			"CONFLICT",
		);
	});

	it("gives the folder of machine disks to root alone", async () => {
		const r = rig();
		await r.attach();
		await r.call("datadisk.folder", { slot: "disk1", folder: "machines" });
		expect(r.world.childCalls.at(-1)).toMatchObject({
			folder: "machines",
			uid: UID,
			gid: UID,
		});
	});

	it("is made while a machine's disk is copied to that disk, which is not taken out of use meanwhile", async () => {
		const r = rig();
		await r.attach();
		await r.kit.exclusive(`${copyKey("disk1")}:vm-1`, async () => {
			await r.call("datadisk.folder", { slot: "disk1", folder: "machines" });
			for (const op of ["stop", "detach", "start"] as const)
				await refused(
					r.call(`datadisk.${op}`, { slot: "disk1" }),
					"CONFLICT",
					/disk of a machine is being copied/,
				);
			await refused(
				r.call("datadisk.eject", {
					slot: "disk1",
					driveId: SDB,
					expect: "a".repeat(32),
				}),
				"CONFLICT",
				/disk of a machine is being copied/,
			);
		});
		await r.call("datadisk.stop", { slot: "disk1" });
	});

	it("makes nothing when the disk is not there", async () => {
		const r = rig();
		await r.attach();
		await r.call("datadisk.stop", { slot: "disk1" });
		r.world.childCalls = [];
		await refused(
			r.call("datadisk.folder", { slot: "disk1", folder: "apps" }),
			"UNAVAILABLE",
		);
		expect(r.world.childCalls).toEqual([]);
	});

	it("says when something else is where the folder goes", async () => {
		const r = rig();
		await r.attach();
		r.world.child.set("folder", { ok: false, refusal: "link" });
		await refused(
			r.call("datadisk.folder", { slot: "disk1", folder: "drop" }),
			"CONFLICT",
		);
	});
});

describe("datadisk.status", () => {
	it("names a place whose unit it cannot read, and still says the others", async () => {
		const r = rig();
		await r.attach();
		writeFileSync(unitFile("disk3"), "# written by neo-helper\n[Mount]\n");
		expect(await r.call("datadisk.status", {})).toMatchObject({
			slots: [{ slot: "disk1" }],
			unreadable: ["disk3"],
		});
		// with nothing but such a unit, too
		const only = rig();
		writeFileSync(unitFile("disk2"), "# written by neo-helper\n");
		expect(await only.call("datadisk.status", {})).toEqual({
			slots: [],
			unreadable: ["disk2"],
		});
	});

	it("says when the marker on a disk was written for another place or another disk", async () => {
		const r = rig();
		await r.attach();
		for (const markerFor of [
			{ slot: "disk2", fsUuid: U_PHOTOS },
			{ slot: "disk1", fsUuid: "0f0f0f0f-0000-4000-8000-000000000000" },
			null,
		]) {
			r.world.markerFor = markerFor;
			expect(await r.call("datadisk.status", {})).toMatchObject({
				slots: [{ markerFits: false }],
			});
		}
	});

	it("says that the mount on top at its place is not the disk's", async () => {
		const r = rig();
		await r.attach();
		const ours = async () =>
			((await r.call("datadisk.status", {})) as DataDiskStatus).slots[0]?.ours;
		expect(await ours()).toBe(true);
		// something inside the disk takes nothing of it away
		r.world.over.push([`${join(root, "disk1")}/in`, "0:44"]);
		expect(await ours()).toBe(true);
		r.world.over.push([join(root, "disk1"), "8:32"]);
		expect(await ours()).toBe(false);
	});

	it("says when the marker could not be read for an error of the disk, and only then", async () => {
		const r = rig();
		await r.attach();
		const look = async () => {
			const { slots } = (await r.call("datadisk.status", {})) as {
				slots: object[];
			};
			return slots[0];
		};
		// a neod that does not know the word yet reads the answer for a sound disk
		expect(await look()).not.toHaveProperty("markerUnread");
		r.world.child.set("status", {
			ok: true,
			slots: [
				{
					slot: "disk1",
					mounted: true,
					stale: false,
					readOnly: false,
					markerDiskId: null,
					markerFor: null,
					markerUnread: true,
					totalBytes: null,
					freeBytes: null,
				},
			],
		});
		expect(await look()).toMatchObject({
			ours: true,
			markerDiskId: null,
			markerUnread: true,
		});
	});

	it("says per slot what the host shows, with no file names", async () => {
		const r = rig();
		await r.attach();
		expect(await r.call("datadisk.status", {})).toEqual({
			slots: [
				{
					slot: "disk1",
					uuid: U_PHOTOS,
					fsType: "ext4",
					removable: false,
					unit: "active",
					result: "success",
					comesBack: true,
					present: true,
					encrypted: false,
					locked: false,
					driveId: SDB,
					mounted: true,
					ours: true,
					readOnly: false,
					markerDiskId: DISK_ID,
					markerFits: true,
					totalBytes: 3000,
					freeBytes: 1000,
				},
			],
			unreadable: [],
		});
	});

	it("says a disk that is gone is gone, and runs nothing with no data disk", async () => {
		const empty = rig();
		expect(await empty.call("datadisk.status", {})).toEqual({
			slots: [],
			unreadable: [],
		});
		expect(empty.world.cmds).toEqual([]);
		const r = rig();
		await r.attach();
		r.world.lsblk = [system()];
		expect(await r.call("datadisk.status", {})).toMatchObject({
			slots: [{ present: false, driveId: null, ours: false }],
		});
	});
});

describe("the disk with Docker's images", () => {
	it("is not stopped, ejected or detached, whoever asks", async () => {
		const r = rig();
		await r.attach();
		const units = createDockerStoreUnits({ dir: unitDir, run: r.world.ctl });
		const device = deviceOf("disk1", { uuid: U_PHOTOS, volume: null });
		await units.writeOwnedUnit(
			DOCKER_STORE_UNIT,
			renderStoreUnit("disk1", device),
		);
		// the unit alone puts nothing in place: containerd's own drop-in decides
		expect(await readDockerStoreSlot(unitDir)).toBe(null);
		await units.writeOwnedUnit(
			CONTAINERD_DROP_IN,
			renderDropIn(CONTAINERD_DROP_IN),
		);
		r.world.order = [];
		for (const call of [
			() => r.call("datadisk.stop", { slot: "disk1" }),
			() => r.drive("datadisk.eject", SDB, { slot: "disk1" }),
			() => r.call("datadisk.detach", { slot: "disk1" }),
		])
			await refused(call(), "CONFLICT", /Docker's images are on this disk/);
		expect(r.world.order.some((s) => /stop|umount/.test(s))).toBe(false);
		expect(existsSync(unitFile())).toBe(true);
		rmSync(join(unitDir, CONTAINERD_DROP_IN));
		await r.call("datadisk.stop", { slot: "disk1" });
	});

	it("nor when a move of them ends right after it was asked for", async () => {
		const r = rig();
		await r.attach();
		const units = createDockerStoreUnits({ dir: unitDir, run: r.world.ctl });
		await units.writeOwnedUnit(
			DOCKER_STORE_UNIT,
			renderStoreUnit(
				"disk1",
				deviceOf("disk1", { uuid: U_PHOTOS, volume: null }),
			),
		);
		for (const call of [
			() => r.call("datadisk.stop", { slot: "disk1" }),
			() => r.drive("datadisk.eject", SDB, { slot: "disk1" }),
			() => r.call("datadisk.detach", { slot: "disk1" }),
		]) {
			rmSync(join(unitDir, CONTAINERD_DROP_IN), { force: true });
			r.world.asked = () => {
				mkdirSync(join(unitDir, dirname(CONTAINERD_DROP_IN)), {
					recursive: true,
				});
				writeFileSync(
					join(unitDir, CONTAINERD_DROP_IN),
					renderDropIn(CONTAINERD_DROP_IN),
				);
			};
			await refused(call(), "CONFLICT", /Docker's images are on this disk/);
		}
	});

	it("is only what is mounted there and is neod's own", async () => {
		const r = rig();
		expect(await r.diskAt("disk1")).toBe(null);
		await r.attach();
		expect(await r.diskAt("disk1")).toMatchObject({
			unit: { uuid: U_PHOTOS },
			readOnly: false,
		});
		await r.call("datadisk.stop", { slot: "disk1" });
		expect(await r.diskAt("disk1")).toBe(null);
	});
});
