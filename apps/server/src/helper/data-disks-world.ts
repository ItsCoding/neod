import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DATA_SLOTS, driveLayoutDigest, NeoError } from "@neo/shared";
import { afterEach, beforeEach, expect } from "vitest";
import { parseMountinfo } from "../mountinfo.js";
import {
	createDataDiskUnitStore,
	readDataDiskUuids,
} from "./data-disk-units.js";
import {
	createDataDiskOpsModule,
	DATA_DISK_BINS,
	type DataDiskDeps,
} from "./data-disks.js";
import { DISK_KEY_HANDOFF } from "./disk-key-child.js";
import { readDockerStoreSlot } from "./docker-store-units.js";
import { createDriveKit } from "./drive-kit.js";
import {
	analyse,
	DRIVES_FIXED,
	type DrivesDeps,
	parseLsblk,
} from "./drives.js";

// The host the tests of the data disk operations run on. Nothing here runs a program: `run` answers what systemd-run would start and changes its
// own picture of the host when a program would, `systemctl` is the same for the units, and the unit files are real files in a
// temporary folder.

export const GIB = 2 ** 30;
export const UID = process.getuid?.() ?? 1000;

export const U_PHOTOS = "0f0e0d0c-1111-2222-3333-444455556666";
export const U_NEW = "99999999-1111-2222-3333-444455556666";
export const DISK_ID = "c".repeat(32);
export const LUKS = "crypto_LUKS";
/** `CRYPT-LUKS2-<id>-<name>`, what the kernel says of an open volume. */
const dmUuid = (d: N): string =>
	`CRYPT-LUKS2-${String(d.volume ?? "").replaceAll("-", "")}-${d.name}`;

export type N = Record<string, unknown>;

export const dev = (over: N): N => ({
	name: over.kname,
	path: `/dev/${over.kname}`,
	size: 0,
	rm: false,
	ro: false,
	hotplug: false,
	mountpoints: [null],
	...over,
});

export const system = (): N =>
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

/** The same, with the root on neod's own encrypted volume. */
export const encryptedSystem = (): N => {
	const disk = system();
	const [part] = disk.children as N[];
	Object.assign(part as N, {
		fstype: LUKS,
		uuid: "22222222-1111-2222-3333-444455556666",
		mountpoints: [null],
		children: [
			dev({
				kname: "dm-0",
				name: "neo-root",
				path: "/dev/mapper/neo-root",
				"maj:min": "254:0",
				type: "crypt",
				size: 460 * GIB,
				fstype: "ext4",
				uuid: "11111111-1111-2222-3333-444455556666",
				mountpoints: ["/"],
			}),
		],
	});
	return disk;
};

/** An internal disk with one ext4 partition of files. */
export const photos = (over: N = {}, part: N = {}): N =>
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
export const blank = (): N =>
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

export const SDB = `ATA_ST4000-ZW60-${4000 * GIB}`;
export const lsblkText = (devices: N[]): string =>
	JSON.stringify({ blockdevices: devices });

export interface Cmd {
	file: string;
	args: string[];
	props: string[];
}

export interface ChildRequest {
	action: string;
	[key: string]: unknown;
}

export class World {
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
	/** What `systemctl show` says of a unit; `active` where nothing is set. */
	unitStates = new Map<string, string>();
	/** What is in /run/neo-disk-unlock. */
	left: string[] = [];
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
	/** Called after it was looked up which disk Docker's images are on. */
	asked: (() => void) | null = null;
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

	private all(from: N[] = this.lsblk): N[] {
		return from.flatMap((d) => [d, ...this.all((d.children as N[]) ?? [])]);
	}

	// ---- encrypted disks ----

	/** What is in each volume while it is closed, by its id. */
	inside = new Map<string, N>();
	/** The volume the keys of each slot are for: what is in the key folder. */
	keys = new Map<string, string>();
	/** Volumes whose keys are among the old ones. */
	oldKeys = new Set<string>();
	/** What made room for the keys of a slot. */
	private aside = new Map<string, string | undefined>();
	/** The recovery key root left for a slot opens the disk. */
	recoveryLeft = false;
	/** Volumes whose keyslot 0 holds the key of another system. */
	foreignKey = new Set<string>();
	/** Volumes there is a copy of the header of. */
	headers = new Set<string>();
	/** An older copy on the share stays. */
	olderLeft = false;
	/** Another child has the lock of the key folder. */
	keysLocked = false;
	/** Answers in the place of `keyAnswer`: the real child, for a test that needs what it does. */
	keyChild: ((request: ChildRequest) => Promise<unknown>) | undefined;
	/** What the child with the keys was asked. */
	keyCalls: ChildRequest[] = [];
	/** Actions of that child that fail. */
	keyFails = new Set<string>();
	private volumes = 0;

	private crypts(): N[] {
		return this.all().filter((d) => d.type === "crypt");
	}

	/** The open volume of that name. */
	mapper(name: string): N | undefined {
		return this.crypts().find((d) => d.name === name);
	}

	private partOf(crypt: N): N | undefined {
		return this.all().find((d) => (d.children as N[])?.includes(crypt));
	}

	/** Opens the volume on a partition under a name; false when that cannot be done. */
	openVolume(part: N | undefined, name: string, recovery = false): boolean {
		if (part?.fstype !== LUKS || this.mapper(name)) return false;
		if (this.foreignKey.has(part.uuid as string) && !recovery) return false;
		this.volumes += 1;
		part.children = [
			dev({
				kname: `dm-${this.volumes}`,
				name,
				path: `/dev/mapper/${name}`,
				"maj:min": `254:${this.volumes}`,
				type: "crypt",
				size: part.size,
				volume: part.uuid,
				...this.inside.get(part.uuid as string),
			}),
		];
		return true;
	}

	/** Closes it; false while something is mounted from it. */
	closeVolume(name: string): boolean {
		const crypt = this.mapper(name);
		if (!crypt) return false;
		if ((crypt.mountpoints as (string | null)[]).some((m) => m !== null))
			return false;
		const { fstype, uuid, label } = crypt;
		this.inside.set(crypt.volume as string, { fstype, uuid, label });
		const part = this.partOf(crypt);
		if (part) delete part.children;
		else this.lsblk = this.lsblk.filter((d) => d !== crypt);
		return true;
	}

	/** Pulls a drive out: its open volume stays, with nothing under it. */
	pull(kname: string): N {
		const drive = this.lsblk.find((d) => d.kname === kname) as N;
		this.lsblk = this.lsblk.filter((d) => d !== drive);
		for (const part of (drive.children as N[]) ?? []) {
			for (const crypt of (part.children as N[]) ?? []) {
				this.lsblk.push(crypt);
				const { fstype, uuid, label } = crypt;
				this.inside.set(crypt.volume as string, { fstype, uuid, label });
			}
			delete part.children;
		}
		return drive;
	}

	private cryptsetup(args: string[]): number {
		const [verb] = args;
		const set = this.exit.get(`cryptsetup ${verb}`);
		if (set !== undefined) return set;
		if (verb === "luksFormat") {
			const part = this.byPath(args.at(-1) ?? "") as N;
			part.fstype = LUKS;
			part.uuid = args[args.indexOf("--uuid") + 1];
			return 0;
		}
		if (args.includes("--test-passphrase"))
			return this.foreignKey.has(this.byPath(args.at(-1) ?? "")?.uuid as string)
				? 2
				: 0;
		if (verb === "open")
			return this.openVolume(this.byPath(args.at(-2) ?? ""), args.at(-1) ?? "")
				? 0
				: 1;
		if (verb === "close") return this.closeVolume(args.at(-1) ?? "") ? 0 : 5;
		return 1;
	}

	/** Puts the keys of a volume at a slot; the ones that are there go aside. */
	private place(slot: string, volume: string): void {
		this.aside.set(slot, this.keys.get(slot));
		this.keys.set(slot, volume);
	}

	private keyAnswer(request: ChildRequest): unknown {
		const slot = request.slot as string;
		const volume = request.volume as string;
		if (this.keyFails.has(request.action))
			return { ok: false, refusal: "failed" };
		const known =
			[...this.keys.values()].includes(volume) || this.oldKeys.has(volume);
		const header = () => {
			if (!this.keyFails.has("header")) this.headers.add(volume);
			return { ok: true, header: this.headers.has(volume) };
		};
		switch (request.action) {
			case "recovery":
			case "finish":
				return header();
			case "has-header":
				return { ok: true, header: this.headers.has(volume) };
			case "copy-header":
				return { ok: true, older: this.olderLeft };
			case "make":
				this.place(slot, volume);
				return { ok: true };
			case "drop": {
				if (this.keys.get(slot) !== volume) return { ok: true };
				const before = this.aside.get(slot);
				this.keys.delete(slot);
				if (before !== undefined) this.keys.set(slot, before);
				return { ok: true };
			}
			case "volume":
				return { ok: true, volume: this.keys.get(slot) ?? null };
			case "known":
				return { ok: true, volume: known ? volume : null };
			case "fetch": {
				if (!known || this.foreignKey.has(volume))
					return { ok: true, volume: null, moved: false };
				const moved = this.keys.get(slot) !== volume;
				if (moved) this.place(slot, volume);
				return { ok: true, volume, moved };
			}
			case "try":
				if (!this.recoveryLeft) return { ok: false, refusal: "no-key" };
				return this.openVolume(
					this.byPath(request.device as string),
					`neo-${slot}`,
					true,
				)
					? { ok: true }
					: { ok: false, refusal: "failed" };
			case "clear":
				this.recoveryLeft = false;
				return { ok: true };
			case "adopt":
				if (!this.recoveryLeft) return { ok: false, refusal: "no-key" };
				this.recoveryLeft = false;
				this.place(slot, volume);
				this.foreignKey.delete(volume);
				return { ok: true };
			default:
				return { ok: true };
		}
	}

	listDir = async (path: string): Promise<string[] | null> => {
		if (path === DISK_KEY_HANDOFF) return this.left;
		if (this.noSysfs) return null;
		const parts = path.split("/");
		if (path === DRIVES_FIXED.sysClassBlock)
			return this.all().map((d) => d.kname as string);
		if (parts.at(-1) === "slaves") {
			const crypt = this.crypts().find((d) => d.kname === parts.at(-2));
			// The link of a disk that is gone is still listed.
			return crypt ? [(this.partOf(crypt)?.kname as string) ?? "sdz1"] : null;
		}
		if (parts.at(-1) === "holders") {
			const part = this.all().find((d) => d.kname === parts.at(-2));
			return this.noHolders
				? null
				: [
						...(this.holders.get(parts.at(-2) ?? "") ?? []),
						...((part?.children as N[]) ?? [])
							.filter((c) => c.type === "crypt")
							.map((c) => c.kname as string),
					];
		}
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
		return this.all().find(
			(d) => d.path === path || path === `/dev/${d.kname}`,
		);
	}

	run: DataDiskDeps["run"] = async (call) => {
		const dash = call.args.indexOf("--");
		const [program = "", ...rest] = call.args.slice(dash + 1);
		// `flock` runs what is behind the file it locks
		const at =
			program === DATA_DISK_BINS.flock ? rest.indexOf("/etc/neo") + 1 : 0;
		const [file, args] =
			at > 0 ? [rest[at] ?? "", rest.slice(at + 1)] : [program, rest];
		if (at > 0 && this.keysLocked) return { code: 75, stdout: "" };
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
				if (args[0]?.includes("disk-key-child")) {
					this.keyCalls.push(request);
					this.order.push(`keys ${request.action}`);
					if (!this.keyChild)
						return { code, stdout: JSON.stringify(this.keyAnswer(request)) };
					return this.keyChild(request).then(
						(answer) => ({ code, stdout: JSON.stringify(answer) }),
						() => ({ code: 2, stdout: "" }),
					);
				}
				this.childCalls.push(request);
				this.order.push(`child ${request.action}`);
				if (code !== 0) return answer();
				if (request.action === "replay" && !this.child.has("replay"))
					this.ext4Open = false;
				return { code, stdout: JSON.stringify(this.childAnswer(request)) };
			}
			case DATA_DISK_BINS.cryptsetup:
				this.order.push(
					`cryptsetup ${args.includes("--test-passphrase") ? "test" : args[0]}`,
				);
				return { code: this.cryptsetup(args), stdout: "" };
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
				neod: null,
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
		if (verb === "show") {
			const state = this.unitStates.get(args.at(-1) ?? "") ?? "active";
			const file = this.disabled.has(args.at(-1) ?? "")
				? "disabled"
				: "enabled";
			return {
				code,
				stdout: `ActiveState=${state}\nResult=success\nUnitFileState=${file}\n`,
			};
		}
		if (code !== 0) return { code, stdout: "" };
		const unit = args.at(-1) ?? "";
		const textOf = (name: string) =>
			existsSync(join(this.unitDir, name))
				? readFileSync(join(this.unitDir, name), "utf8")
				: "";
		const opened = /^neo-data-disk-open@(disk\d)\.service$/.exec(unit)?.[1];
		if (opened && verb === "stop") {
			this.closeVolume(`neo-${opened}`);
			this.order.push(`closed ${opened}`);
		}
		if (verb === "enable") this.disabled.delete(unit);
		if (verb === "disable") this.disabled.add(unit);
		const now = args.includes("--now");
		if (unit.endsWith(".mount")) {
			const text = textOf(unit);
			const mapper = /^What=\/dev\/mapper\/(\S+)$/m.exec(text)?.[1];
			const starts = verb === "start" || (verb === "enable" && now);
			if (mapper !== undefined && starts) {
				// what the mount unit needs is started first
				const needs = /^Requires=(\S+)$/m.exec(text)?.[1] ?? "";
				const volume = /by-uuid\/(\S+) neo-/.exec(textOf(needs))?.[1];
				const part = this.all().find((x) => x.uuid === volume);
				if (!this.mapper(mapper) && !this.openVolume(part, mapper))
					return { code: 1, stdout: "" };
			}
			const uuid = /by-uuid\/(\S+)/.exec(text)?.[1];
			const where = /^Where=(.*)$/m.exec(text)?.[1];
			const d =
				mapper === undefined
					? this.all().find((x) => x.uuid === uuid)
					: this.mapper(mapper);
			if (d && where && starts) d.mountpoints = [where];
			// A stop lets go of whatever is mounted there.
			if (verb === "stop" || (verb === "disable" && now))
				for (const x of this.all())
					if ((x.mountpoints as (string | null)[]).includes(where ?? ""))
						x.mountpoints = [null];
		}
		this.onSystemctl?.(verb);
		return { code, stdout: "" };
	};

	/** The units systemd does not start by itself. */
	private readonly disabled = new Set<string>();

	/** What systemd does for a mount unit by itself, when the host starts or the disk of a removable one is plugged in. */
	private async wants(slot: string): Promise<void> {
		const unit = `srv-disks-${slot}.mount`;
		if (this.disabled.has(unit) || !existsSync(join(this.unitDir, unit)))
			return;
		await this.ctl({ args: ["start", "--", unit] } as Parameters<
			DataDiskDeps["run"]
		>[0]);
	}

	/** The host is started again: nothing is mounted or open, then systemd starts what is enabled. */
	async restart(): Promise<void> {
		for (const d of this.all())
			if (
				(d.mountpoints as (string | null)[]).some((m) =>
					m?.startsWith(this.root),
				)
			)
				d.mountpoints = [null];
		for (const { name } of this.crypts())
			if (/^neo-disk/.test(name as string)) this.closeVolume(name as string);
		for (const slot of DATA_SLOTS) await this.wants(slot);
	}

	/** A drive that was pulled out (`pull`) is plugged in again. */
	async plug(drive: N): Promise<void> {
		this.lsblk.push(drive);
		for (const slot of DATA_SLOTS)
			if (
				readdirSync(this.unitDir).includes(`srv-disks-${slot}.mount`) &&
				/^WantedBy=dev-disk-by/m.test(
					readFileSync(join(this.unitDir, `srv-disks-${slot}.mount`), "utf8"),
				)
			)
				await this.wants(slot);
	}

	/** The kernel does not say what its volumes are. */
	noDm = false;

	private rootMount(): string {
		return this.mapper("neo-root")
			? "31 1 254:0 / / rw - ext4 /dev/mapper/neo-root rw"
			: "31 1 259:1 / / rw - ext4 /dev/nvme0n1p1 rw";
	}

	text = (path: string): string | null => {
		const number = /^\/sys\/class\/block\/([^/]+)\/dev$/.exec(path)?.[1];
		if (number !== undefined) {
			const d = this.all().find((x) => x.kname === number);
			return d ? `${d["maj:min"]}\n` : null;
		}
		const dm = /^\/sys\/(?:class|dev)\/block\/([^/]+)\/dm\/(name|uuid)$/.exec(
			path,
		);
		if (dm) {
			const d = this.crypts().find(
				(x) => x.kname === dm[1] || x["maj:min"] === dm[1],
			);
			return d && !this.noDm
				? `${dm[2] === "name" ? d.name : dmUuid(d)}\n`
				: null;
		}
		const below = /^\/sys\/class\/block\/dm-\d+\/slaves\/([^/]+)\/dev$/.exec(
			path,
		)?.[1];
		if (below !== undefined) {
			const d = this.all().find((x) => x.kname === below);
			return d ? `${d["maj:min"]}\n` : null;
		}
		if (path === "/proc/1/mountinfo")
			return this.noTable ? null : `${this.rootMount()}\n${this.slotMounts()}`;
		if (path.endsWith("/diskseq"))
			return this.diskseq === "" ? null : `${this.diskseq}\n`;
		if (path === DRIVES_FIXED.mountinfo) return this.rootMount();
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

export let base = "";
export let root = "";
export let unitDir = "";
let rigs = 0;
beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "neo-datadisks-"));
});
afterEach(() => {
	rmSync(base, { recursive: true, force: true });
});

export const digestOf = (world: World, driveId: string): string => {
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
export function rig(...devices: N[]) {
	return rigAs(UID, ...devices);
}

export function rigAs(rootUid: number, ...devices: N[]) {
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
		dockerStoreAt: async () => {
			const slot = await readDockerStoreSlot(units);
			world.asked?.();
			return slot;
		},
		canPowerOff: async () => world.powerOff,
		sleep: async () => {},
		now: () => 1_800_000_000_000,
	};
	const kit = createDriveKit(deps);
	const { ops, atStart, diskAt } = createDataDiskOpsModule(deps, kit);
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
	return { world, call, drive, attach, kit, atStart, diskAt, units };
}

export const refused = async (
	p: Promise<unknown>,
	code: string,
	text?: RegExp,
) => {
	const error = await p.then(
		() => null,
		(e: unknown) => e,
	);
	expect(error, "an error").toBeInstanceOf(NeoError);
	expect((error as NeoError).code).toBe(code);
	if (text) expect((error as NeoError).message).toMatch(text);
};
