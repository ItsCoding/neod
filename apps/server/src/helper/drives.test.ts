import type { Drive } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { parseMountinfo } from "../mountinfo.js";
import {
	analyse,
	cleanText,
	DRIVES_FIXED,
	type DrivesDeps,
	LSBLK_COLUMNS,
	parseLsblk,
	parseMdstat,
	parsePvs,
	parseSwaps,
	type RawHost,
	readDrives,
	readHost,
} from "./drives.js";
import { createOps, defaultOpsDeps, runOp } from "./ops.js";
import type { MoveRecordRead } from "./system-move.js";

// disk.drives: lsblk, mountinfo, swaps, mdstat and pvs fixtures of a few believable hosts. Nothing here runs a program: the
// helper's `run`, `readText` and `listDir` are replaced by the text of the fixtures.

const GIB = 2 ** 30;

type N = Record<string, unknown>;

/** A block device as lsblk prints it with the columns of the helper. */
const dev = (over: N): N => ({
	name: over.kname,
	path: `/dev/${over.kname}`,
	size: 0,
	rm: false,
	ro: false,
	hotplug: false,
	mountpoints: [null],
	...over,
});

const part = (kname: string, majmin: string, over: N = {}): N =>
	dev({ kname, "maj:min": majmin, type: "part", ...over });

const mi = (
	id: number,
	majmin: string,
	mp: string,
	source: string,
	fstype = "ext4",
	root = "/",
): string =>
	`${id} 1 ${majmin} ${root} ${mp} rw,relatime shared:1 - ${fstype} ${source} rw`;

const lsblkText = (...devices: N[]): string =>
	JSON.stringify({ blockdevices: devices });

/** What a test says about a host: lsblk devices and mountinfo lines as written here, the rest as `RawHost` has it. */
type HostFixture = Pick<
	Partial<RawHost>,
	"swaps" | "mdMembers" | "pvs" | "holders"
> & { lsblk: N[]; mounts: string[] };

function host(over: HostFixture): RawHost {
	return {
		lsblk: parseLsblk(lsblkText(...over.lsblk)),
		swaps: over.swaps ?? [],
		mounts: parseMountinfo(over.mounts.join("\n")),
		mdMembers: over.mdMembers ?? new Set(),
		pvs: over.pvs ?? new Set(),
		holders: over.holders ?? {},
		now: 1_800_000_000_000,
	};
}

/** The system NVMe: an EFI partition, the root file system and a swap partition. */
const nvme = (): N =>
	dev({
		kname: "nvme0n1",
		"maj:min": "259:0",
		type: "disk",
		size: 500 * GIB,
		tran: "nvme",
		model: "Samsung SSD 980",
		serial: "S6B1NX0T123456",
		wwn: "eui.002538b411234567",
		pttype: "gpt",
		children: [
			part("nvme0n1p1", "259:1", {
				size: GIB,
				partn: 1,
				start: 2048,
				fstype: "vfat",
				label: "EFI",
				uuid: "1A2B-3C4D",
				mountpoints: ["/boot/efi"],
				fsused: 6_000_000,
			}),
			part("nvme0n1p2", "259:2", {
				size: 460 * GIB,
				partn: 2,
				start: 2_099_200,
				fstype: "ext4",
				uuid: "7a1e0f4a-0000-4000-8000-000000000001",
				mountpoints: ["/"],
				fsused: 100 * GIB,
			}),
			part("nvme0n1p3", "259:3", {
				size: 8 * GIB,
				partn: 3,
				start: 900_000_000,
				fstype: "swap",
				mountpoints: ["[SWAP]"],
			}),
		],
	});
const NVME_MOUNTS = [
	mi(30, "259:1", "/boot/efi", "/dev/nvme0n1p1", "vfat"),
	mi(31, "259:2", "/", "/dev/nvme0n1p2"),
];

const find = (drives: Drive[], path: string): Drive => {
	const drive = drives.find((d) => d.path === path);
	if (!drive) throw new Error(`no drive ${path}`);
	return drive;
};

describe("a system NVMe", () => {
	const { list, facts } = analyse(
		host({ lsblk: [nvme()], mounts: NVME_MOUNTS }),
	);
	const drive = find(list.drives, "/dev/nvme0n1");

	it("is one drive with its facts, a GPT and three partitions", () => {
		expect(list.drives).toHaveLength(1);
		expect(list.at).toBe(1_800_000_000_000);
		expect(drive).toMatchObject({
			id: "wwn-eui.002538b411234567",
			bus: "nvme",
			model: "Samsung SSD 980",
			serial: "S6B1NX0T123456",
			sizeBytes: 500 * GIB,
			removable: false,
			readOnly: false,
			table: "gpt",
		});
		expect(drive.partitions.map((p) => [p.path, p.number, p.fsType])).toEqual([
			["/dev/nvme0n1p1", 1, "vfat"],
			["/dev/nvme0n1p2", 2, "ext4"],
			["/dev/nvme0n1p3", 3, "swap"],
		]);
		expect(drive.partitions[0]).toMatchObject({
			start: 2048 * 512,
			label: "EFI",
			mountpoints: ["/boot/efi"],
			usedBytes: 6_000_000,
		});
		// not mounted: no used bytes; swap is in use
		expect(drive.partitions[2]).toMatchObject({
			mountpoints: [],
			usedBytes: null,
			use: ["swap"],
		});
	});

	it("is the system and locked, with the sentence", () => {
		expect(drive.use).toEqual(["system", "mounted", "swap"]);
		expect(drive.partitions[1]?.use).toEqual(["system", "mounted"]);
		expect(drive.changeable).toBe(false);
		expect(drive.lockedReason).toBe("Holds the system");
		expect(facts.systemKnown).toBe(true);
		expect(facts.systemDisks).toEqual(["/dev/nvme0n1"]);
	});
});

describe("a data disk with LVM that is the machines' pool", () => {
	const sda = dev({
		kname: "sda",
		"maj:min": "8:0",
		type: "disk",
		size: 2000 * GIB,
		tran: "sata",
		model: "WDC WD20EFRX",
		serial: "WD-WCC4M0123456",
		pttype: "gpt",
		children: [
			part("sda1", "8:1", {
				size: 2000 * GIB,
				partn: 1,
				start: 2048,
				fstype: "LVM2_member",
				children: [
					dev({
						kname: "dm-0",
						name: "vg0-pool",
						path: "/dev/mapper/vg0-pool",
						"maj:min": "253:0",
						type: "lvm",
						size: 1900 * GIB,
						fstype: "xfs",
						mountpoints: ["/var/lib/libvirt/images/neo-vms"],
						fsused: 700 * GIB,
					}),
				],
			}),
		],
	});
	const { list } = analyse(
		host({
			lsblk: [nvme(), sda],
			mounts: [
				...NVME_MOUNTS,
				mi(
					40,
					"253:0",
					"/var/lib/libvirt/images/neo-vms",
					"/dev/mapper/vg0-pool",
					"xfs",
				),
			],
			pvs: new Set(["/dev/sda1"]),
		}),
	);
	const drive = find(list.drives, "/dev/sda");

	it("shows the volume group, the pool and a lock", () => {
		expect(drive.bus).toBe("sata");
		expect(drive.id).toBe(`WDC_WD20EFRX-WD-WCC4M0123456-${2000 * GIB}`);
		expect(drive.partitions[0]?.use).toEqual(["vm-pool", "mounted", "lvm"]);
		// the physical volume shows where its volume is mounted and how much that uses
		expect(drive.partitions[0]).toMatchObject({
			mountpoints: ["/var/lib/libvirt/images/neo-vms"],
			usedBytes: 700 * GIB,
		});
		expect(drive.use).toEqual(["vm-pool", "mounted", "lvm"]);
		expect(drive.changeable).toBe(false);
		expect(drive.lockedReason).toBe("Holds the disks of the machines");
	});

	it("an LVM drive whose volumes are not mounted is still locked", () => {
		const idle = analyse(
			host({
				lsblk: [
					nvme(),
					dev({
						...sda,
						children: [
							part("sda1", "8:1", { size: GIB, fstype: "LVM2_member" }),
						],
					}),
				],
				mounts: NVME_MOUNTS,
			}),
		);
		expect(find(idle.list.drives, "/dev/sda")).toMatchObject({
			use: ["lvm"],
			changeable: false,
			lockedReason: "Part of an LVM volume group",
		});
	});
});

describe("LUKS, RAID and swap", () => {
	const luksDisk = (children: N[]): N =>
		dev({
			kname: "sdb",
			"maj:min": "8:16",
			type: "disk",
			size: 1000 * GIB,
			tran: "sata",
			model: "ST1000",
			serial: "Z1",
			pttype: "gpt",
			children,
		});

	it("an opened LUKS container locks the drive, a closed one does not", () => {
		const opened = analyse(
			host({
				lsblk: [
					nvme(),
					luksDisk([
						part("sdb1", "8:17", {
							size: GIB,
							fstype: "crypto_LUKS",
							children: [
								dev({
									kname: "dm-1",
									name: "cryptdata",
									"maj:min": "253:1",
									type: "crypt",
									size: GIB,
									fstype: "ext4",
								}),
							],
						}),
					]),
				],
				mounts: NVME_MOUNTS,
			}),
		);
		expect(find(opened.list.drives, "/dev/sdb")).toMatchObject({
			use: ["luks"],
			changeable: false,
			lockedReason: "An encrypted volume of it is open",
		});
		const closed = analyse(
			host({
				lsblk: [
					nvme(),
					luksDisk([
						part("sdb1", "8:17", { size: GIB, fstype: "crypto_LUKS" }),
					]),
				],
				mounts: NVME_MOUNTS,
			}),
		);
		expect(find(closed.list.drives, "/dev/sdb")).toMatchObject({
			use: [],
			changeable: true,
			lockedReason: null,
		});
	});

	it("a member of a software RAID is locked, from the signature, the array under it or /proc/mdstat", () => {
		const bySignature = analyse(
			host({
				lsblk: [
					nvme(),
					luksDisk([
						part("sdb1", "8:17", { size: GIB, fstype: "linux_raid_member" }),
					]),
				],
				mounts: NVME_MOUNTS,
			}),
		);
		const byArray = analyse(
			host({
				lsblk: [
					nvme(),
					luksDisk([
						part("sdb1", "8:17", {
							size: GIB,
							children: [
								dev({
									kname: "md0",
									"maj:min": "9:0",
									type: "raid1",
									size: GIB,
								}),
							],
						}),
					]),
				],
				mounts: NVME_MOUNTS,
			}),
		);
		const byMdstat = analyse(
			host({
				lsblk: [nvme(), luksDisk([part("sdb1", "8:17", { size: GIB })])],
				mounts: NVME_MOUNTS,
				mdMembers: parseMdstat(
					"Personalities : [raid1]\nmd0 : active raid1 sdb1[1] sdc1[0](F)\n      1048576 blocks [2/1] [U_]\n\nunused devices: <none>\n",
				),
			}),
		);
		for (const answer of [bySignature, byArray, byMdstat])
			expect(find(answer.list.drives, "/dev/sdb")).toMatchObject({
				use: ["raid"],
				changeable: false,
				lockedReason: "Part of a RAID array",
			});
	});

	it("a swap partition listed in /proc/swaps locks the drive", () => {
		const answer = analyse(
			host({
				lsblk: [
					nvme(),
					luksDisk([part("sdb1", "8:17", { size: GIB, fstype: "swap" })]),
				],
				mounts: NVME_MOUNTS,
				swaps: parseSwaps(
					"Filename\t\t\t\tType\t\tSize\t\tUsed\t\tPriority\n/dev/sdb1                               partition\t1048572\t\t0\t\t-2\n/swapfile                               file\t\t1024\t\t0\t\t-3\n",
				),
			}),
		);
		expect(find(answer.list.drives, "/dev/sdb")).toMatchObject({
			use: ["swap"],
			changeable: false,
			lockedReason: "A partition is used as swap",
		});
	});

	it("a holder that lsblk does not list locks the drive; a known one is placed", () => {
		const base = [nvme(), luksDisk([part("sdb1", "8:17", { size: GIB })])];
		const unknown = analyse(
			host({ lsblk: base, mounts: NVME_MOUNTS, holders: { sdb1: ["dm-9"] } }),
		);
		expect(find(unknown.list.drives, "/dev/sdb")).toMatchObject({
			changeable: false,
			lockedReason: "Another device uses this drive",
		});
		expect(unknown.facts.heldDisks).toEqual(["/dev/sdb"]);
	});
});

describe("removable drives", () => {
	const stick = (over: N = {}, children?: N[]): N =>
		dev({
			kname: "sdd",
			"maj:min": "8:48",
			type: "disk",
			size: 16 * GIB,
			rm: true,
			hotplug: true,
			tran: "usb",
			vendor: "SanDisk ",
			model: "Ultra Fit",
			serial: "4C530001",
			pttype: "dos",
			children: children ?? [
				part("sdd1", "8:49", {
					size: 16 * GIB - 1_048_576,
					partn: 1,
					start: 2048,
					fstype: "vfat",
					label: "STICK",
					uuid: "ABCD-1234",
				}),
			],
			...over,
		});

	it("a USB stick that is not mounted may be changed", () => {
		const { list } = analyse(
			host({ lsblk: [nvme(), stick()], mounts: NVME_MOUNTS }),
		);
		expect(find(list.drives, "/dev/sdd")).toMatchObject({
			id: "SanDisk_Ultra_Fit-4C530001-17179869184",
			bus: "usb",
			removable: true,
			table: "dos",
			vendor: "SanDisk",
			use: [],
			changeable: true,
			lockedReason: null,
		});
	});

	it("is locked while a partition is mounted, with the mount point in the sentence", () => {
		const mounted = stick({}, [
			part("sdd1", "8:49", {
				size: GIB,
				fstype: "vfat",
				mountpoints: ["/media/neo/STICK"],
				fsused: 1000,
			}),
		]);
		const { list } = analyse(
			host({
				lsblk: [nvme(), mounted],
				mounts: [
					...NVME_MOUNTS,
					mi(50, "8:49", "/media/neo/STICK", "/dev/sdd1", "vfat"),
				],
			}),
		);
		expect(find(list.drives, "/dev/sdd")).toMatchObject({
			use: ["mounted"],
			changeable: false,
			lockedReason: "A partition is mounted at /media/neo/STICK",
		});
	});

	it("a card reader without a medium is listed, with no size, and locked", () => {
		const reader = dev({
			kname: "sde",
			"maj:min": "8:64",
			type: "disk",
			size: 0,
			rm: true,
			tran: "usb",
			model: "Card Reader",
		});
		const { list } = analyse(
			host({ lsblk: [nvme(), reader], mounts: NVME_MOUNTS }),
		);
		expect(find(list.drives, "/dev/sde")).toMatchObject({
			sizeBytes: 0,
			removable: true,
			partitions: [],
			changeable: false,
			lockedReason: "There is no medium in this drive",
		});
	});

	it("a write-protected stick is locked", () => {
		const { list } = analyse(
			host({ lsblk: [nvme(), stick({ ro: true })], mounts: NVME_MOUNTS }),
		);
		expect(find(list.drives, "/dev/sdd")).toMatchObject({
			readOnly: true,
			changeable: false,
			lockedReason: "The drive is write protected",
		});
	});

	it("a drive that reports only the hotplug flag, or MMC, counts as removable", () => {
		const { list } = analyse(
			host({
				lsblk: [
					nvme(),
					dev({
						kname: "sdf",
						"maj:min": "8:80",
						type: "disk",
						size: GIB,
						hotplug: true,
					}),
					dev({
						kname: "mmcblk0",
						"maj:min": "179:0",
						type: "disk",
						size: GIB,
					}),
				],
				mounts: NVME_MOUNTS,
			}),
		);
		expect(find(list.drives, "/dev/sdf").removable).toBe(true);
		expect(find(list.drives, "/dev/mmcblk0")).toMatchObject({
			removable: true,
			bus: "mmc",
		});
	});
});

describe("internal disks", () => {
	const sdc = (children: N[]): N =>
		dev({
			kname: "sdc",
			"maj:min": "8:32",
			type: "disk",
			size: 4000 * GIB,
			tran: "sata",
			model: "ST4000",
			serial: "ZZ1",
			pttype: "gpt",
			children,
		});

	it("an unused internal disk may be changed", () => {
		const { list } = analyse(
			host({
				lsblk: [
					nvme(),
					sdc([part("sdc1", "8:33", { size: 4000 * GIB, fstype: "ext4" })]),
				],
				mounts: NVME_MOUNTS,
			}),
		);
		expect(find(list.drives, "/dev/sdc")).toMatchObject({
			use: [],
			changeable: true,
			lockedReason: null,
		});
	});

	it("a partition mounted elsewhere (also by a bind mount) locks the drive", () => {
		const { list } = analyse(
			host({
				lsblk: [
					nvme(),
					sdc([
						part("sdc1", "8:33", {
							size: 4000 * GIB,
							fstype: "ext4",
							mountpoints: ["/srv"],
						}),
					]),
				],
				mounts: [...NVME_MOUNTS, mi(60, "8:33", "/srv", "/dev/sdc1")],
			}),
		);
		expect(find(list.drives, "/dev/sdc")).toMatchObject({
			use: ["neo-state", "mounted"],
			changeable: false,
		});
		// /srv holds /srv/neo-state: the sentence is the stronger one
		expect(find(list.drives, "/dev/sdc").lockedReason).toBe(
			"Holds neod's own data",
		);
		const data = analyse(
			host({
				lsblk: [
					nvme(),
					sdc([part("sdc1", "8:33", { size: GIB, fstype: "ext4" })]),
				],
				mounts: [...NVME_MOUNTS, mi(61, "8:33", "/data", "/dev/sdc1")],
			}),
		);
		expect(find(data.list.drives, "/dev/sdc")).toMatchObject({
			use: ["mounted"],
			lockedReason: "A partition is mounted at /data",
		});
		const bound = analyse(
			host({
				lsblk: [
					nvme(),
					sdc([part("sdc1", "8:33", { size: GIB, fstype: "ext4" })]),
				],
				// lsblk missed it; the mount table did not
				mounts: [
					...NVME_MOUNTS,
					mi(62, "8:33", "/mnt/other", "/dev/sdc1", "ext4", "/sub"),
				],
			}),
		);
		expect(find(bound.list.drives, "/dev/sdc").lockedReason).toBe(
			"A partition is mounted at /mnt/other",
		);
	});

	it("a disk mounted under the folder of the NAS shares has the nas use", () => {
		const { list } = analyse(
			host({
				lsblk: [
					nvme(),
					sdc([part("sdc1", "8:33", { size: GIB, fstype: "ext4" })]),
				],
				mounts: [
					...NVME_MOUNTS,
					mi(70, "8:33", "/mnt/neo/photos", "/dev/sdc1"),
				],
			}),
		);
		expect(find(list.drives, "/dev/sdc").use).toEqual(["nas", "mounted"]);
	});

	it("a file system on the whole drive (no partition table) is one entry with number 0", () => {
		const { list } = analyse(
			host({
				lsblk: [
					nvme(),
					dev({
						kname: "sdg",
						"maj:min": "8:96",
						type: "disk",
						size: 8 * GIB,
						tran: "sata",
						fstype: "ext4",
						label: "scratch",
						mountpoints: ["/mnt/scratch"],
						fsused: 5,
					}),
				],
				mounts: [...NVME_MOUNTS, mi(80, "8:96", "/mnt/scratch", "/dev/sdg")],
			}),
		);
		const drive = find(list.drives, "/dev/sdg");
		expect(drive.table).toBeNull();
		expect(drive.partitions).toHaveLength(1);
		expect(drive.partitions[0]).toMatchObject({
			path: "/dev/sdg",
			number: 0,
			start: 0,
			label: "scratch",
			usedBytes: 5,
		});
		expect(drive.changeable).toBe(false);
	});

	it("btrfs reports an anonymous device number: the mount is found by its source", () => {
		const { list, facts } = analyse(
			host({
				lsblk: [
					dev({
						kname: "sda",
						"maj:min": "8:0",
						type: "disk",
						size: 100 * GIB,
						tran: "sata",
						pttype: "gpt",
						children: [
							part("sda1", "8:1", { size: 100 * GIB, fstype: "btrfs" }),
						],
					}),
				],
				mounts: [mi(30, "0:45", "/", "/dev/sda1", "btrfs", "/@")],
			}),
		);
		expect(facts.systemKnown).toBe(true);
		expect(find(list.drives, "/dev/sda").lockedReason).toBe("Holds the system");
	});
});

describe("when the root file system is not on a listed drive", () => {
	// A container: the root is an overlay, and the disk of the machine under it shows only through bind-mounted files.
	const container = () =>
		analyse(
			host({
				lsblk: [
					dev({
						kname: "vda",
						"maj:min": "254:0",
						type: "disk",
						size: 80 * GIB,
						children: [
							part("vda1", "254:1", {
								size: 80 * GIB,
								fstype: "ext4",
								mountpoints: ["/var/lib/docker", "/etc/hosts"],
							}),
						],
					}),
					dev({
						kname: "vdb",
						"maj:min": "254:16",
						type: "disk",
						size: GIB / 2,
						fstype: "erofs",
					}),
				],
				mounts: [
					mi(30, "0:63", "/", "overlay", "overlay"),
					mi(31, "254:1", "/etc/hosts", "/dev/vda1", "ext4", "/docker/hosts"),
				],
			}),
		);

	it("no drive is changeable (a container, a network root): nothing is known to be free", () => {
		const { list, facts } = container();
		expect(facts.systemKnown).toBe(false);
		expect(list.drives.map((d) => d.changeable)).toEqual([false, false]);
		expect(find(list.drives, "/dev/vdb").lockedReason).toBe(
			"neod cannot tell which drive holds the system",
		);
	});

	it("a drive with a reason of its own names that reason, not the unknown root", () => {
		const { list } = container();
		expect(find(list.drives, "/dev/vda").lockedReason).toBe(
			"A partition is mounted at /etc/hosts",
		);
	});
});

describe("what is no drive", () => {
	it("loop, RAM, zram and optical devices are left out", () => {
		const { list } = analyse(
			host({
				lsblk: [
					nvme(),
					dev({ kname: "loop0", "maj:min": "7:0", type: "loop", size: GIB }),
					dev({
						kname: "zram0",
						"maj:min": "251:0",
						type: "disk",
						size: GIB,
						mountpoints: ["[SWAP]"],
					}),
					dev({ kname: "sr0", "maj:min": "11:0", type: "rom", size: GIB }),
					dev({ kname: "ram0", "maj:min": "1:0", type: "disk", size: GIB }),
				],
				mounts: NVME_MOUNTS,
			}),
		);
		expect(list.drives.map((d) => d.path)).toEqual(["/dev/nvme0n1"]);
	});

	it("a name that is not a plain device name is left out", () => {
		const { list } = analyse(
			host({
				lsblk: [
					nvme(),
					dev({
						kname: "sda",
						path: "/dev/../etc/passwd",
						"maj:min": "8:0",
						type: "disk",
						size: GIB,
					}),
				],
				mounts: NVME_MOUNTS,
			}),
		);
		expect(list.drives.map((d) => d.path)).toEqual(["/dev/nvme0n1"]);
	});
});

describe("text a drive reports about itself", () => {
	it("loses control and bidi characters, runs together and is bounded", () => {
		expect(cleanText("  a\u0000b‮c\n\td  ")).toBe("a b c d");
		expect(cleanText("\u0007\u0000")).toBeNull();
		expect(cleanText(null)).toBeNull();
		expect(cleanText("x".repeat(500))?.length).toBe(128);
		expect(cleanText(`${"a".repeat(127)}\u{1f600}`)?.length).toBe(127);
	});

	it("a hostile label and model reach the answer clean, and the id is only safe characters", () => {
		const { list } = analyse(
			host({
				lsblk: [
					nvme(),
					dev({
						kname: "sdh",
						"maj:min": "8:112",
						type: "disk",
						size: GIB,
						model: "<img src=x onerror=1>\u0000\n",
						serial: "../../etc/passwd ; rm -rf /",
						rm: true,
						children: [
							part("sdh1", "8:113", {
								size: GIB,
								label: "a‮b\u0000",
								fstype: "vfat",
							}),
						],
					}),
				],
				mounts: NVME_MOUNTS,
			}),
		);
		const drive = find(list.drives, "/dev/sdh");
		expect(drive.id).toMatch(/^[A-Za-z0-9._:-]+$/);
		expect(drive.model).toBe("<img src=x onerror=1>");
		expect(drive.partitions[0]?.label).toBe("a b");
	});

	it("two drives that report the same serial still get two ids", () => {
		const twin = (kname: string, majmin: string): N =>
			dev({
				kname,
				"maj:min": majmin,
				type: "disk",
				size: GIB,
				rm: true,
				tran: "usb",
				model: "Stick",
				serial: "0123456789",
			});
		const { list } = analyse(
			host({
				lsblk: [nvme(), twin("sdi", "8:128"), twin("sdj", "8:144")],
				mounts: NVME_MOUNTS,
			}),
		);
		const ids = list.drives.map((d) => d.id);
		expect(new Set(ids).size).toBe(ids.length);
	});

	it("a drive that tells nothing gets an id from model, size and kernel name", () => {
		const { list } = analyse(
			host({
				lsblk: [
					nvme(),
					dev({ kname: "vda", "maj:min": "252:0", type: "disk", size: GIB }),
				],
				mounts: NVME_MOUNTS,
			}),
		);
		const drive = find(list.drives, "/dev/vda");
		expect(drive.bus).toBe("virtio");
		expect(drive.id).toBe(`drive-${GIB}-vda`);
	});
});

describe("malformed output is refused", () => {
	it.each([
		["not json", "lsblk: command not found"],
		["not an object", "[]"],
		["no blockdevices", "{}"],
		["blockdevices is not a list", '{"blockdevices": 3}'],
		["an extra top-level key", '{"blockdevices": [], "x": 1}'],
		[
			"a size that is not a number",
			lsblkText({ kname: "sda", type: "disk", size: "big" }),
		],
		["a negative size", lsblkText({ kname: "sda", type: "disk", size: -4 })],
		[
			"a children list that is not a list",
			lsblkText({ kname: "sda", type: "disk", children: "x" }),
		],
	])("%s", (_name, text) => {
		expect(() => parseLsblk(text)).toThrowError(/lsblk/);
	});

	it("a tree with too many devices, or too deep, is refused", () => {
		const many = Array.from({ length: 5000 }, (_v, i) => ({
			kname: `sd${i}`,
			type: "disk",
		}));
		expect(() =>
			parseLsblk(JSON.stringify({ blockdevices: many })),
		).toThrowError(/too many/);
		let deep: N = { kname: "x", type: "part" };
		for (let i = 0; i < 40; i++)
			deep = { kname: `n${i}`, type: "lvm", children: [deep] };
		expect(() =>
			parseLsblk(JSON.stringify({ blockdevices: [deep] })),
		).toThrowError(/lsblk/);
	});

	it("sizes may come as strings (older lsblk) and flags as 0 and 1", () => {
		const nodes = parseLsblk(
			lsblkText({
				kname: "sda",
				type: "disk",
				size: "1024",
				rm: "1",
				ro: "0",
				hotplug: 1,
			}),
		);
		expect(nodes[0]).toMatchObject({
			size: 1024,
			rm: true,
			ro: false,
			hotplug: true,
		});
	});

	it("unknown extra columns are ignored; a pvs answer of the wrong shape lists nothing", () => {
		expect(
			parseLsblk(lsblkText({ kname: "sda", type: "disk", extra: 1 })),
		).toHaveLength(1);
		expect(parsePvs("nonsense").size).toBe(0);
		expect(
			parsePvs(
				'{"report": [{"pv": [{"pv_name": "/dev/sda1", "vg_name": "vg0"}]}]}',
			),
		).toEqual(new Set(["/dev/sda1"]));
		expect(parsePvs('{"report": 4}').size).toBe(0);
	});
});

// ---- reading the host: the programs and files are fixtures ----------------------------------------------------------------

interface Rig {
	deps: DrivesDeps;
	runs: { file: string; args: string[] }[];
	read: string[];
}

function rig(
	files: Record<string, string | null>,
	opts: {
		lsblk?: string;
		lsblkCode?: number;
		pvs?: "missing" | string;
		dirs?: Record<string, string[]>;
	} = {},
): Rig {
	const runs: Rig["runs"] = [];
	const read: string[] = [];
	return {
		runs,
		read,
		deps: {
			run: async (call) => {
				runs.push({ file: call.file, args: call.args });
				if (call.file === DRIVES_FIXED.lsblk)
					return {
						code: opts.lsblkCode ?? 0,
						stdout: opts.lsblk ?? lsblkText(nvme()),
					};
				if (opts.pvs === undefined || opts.pvs === "missing")
					throw new Error("could not be started");
				return { code: 0, stdout: opts.pvs };
			},
			readText: async (path) => {
				read.push(path);
				return files[path] ?? null;
			},
			listDir: async (path) => opts.dirs?.[path] ?? null,
			now: () => 42,
		},
	};
}

const FILES = {
	[DRIVES_FIXED.mountinfo]: NVME_MOUNTS.join("\n"),
	[DRIVES_FIXED.swaps]: "Filename\tType\tSize\tUsed\tPriority\n",
	[DRIVES_FIXED.mdstat]: "Personalities :\nunused devices: <none>\n",
};

describe("reading the host", () => {
	it("runs lsblk with a fixed argv and the fixed columns, and nothing else but pvs", async () => {
		const r = rig(FILES, { pvs: '{"report":[{"pv":[]}]}' });
		const { list } = await readDrives(r.deps);
		expect(list.at).toBe(42);
		expect(r.runs[0]).toEqual({
			file: "/usr/bin/lsblk",
			args: ["--json", "--bytes", "--all", "--output", LSBLK_COLUMNS],
		});
		expect(r.runs.map((x) => x.file)).toEqual([
			"/usr/bin/lsblk",
			"/usr/sbin/pvs",
		]);
		expect(r.runs[1]?.args).toEqual([
			"--reportformat",
			"json",
			"--units",
			"b",
			"--nosuffix",
			"--output",
			"pv_name,vg_name",
		]);
		// only these files, by fixed path
		expect(new Set(r.read)).toEqual(
			new Set(["/proc/swaps", "/proc/self/mountinfo", "/proc/mdstat"]),
		);
	});

	it("works without pvs and without /proc/mdstat and /proc/swaps", async () => {
		const r = rig({ [DRIVES_FIXED.mountinfo]: NVME_MOUNTS.join("\n") });
		const { list } = await readDrives(r.deps);
		expect(list.drives).toHaveLength(1);
	});

	it("lsblk failing, or answering nonsense, is UNAVAILABLE", async () => {
		await expect(
			readDrives(rig(FILES, { lsblkCode: 1 }).deps),
		).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		await expect(
			readDrives(rig(FILES, { lsblk: "<html>" }).deps),
		).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
	});

	it("an unreadable mount table is UNAVAILABLE (without it no drive could be called free)", async () => {
		await expect(
			readDrives(rig({ [DRIVES_FIXED.mdstat]: "" }).deps),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});

	it("reads the holders of the drive and of its partitions", async () => {
		const sdb = dev({
			kname: "sdb",
			"maj:min": "8:16",
			type: "disk",
			size: GIB,
			children: [part("sdb1", "8:17", { size: GIB })],
		});
		const r = rig(FILES, {
			lsblk: lsblkText(nvme(), sdb),
			dirs: { "/sys/block/sdb/sdb1/holders": ["dm-5"] },
		});
		const { list, facts } = await readDrives(r.deps);
		expect(facts.heldDisks).toEqual(["/dev/sdb"]);
		expect(find(list.drives, "/dev/sdb").lockedReason).toBe(
			"Another device uses this drive",
		);
	});
});

describe("the operation", () => {
	const handlers = () =>
		createOps({ ...defaultOpsDeps(() => "t"), drives: rig(FILES).deps });

	it("answers the list and takes no argument", async () => {
		const answer = await runOp(handlers(), "disk.drives", {});
		expect(answer.result).toMatchObject({ at: 42 });
		// an absent argument object is the same as an empty one
		await expect(
			runOp(handlers(), "disk.drives", undefined),
		).resolves.toBeDefined();
	});

	it.each([[{ path: "/dev/sda" }], [{ device: "x" }], ["/dev/sda"], [[]]])(
		"refuses an argument: %j",
		async (args) => {
			await expect(
				runOp(handlers(), "disk.drives", args),
			).rejects.toMatchObject({
				code: "INVALID",
			});
		},
	);
});

describe("a system move and an encryption in progress", () => {
	const GIB2 = 2 ** 30;
	const second = (over: N = {}): N =>
		dev({
			kname: "sda",
			"maj:min": "8:0",
			type: "disk",
			size: 1000 * GIB2,
			tran: "sata",
			model: "Test SSD",
			serial: "NEOSSD000001",
			ptuuid: "aaaa-1",
			pttype: "gpt",
			children: [part("sda1", "8:1", { size: 900 * GIB2, fstype: "ext4" })],
			...over,
		});
	const moved = (): MoveRecordRead => ({
		record: {
			version: 1,
			role: "target",
			state: "kept",
			mode: "encrypted",
			startedAt: 1_799_000_000_000,
			cutoverAt: 1_799_100_000_000,
			finishedAt: 1_799_200_000_000,
			keepUntil: 1_799_800_000_000,
			source: {
				path: "/dev/sda",
				serial: "NEOSSD000001",
				model: "Test SSD",
				tableId: "aaaa-1",
				sizeBytes: 1000 * GIB2,
				partUuids: [],
			},
			target: {
				path: "/dev/nvme0n1",
				serial: "S6B1NX0T123456",
				model: "Samsung SSD 980",
				tableId: "bbbb-2",
				sizeBytes: 500 * GIB2,
				partUuids: [],
			},
		},
		broken: false,
	});
	const nvmeWithTable = (): N => ({ ...nvme(), ptuuid: "bbbb-2" });
	const run = (
		extra: Partial<RawHost>,
		disks: N[] = [nvmeWithTable(), second()],
	) => analyse({ ...host({ lsblk: disks, mounts: NVME_MOUNTS }), ...extra });

	it("the old disk is the way back: use, reason and canErase come from the record", () => {
		const { list, facts } = run({ move: moved() });
		const old = find(list.drives, "/dev/sda");
		expect(old.use).toEqual(["old-system"]);
		expect(old.changeable).toBe(false);
		expect(old.lockedReason).toMatch(
			/^The old system disk: the way back until /,
		);
		expect(find(list.drives, "/dev/nvme0n1").lockedReason).toBe(
			"Holds the system",
		);
		expect(list.systemMove).toMatchObject({
			role: "target",
			state: "kept",
			canErase: true,
			oldDriveId: old.id,
		});
		expect(facts.keptDisks).toEqual(["/dev/sda"]);
	});

	it("it is not yet erasable one millisecond before keepUntil", () => {
		const raw = host({
			lsblk: [nvmeWithTable(), second()],
			mounts: NVME_MOUNTS,
		});
		const { list } = analyse({
			...raw,
			move: moved(),
			now: 1_799_800_000_000 - 1,
		});
		expect(list.systemMove?.canErase).toBe(false);
	});

	it("the new disk of a preparing move is locked as the move target, and a swap of /dev names changes nothing", () => {
		const old = moved().record;
		if (!old) throw new Error("fixture");
		// the system runs from the NVMe (source); the SATA disk is the target, and it shows up as /dev/sdq: the name is not what matches
		const preparing: MoveRecordRead = {
			record: {
				...old,
				role: "source",
				state: "copied",
				source: old.target,
				target: old.source,
			},
			broken: false,
		};
		const renamed = {
			...second(),
			kname: "sdq",
			name: "sdq",
			path: "/dev/sdq",
		};
		const { list } = run({ move: preparing }, [nvmeWithTable(), renamed]);
		const target = find(list.drives, "/dev/sdq");
		expect(target.use).toContain("move-target");
		expect(target.lockedReason).toBeTruthy();
	});

	it("a broken record locks the internal drives, never a stick, and the page is told", () => {
		const stick = dev({
			kname: "sdz",
			"maj:min": "8:64",
			type: "disk",
			size: 16 * GIB2,
			tran: "usb",
			rm: true,
			model: "Stick",
			serial: "STICK1",
			pttype: "gpt",
		});
		const { list } = run({ move: { record: null, broken: true } }, [
			nvmeWithTable(),
			second(),
			stick,
		]);
		expect(find(list.drives, "/dev/sda").lockedReason).toMatch(
			/record of the system move cannot be read/,
		);
		expect(find(list.drives, "/dev/sdz").changeable).toBe(true);
		expect(list.systemMove).toMatchObject({ broken: true, canErase: false });
	});

	describe("the old disk after an erase that was stopped (N1)", () => {
		const wipedDisk = (over: N = {}): N =>
			second({ ptuuid: null, pttype: null, children: [], ...over });
		const startedRecord = (): MoveRecordRead => {
			const read = moved();
			if (!read.record) throw new Error("fixture");
			const id = find(run({ move: moved() }).list.drives, "/dev/sda").id;
			return {
				record: {
					...read.record,
					eraseStartedAt: 1_799_700_000_000,
					eraseDriveId: id,
				},
				broken: false,
			};
		};

		it("with the erase started in the record, the blank disk is the old disk again: lock, use, canErase", () => {
			const { list, facts } = run({ move: startedRecord() }, [
				nvmeWithTable(),
				wipedDisk(),
			]);
			const old = find(list.drives, "/dev/sda");
			expect(old.table).toBeNull();
			expect(old.use).toEqual(["old-system"]);
			expect(old.changeable).toBe(false);
			expect(list.systemMove).toMatchObject({
				canErase: true,
				oldDriveId: old.id,
			});
			expect(facts.keptDisks).toEqual(["/dev/sda"]);
		});

		it("without that note the same blank disk is not recognised (a blank disk that merely looks alike)", () => {
			const { list } = run({ move: moved() }, [nvmeWithTable(), wipedDisk()]);
			const blank = find(list.drives, "/dev/sda");
			expect(blank.use).toEqual([]);
			expect(blank.changeable).toBe(true);
			expect(list.systemMove).toMatchObject({
				canErase: false,
				oldDriveId: null,
			});
		});

		it("another serial, size or model of a blank disk is not the old disk, with the note", () => {
			for (const other of [
				{ serial: "OTHER0001" },
				{ size: 999 * GIB2 },
				{ model: "Another SSD" },
			]) {
				const { list } = run({ move: startedRecord() }, [
					nvmeWithTable(),
					wipedDisk(other),
				]);
				expect(list.systemMove?.oldDriveId, JSON.stringify(other)).toBeNull();
				expect(list.systemMove?.canErase).toBe(false);
			}
		});

		it("a blank disk with a partition or a mount is not the old disk", () => {
			const { list } = run({ move: startedRecord() }, [
				nvmeWithTable(),
				wipedDisk({
					children: [part("sda1", "8:1", { size: 900 * GIB2, fstype: "ext4" })],
				}),
			]);
			expect(list.systemMove?.oldDriveId).toBeNull();
		});
	});

	it("without a record there is no systemMove and nothing is locked by the move", () => {
		const { list } = run({ move: { record: null, broken: false } });
		expect(list.systemMove).toBeUndefined();
		expect(find(list.drives, "/dev/sda").changeable).toBe(true);
	});

	it("the system disk shows the use 'encrypting' and its percentage while an in-place pass runs", () => {
		const progress = (state: "running" | "paused" | "done" | "failed") => ({
			state,
			bytesDone: 420,
			bytesTotal: 1000,
			rateBps: 1,
			etaSeconds: 10,
			at: 1,
		});
		const running = run({ reencrypt: progress("running") }).list;
		const sys = find(running.drives, "/dev/nvme0n1");
		expect(sys.use.slice(0, 2)).toEqual(["system", "encrypting"]);
		expect(sys.lockedReason).toBe("Being encrypted: 42 %");
		expect(
			find(run({ reencrypt: progress("paused") }).list.drives, "/dev/nvme0n1")
				.lockedReason,
		).toBe("Being encrypted: 42 %");
		// a failed pass is tried again by the unit: the disk is still "being encrypted", and the reason says it stopped
		const failed = find(
			run({ reencrypt: progress("failed") }).list.drives,
			"/dev/nvme0n1",
		);
		expect(failed.use.slice(0, 2)).toEqual(["system", "encrypting"]);
		expect(failed.lockedReason).toBe("Encryption stopped at 42 %");
		const done = find(
			run({ reencrypt: progress("done") }).list.drives,
			"/dev/nvme0n1",
		);
		expect(done.use).not.toContain("encrypting");
		expect(done.lockedReason).toBe("Holds the system");
	});
});

describe("reading the host: the move record and the encryption progress", () => {
	it("readHost asks the optional readers and leaves them out when absent", async () => {
		const base = rig(FILES).deps;
		const without = await readHost(base);
		expect(without.move).toBeUndefined();
		expect(without.reencrypt).toBeUndefined();
		const withBoth = await readHost({
			...base,
			moveRecord: async () => ({ record: null, broken: true }),
			reencrypt: async () => ({
				state: "running",
				bytesDone: 1,
				bytesTotal: 2,
				rateBps: 1,
				etaSeconds: null,
				at: 1,
			}),
		});
		expect(withBoth.move).toEqual({ record: null, broken: true });
		expect(withBoth.reencrypt?.state).toBe("running");
	});
});

describe("the rule for pools and machine disks", () => {
	const disk = (kname: string, fstype: string, uuid = `id-${kname}`): N =>
		dev({
			kname,
			"maj:min": `8:${kname.charCodeAt(2)}`,
			type: "disk",
			size: 1000 * GIB,
			tran: "sata",
			serial: `S-${kname}`,
			pttype: "gpt",
			children: [
				part(`${kname}1`, `9:${kname.charCodeAt(2)}`, {
					size: 900 * GIB,
					partn: 1,
					start: 2048,
					fstype,
					uuid,
				}),
			],
		});
	const read = (devices: N[], over: Partial<RawHost> = {}) =>
		analyse({
			...host({ lsblk: [nvme(), ...devices], mounts: NVME_MOUNTS }),
			...over,
		}).list.drives;
	const clear = "Clear it elsewhere first, then neod can use it.";

	it.each([
		["zfs_member", "A ZFS disk, alone or part of a pool."],
		["ceph_bluestore", "A disk of a Ceph cluster."],
		["bcache", "A bcache disk."],
		["drbd", "A DRBD disk."],
		["bcachefs", "A bcachefs disk, alone or part of a pool."],
		["stratis", "A Stratis disk."],
	])("says what a drive with a %s signature holds", (type, what) => {
		const sdb = find(read([disk("sdb", type)]), "/dev/sdb");
		expect(sdb.use).toContain("pool");
		expect(sdb.lockedReason).toBe(`${what} ${clear}`);
	});

	it("locks the drives that carry one btrfs together, and not a btrfs on its own", () => {
		const two = read([
			disk("sdb", "btrfs", "same"),
			disk("sdc", "btrfs", "same"),
		]);
		for (const path of ["/dev/sdb", "/dev/sdc"])
			expect(find(two, path).lockedReason).toBe(
				`A disk of a btrfs file system over several disks. ${clear}`,
			);
		const one = read([disk("sdb", "btrfs")]);
		expect(find(one, "/dev/sdb").changeable).toBe(true);
	});

	it("locks a drive or partition that a virtual machine has", () => {
		for (const named of ["/dev/sdb", "/dev/sdb1"]) {
			const drives = read([disk("sdb", "ext4"), disk("sdc", "ext4")], {
				machineDisks: [named],
			});
			expect(find(drives, "/dev/sdb").lockedReason).toBe(
				"A virtual machine uses this disk",
			);
			expect(find(drives, "/dev/sdc").changeable).toBe(true);
		}
	});

	it("locks every drive while it cannot tell which disks the machines use", () => {
		const drives = read([disk("sdb", "ext4")], { machineDisks: null });
		expect(find(drives, "/dev/sdb").lockedReason).toBe(
			"neod cannot tell which disks the virtual machines use",
		);
		expect(find(drives, "/dev/nvme0n1").lockedReason).toBe("Holds the system");
	});
});
