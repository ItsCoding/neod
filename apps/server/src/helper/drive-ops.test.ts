import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { lstat, mkdir, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DriveFs, driveLayoutDigest, NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseMountinfo } from "../mountinfo.js";
import {
	buildSfdiskScript,
	createDriveOpsModule,
	DRIVE_BINS,
	type DriveOpsDeps,
	mountName,
	mountOptions,
	parseBlkid,
	TMPFS_MAGIC,
	uniqueName,
	withoutNeoMounts,
} from "./drive-ops.js";
import {
	analyse,
	DRIVES_FIXED,
	type DrivesDeps,
	loopAllowed,
	parseLsblk,
} from "./drives.js";
import { createOps, defaultOpsDeps, runOp } from "./ops.js";

// The drive operations (D2). Nothing here runs a program: `run` is a script of the host that answers what systemd-run would start
// (lsblk, blkid, mount ...), changes its own picture of the host when a program would, and records every command.

const GIB = 2 ** 30;
const MIB = 2 ** 20;
const UID = process.getuid?.() ?? 1000;

type N = Record<string, unknown>;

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
): string =>
	`${id} 1 ${majmin} / ${mp} rw,relatime shared:1 - ${fstype} ${source} rw`;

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
				mountpoints: ["/boot/efi"],
			}),
			part("nvme0n1p2", "259:2", {
				size: 460 * GIB,
				partn: 2,
				start: 2_099_200,
				fstype: "ext4",
				mountpoints: ["/"],
			}),
		],
	});
const NVME_MOUNTS = [
	mi(30, "259:1", "/boot/efi", "/dev/nvme0n1p1", "vfat"),
	mi(31, "259:2", "/", "/dev/nvme0n1p2"),
];

/** A USB stick with an exFAT and an ext4 partition. */
const stick = (over: N = {}): N =>
	dev({
		kname: "sdc",
		"maj:min": "8:32",
		type: "disk",
		size: 32 * GIB,
		tran: "usb",
		rm: true,
		hotplug: true,
		model: "Ultra Fit",
		vendor: "SanDisk",
		serial: "4C530001",
		pttype: "gpt",
		ptuuid: "1111-aaaa",
		children: [
			part("sdc1", "8:33", {
				size: 16 * GIB,
				partn: 1,
				start: 2048,
				fstype: "exfat",
				label: "TRAVEL",
				uuid: "5E2A-1B7C",
			}),
			part("sdc2", "8:34", {
				size: 15 * GIB,
				partn: 2,
				start: 40_000_000,
				fstype: "ext4",
				label: "notes",
				uuid: "aaaa-bbbb",
			}),
		],
		...over,
	});
const STICK_ID = "SanDisk_Ultra_Fit-4C530001-" + 32 * GIB;

/** An internal SATA disk that nothing uses. */
const spare = (): N =>
	dev({
		kname: "sdb",
		"maj:min": "8:16",
		type: "disk",
		size: 4000 * GIB,
		tran: "sata",
		model: "ST4000",
		vendor: "ATA",
		serial: "ZW60A1B2",
		pttype: "gpt",
		children: [
			part("sdb1", "8:17", {
				size: 4000 * GIB - 2 * MIB,
				partn: 1,
				start: 2048,
				fstype: "ext4",
			}),
		],
	});
const SPARE_ID = "ATA_ST4000-ZW60A1B2-" + 4000 * GIB;

const lsblkText = (...devices: N[]): string =>
	JSON.stringify({ blockdevices: devices });

interface Cmd {
	file: string;
	args: string[];
	props: string[];
	unit: string;
	stdin: string | undefined;
	pipe: boolean;
}

class World {
	lsblk: N[];
	mounts: string[] = [...NVME_MOUNTS];
	blkid = new Map<string, { code: number; stdout: string }>();
	/** The table id `blkid` reads on a drive; null: the one `lsblk` shows. */
	tableOnDrive: string | null = null;
	/** Exit code a program answers with (by file name); default 0. */
	exit = new Map<string, number>();
	nodes = new Set<string>();
	cmds: Cmd[] = [];
	tools = new Set<string>([
		"/usr/sbin/mkfs.ext4",
		"/usr/sbin/sfdisk",
		"/usr/sbin/mkfs.exfat",
		"/usr/sbin/mkfs.vfat",
	]);
	powerOff = true;
	lsblkRuns = 0;
	onLsblk: ((runs: number) => void) | undefined;
	onSfdisk: ((script: string) => void) | undefined;
	gate: Promise<void> | undefined;
	/** The kernel's count of the media of a drive. */
	diskseq = "7";
	/** Something holds a part of the drive: it cannot be opened for neod alone. */
	held = false;
	/** The devices libvirt names; null when its files cannot be read. */
	machineDisks: string[] | null = [];
	/** Called when a program starts, by its path. */
	onRun: ((file: string) => void) | undefined;
	passwd = `root:x:0:0::/root:/bin/sh\nneo:x:995:994::/var/lib/neo:/bin/false\n`;
	allowLoop = false;
	/** The file system ids the data disks of the host are mounted by. */
	dataUuids = new Set<string>();
	/** Set: what the host says it is busy with. */
	hostBusy: string | null = null;
	/** statfs type of the media folder (a tmpfs, as media-neo.mount makes it) and whether stage 63 left the tmpfs for the next boot. */
	fsType = TMPFS_MAGIC;
	deferred = false;

	constructor(...devices: N[]) {
		this.lsblk = devices;
	}

	run: DriveOpsDeps["run"] = async (call) => {
		const dash = call.args.indexOf("--");
		const cmd = call.args.slice(dash + 1);
		const file = cmd[0] ?? "";
		const args = cmd.slice(1);
		const props = call.args
			.filter((a) => a.startsWith("--property="))
			.map((a) => a.slice("--property=".length));
		const data = props.find((p) => p.startsWith("StandardInputData="));
		const record: Cmd = {
			file,
			args,
			props,
			unit:
				call.args
					.find((a) => a.startsWith("--unit="))
					?.slice("--unit=".length) ?? "",
			stdin:
				data === undefined
					? undefined
					: Buffer.from(
							data.slice("StandardInputData=".length),
							"base64",
						).toString("utf8"),
			pipe: call.args.includes("--pipe"),
		};
		if (call.file !== DRIVE_BINS.systemdRun)
			throw new Error(`not systemd-run: ${call.file}`);
		this.cmds.push(record);
		if (this.gate) await this.gate;
		if (file === DRIVE_BINS.wipefs && args.includes("--no-act"))
			return { code: this.held ? 1 : 0, stdout: "" };
		this.onRun?.(file);
		const code = this.exit.get(file) ?? 0;
		switch (file) {
			case DRIVES_FIXED.lsblk:
				this.lsblkRuns += 1;
				this.onLsblk?.(this.lsblkRuns);
				return { code: 0, stdout: lsblkText(...this.lsblk) };
			case DRIVES_FIXED.pvs:
				return { code: 5, stdout: "" };
			case DRIVE_BINS.blkid: {
				const path = args.at(-1) ?? "";
				const answer = this.blkid.get(path);
				const table =
					this.tableOnDrive ?? this.lsblk.find((d) => d.path === path)?.ptuuid;
				return (
					answer ??
					(table
						? { code: 0, stdout: `PTUUID=${table}\n` }
						: { code: 2, stdout: "" })
				);
			}
			case DRIVE_BINS.test:
				return { code: this.nodes.has(args.at(-1) ?? "") ? 0 : 1, stdout: "" };
			case DRIVE_BINS.mount: {
				if (code === 0) {
					const source = args.at(-2) ?? "";
					const mp = args.at(-1) ?? "";
					this.mounts.push(mi(900 + this.mounts.length, "8:33", mp, source));
				}
				return { code, stdout: "" };
			}
			case DRIVE_BINS.umount: {
				if (code === 0)
					this.mounts = this.mounts.filter((l) => !l.includes(` ${args[0]} `));
				return { code, stdout: "" };
			}
			case DRIVE_BINS.sfdisk:
				if (code === 0) this.onSfdisk?.(record.stdin ?? "");
				return { code, stdout: "" };
			default:
				return { code, stdout: "" };
		}
	};

	text = (path: string): string | null => {
		if (path.endsWith("/diskseq"))
			return this.diskseq === "" ? null : `${this.diskseq}\n`;
		if (path === DRIVES_FIXED.mountinfo) return this.mounts.join("\n");
		if (path === DRIVES_FIXED.swaps)
			return "Filename\tType\tSize\tUsed\tPriority\n";
		if (path === DRIVES_FIXED.mdstat) return "Personalities :\n";
		if (path === "/etc/passwd") return this.passwd;
		return null;
	};

	/** The commands that ran a program (without the reads of lsblk, pvs, blkid and test). */
	get acts(): Cmd[] {
		const reads = new Set<string>([
			DRIVES_FIXED.lsblk,
			DRIVES_FIXED.pvs,
			DRIVE_BINS.blkid,
			DRIVE_BINS.test,
		]);
		return this.cmds.filter(
			(c) => !reads.has(c.file) && !c.args.includes("--no-act"),
		);
	}
}

let media = "";
beforeEach(() => {
	media = mkdtempSync(join(tmpdir(), "neo-media-"));
});
afterEach(() => {
	rmSync(media, { recursive: true, force: true });
});

function rig(world: World): {
	deps: DriveOpsDeps;
	ops: ReturnType<typeof createDriveOpsModule>["ops"];
} {
	const drives: DrivesDeps = {
		run: async () => {
			throw new Error("the sandbox must not run programs itself");
		},
		readText: async (path) => world.text(path),
		listDir: async () => null,
		now: () => 1_800_000_000_000,
		allowLoop: async () => world.allowLoop,
		exists: async (path) => world.tools.has(path),
		dataUuids: async () => world.dataUuids,
		machineDisks: async () => world.machineDisks,
	};
	const deps: DriveOpsDeps = {
		drives,
		run: world.run,
		bins: DRIVE_BINS,
		mediaRoot: media,
		passwd: "/etc/passwd",
		neoUser: "neo",
		rootUid: UID,
		lstat: (p) => lstat(p),
		fsType: async () => world.fsType,
		tmpfsDeferred: async () => world.deferred,
		mkdir: async (p) => {
			await mkdir(p, { mode: 0o755 });
		},
		rmdir: (p) => rmdir(p),
		canPowerOff: async () => world.powerOff,
		sleep: async () => {},
		hostBusy: async () => {
			if (world.hostBusy) throw new NeoError("CONFLICT", world.hostBusy);
		},
	};
	const mod = createDriveOpsModule(deps);
	return { deps, ops: withDigest(world, mod.ops) };
}

/** The layout digest of the drive of an id in what the world shows now: what a page that looked at it would send. */
function digestOf(world: World, driveId: string): string | undefined {
	const list = analyse({
		lsblk: parseLsblk(lsblkText(...world.lsblk)),
		swaps: [],
		mounts: parseMountinfo(world.mounts.join("\n")),
		mdMembers: new Set(),
		pvs: new Set(),
		holders: {},
		now: 1,
		allowLoop: world.allowLoop,
	}).list;
	const drive = list.drives.find((d) => d.id === driveId);
	return drive === undefined ? undefined : driveLayoutDigest(drive);
}

/**
 * The operations as a page would call them: a call without `expect` gets the digest of the drive as the world shows it at that
 * moment (the owner looked at the drive that is there). A test of a swapped medium passes its own `expect`.
 */
function withDigest(world: World, ops: object): never {
	return Object.fromEntries(
		Object.entries(ops).map(([name, fn]) => [
			name,
			(args: { driveId?: string; expect?: string }) => {
				const expect =
					args.expect ??
					(args.driveId === undefined
						? undefined
						: digestOf(world, args.driveId));
				return (fn as (a: unknown) => Promise<unknown>)(
					expect === undefined ? args : { ...args, expect },
				);
			},
		]),
	) as never;
}

type Ops = ReturnType<typeof rig>["ops"];
const op = <K extends keyof Ops>(ops: Ops, name: K) =>
	ops[name] as (args: never) => Promise<unknown>;

const refused = async (p: Promise<unknown>, code: string, text?: RegExp) => {
	const error = await p.then(
		() => null,
		(e: unknown) => e,
	);
	expect(error, "an error").toBeInstanceOf(NeoError);
	expect((error as NeoError).code).toBe(code);
	if (text) expect((error as NeoError).message).toMatch(text);
};

describe("pure pieces", () => {
	it("builds the sfdisk script for one to four partitions", () => {
		expect(buildSfdiskScript([10 * GIB], ["ext4"])).toBe(
			"label: gpt\nsize=10240MiB, type=0FC63DAF-8483-4772-8E79-3D69D8477DE4\n",
		);
		const four = buildSfdiskScript(
			[GIB, 2 * GIB, 3 * GIB, 4 * GIB],
			["ext4", "exfat", "vfat", "ext4"],
		);
		expect(four.split("\n")).toEqual([
			"label: gpt",
			"size=1024MiB, type=0FC63DAF-8483-4772-8E79-3D69D8477DE4",
			"size=2048MiB, type=EBD0A0A2-B9E5-4433-87C0-68B6B72699C7",
			"size=3072MiB, type=EBD0A0A2-B9E5-4433-87C0-68B6B72699C7",
			"size=4096MiB, type=0FC63DAF-8483-4772-8E79-3D69D8477DE4",
			"",
		]);
		expect(() => buildSfdiskScript([GIB + 1], ["ext4"])).toThrow(NeoError);
		expect(() => buildSfdiskScript([0], ["ext4"])).toThrow(NeoError);
	});

	it("mount options: no set-user-id files, no device nodes, the owner on FAT and exFAT, read only when the drive is", () => {
		const owner = { uid: 995, gid: 994 };
		expect(mountOptions("ext4", owner, false)).toBe(
			"nosuid,nodev,errors=remount-ro",
		);
		expect(mountOptions("ext4", owner, true)).toBe(
			"nosuid,nodev,ro,errors=remount-ro",
		);
		// a stick whose superblock says errors=panic must not be able to panic the host: the command line wins (ext2/3/4 only)
		for (const fs of ["ext2", "ext3", "ext4"])
			expect(mountOptions(fs, owner, false)).toContain("errors=remount-ro");
		for (const fs of ["xfs", "btrfs", "vfat", "exfat"])
			expect(mountOptions(fs, owner, false)).not.toContain("errors=");
		expect(mountOptions("exfat", owner, false)).toBe(
			"nosuid,nodev,uid=995,gid=994,umask=0022,iocharset=utf8",
		);
		expect(mountOptions("vfat", owner, false)).toBe(
			"nosuid,nodev,uid=995,gid=994,umask=0022,shortname=mixed,iocharset=utf8,flush",
		);
		expect(() => mountOptions("vfat", null, false)).toThrow(NeoError);
		expect(() => mountOptions("ntfs", owner, false)).toThrow(NeoError);
		expect(() => mountOptions("crypto_LUKS", owner, false)).toThrow(NeoError);
		for (const fs of ["ext2", "ext3", "ext4", "xfs", "btrfs", "vfat", "exfat"])
			expect(mountOptions(fs, owner, false)).toMatch(/^nosuid,nodev/);
	});

	it("names a mount after its label, else its UUID, else the device; unique", () => {
		expect(mountName("TRAVEL", "5E2A-1B7C", "sdc1")).toBe("TRAVEL");
		expect(mountName("My Stick/../x", null, "sdc1")).toBe("My_Stick_.._x");
		expect(mountName("..hidden", null, "sdc1")).toBe("hidden");
		expect(mountName(null, "5E2A-1B7C", "sdc1")).toBe("5E2A1B7C");
		expect(mountName(null, null, "sdc1")).toBe("sdc1");
		expect(mountName("///", null, "sdc1")).toBe("sdc1");
		expect(mountName("x".repeat(80), null, "sdc1")).toHaveLength(32);
		expect(uniqueName("A", () => false)).toBe("A");
		expect(uniqueName("A", (n) => n === "A")).toBe("A-2");
		expect(uniqueName("A", (n) => n === "A" || n === "A-2")).toBe("A-3");
		expect(() => uniqueName("A", () => true)).toThrow(NeoError);
	});

	it("reads blkid output and ignores what is not KEY=VALUE", () => {
		expect(
			parseBlkid(
				"DEVNAME=/dev/sdc1\nUUID=5E2A-1B7C\nTYPE=exfat\nLABEL=TRA\u0007VEL\nfoo\nlower=1\n",
			),
		).toEqual({
			type: "exfat",
			label: "TRA VEL",
			uuid: "5E2A-1B7C",
			pttype: null,
			ptuuid: null,
		});
		expect(parseBlkid("PTTYPE=gpt\nPTUUID=1111-aaaa\n")).toEqual({
			type: null,
			label: null,
			uuid: null,
			pttype: "gpt",
			ptuuid: "1111-aaaa",
		});
	});

	it("the media folder's own mounts do not lock a drive, others do", () => {
		const raw = analyse({
			lsblk: parseLsblk(lsblkText(nvme(), stick())),
			swaps: [],
			mounts: parseMountinfo(
				[
					...NVME_MOUNTS,
					mi(40, "8:33", "/media/neo/TRAVEL", "/dev/sdc1", "exfat"),
				].join("\n"),
			),
			mdMembers: new Set(),
			pvs: new Set(),
			holders: {},
			now: 1,
		});
		const drive = raw.list.drives.find((d) => d.path === "/dev/sdc");
		expect(drive?.changeable).toBe(false);
		const adjusted = withoutNeoMounts(drive as never, "/media/neo");
		expect(adjusted.partitions[0]?.mountpoints).toEqual([]);
		expect(adjusted.use).not.toContain("mounted");
		const other = parseMountinfo(
			[...NVME_MOUNTS, mi(40, "8:33", "/srv/data", "/dev/sdc1", "exfat")].join(
				"\n",
			),
		);
		const second = analyse({
			lsblk: parseLsblk(lsblkText(nvme(), stick())),
			swaps: [],
			mounts: other,
			mdMembers: new Set(),
			pvs: new Set(),
			holders: {},
			now: 1,
		});
		const drive2 = second.list.drives.find((d) => d.path === "/dev/sdc");
		if (!drive || !drive2) throw new Error("no stick");
		const adjusted2 = withoutNeoMounts(drive2, "/media/neo");
		expect(adjusted2.partitions[0]?.mountpoints).toEqual(["/srv/data"]);
		expect(adjusted2.use).toContain("mounted");
		// a folder that only looks like a media mount
		expect(
			withoutNeoMounts(
				{
					...drive,
					partitions: drive.partitions.map((p) => ({
						...p,
						mountpoints: ["/media/neo/a/b"],
					})),
				},
				"/media/neo",
			).partitions[0]?.mountpoints,
		).toEqual(["/media/neo/a/b"]);
	});
});

describe("the loop-device test aid", () => {
	const info =
		(over: Partial<{ file: boolean; uid: number; mode: number }> = {}) =>
		async () =>
			({
				isFile: () => over.file ?? true,
				uid: over.uid ?? 0,
				mode: over.mode ?? 0o100644,
			}) as never;
	it("counts only for a regular file of root that nobody else can write", async () => {
		expect(await loopAllowed("/x", 0, info())).toBe(true);
		expect(await loopAllowed("/x", 0, info({ mode: 0o100600 }))).toBe(true);
		expect(await loopAllowed("/x", 0, info({ file: false }))).toBe(false);
		expect(await loopAllowed("/x", 0, info({ uid: 1000 }))).toBe(false);
		expect(await loopAllowed("/x", 0, info({ mode: 0o100664 }))).toBe(false);
		expect(await loopAllowed("/x", 0, info({ mode: 0o100646 }))).toBe(false);
		expect(
			await loopAllowed("/x", 0, async () => {
				throw new Error("ENOENT");
			}),
		).toBe(false);
	});

	it("a link or a folder does not count, a real file does (lstat)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-loop-"));
		try {
			const real = join(dir, "real");
			writeFileSync(real, "");
			const link = join(dir, "link");
			symlinkSync(real, link);
			const sub = join(dir, "dir");
			mkdirSync(sub);
			const me = statSync(real).uid;
			expect(await loopAllowed(real, me)).toBe(true);
			expect(await loopAllowed(link, me)).toBe(false);
			expect(await loopAllowed(sub, me)).toBe(false);
			expect(await loopAllowed(real, me + 1)).toBe(false);
			expect(await loopAllowed(join(dir, "none"), me)).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	const loopDev = (): N =>
		dev({
			kname: "loop7",
			"maj:min": "7:7",
			type: "loop",
			size: GIB,
			children: [],
		});
	const host = (allowLoop: boolean) =>
		analyse({
			lsblk: parseLsblk(lsblkText(nvme(), loopDev())),
			swaps: [],
			mounts: parseMountinfo(NVME_MOUNTS.join("\n")),
			mdMembers: new Set(),
			pvs: new Set(),
			holders: {},
			now: 1,
			...(allowLoop ? { allowLoop: true } : {}),
		});

	it("without the file a loop device is no drive; with it, it is removable and changeable, the system disk is still locked", () => {
		expect(host(false).list.drives.map((d) => d.path)).toEqual([
			"/dev/nvme0n1",
		]);
		const on = host(true).list.drives;
		const loop = on.find((d) => d.path === "/dev/loop7");
		expect(loop?.removable).toBe(true);
		expect(loop?.changeable).toBe(true);
		expect(on.find((d) => d.path === "/dev/nvme0n1")?.lockedReason).toBe(
			"Holds the system",
		);
	});

	it("even with the file, a host whose root is on no listed drive keeps every real drive locked", () => {
		const list = analyse({
			lsblk: parseLsblk(lsblkText(spare(), loopDev())),
			swaps: [],
			mounts: parseMountinfo(mi(1, "0:50", "/", "overlay", "overlay")),
			mdMembers: new Set(),
			pvs: new Set(),
			holders: {},
			now: 1,
			allowLoop: true,
		}).list.drives;
		expect(list.find((d) => d.path === "/dev/sdb")?.changeable).toBe(false);
		expect(list.find((d) => d.path === "/dev/sdb")?.lockedReason).toBe(
			"neod cannot tell which drive holds the system",
		);
		expect(list.find((d) => d.path === "/dev/loop7")?.changeable).toBe(true);
	});
});

describe("every operation re-reads the host as root and judges it again", () => {
	it("reads lsblk and blkid outside the sandbox, in transient units with a fixed argv", async () => {
		const w = new World(nvme(), stick());
		w.blkid.set("/dev/sdc1", {
			code: 0,
			stdout: "TYPE=exfat\nLABEL=TRAVEL\nUUID=5E2A-1B7C\n",
		});
		const { ops } = rig(w);
		await op(
			ops,
			"drive.mount",
		)({ partition: "/dev/sdc1", driveId: STICK_ID } as never);
		const read = w.cmds.find((c) => c.file === DRIVES_FIXED.lsblk);
		expect(read?.pipe).toBe(true);
		expect(read?.args).toEqual([
			"--json",
			"--bytes",
			"--all",
			"--output",
			expect.stringContaining("NAME,KNAME,PATH"),
		]);
		for (const c of w.cmds) {
			expect(c.unit).toMatch(/^neo-drive-[0-9a-f]{10}-[0-9a-z]+-\d+$/);
			expect(c.props).toContain("NoNewPrivileges=yes");
			expect(c.props.some((p) => p.startsWith("RuntimeMaxSec="))).toBe(true);
		}
		// everything that ran is one of the fixed programs
		expect(new Set(w.cmds.map((c) => c.file))).toEqual(
			new Set([
				DRIVES_FIXED.lsblk,
				DRIVES_FIXED.pvs,
				DRIVE_BINS.blkid,
				DRIVE_BINS.mount,
			]),
		);
	});

	it("refuses a drive that is not in the fresh read (a changed fingerprint)", async () => {
		const w = new World(nvme(), stick());
		const { ops } = rig(w);
		await refused(
			op(ops, "drive.eject")({ driveId: "SanDisk_Ultra_Fit-OTHER-1" } as never),
			"NOT_FOUND",
		);
		// the same /dev name, another stick
		w.lsblk = [nvme(), stick({ serial: "OTHERSERIAL" })];
		await refused(
			op(ops, "drive.eject")({ driveId: STICK_ID } as never),
			"NOT_FOUND",
		);
		expect(w.acts).toEqual([]);
	});

	it("refuses a partition that is not on the named drive", async () => {
		const w = new World(nvme(), stick(), spare());
		const { ops } = rig(w);
		await refused(
			op(
				ops,
				"drive.mount",
			)({ partition: "/dev/sdb1", driveId: STICK_ID } as never),
			"INVALID",
			/not on that drive/,
		);
		await refused(
			op(
				ops,
				"drive.format",
			)({
				target: "/dev/nvme0n1p2",
				driveId: SPARE_ID,
				fs: "ext4",
				label: "",
			} as never),
			"INVALID",
		);
		expect(w.acts).toEqual([]);
	});

	it("refuses the system disk for every operation, with the reason", async () => {
		const w = new World(nvme(), stick());
		const id = "wwn-eui.002538b411234567";
		const { ops } = rig(w);
		await refused(
			op(
				ops,
				"drive.format",
			)({
				target: "/dev/nvme0n1",
				driveId: id,
				fs: "ext4",
				label: "",
			} as never),
			"CONFLICT",
			/Holds the system/,
		);
		await refused(
			op(
				ops,
				"drive.format",
			)({
				target: "/dev/nvme0n1p2",
				driveId: id,
				fs: "ext4",
				label: "",
			} as never),
			"CONFLICT",
			/Holds the system/,
		);
		await refused(
			op(
				ops,
				"drive.partition",
			)({
				driveId: id,
				table: "gpt",
				parts: [{ sizeBytes: "rest", fs: "ext4", label: "" }],
			} as never),
			"CONFLICT",
			/Holds the system/,
		);
		await refused(
			op(
				ops,
				"drive.mount",
			)({ partition: "/dev/nvme0n1p1", driveId: id } as never),
			"CONFLICT",
		);
		await refused(
			op(
				ops,
				"drive.unmount",
			)({ partition: "/dev/nvme0n1p1", driveId: id } as never),
			"CONFLICT",
		);
		await refused(op(ops, "drive.eject")({ driveId: id } as never), "CONFLICT");
		expect(w.acts).toEqual([]);
	});

	it("refuses to format or partition a drive with a mounted partition, but lets an unused internal disk be formatted", async () => {
		const w = new World(nvme(), stick(), spare());
		w.mounts.push(mi(40, "8:33", "/srv/data", "/dev/sdc1", "exfat"));
		const { ops } = rig(w);
		await refused(
			op(
				ops,
				"drive.format",
			)({
				target: "/dev/sdc2",
				driveId: STICK_ID,
				fs: "ext4",
				label: "",
			} as never),
			"CONFLICT",
			/A partition is mounted at \/srv\/data/,
		);
		await refused(
			op(
				ops,
				"drive.partition",
			)({
				driveId: STICK_ID,
				table: "gpt",
				parts: [{ sizeBytes: "rest", fs: "ext4", label: "" }],
			} as never),
			"CONFLICT",
			/mounted/,
		);
		expect(w.acts).toEqual([]);
		await op(
			ops,
			"drive.format",
		)({
			target: "/dev/sdb1",
			driveId: SPARE_ID,
			fs: "ext4",
			label: "data",
		} as never);
		expect(w.acts.map((c) => c.file)).toEqual([
			DRIVE_BINS.wipefs,
			DRIVE_BINS.mkfs.ext4,
		]);
	});

	it("refuses an LVM, RAID or LUKS member the cache shows", async () => {
		const lvm = stick({
			children: [
				part("sdc1", "8:33", {
					size: GIB,
					partn: 1,
					fstype: "LVM2_member",
					children: [
						dev({ kname: "dm-0", type: "lvm", "maj:min": "253:0", size: GIB }),
					],
				}),
			],
		});
		const raid = stick({
			children: [
				part("sdc1", "8:33", {
					size: GIB,
					partn: 1,
					fstype: "linux_raid_member",
				}),
			],
		});
		const luks = stick({
			children: [
				part("sdc1", "8:33", {
					size: GIB,
					partn: 1,
					fstype: "crypto_LUKS",
					children: [
						dev({
							kname: "dm-1",
							type: "crypt",
							"maj:min": "253:1",
							size: GIB,
						}),
					],
				}),
			],
		});
		for (const [name, device, text] of [
			["lvm", lvm, /LVM/],
			["raid", raid, /RAID/],
			["luks", luks, /encrypted/],
		] as const) {
			const w = new World(nvme(), device);
			const { ops } = rig(w);
			await refused(
				op(
					ops,
					"drive.format",
				)({
					target: "/dev/sdc",
					driveId: STICK_ID,
					fs: "ext4",
					label: "",
				} as never),
				"CONFLICT",
				text,
			);
			expect(w.acts, name).toEqual([]);
		}
	});

	it("refuses a member the cache does not show but the signature does (stale udev data)", async () => {
		const quiet = stick({
			children: [part("sdc1", "8:33", { size: GIB, partn: 1, start: 2048 })],
		});
		for (const [type, text] of [
			["LVM2_member", /LVM/],
			["linux_raid_member", /RAID/],
		] as const) {
			const w = new World(nvme(), quiet);
			w.blkid.set("/dev/sdc1", { code: 0, stdout: `TYPE=${type}\n` });
			const { ops } = rig(w);
			await refused(
				op(
					ops,
					"drive.format",
				)({
					target: "/dev/sdc1",
					driveId: STICK_ID,
					fs: "ext4",
					label: "",
				} as never),
				"CONFLICT",
				text,
			);
			await refused(
				op(
					ops,
					"drive.partition",
				)({
					driveId: STICK_ID,
					table: "gpt",
					parts: [{ sizeBytes: "rest", fs: "ext4", label: "" }],
				} as never),
				"CONFLICT",
				text,
			);
			expect(w.acts).toEqual([]);
		}
	});

	it("refuses when the signature cannot be read", async () => {
		const w = new World(nvme(), stick());
		w.blkid.set("/dev/sdc1", { code: 4, stdout: "" });
		const { ops } = rig(w);
		await refused(
			op(
				ops,
				"drive.format",
			)({
				target: "/dev/sdc",
				driveId: STICK_ID,
				fs: "ext4",
				label: "",
			} as never),
			"UNAVAILABLE",
		);
		expect(w.acts).toEqual([]);
	});

	it("a drive that changes between the first look and the write is not written to", async () => {
		const w = new World(nvme(), stick());
		const { ops } = rig(w);
		w.onLsblk = (runs) => {
			// the second read is the one right before the write: another partition has appeared
			if (runs === 2)
				w.lsblk = [
					nvme(),
					stick({
						children: [
							part("sdc1", "8:33", {
								size: 32 * GIB - 2 * MIB,
								partn: 1,
								start: 2048,
								fstype: "ext4",
							}),
						],
					}),
				];
		};
		await refused(
			op(
				ops,
				"drive.format",
			)({
				target: "/dev/sdc",
				driveId: STICK_ID,
				fs: "ext4",
				label: "",
			} as never),
			"CONFLICT",
			/changed/,
		);
		expect(w.acts).toEqual([]);
	});

	it("one operation per drive at a time", async () => {
		const w = new World(nvme(), stick());
		let open!: () => void;
		w.gate = new Promise((resolve) => {
			open = resolve;
		});
		const { ops } = rig(w);
		const first = op(ops, "drive.eject")({ driveId: STICK_ID } as never);
		await refused(
			op(ops, "drive.eject")({ driveId: STICK_ID } as never),
			"CONFLICT",
			/Another change/,
		);
		open();
		await first;
		// and the drive is free again
		w.gate = undefined;
		await op(ops, "drive.eject")({ driveId: STICK_ID } as never);
	});
});

describe("the digest of the page pins the medium the owner looked at", () => {
	/** Card B: the same reader, serial, name and size as the stick, another partition table. */
	const swapped = () => stick({ ptuuid: "2222-bbbb" });
	const CHANGED = /changed since you looked at it/;

	it("a same-size medium with another partition table id is refused by every operation, and nothing runs", async () => {
		const w = new World(nvme(), stick());
		const seen = digestOf(w, STICK_ID) as string;
		expect(seen).toMatch(/^[0-9a-f]{32}$/);
		w.lsblk = [nvme(), swapped()];
		expect(digestOf(w, STICK_ID)).not.toBe(seen);
		const { ops } = rig(w);
		const calls: [keyof Ops, object][] = [
			[
				"drive.format",
				{ target: "/dev/sdc", driveId: STICK_ID, fs: "ext4", label: "" },
			],
			[
				"drive.partition",
				{
					driveId: STICK_ID,
					table: "gpt",
					parts: [{ sizeBytes: "rest", fs: "ext4", label: "" }],
				},
			],
			["drive.mount", { partition: "/dev/sdc1", driveId: STICK_ID }],
			["drive.unmount", { partition: "/dev/sdc1", driveId: STICK_ID }],
			["drive.eject", { driveId: STICK_ID }],
		];
		for (const [name, args] of calls)
			await refused(
				op(ops, name)({ ...args, expect: seen } as never),
				"CONFLICT",
				CHANGED,
			);
		expect(w.acts).toEqual([]);
	});

	it("another partition UUID or another place on the same drive and name is refused too", async () => {
		const seen = digestOf(new World(nvme(), stick()), STICK_ID) as string;
		const children = (uuid: string, start: number): N[] => [
			part("sdc1", "8:33", {
				size: 16 * GIB,
				partn: 1,
				start,
				fstype: "exfat",
				label: "TRAVEL",
				uuid,
			}),
			part("sdc2", "8:34", {
				size: 15 * GIB,
				partn: 2,
				start: 40_000_000,
				fstype: "ext4",
				label: "notes",
				uuid: "aaaa-bbbb",
			}),
		];
		for (const variant of [
			stick({ children: children("FFFF-0000", 2048) }),
			stick({ children: children("5E2A-1B7C", 4096) }),
		]) {
			const w = new World(nvme(), variant);
			const { ops } = rig(w);
			await refused(
				op(
					ops,
					"drive.format",
				)({
					target: "/dev/sdc",
					driveId: STICK_ID,
					fs: "ext4",
					label: "",
					expect: seen,
				} as never),
				"CONFLICT",
				/changed since you looked at it/,
			);
			expect(w.acts).toEqual([]);
		}
	});

	it("the same medium passes, also after neod mounted it and with a new label (mounts and labels are not part of the digest)", async () => {
		const w = new World(nvme(), stick());
		const seen = digestOf(w, STICK_ID) as string;
		w.mounts.push(mi(40, "8:33", join(media, "TRAVEL"), "/dev/sdc1", "exfat"));
		const { ops } = rig(w);
		await op(
			ops,
			"drive.unmount",
		)({ partition: "/dev/sdc1", driveId: STICK_ID, expect: seen } as never);
		expect(w.acts.map((c) => c.file)).toEqual([DRIVE_BINS.umount]);
	});

	it("a call without the digest, or with another one, is refused before anything is probed", async () => {
		const w = new World(nvme(), stick());
		const raw = createDriveOpsModule(rig(w).deps).ops as never;
		await refused(
			op(
				raw,
				"drive.format",
			)({
				target: "/dev/sdc",
				driveId: STICK_ID,
				fs: "ext4",
				label: "",
			} as never),
			"CONFLICT",
			CHANGED,
		);
		await refused(
			op(
				raw,
				"drive.eject",
			)({
				driveId: STICK_ID,
				expect: "0".repeat(32),
			} as never),
			"CONFLICT",
			CHANGED,
		);
		expect(w.acts).toEqual([]);
		expect(w.cmds.some((c) => c.file === DRIVE_BINS.blkid)).toBe(false);
	});

	it("a swap between the first look and the write is refused by the second look as well", async () => {
		const w = new World(nvme(), stick());
		const { ops } = rig(w);
		w.onLsblk = (runs) => {
			if (runs === 2) w.lsblk = [nvme(), swapped()];
		};
		await refused(
			op(
				ops,
				"drive.format",
			)({
				target: "/dev/sdc",
				driveId: STICK_ID,
				fs: "ext4",
				label: "",
			} as never),
			"CONFLICT",
			/changed/,
		);
		expect(w.acts).toEqual([]);
	});
});

describe("drive.mount", () => {
	const exfat = {
		code: 0,
		stdout: "TYPE=exfat\nLABEL=TRAVEL\nUUID=5E2A-1B7C\n",
	};

	it("mounts below the media folder with nosuid,nodev and the owner of neod on exFAT, and tells where", async () => {
		const w = new World(nvme(), stick());
		w.blkid.set("/dev/sdc1", exfat);
		const { ops } = rig(w);
		const out = (await op(
			ops,
			"drive.mount",
		)({ partition: "/dev/sdc1", driveId: STICK_ID } as never)) as {
			mountPoint: string;
		};
		expect(out.mountPoint).toBe(join(media, "TRAVEL"));
		expect(statSync(out.mountPoint).isDirectory()).toBe(true);
		expect(statSync(out.mountPoint).mode & 0o777).toBe(
			0o755 & ~process.umask(),
		);
		const [mount] = w.acts;
		expect(mount?.file).toBe(DRIVE_BINS.mount);
		expect(mount?.args).toEqual([
			"-t",
			"exfat",
			"-o",
			"nosuid,nodev,uid=995,gid=994,umask=0022,iocharset=utf8",
			"/dev/sdc1",
			out.mountPoint,
		]);
		// a mount happens in the host's own namespace: no private mount namespace
		expect(mount?.props).toEqual(
			expect.arrayContaining(["NoNewPrivileges=yes"]),
		);
		expect(mount?.props).not.toContain("PrivateTmp=yes");
		expect(mount?.props).not.toContain("ProtectHome=yes");
		expect(w.acts).toHaveLength(1);
	});

	it("takes the file system from the signature, not from the cache", async () => {
		const w = new World(nvme(), stick());
		w.blkid.set("/dev/sdc2", { code: 0, stdout: "TYPE=ext4\nLABEL=notes\n" });
		const { ops } = rig(w);
		await op(
			ops,
			"drive.mount",
		)({ partition: "/dev/sdc2", driveId: STICK_ID } as never);
		expect(w.acts[0]?.args.slice(0, 4)).toEqual([
			"-t",
			"ext4",
			"-o",
			"nosuid,nodev,errors=remount-ro",
		]);
		// a signature that says something else than the cache
		w.mounts = [...NVME_MOUNTS];
		w.blkid.set("/dev/sdc1", { code: 0, stdout: "TYPE=ntfs\n" });
		await refused(
			op(
				ops,
				"drive.mount",
			)({ partition: "/dev/sdc1", driveId: STICK_ID } as never),
			"INVALID",
			/ntfs/,
		);
		// a signature named like a property of every object is no file system
		for (const type of ["constructor", "__proto__", "toString"]) {
			w.blkid.set("/dev/sdc1", { code: 0, stdout: `TYPE=${type}\n` });
			await refused(
				op(
					ops,
					"drive.mount",
				)({
					partition: "/dev/sdc1",
					driveId: STICK_ID,
				} as never),
				"INVALID",
			);
		}
		expect(() =>
			mountOptions("constructor", { uid: 1, gid: 1 }, false),
		).toThrow(NeoError);
		w.blkid.set("/dev/sdc1", { code: 2, stdout: "" });
		await refused(
			op(
				ops,
				"drive.mount",
			)({ partition: "/dev/sdc1", driveId: STICK_ID } as never),
			"INVALID",
			/no file system/,
		);
	});

	it("makes the name unique and mounts a write-protected drive read only", async () => {
		const w = new World(nvme(), stick({ ro: true }));
		w.blkid.set("/dev/sdc1", exfat);
		const { ops } = rig(w);
		mkdirSync(join(media, "TRAVEL"));
		const out = (await op(
			ops,
			"drive.mount",
		)({ partition: "/dev/sdc1", driveId: STICK_ID } as never)) as {
			mountPoint: string;
		};
		expect(out.mountPoint).toBe(join(media, "TRAVEL-2"));
		expect(w.acts[0]?.args[3]).toContain(",ro,");
	});

	it("refuses a partition that is mounted, a drive that is not removable and a media folder that is not root's", async () => {
		const w = new World(nvme(), stick(), spare());
		w.blkid.set("/dev/sdc1", exfat);
		w.blkid.set("/dev/sdb1", { code: 0, stdout: "TYPE=ext4\n" });
		const { ops, deps } = rig(w);
		await refused(
			op(
				ops,
				"drive.mount",
			)({ partition: "/dev/sdb1", driveId: SPARE_ID } as never),
			"CONFLICT",
			/removable/,
		);
		w.mounts.push(mi(40, "8:33", join(media, "TRAVEL"), "/dev/sdc1", "exfat"));
		await refused(
			op(
				ops,
				"drive.mount",
			)({ partition: "/dev/sdc1", driveId: STICK_ID } as never),
			"CONFLICT",
			/already mounted/,
		);
		w.mounts.pop();
		const loose = rig(w);
		loose.deps.rootUid = UID + 1;
		const mod = createDriveOpsModule({ ...deps, rootUid: UID + 1 });
		await refused(
			op(
				withDigest(w, mod.ops),
				"drive.mount",
			)({ partition: "/dev/sdc1", driveId: STICK_ID } as never),
			"UNAVAILABLE",
			/not root's/,
		);
		expect(w.acts).toEqual([]);
	});

	it("refuses to mount into a /media/neo that is not a tmpfs, unless stage 63 left the tmpfs for the next boot", async () => {
		const w = new World(nvme(), stick());
		w.blkid.set("/dev/sdc1", exfat);
		const call = (ops: ReturnType<typeof rig>["ops"]) =>
			op(
				ops,
				"drive.mount",
			)({ partition: "/dev/sdc1", driveId: STICK_ID } as never);
		w.fsType = 0xef53; // ext4: the plain folder on the root disk
		const { ops } = rig(w);
		await refused(call(ops), "UNAVAILABLE", /not a tmpfs/);
		expect(w.acts).toEqual([]);
		expect(readdirSync(media)).toEqual([]);
		// deferred (a drive was mounted there when the tmpfs unit was installed): the root-owned folder check is all there is
		w.deferred = true;
		const out = (await call(ops)) as { mountPoint: string };
		expect(out.mountPoint).toBe(join(media, "TRAVEL"));
	});

	it("takes the folder away again when the mount fails, and when the kernel does not list it", async () => {
		const w = new World(nvme(), stick());
		w.blkid.set("/dev/sdc1", exfat);
		w.exit.set(DRIVE_BINS.mount, 32);
		const { ops } = rig(w);
		await refused(
			op(
				ops,
				"drive.mount",
			)({ partition: "/dev/sdc1", driveId: STICK_ID } as never),
			"UNAVAILABLE",
		);
		expect(() => statSync(join(media, "TRAVEL"))).toThrow();
	});

	it("does not mount without the neo user for an exFAT drive", async () => {
		const w = new World(nvme(), stick());
		w.passwd = "root:x:0:0::/root:/bin/sh\n";
		w.blkid.set("/dev/sdc1", exfat);
		const { ops } = rig(w);
		await refused(
			op(
				ops,
				"drive.mount",
			)({ partition: "/dev/sdc1", driveId: STICK_ID } as never),
			"UNAVAILABLE",
			/neo user/,
		);
		expect(w.acts).toEqual([]);
		expect(() => statSync(join(media, "TRAVEL"))).toThrow();
	});
});

describe("drive.unmount and drive.eject", () => {
	const mounted = (w: World) => {
		w.mounts.push(mi(40, "8:33", join(media, "TRAVEL"), "/dev/sdc1", "exfat"));
		w.mounts.push(mi(41, "8:34", join(media, "notes"), "/dev/sdc2"));
		mkdirSync(join(media, "TRAVEL"));
		mkdirSync(join(media, "notes"));
	};

	it("unmounts the folder neod made and removes it", async () => {
		const w = new World(nvme(), stick());
		mounted(w);
		const { ops } = rig(w);
		await op(
			ops,
			"drive.unmount",
		)({ partition: "/dev/sdc1", driveId: STICK_ID } as never);
		expect(w.acts.map((c) => [c.file, c.args])).toEqual([
			[DRIVE_BINS.umount, [join(media, "TRAVEL")]],
		]);
		expect(() => statSync(join(media, "TRAVEL"))).toThrow();
		expect(statSync(join(media, "notes")).isDirectory()).toBe(true);
	});

	it("refuses a partition neod did not mount, and a busy one", async () => {
		const w = new World(nvme(), stick());
		const { ops } = rig(w);
		await refused(
			op(
				ops,
				"drive.unmount",
			)({ partition: "/dev/sdc1", driveId: STICK_ID } as never),
			"INVALID",
			/did not mount/,
		);
		mounted(w);
		w.exit.set(DRIVE_BINS.umount, 32);
		await refused(
			op(
				ops,
				"drive.unmount",
			)({ partition: "/dev/sdc1", driveId: STICK_ID } as never),
			"CONFLICT",
			/still using/,
		);
		expect(statSync(join(media, "TRAVEL")).isDirectory()).toBe(true);
	});

	it("eject unmounts every partition, flushes and switches the device off", async () => {
		const w = new World(nvme(), stick());
		mounted(w);
		const { ops } = rig(w);
		const out = await op(ops, "drive.eject")({ driveId: STICK_ID } as never);
		expect(out).toEqual({ poweredOff: true });
		expect(w.acts.map((c) => c.file)).toEqual([
			DRIVE_BINS.umount,
			DRIVE_BINS.umount,
			DRIVE_BINS.blockdev,
			DRIVE_BINS.tee,
		]);
		const tee = w.acts.at(-1);
		expect(tee?.args).toEqual(["/sys/block/sdc/device/delete"]);
		expect(tee?.stdin).toBe("1\n");
		expect(tee?.props).toContain("StandardInput=data");
		expect(w.acts.find((c) => c.file === DRIVE_BINS.blockdev)?.args).toEqual([
			"--flushbufs",
			"/dev/sdc",
		]);
	});

	it("eject of a device without a switch only unmounts and flushes", async () => {
		const w = new World(nvme(), stick());
		w.powerOff = false;
		const { ops } = rig(w);
		expect(
			await op(ops, "drive.eject")({ driveId: STICK_ID } as never),
		).toEqual({
			poweredOff: false,
		});
		expect(w.acts.map((c) => c.file)).toEqual([DRIVE_BINS.blockdev]);
	});

	it("eject stops at a partition that is busy and switches nothing off", async () => {
		const w = new World(nvme(), stick());
		mounted(w);
		w.exit.set(DRIVE_BINS.umount, 32);
		const { ops } = rig(w);
		await refused(
			op(ops, "drive.eject")({ driveId: STICK_ID } as never),
			"CONFLICT",
		);
		expect(w.acts.map((c) => c.file)).toEqual([DRIVE_BINS.umount]);
	});

	it("still unmounts and ejects when the machines' disks cannot be told, and mounts nothing", async () => {
		const w = new World(nvme(), stick());
		w.machineDisks = null;
		mounted(w);
		const { ops } = rig(w);
		await op(
			ops,
			"drive.unmount",
		)({ partition: "/dev/sdc1", driveId: STICK_ID } as never);
		expect(
			await op(ops, "drive.eject")({ driveId: STICK_ID } as never),
		).toEqual({ poweredOff: true });
		await refused(
			op(
				ops,
				"drive.mount",
			)({ partition: "/dev/sdc1", driveId: STICK_ID } as never),
			"CONFLICT",
			/cannot tell which disks/,
		);
	});

	it("leaves a drive a machine does name alone", async () => {
		const w = new World(nvme(), stick());
		w.machineDisks = ["/dev/sdc"];
		const { ops } = rig(w);
		await refused(
			op(ops, "drive.eject")({ driveId: STICK_ID } as never),
			"CONFLICT",
			/virtual machine/,
		);
		expect(w.acts).toEqual([]);
	});

	it("eject refuses a drive with a partition mounted by someone else", async () => {
		const w = new World(nvme(), stick());
		w.mounts.push(mi(40, "8:33", "/srv/data", "/dev/sdc1", "exfat"));
		const { ops } = rig(w);
		await refused(
			op(ops, "drive.eject")({ driveId: STICK_ID } as never),
			"CONFLICT",
			/mounted/,
		);
		expect(w.acts).toEqual([]);
	});
});

describe("drive.format", () => {
	const fmt = (target: string, fs: DriveFs, label = "") =>
		({ target, driveId: STICK_ID, fs, label }) as never;

	it("neither formats nor partitions while neod or the system is being updated", async () => {
		const w = new World(nvme(), stick());
		w.hostBusy = "An update is running. Try again when it is done.";
		const { ops } = rig(w);
		await refused(
			op(ops, "drive.format")(fmt("/dev/sdc2", "ext4", "backup")),
			"CONFLICT",
			/update is running/,
		);
		await refused(
			op(
				ops,
				"drive.partition",
			)({
				driveId: STICK_ID,
				table: "gpt",
				parts: [{ sizeBytes: "rest", fs: "ext4", label: "" }],
			} as never),
			"CONFLICT",
			/update is running/,
		);
		expect(w.acts).toEqual([]);
	});

	it("clears the signatures first, then makes ext4 owned by neod", async () => {
		const w = new World(nvme(), stick());
		const { ops } = rig(w);
		await op(ops, "drive.format")(fmt("/dev/sdc2", "ext4", "backup"));
		expect(w.acts.map((c) => [c.file, c.args])).toEqual([
			[DRIVE_BINS.wipefs, ["--all", "--", "/dev/sdc2"]],
			[
				DRIVE_BINS.mkfs.ext4,
				[
					"-F",
					"-q",
					"-L",
					"backup",
					"-E",
					"root_owner=995:994",
					"--",
					"/dev/sdc2",
				],
			],
		]);
		for (const c of w.acts) {
			expect(c.props).toContain("PrivateNetwork=yes");
			expect(c.props).toContain("ProtectHome=yes");
		}
	});

	it("refuses a drive that is in use", async () => {
		const w = new World(nvme(), stick());
		w.held = true;
		const { ops } = rig(w);
		await refused(
			op(ops, "drive.format")(fmt("/dev/sdc2", "ext4", "backup")),
			"CONFLICT",
			/Something is using this drive/,
		);
		await refused(
			op(
				ops,
				"drive.partition",
			)({
				driveId: STICK_ID,
				table: "gpt",
				parts: [{ sizeBytes: "rest", fs: "ext4", label: "" }],
			} as never),
			"CONFLICT",
			/Something is using this drive/,
		);
		expect(w.acts).toEqual([]);
		expect(w.cmds.filter((c) => c.args.includes("--no-act"))[0]?.args).toEqual([
			"--all",
			"--no-act",
			"--",
			"/dev/sdc",
		]);
	});

	it("refuses a drive that changed", async () => {
		const w = new World(nvme(), stick());
		w.onRun = (file) => {
			if (file === DRIVE_BINS.wipefs) w.diskseq = "8";
		};
		const { ops } = rig(w);
		await refused(
			op(ops, "drive.format")(fmt("/dev/sdc2", "ext4", "backup")),
			"CONFLICT",
			/drive changed/,
		);
		expect(w.acts.map((c) => c.file)).toEqual([DRIVE_BINS.wipefs]);
	});

	it("refuses a drive whose count of media cannot be read", async () => {
		const w = new World(nvme(), stick());
		w.diskseq = "";
		const { ops } = rig(w);
		await refused(
			op(ops, "drive.format")(fmt("/dev/sdc2", "ext4", "backup")),
			"UNAVAILABLE",
		);
		expect(w.acts).toEqual([]);
	});

	it("never formats, partitions, mounts or ejects a drive that is a data disk", async () => {
		const w = new World(nvme(), stick());
		// The ext4 partition of the stick is what a data disk of this host is mounted by.
		w.dataUuids = new Set(["aaaa-bbbb"]);
		const { ops } = rig(w);
		const calls: [keyof typeof ops, unknown][] = [
			["drive.format", fmt("/dev/sdc1", "ext4")],
			[
				"drive.partition",
				{
					driveId: STICK_ID,
					table: "gpt",
					parts: [{ sizeBytes: "rest", fs: "ext4", label: "" }],
				},
			],
			["drive.mount", { partition: "/dev/sdc1", driveId: STICK_ID }],
			["drive.eject", { driveId: STICK_ID }],
		];
		for (const [name, args] of calls)
			await refused(
				op(ops, name)(args as never),
				"CONFLICT",
				/A data disk of neod/,
			);
		expect(w.acts).toEqual([]);
	});

	it("a FAT32 label with a dot is refused before wipefs, even when the handler is called past the schema", async () => {
		const w = new World(nvme(), stick());
		const { ops } = rig(w);
		await refused(
			op(ops, "drive.format")(fmt("/dev/sdc1", "vfat", "MY.DISK")),
			"INVALID",
			/dot/,
		);
		expect(w.acts).toEqual([]);
		await refused(
			op(
				ops,
				"drive.partition",
			)({
				driveId: STICK_ID,
				table: "gpt",
				parts: [{ sizeBytes: "rest", fs: "vfat", label: "A.B" }],
			} as never),
			"INVALID",
			/dot/,
		);
		expect(w.acts).toEqual([]);
	});

	it("an exFAT label of 12 characters is refused before wipefs (mkfs.exfat takes 11), also in a partition run", async () => {
		const w = new World(nvme(), stick());
		const { ops } = rig(w);
		await refused(
			op(ops, "drive.format")(fmt("/dev/sdc1", "exfat", "HOLIDAY-2026")),
			"INVALID",
			/at most 11/,
		);
		expect(w.acts).toEqual([]);
		await refused(
			op(
				ops,
				"drive.partition",
			)({
				driveId: STICK_ID,
				table: "gpt",
				parts: [{ sizeBytes: "rest", fs: "exfat", label: "HOLIDAY-2026" }],
			} as never),
			"INVALID",
			/at most 11/,
		);
		expect(w.acts).toEqual([]);
		await op(ops, "drive.format")(fmt("/dev/sdc1", "exfat", "HOLIDAY-202"));
		expect(w.acts.at(-1)?.args).toEqual(["-L", "HOLIDAY-202", "/dev/sdc1"]);
	});

	it("exFAT and FAT32 only where their tools are installed; FAT32 of a whole drive gets -I and an upper-case label", async () => {
		const w = new World(nvme(), stick());
		const { ops } = rig(w);
		await op(ops, "drive.format")(fmt("/dev/sdc1", "exfat", "TRAVEL"));
		expect(w.acts.at(-1)?.args).toEqual(["-L", "TRAVEL", "/dev/sdc1"]);
		await op(ops, "drive.format")(fmt("/dev/sdc", "vfat", "Cam"));
		expect(w.acts.at(-1)).toMatchObject({
			file: DRIVE_BINS.mkfs.vfat,
			args: ["-I", "-n", "CAM", "--", "/dev/sdc"],
		});
		await op(ops, "drive.format")(fmt("/dev/sdc2", "ext4"));
		expect(w.acts.at(-1)?.args).not.toContain("-L");
		w.tools.clear();
		w.cmds = [];
		await refused(
			op(ops, "drive.format")(fmt("/dev/sdc1", "exfat")),
			"UNAVAILABLE",
			/exfatprogs/,
		);
		await refused(
			op(ops, "drive.format")(fmt("/dev/sdc1", "vfat")),
			"UNAVAILABLE",
			/dosfstools/,
		);
		expect(w.acts).toEqual([]);
	});

	it("refuses ext4 without e2fsprogs and a partition table without fdisk, before it writes anything", async () => {
		const w = new World(nvme(), stick());
		const { ops } = rig(w);
		w.tools.delete("/usr/sbin/mkfs.ext4");
		await refused(
			op(ops, "drive.format")(fmt("/dev/sdc2", "ext4")),
			"UNAVAILABLE",
			/e2fsprogs/,
		);
		w.tools.add("/usr/sbin/mkfs.ext4");
		w.tools.delete("/usr/sbin/sfdisk");
		await refused(
			op(
				ops,
				"drive.partition",
			)({
				driveId: STICK_ID,
				table: "gpt",
				parts: [{ sizeBytes: "rest", fs: "ext4", label: "" }],
			} as never),
			"UNAVAILABLE",
			/fdisk/,
		);
		expect(w.acts).toEqual([]);
	});

	it("says so when the program fails", async () => {
		const w = new World(nvme(), stick());
		w.exit.set(DRIVE_BINS.mkfs.ext4, 1);
		const { ops } = rig(w);
		await refused(
			op(ops, "drive.format")(fmt("/dev/sdc2", "ext4")),
			"UNAVAILABLE",
			/may be empty/,
		);
		w.exit.clear();
		w.exit.set(DRIVE_BINS.wipefs, 1);
		w.cmds = [];
		await refused(
			op(ops, "drive.format")(fmt("/dev/sdc2", "ext4")),
			"UNAVAILABLE",
		);
		expect(w.acts.map((c) => c.file)).toEqual([DRIVE_BINS.wipefs]);
	});

	it("leaves out the owner when there is no neo user", async () => {
		const w = new World(nvme(), stick());
		w.passwd = "root:x:0:0::/root:/bin/sh\n";
		const { ops } = rig(w);
		await op(ops, "drive.format")(fmt("/dev/sdc2", "ext4", "x"));
		expect(w.acts.at(-1)?.args).toEqual([
			"-F",
			"-q",
			"-L",
			"x",
			"--",
			"/dev/sdc2",
		]);
	});
});

describe("drive.partition", () => {
	const afterSfdisk = (w: World, parts: { size: number }[]) => {
		w.onSfdisk = (script) => {
			w.lsblk = [
				nvme(),
				stick({
					ptuuid: /^label-id: (\S+)$/m.exec(script)?.[1],
					children: parts.map((p, i) =>
						part(`sdc${i + 1}`, `8:${33 + i}`, {
							size: p.size,
							partn: i + 1,
							start: 2048,
						}),
					),
				}),
			];
			for (let i = 0; i < parts.length; i += 1) w.nodes.add(`/dev/sdc${i + 1}`);
		};
	};
	const args = (parts: unknown[]) =>
		({ driveId: STICK_ID, table: "gpt", parts }) as never;

	it("writes a gpt of two partitions through one sfdisk script, then formats each", async () => {
		const w = new World(nvme(), stick());
		afterSfdisk(w, [
			{ size: 10 * GIB },
			{ size: 32 * GIB - 2 * MIB - 10 * GIB },
		]);
		const { ops } = rig(w);
		const out = (await op(
			ops,
			"drive.partition",
		)(
			args([
				{ sizeBytes: 10 * GIB, fs: "ext4", label: "files" },
				{ sizeBytes: "rest", fs: "exfat", label: "SHARE" },
			]),
		)) as {
			partitions: {
				path: string;
				sizeBytes: number;
				fs: string;
				label: string;
			}[];
		};
		const sfdisk = w.acts.find((c) => c.file === DRIVE_BINS.sfdisk);
		expect(sfdisk?.args).toEqual([
			"--wipe",
			"always",
			"--wipe-partitions",
			"always",
			"--",
			"/dev/sdc",
		]);
		const [, tableId] = /^label-id: ([0-9a-f-]{36})$/m.exec(
			sfdisk?.stdin ?? "",
		) as unknown as string[];
		expect(sfdisk?.stdin).toBe(
			`label: gpt\nlabel-id: ${tableId}\nsize=10240MiB, type=0FC63DAF-8483-4772-8E79-3D69D8477DE4\nsize=${(32 * GIB - 2 * MIB - 10 * GIB) / MIB}MiB, type=EBD0A0A2-B9E5-4433-87C0-68B6B72699C7\n`,
		);
		expect(w.acts.map((c) => c.file)).toEqual([
			DRIVE_BINS.sfdisk,
			DRIVE_BINS.udevadm,
			DRIVE_BINS.wipefs,
			DRIVE_BINS.mkfs.ext4,
			DRIVE_BINS.wipefs,
			DRIVE_BINS.mkfs.exfat,
		]);
		expect(w.acts.at(-1)?.args).toEqual(["-L", "SHARE", "/dev/sdc2"]);
		expect(out.partitions.map((p) => [p.path, p.fs, p.label])).toEqual([
			["/dev/sdc1", "ext4", "files"],
			["/dev/sdc2", "exfat", "SHARE"],
		]);
	});

	it("takes one to four partitions", async () => {
		for (const n of [1, 3, 4]) {
			const w = new World(nvme(), stick());
			const each = 2 * GIB;
			afterSfdisk(
				w,
				Array.from({ length: n }, () => ({ size: each })),
			);
			const { ops } = rig(w);
			const parts = Array.from({ length: n }, (_, i) => ({
				sizeBytes: i === n - 1 ? "rest" : each,
				fs: "ext4",
				label: "",
			}));
			const out = (await op(ops, "drive.partition")(args(parts))) as {
				partitions: unknown[];
			};
			expect(out.partitions).toHaveLength(n);
			const sfdisk = w.acts.find((c) => c.file === DRIVE_BINS.sfdisk);
			expect(
				sfdisk?.stdin?.split("\n").filter((l) => l.startsWith("size=")),
			).toHaveLength(n);
		}
	});

	it("refuses sizes that do not fit before it writes anything", async () => {
		const w = new World(nvme(), stick());
		const { ops } = rig(w);
		await refused(
			op(
				ops,
				"drive.partition",
			)(
				args([
					{ sizeBytes: 20 * GIB, fs: "ext4", label: "" },
					{ sizeBytes: 20 * GIB, fs: "ext4", label: "" },
				]),
			),
			"INVALID",
			/larger/,
		);
		await refused(
			op(
				ops,
				"drive.partition",
			)(
				args([
					{ sizeBytes: 32 * GIB - 2 * MIB - MIB, fs: "ext4", label: "" },
					{ sizeBytes: "rest", fs: "ext4", label: "" },
				]),
			),
			"INVALID",
			/room/,
		);
		expect(w.acts).toEqual([]);
	});

	it("does not write when a file system of the plan cannot be made", async () => {
		const w = new World(nvme(), stick());
		w.tools.delete("/usr/sbin/mkfs.exfat");
		const { ops } = rig(w);
		await refused(
			op(
				ops,
				"drive.partition",
			)(args([{ sizeBytes: "rest", fs: "exfat", label: "" }])),
			"UNAVAILABLE",
			/exfatprogs/,
		);
		expect(w.acts).toEqual([]);
	});

	it("says what happened when the table is written but the partitions do not appear", async () => {
		const w = new World(nvme(), stick());
		const { ops } = rig(w);
		await refused(
			op(
				ops,
				"drive.partition",
			)(args([{ sizeBytes: "rest", fs: "ext4", label: "" }])),
			"UNAVAILABLE",
			/did not appear/,
		);
		expect(w.acts.map((c) => c.file)).toEqual([
			DRIVE_BINS.sfdisk,
			DRIVE_BINS.udevadm,
		]);
	});

	const one = [{ sizeBytes: "rest", fs: "ext4", label: "" }];

	it("reads the new table's id from the drive itself", async () => {
		// Where nothing updates the list of devices, `lsblk` still shows the old id.
		const w = new World(nvme(), stick());
		afterSfdisk(w, [{ size: 10 * GIB }]);
		const written = w.onSfdisk;
		w.onSfdisk = (script) => {
			written?.(script.replace(/^label-id: .*$/m, "label-id: 1111-aaaa"));
			w.tableOnDrive = /^label-id: (\S+)$/m.exec(script)?.[1] as string;
		};
		const { ops } = rig(w);
		await op(ops, "drive.partition")(args(one));
		expect(w.acts.map((c) => c.file)).toContain(DRIVE_BINS.mkfs.ext4);
	});

	it("refuses a drive that shows another table", async () => {
		const w = new World(nvme(), stick());
		afterSfdisk(w, [{ size: 10 * GIB }]);
		w.tableOnDrive = "3333-cccc";
		const { ops } = rig(w);
		await refused(
			op(ops, "drive.partition")(args(one)),
			"UNAVAILABLE",
			/did not appear/,
		);
		expect(w.acts.map((c) => c.file)).toEqual([
			DRIVE_BINS.sfdisk,
			DRIVE_BINS.udevadm,
		]);
	});

	it.each([
		["before the table is written", DRIVES_FIXED.lsblk, []],
		["after the table is written", DRIVE_BINS.udevadm, ["sfdisk", "udevadm"]],
		[
			"between clearing and formatting",
			DRIVE_BINS.wipefs,
			["sfdisk", "udevadm", "wipefs"],
		],
	])("refuses a drive that changed, %s", async (_, at, ran) => {
		const w = new World(nvme(), stick());
		afterSfdisk(w, [{ size: 10 * GIB }]);
		let seen = 0;
		w.onRun = (file) => {
			// The second reading of the drives is the look right before the write.
			if (file === at && (at !== DRIVES_FIXED.lsblk || ++seen === 2))
				w.diskseq = "8";
		};
		const { ops } = rig(w);
		await refused(
			op(ops, "drive.partition")(args(one)),
			"CONFLICT",
			/drive changed/,
		);
		expect(w.acts.map((c) => c.file.split("/").at(-1))).toEqual(ran);
	});

	it("says so when sfdisk fails and formats nothing", async () => {
		const w = new World(nvme(), stick());
		w.exit.set(DRIVE_BINS.sfdisk, 1);
		const { ops } = rig(w);
		await refused(
			op(
				ops,
				"drive.partition",
			)(args([{ sizeBytes: "rest", fs: "ext4", label: "" }])),
			"UNAVAILABLE",
			/partition table/,
		);
		expect(w.acts.map((c) => c.file)).toEqual([DRIVE_BINS.sfdisk]);
	});
});

describe("the helper refuses bad arguments before any of this runs", () => {
	const handlers = () => {
		const w = new World(nvme(), stick());
		const { deps } = rig(w);
		return {
			w,
			handlers: createOps({ ...defaultOpsDeps(() => "t"), driveOps: deps }),
		};
	};
	const bad = async (opName: string, args: unknown) => {
		const { w, handlers: h } = handlers();
		await expect(runOp(h, opName as never, args)).rejects.toMatchObject({
			code: "INVALID",
		});
		expect(w.cmds).toEqual([]);
	};

	it("a path outside /dev, a path that climbs, a label with control characters", async () => {
		await bad("drive.mount", { partition: "/etc/passwd", driveId: STICK_ID });
		await bad("drive.mount", {
			partition: "/dev/../etc/passwd",
			driveId: STICK_ID,
		});
		await bad("drive.mount", {
			partition: "/dev/sdc1;reboot",
			driveId: STICK_ID,
		});
		await bad("drive.unmount", { partition: "sdc1", driveId: STICK_ID });
		await bad("drive.format", {
			target: "/home/x",
			driveId: STICK_ID,
			fs: "ext4",
			label: "",
		});
		await bad("drive.format", {
			target: "/dev/sdc",
			driveId: STICK_ID,
			fs: "ext4",
			label: "a\nb",
		});
		await bad("drive.format", {
			target: "/dev/sdc",
			driveId: STICK_ID,
			fs: "ext4",
			label: "-F",
		});
		await bad("drive.format", {
			target: "/dev/sdc",
			driveId: STICK_ID,
			fs: "ntfs",
			label: "",
		});
		await bad("drive.format", {
			target: "/dev/sdc",
			driveId: STICK_ID,
			fs: "ext4",
			label: "",
			extra: 1,
		});
		// a dot makes mkfs.fat fail after wipefs: refused before anything runs
		await bad("drive.format", {
			target: "/dev/sdc",
			driveId: STICK_ID,
			fs: "vfat",
			label: "MY.DISK",
		});
		await bad("drive.partition", {
			driveId: STICK_ID,
			table: "gpt",
			parts: [
				{ sizeBytes: GIB, fs: "ext4", label: "ok" },
				{ sizeBytes: "rest", fs: "vfat", label: "MY.DISK" },
			],
		});
		await bad("drive.eject", { driveId: "../../x" });
		await bad("drive.eject", {});
		await bad("drive.partition", {
			driveId: STICK_ID,
			table: "dos",
			parts: [{ sizeBytes: "rest", fs: "ext4", label: "" }],
		});
		await bad("drive.partition", {
			driveId: STICK_ID,
			table: "gpt",
			parts: [],
		});
		await bad("drive.partition", {
			driveId: STICK_ID,
			table: "gpt",
			parts: [{ sizeBytes: "rest", fs: "ext4", label: "a\u0000" }],
		});
	});

	it("every operation is registered and answers through the schema", async () => {
		const { handlers: h } = handlers();
		for (const name of [
			"drive.mount",
			"drive.unmount",
			"drive.eject",
			"drive.format",
			"drive.partition",
		] as const)
			expect(h[name]).toBeTypeOf("function");
	});
});
