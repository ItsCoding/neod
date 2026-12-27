import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DATA_SLOTS, driveLayoutDigest, NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseMountinfo } from "../mountinfo.js";
import {
	createDataDiskUnitStore,
	dropInName,
	readDataDiskUuids,
} from "./data-disk-units.js";
import {
	createDataDiskOpsModule,
	DATA_DISK_BINS,
	type DataDiskDeps,
} from "./data-disks.js";
import { createDriveKit } from "./drive-kit.js";
import {
	analyse,
	DRIVES_FIXED,
	type DrivesDeps,
	parseLsblk,
} from "./drives.js";

// The root operations of data disks. Nothing here runs a program: `run` answers what systemd-run would start and changes its
// own picture of the host when a program would, `systemctl` is the same for the units, and the unit files are real files in a
// temporary folder.

const GIB = 2 ** 30;
const UID = process.getuid?.() ?? 1000;

const U_PHOTOS = "0f0e0d0c-1111-2222-3333-444455556666";
const U_NEW = "99999999-1111-2222-3333-444455556666";
const DISK_ID = "c".repeat(32);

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

const system = (): N =>
	dev({
		kname: "nvme0n1",
		"maj:min": "259:0",
		type: "disk",
		size: 500 * GIB,
		tran: "nvme",
		model: "Samsung SSD 980",
		serial: "S6B1",
		pttype: "gpt",
		children: [
			dev({
				kname: "nvme0n1p1",
				"maj:min": "259:1",
				type: "part",
				size: 460 * GIB,
				partn: 1,
				start: 2048,
				fstype: "ext4",
				uuid: "11111111-1111-2222-3333-444455556666",
				mountpoints: ["/"],
			}),
		],
	});

/** An internal disk with one ext4 partition of files. */
const photos = (over: N = {}, part: N = {}): N =>
	dev({
		kname: "sdb",
		"maj:min": "8:16",
		type: "disk",
		size: 4000 * GIB,
		tran: "sata",
		vendor: "ATA",
		model: "ST4000",
		serial: "ZW60",
		pttype: "gpt",
		ptuuid: "1111-aaaa",
		children: [
			dev({
				kname: "sdb1",
				"maj:min": "8:17",
				type: "part",
				size: 3999 * GIB,
				partn: 1,
				start: 2048,
				fstype: "ext4",
				label: "photos",
				uuid: U_PHOTOS,
				...part,
			}),
		],
		...over,
	});

/** A new USB disk: no table, no file system. */
const blank = (): N =>
	dev({
		kname: "sdc",
		"maj:min": "8:32",
		type: "disk",
		size: 1000 * GIB,
		tran: "usb",
		rm: true,
		hotplug: true,
		model: "Elements",
		serial: "WX12",
	});

const SDB = `ATA_ST4000-ZW60-${4000 * GIB}`;
const lsblkText = (devices: N[]): string =>
	JSON.stringify({ blockdevices: devices });

interface Cmd {
	file: string;
	args: string[];
	props: string[];
}

interface ChildRequest {
	action: string;
	[key: string]: unknown;
}

class World {
	lsblk: N[];
	cmds: Cmd[] = [];
	/** `systemctl` calls, without the fixed options. */
	systemctl: string[][] = [];
	/** Everything in order, for "this before that". */
	order: string[] = [];
	exit = new Map<string, number>();
	systemctlExit = new Map<string, number>();
	markerFor: { slot: string; fsUuid: string } | null | undefined;
	private markerAt(s: { slot: string; path: string }) {
		const fsUuid = this.all().find((d) =>
			(d.mountpoints as (string | null)[]).includes(s.path),
		)?.uuid;
		return typeof fsUuid === "string" ? { slot: s.slot, fsUuid } : null;
	}
	busy = false;
	powerOff = true;
	ext4State = "clean";
	/** A journal is left: a mount clears it. */
	ext4Open = false;
	/** Answers of a program, one per run, before `exit` counts. */
	queued = new Map<
		string,
		{ code: number; stdout?: string; stderr?: string }[]
	>();
	/** Holders by the kernel name of a drive or partition, as `/sys/block` lists them. */
	holders = new Map<string, string[]>();
	/** Partitions the kernel knows and lsblk does not list. */
	kernelOnly: string[] = [];
	/** `/sys/block` cannot be listed. */
	noSysfs = false;
	/** The folders of the holders cannot be listed. */
	noHolders = false;
	/** Answers of the child by action. */
	child = new Map<string, unknown>();
	childCalls: ChildRequest[] = [];
	/** Lines `blkid -t UUID=` prints; null: what lsblk shows with that id. */
	byUuid: string[] | null = null;
	/** What is mounted at a slot according to the child (a stale mount lsblk does not show). */
	staleAt = new Set<string>();
	/** Something else mounted at a slot (no drive of it): a memory file system, a bind. */
	foreignAt = new Set<string>();
	/** Mounts lying over a slot, and under what lsblk shows there: path and device, as the host's table has them. */
	over: [string, string][] = [];
	under: [string, string][] = [];
	/** The host's mount table cannot be read. */
	noTable = false;
	/** The table id `blkid` reads on a drive; null: the one `lsblk` shows. */
	tableOnDrive: string | null = null;

	/** The host's table of what is mounted at the slots, bottom first. */
	private slotMounts(): string {
		const lines: [string, string][] = [...this.under];
		for (const d of this.all())
			for (const path of d.mountpoints as (string | null)[])
				if (path?.startsWith(this.root))
					lines.push([path, d["maj:min"] as string]);
		for (const path of this.staleAt) lines.push([path, "8:99"]);
		for (const path of this.foreignAt) lines.push([path, "0:44"]);
		lines.push(...this.over);
		return lines
			.map(
				([path, dev], i) =>
					`${40 + i} 1 ${dev} / ${path} rw - ext4 /dev/x rw\n`,
			)
			.join("");
	}

	/** `/sys/dev/block/<maj:min>`: there for every device the host has. */
	sysDevice = async (path: string) => {
		const dev = path.slice("/sys/dev/block/".length);
		if (!this.all().some((d) => d["maj:min"] === dev))
			throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
		return { isDirectory: () => true, uid: 0 };
	};

	/** The links of `/dev/disk/by-uuid`, seen through the host's root. */
	readlink = async (path: string): Promise<string> => {
		const uuid = /^\/proc\/1\/root\/dev\/disk\/by-uuid\/(.+)$/.exec(path)?.[1];
		const d = this.all().find((x) => x.uuid === uuid);
		if (!d) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
		return `../../${d.kname}`;
	};

	/** `umount`: the mount on top goes. */
	private unmountTop(path: string): void {
		const last = this.over.findLastIndex(([p]) => p === path);
		if (last >= 0) this.over.splice(last, 1);
		else if (!this.foreignAt.delete(path) && !this.staleAt.delete(path))
			for (const d of this.all())
				if ((d.mountpoints as (string | null)[]).includes(path))
					d.mountpoints = [null];
	}

	/** Slot folders without the immutable flag. */
	unprotected = new Set<string>();
	/** The system disk's file system has no flags to read. */
	noFlags = false;
	/** The kernel's count of the media of a drive. */
	diskseq = "7";
	/** Called when a program starts, by its path. */
	onRun: ((file: string) => void) | undefined;
	/** What `sfdisk` was given. */
	sfdiskInput = "";
	/** Something holds a part of the drive: it cannot be opened for neod alone. */
	held = false;
	/** How many devices each btrfs file system says it spans. */
	btrfsDevices = "1";
	machineDisks: string[] | null = [];
	/** The installer names no login user. */
	noLoginUser = false;
	/** How long each `systemctl` call may take, by verb. */
	systemctlTimeouts = new Map<string, number>();
	/** Called after `systemctl` did its work, with the verb. */
	onSystemctl: ((verb: string) => void) | undefined;
	/** `sfdisk` leaves a second partition (another card with the same table id). */
	twoPartitions = false;
	lsblkRuns = 0;
	onLsblk: ((runs: number) => void) | undefined;
	progress: string[] = [];

	constructor(
		readonly root: string,
		readonly unitDir: string,
		...devices: N[]
	) {
		this.lsblk = devices;
	}

	private all(): N[] {
		return this.lsblk.flatMap((d) => [d, ...((d.children as N[]) ?? [])]);
	}

	listDir = async (path: string): Promise<string[] | null> => {
		if (this.noSysfs) return null;
		const parts = path.split("/");
		if (parts.at(-1) === "holders")
			return this.noHolders
				? null
				: (this.holders.get(parts.at(-2) ?? "") ?? []);
		const drive = this.lsblk.find((d) => d.kname === parts.at(-1));
		if (!drive) return null;
		return [
			"holders",
			"queue",
			...((drive.children as N[]) ?? []).map((c) => c.kname as string),
			...this.kernelOnly,
		];
	};

	private byPath(path: string): N | undefined {
		return this.all().find((d) => d.path === path);
	}

	run: DataDiskDeps["run"] = async (call) => {
		const dash = call.args.indexOf("--");
		const [file = "", ...args] = call.args.slice(dash + 1);
		const props = call.args
			.filter((a) => a.startsWith("--property="))
			.map((a) => a.slice("--property=".length));
		this.cmds.push({ file, args, props });
		if (!args.includes("--no-act")) this.onRun?.(file);
		if (file === DATA_DISK_BINS.sfdisk)
			this.sfdiskInput = Buffer.from(
				props
					.find((p) => p.startsWith("StandardInputData="))
					?.slice("StandardInputData=".length) ?? "",
				"base64",
			).toString("utf8");
		const code = this.exit.get(file) ?? 0;
		const name = file.slice(file.lastIndexOf("/") + 1);
		const answer = (stdout = "") => ({ code, stdout });
		const next = this.queued.get(file)?.shift();
		if (next !== undefined) {
			this.order.push(`${name} ${args.at(-1)}`);
			// What a program warns about comes back only where it was asked for: `systemd-run` hands it to its caller's
			// stderr, whatever the unit's own setting says.
			return {
				code: next.code,
				stdout: next.stdout ?? "",
				...(call.stderrBytes ? { stderr: next.stderr ?? "" } : {}),
			};
		}
		if (file === DATA_DISK_BINS.wipefs && args.includes("--no-act")) {
			this.order.push("wipefs look");
			return { code: this.held ? 1 : 0, stdout: "" };
		}
		switch (file) {
			case DRIVES_FIXED.lsblk:
				this.lsblkRuns += 1;
				this.onLsblk?.(this.lsblkRuns);
				return answer(lsblkText(this.lsblk));
			case DRIVES_FIXED.pvs:
				return { code: 5, stdout: "" };
			case DATA_DISK_BINS.blkid: {
				const uuid = args.find((a) => a.startsWith("UUID="))?.slice(5);
				if (uuid !== undefined) {
					const found =
						this.byUuid ??
						this.all()
							.filter((d) => d.uuid === uuid)
							.map((d) => d.path as string);
					return found.length === 0
						? { code: 2, stdout: "" }
						: { code: 0, stdout: `${found.join("\n")}\n` };
				}
				const d = this.byPath(args.at(-1) ?? "");
				const lines = [
					...(d?.fstype ? [`TYPE=${d.fstype}`] : []),
					...(d?.uuid ? [`UUID=${d.uuid}`] : []),
					...(d?.label ? [`LABEL=${d.label}`] : []),
					...(d?.pttype && d.type === "disk" ? [`PTTYPE=${d.pttype}`] : []),
					...(d?.ptuuid && d.type === "disk"
						? [`PTUUID=${this.tableOnDrive ?? d.ptuuid}`]
						: []),
				];
				return lines.length === 0
					? { code: 2, stdout: "" }
					: { code: 0, stdout: `${lines.join("\n")}\n` };
			}
			case DATA_DISK_BINS.test:
				return { code: this.byPath(args.at(-1) ?? "") ? 0 : 1, stdout: "" };
			case DATA_DISK_BINS.dumpe2fs:
				return answer(
					[
						`Filesystem features:      has_journal extent${this.ext4Open ? " needs_recovery" : ""}`,
						`Filesystem state:         ${this.ext4State}`,
						"",
					].join("\n"),
				);
			case DATA_DISK_BINS.node: {
				const request = JSON.parse(args.at(-1) ?? "{}") as ChildRequest;
				this.childCalls.push(request);
				this.order.push(`child ${request.action}`);
				if (code !== 0) return answer();
				if (request.action === "replay" && !this.child.has("replay"))
					this.ext4Open = false;
				return { code, stdout: JSON.stringify(this.childAnswer(request)) };
			}
			case DATA_DISK_BINS.od:
				return answer(`                    ${this.btrfsDevices}\n`);
			case DATA_DISK_BINS.lsattr: {
				const path = args.at(-1) ?? "";
				this.order.push("lsattr");
				if (this.noFlags) return { code: 1, stdout: "" };
				const flag = this.unprotected.has(path) ? "-" : "i";
				return answer(`----${flag}---------e------- ${path}\n`);
			}
			default:
				this.order.push(`${name} ${args.at(-1)}`);
				if (code === 0 && file === DATA_DISK_BINS.sfdisk)
					this.partitioned(args.at(-1) ?? "");
				if (code === 0 && file === DATA_DISK_BINS.mkfs)
					Object.assign(this.byPath(args.at(-1) ?? "") as N, {
						fstype: "ext4",
						uuid: U_NEW,
					});
				if (code === 0 && file === DATA_DISK_BINS.wipefs) {
					const d = this.byPath(args.at(-1) ?? "");
					if (d) {
						delete d.fstype;
						delete d.uuid;
					}
				}
				if (code === 0 && file === DATA_DISK_BINS.umount)
					this.unmountTop(args.at(-1) ?? "");
				return answer();
		}
	};

	private partitioned(path: string): void {
		const d = this.byPath(path) as N;
		const kname = `${d.kname}1`;
		d.pttype = "gpt";
		d.ptuuid = /^label-id: (\S+)$/m.exec(this.sfdiskInput)?.[1];
		d.children = [
			dev({
				kname,
				"maj:min": "8:200",
				type: "part",
				size: (d.size as number) - 2 * 2 ** 20,
				partn: 1,
				start: 2048,
			}),
		];
		if (this.twoPartitions)
			(d.children as N[]).push(
				dev({
					kname: `${d.kname}2`,
					"maj:min": "8:201",
					type: "part",
					size: 2 ** 30,
					partn: 2,
					start: 4096,
				}),
			);
	}

	private childAnswer(request: ChildRequest): unknown {
		const set = this.child.get(request.action);
		if (set !== undefined) return set;
		if (request.action === "peek")
			return {
				ok: true,
				entries: ["Movies", "Photos"],
				more: 3,
				empty: false,
				marker: null,
				neodTaken: false,
				totalBytes: 3000,
				freeBytes: 1000,
			};
		if (request.action === "status")
			return {
				ok: true,
				slots: (request.slots as { slot: string; path: string }[]).map((s) => ({
					slot: s.slot,
					mounted:
						this.staleAt.has(s.path) ||
						this.foreignAt.has(s.path) ||
						[...this.over, ...this.under].some(([p]) => p === s.path) ||
						this.all().some((d) =>
							(d.mountpoints as (string | null)[]).includes(s.path),
						),
					stale: this.staleAt.has(s.path),
					readOnly: false,
					markerDiskId: DISK_ID,
					// what the marker on it was written for: by default the very disk mounted there
					markerFor:
						this.markerFor !== undefined ? this.markerFor : this.markerAt(s),
					totalBytes: 3000,
					freeBytes: 1000,
				})),
			};
		return { ok: true };
	}

	/** `systemctl`, as the unit store runs it: a start mounts the file system of the unit, a stop lets it go. */
	ctl: DataDiskDeps["run"] = async (call) => {
		const args = call.args.filter((a) => !a.startsWith("--no-"));
		this.systemctl.push(args);
		const [verb = ""] = args;
		this.systemctlTimeouts.set(verb, call.timeoutMs);
		this.order.push(`systemctl ${verb}`);
		const code = this.systemctlExit.get(verb) ?? 0;
		if (verb === "show")
			return { code, stdout: "ActiveState=active\nResult=success\n" };
		if (code !== 0) return { code, stdout: "" };
		const unit = args.at(-1) ?? "";
		if (unit.endsWith(".mount")) {
			const text = existsSync(join(this.unitDir, unit))
				? readFileSync(join(this.unitDir, unit), "utf8")
				: "";
			const uuid = /by-uuid\/(\S+)/.exec(text)?.[1];
			const where = /^Where=(.*)$/m.exec(text)?.[1];
			const d = this.all().find((x) => x.uuid === uuid);
			if (d && where && (verb === "start" || verb === "enable"))
				d.mountpoints = [where];
			// A stop lets go of whatever is mounted there.
			if (verb === "stop" || verb === "disable")
				for (const x of this.all())
					if ((x.mountpoints as (string | null)[]).includes(where ?? ""))
						x.mountpoints = [null];
		}
		this.onSystemctl?.(verb);
		return { code, stdout: "" };
	};

	text = (path: string): string | null => {
		const number = /^\/sys\/class\/block\/([^/]+)\/dev$/.exec(path)?.[1];
		if (number !== undefined) {
			const d = this.all().find((x) => x.kname === number);
			return d ? `${d["maj:min"]}\n` : null;
		}
		if (path === "/proc/1/mountinfo")
			return this.noTable ? null : this.slotMounts();
		if (path.endsWith("/diskseq"))
			return this.diskseq === "" ? null : `${this.diskseq}\n`;
		if (path === DRIVES_FIXED.mountinfo)
			return "31 1 259:1 / / rw - ext4 /dev/nvme0n1p1 rw";
		if (path === DRIVES_FIXED.swaps) return "Filename\n";
		if (path === DRIVES_FIXED.mdstat) return "Personalities :\n";
		if (path === "/etc/passwd")
			return "neo:x:995:994::/var/lib/neo:/bin/false\nuser:x:1000:1001::/home/user:/bin/bash\n";
		if (path === "/etc/group") return "neo-stacks:x:990:neo\n";
		if (path === "/etc/neo/neo.env")
			return this.noLoginUser ? "" : "NEO_LOGIN_USER=user\n";
		return null;
	};

	/** The programs that ran, without the reads. */
	get wrote(): string[] {
		const writers = new Set<string>([
			DATA_DISK_BINS.wipefs,
			DATA_DISK_BINS.sfdisk,
			DATA_DISK_BINS.mkfs,
			DATA_DISK_BINS.tee,
		]);
		return this.cmds
			.filter((c) => writers.has(c.file) && !c.args.includes("--no-act"))
			.map((c) => c.file);
	}

	/** The uuid of the file system on a partition now. */
	uuidOf(path: string): unknown {
		return this.byPath(path)?.uuid;
	}
}

let base = "";
let root = "";
let unitDir = "";
let rigs = 0;
beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "neo-datadisks-"));
});
afterEach(() => {
	rmSync(base, { recursive: true, force: true });
});

const digestOf = (world: World, driveId: string): string => {
	const drive = analyse({
		lsblk: parseLsblk(lsblkText(world.lsblk)),
		swaps: [],
		mounts: parseMountinfo(world.text(DRIVES_FIXED.mountinfo) ?? ""),
		mdMembers: new Set(),
		pvs: new Set(),
		holders: {},
		now: 1,
	}).list.drives.find((d) => d.id === driveId);
	return drive ? driveLayoutDigest(drive) : "0".repeat(32);
};

/** A host of its own; `root` and `unitDir` are those of the rig made last. */
function rig(...devices: N[]) {
	return rigAs(UID, ...devices);
}

function rigAs(rootUid: number, ...devices: N[]) {
	rigs += 1;
	root = join(base, `disks-${rigs}`);
	unitDir = join(base, `units-${rigs}`);
	mkdirSync(root);
	mkdirSync(unitDir);
	// The installer makes them.
	for (const slot of DATA_SLOTS) mkdirSync(join(root, slot));
	const [rootDir, units] = [root, unitDir];
	const world = new World(
		rootDir,
		units,
		...(devices.length > 0 ? devices : [system(), photos(), blank()]),
	);
	const drives: DrivesDeps = {
		run: async () => {
			throw new Error("the sandbox must not run programs itself");
		},
		readText: async (path) => world.text(path),
		listDir: world.listDir,
		now: () => 1_800_000_000_000,
		exists: async () => true,
		dataUuids: () => readDataDiskUuids(units),
		machineDisks: async () => world.machineDisks,
	};
	const deps: DataDiskDeps = {
		drives,
		run: world.run,
		bins: DATA_DISK_BINS,
		units: createDataDiskUnitStore({ dir: units, run: world.ctl }),
		root: rootDir,
		rootUid,
		lstat: (p) =>
			p.startsWith("/sys/dev/block/") ? world.sysDevice(p) : lstat(p),
		readlink: world.readlink,
		readdir: (p) => readdir(p),
		hostBusy: async () => {
			if (world.busy)
				throw new NeoError("CONFLICT", "An update is running on the host");
		},
		canPowerOff: async () => world.powerOff,
		sleep: async () => {},
		now: () => 1_800_000_000_000,
	};
	const kit = createDriveKit(deps);
	const ops = createDataDiskOpsModule(deps, kit).ops;
	const call = (name: keyof typeof ops, args: unknown): Promise<unknown> =>
		(ops[name] as (a: unknown, c: unknown) => Promise<unknown>)(args, {
			signal: new AbortController().signal,
			progress: (p: { step: string }) => world.progress.push(p.step),
		});
	/** A call as the page would make it: pinned to the drive as it looks now. */
	const drive = (name: keyof typeof ops, driveId: string, args: object) =>
		call(name, { driveId, expect: digestOf(world, driveId), ...args });
	const attach = (over: object = {}) =>
		drive("datadisk.attach", SDB, {
			partition: "/dev/sdb1",
			uuid: U_PHOTOS,
			slot: "disk1",
			diskId: DISK_ID,
			takeOver: false,
			...over,
		});
	return { world, call, drive, attach, kit };
}

const refused = async (p: Promise<unknown>, code: string, text?: RegExp) => {
	const error = await p.then(
		() => null,
		(e: unknown) => e,
	);
	expect(error, "an error").toBeInstanceOf(NeoError);
	expect((error as NeoError).code).toBe(code);
	if (text) expect((error as NeoError).message).toMatch(text);
};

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
			cannotKeep: null,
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

	it("says when something called neod is already on the disk", async () => {
		const r = rig();
		r.world.child.set("peek", {
			ok: true,
			entries: [],
			more: 0,
			empty: true,
			marker: null,
			neodTaken: true,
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
		expect(await r.attach()).toEqual({ fsType: "ext4", removable: false });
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
		expect(await r.attach()).toEqual({ fsType: "ext4", removable: true });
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
			marker: { diskId: "d".repeat(32), slot: "disk1" },
			neodTaken: false,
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
					present: true,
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
