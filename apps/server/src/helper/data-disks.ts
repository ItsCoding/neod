import { randomUUID } from "node:crypto";
import { lstat, readdir, readlink } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	DATA_DISKS_ROOT,
	DATA_FOLDER_THERE,
	DATA_SLOTS,
	type DataDiskFits,
	type DataDiskFolderArgs,
	DataDiskFs,
	DataDiskId,
	DataDiskPeekResult,
	type DataDiskSlotStatus,
	DataFsUuid,
	DataSlot,
	type Drive,
	dataDiskOpenUnit,
	dataDiskUnit,
	driveLayoutDigest,
	NeoError,
} from "@neo/shared";
import { z } from "zod";
import { lookupUser } from "../backups/neo-self/system.js";
import { parseMountinfo } from "../mountinfo.js";
import { checkFiles, ext4Superblock } from "./data-disk-check.js";
import {
	createDataDiskUnitStore,
	type DataUnit,
	DROP_IN_TEXT,
	dropInName,
	parseDataUnit,
	renderDataUnit,
	renderOpenUnit,
	shownId,
	volumeDropInName,
	volumeDropInText,
} from "./data-disk-units.js";
import { createVolumes, type OpenVolume } from "./data-disk-volume.js";
import {
	type DiskChildRefusal,
	type DiskChildRequest,
	mountStateAt,
} from "./disk-child.js";
import { DISK_KEY_HANDOFF } from "./disk-key-child.js";
import type { StoreDisk } from "./docker-store.js";
import { readDockerStoreSlot } from "./docker-store-units.js";
import {
	copyKey,
	createDriveKit,
	type DriveKit,
	readerSandbox,
	slotKey,
} from "./drive-kit.js";
import {
	DRIVE_MKFS,
	DRIVES_FIXED,
	type DrivesDeps,
	defaultDrivesDeps,
} from "./drives.js";
import { refuseWhileHostBusy } from "./host-settings.js";
import { FIXED, type RunChild, runChild } from "./limits.js";
import type { Handlers, OpContext, OpsModule } from "./ops.js";
import type { UnitStore } from "./units.js";

/**
 * The root operations of data disks: `datadisk.peek`, `erase`, `attach`, `unlock`, `start`, `stop`, `eject`, `detach`,
 * `restore`, `folder`, `header` and `status`. They follow drive-ops.ts: shapes only come in; the drive is read again as root, found by its id and
 * pinned by its layout digest, probed with `blkid`, judged by `eligibility`; programs have fixed paths and run in transient
 * units. Two things are added:
 *
 *  - Nothing in this process reads or writes inside a disk. `disk-child.ts` does, in a unit whose only writable path is that
 *    disk (or, to look at a disk before the owner decides, in a unit with a mount namespace of its own and a read only mount).
 *  - The installer makes the eight mount folders once, immutable, so nothing is written to the system disk in the place of a
 *    disk that is missing. Nothing here changes them: a folder that is missing or not protected is refused.
 *  - On a system with an encrypted root a disk that is erased is encrypted too (data-disk-volume.ts). Its partition then shows
 *    the id of the volume; the file system, and its id, are only there while the volume is open.
 *
 * None of these is in `AGENT_HELPER_OPS`: a second box has no data disks.
 */

export const DATA_DISK_BINS = {
	systemdRun: FIXED.systemdRun,
	blkid: "/usr/sbin/blkid",
	test: "/usr/bin/test",
	od: "/usr/bin/od",
	wipefs: "/usr/sbin/wipefs",
	sfdisk: "/usr/sbin/sfdisk",
	udevadm: "/usr/bin/udevadm",
	blockdev: "/usr/sbin/blockdev",
	tee: "/usr/bin/tee",
	umount: "/usr/bin/umount",
	mkfs: DRIVE_MKFS.ext4,
	lsattr: "/usr/bin/lsattr",
	dumpe2fs: "/usr/sbin/dumpe2fs",
	e2fsck: "/usr/sbin/e2fsck",
	xfsRepair: "/usr/sbin/xfs_repair",
	cryptsetup: "/usr/sbin/cryptsetup",
	node: process.execPath,
	flock: "/usr/bin/flock",
} as const;

/** What the child may do, per action: the capabilities it keeps and the devices it may open. */
function childSandbox(request: DiskChildRequest): string[] {
	const closed = (caps: string, ...devices: string[]) => [
		`CapabilityBoundingSet=${caps}`,
		"DevicePolicy=closed",
		...devices.map((d) => `DeviceAllow=${d}`),
	];
	switch (request.action) {
		// It mounts through a read only loop device.
		case "peek":
			return closed(
				"CAP_SYS_ADMIN CAP_DAC_READ_SEARCH",
				`${request.device} r`,
				"/dev/loop-control rw",
				"block-loop rw",
			).concat(
				// `block-loop` adds no rule while the loop driver is not loaded, as after a fresh start of the host.
				"Wants=modprobe@loop.service",
				"After=modprobe@loop.service",
			);
		case "replay":
			return closed("CAP_SYS_ADMIN", `${request.device} rw`);
		case "prepare":
		case "folder":
			return closed("CAP_CHOWN CAP_FOWNER CAP_DAC_OVERRIDE CAP_FSETID");
		case "status":
			return closed("CAP_DAC_READ_SEARCH");
	}
}

/** The compiled child next to this file. */
const CHILD_SCRIPT = fileURLToPath(
	new URL(
		`./disk-child${extname(fileURLToPath(import.meta.url))}`,
		import.meta.url,
	),
);

const STACKS_GROUP = "neo-stacks";
const NEO_USER = "neo";
/** What `blkid` calls an encrypted volume. */
const LUKS = "crypto_LUKS";
const GPT_LINUX = "0FC63DAF-8483-4772-8E79-3D69D8477DE4";
const MINUTE = 60_000;
/** The host's mount table and root, as the helper reaches them from its sandbox. */
const HOST_MOUNTS = "/proc/1/mountinfo";
const HOST_ROOT = "/proc/1/root";

/**
 * What lies on top at a slot: nothing; the disk its unit names, alone or over something else; a disk the host no longer has;
 * or anything else, which is also what counts when it cannot be told.
 */
type SlotTop = "none" | "ours" | "ours-over" | "gone" | "other";

export interface DataDiskDeps {
	/** The reading of the host; its `run` is not used. */
	drives: DrivesDeps;
	/** Starts systemd-run. */
	run: RunChild;
	bins: typeof DATA_DISK_BINS;
	units: UnitStore;
	/** `/srv/disks`; tests use a temporary folder. */
	root: string;
	/** The uid that owns what neod makes (0). */
	rootUid: number;
	lstat: (path: string) => Promise<{
		isDirectory(): boolean;
		uid: number;
	}>;
	readdir: (path: string) => Promise<string[]>;
	readlink: (path: string) => Promise<string>;
	/** Refuses while an update, a package run or a restore runs on the host. */
	hostBusy: () => Promise<void>;
	/** The place whose disk has Docker's store: it is not taken out of use. */
	dockerStoreAt: () => Promise<DataSlot | null>;
	canPowerOff: (kname: string) => Promise<boolean>;
	sleep: (ms: number) => Promise<void>;
	now: () => number;
}

export const defaultDataDiskDeps = (): DataDiskDeps => ({
	drives: defaultDrivesDeps(),
	run: runChild,
	bins: DATA_DISK_BINS,
	units: createDataDiskUnitStore({ dir: "/etc/systemd/system" }),
	root: DATA_DISKS_ROOT,
	rootUid: 0,
	lstat: (p) => lstat(p),
	readdir: (p) => readdir(p),
	readlink: (p) => readlink(p),
	hostBusy: () => refuseWhileHostBusy(runChild),
	dockerStoreAt: () => readDockerStoreSlot("/etc/systemd/system"),
	canPowerOff: async (kname) => {
		try {
			await lstat(`/sys/block/${kname}/device/delete`);
			return true;
		} catch {
			return false;
		}
	},
	sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
	now: Date.now,
});

// ---- what the child answers -----------------------------------------------------------------------------------------------

const Refusal = z.strictObject({
	ok: z.literal(false),
	refusal: z.enum([
		"not-mounted",
		"neod-taken",
		"marker-foreign",
		"marker-link",
		"link",
		"there",
	]),
});
const Done = z.union([z.strictObject({ ok: z.literal(true) }), Refusal]);
const Look = z.strictObject({
	ok: z.literal(true),
	entries: z.array(z.string()).max(20),
	more: z.number().int().nonnegative(),
	empty: z.boolean(),
	marker: z
		.strictObject({ diskId: DataDiskId, slot: DataSlot, fsUuid: DataFsUuid })
		.nullable(),
	neodTaken: z.boolean(),
	neod: DataDiskPeekResult.shape.neod,
	totalBytes: z.number().nonnegative(),
	freeBytes: z.number().nonnegative(),
});
type Look = z.infer<typeof Look>;
const SlotLooks = z.strictObject({
	ok: z.literal(true),
	slots: z.array(
		z.strictObject({
			slot: DataSlot,
			mounted: z.boolean(),
			stale: z.boolean(),
			readOnly: z.boolean(),
			markerDiskId: DataDiskId.nullable(),
			markerUnread: z.literal(true).optional(),
			markerFor: z
				.strictObject({ slot: DataSlot, fsUuid: DataFsUuid })
				.nullable(),
			totalBytes: z.number().nonnegative().nullable(),
			freeBytes: z.number().nonnegative().nullable(),
		}),
	),
});

/**
 * After a mount that did not work. It is not called damage, and nothing is said of the disk being as before: the mount that
 * finishes what was left open writes, and may have written a part.
 */
const NOT_MOUNTED =
	"neod could not check this disk. neod did not delete any of its files.";
const NOT_MOUNTED_HERE =
	"The disk did not mount, although it is there. It may have errors.";
/** A failure of neod's own says nothing about the files, so these offer no erase. */
const UNCHECKED = "neod could not check this disk. Nothing was changed.";
const UNCHECKED_FINISHED =
	"neod could not check this disk. Only what was left open on it has been finished.";
const ERRORS =
	"The file system has errors. neod does not repair disks: check it on the server, or copy your files off it and erase it.";
const NEOD_TAKEN =
	"A folder or file named neod is already on this disk. Rename it on the disk first.";
const REFUSALS: Record<DiskChildRefusal, string> = {
	"not-mounted": "The disk did not mount",
	"neod-taken": NEOD_TAKEN,
	"marker-foreign":
		"This disk was a data disk of another neod. Look at it again.",
	"marker-link":
		"There is something on the disk where neod puts its marker. Rename .neod-disk on the disk first.",
	link: "Something else is where neod keeps that folder on the disk. Rename it there first.",
	there: DATA_FOLDER_THERE,
};
const NO_FOLDER =
	"The folder for this disk is missing or not protected. Run the neod installer again. If it stays, the system disk cannot protect it and neod cannot use data disks on this server.";
const NO_FLAGS =
	"The system disk cannot protect the folder for a data disk, so neod does not use data disks on this server.";
const NO_KEY =
	"This disk is encrypted and this system has no key for it. On the server, run: sudo neo disks use-again";
const NOT_OURS =
	"There is no data disk of neod in that partition. Nothing was changed on it.";
const ANOTHER_THERE =
	"neod remembers another disk at this place. Choose another place, or connect that disk there.";
const ELSEWHERE =
	"neod remembers this disk at another place (sudo neo disks list). Use that place.";
const NOT_OPENED =
	"neod could not open this encrypted disk. Nothing was changed on it.";
const STILL_TAKEN =
	"The disk could not be added, and neod could not take it out again: its place is still taken. Remove it from that place, or it mounts at the next start.";
const BUSY_DISK =
	"Something is still using this disk. Close it there and try again.";
const DOCKER_THERE =
	"Docker's images are on this disk. Move them to another disk first, or use the system disk again.";
const TAKEN = "That place is taken by another data disk";
const ALREADY = "This disk is already a data disk";
const TWINS =
	"Two disks have the same file system id. Is one a copy of the other? Disconnect one.";
const CHANGED = "The disk changed since you looked at it. Look at it again.";

export function createDataDiskOpsModule(
	deps: DataDiskDeps,
	kit: DriveKit = createDriveKit(deps),
): OpsModule & {
	ops: Pick<Handlers, DataDiskOp>;
	atStart: () => Promise<void>;
	/** The disk of a slot when it is what is mounted there. */
	diskAt: (slot: DataSlot) => Promise<StoreDisk | null>;
} {
	const pathOf = (slot: DataSlot): string => join(deps.root, slot);
	const volumes = createVolumes(deps, kit);

	async function program(
		scope: string,
		file: string,
		args: string[],
		over: {
			stdin?: string;
			capture?: boolean;
			timeoutMs?: number;
			kind?: "read" | "write" | "mount";
			maxOutputBytes?: number;
			stderrBytes?: number;
			properties?: string[];
		} = {},
	) {
		return kit.unit(scope, {
			kind: over.kind ?? "write",
			file,
			args,
			stdin: over.stdin,
			capture: over.capture,
			timeoutMs: over.timeoutMs ?? MINUTE,
			maxOutputBytes: over.maxOutputBytes ?? 64 * 1024,
			properties: over.properties,
			stderrBytes: over.stderrBytes,
			label: file.slice(file.lastIndexOf("/") + 1),
		});
	}

	/** Runs the child; null when it could not do its work at all. `writable` is the one folder its unit may write. */
	async function child<T>(
		scope: string,
		request: DiskChildRequest,
		schema: z.ZodType<T>,
		over: { writable?: string; mounts?: boolean; timeoutMs?: number } = {},
	): Promise<T | null> {
		const out = await kit.unit(scope, {
			kind: over.writable ? "write" : "read",
			file: deps.bins.node,
			args: [CHILD_SCRIPT, JSON.stringify(request)],
			capture: true,
			properties: [
				"ProtectSystem=strict",
				...childSandbox(request),
				...(over.writable ? [`ReadWritePaths=${over.writable}`] : []),
				// What it mounts to look at a disk is seen by nobody else and goes with the unit.
				...(over.mounts ? ["PrivateMounts=yes"] : []),
			],
			timeoutMs: over.timeoutMs ?? MINUTE,
			maxOutputBytes: 64 * 1024,
			label: "disk",
		});
		if (out.code !== 0) return null;
		try {
			const parsed = schema.safeParse(JSON.parse(out.stdout));
			return parsed.success ? parsed.data : null;
		} catch {
			return null;
		}
	}

	async function writes(
		scope: string,
		request: DiskChildRequest,
		writable: string,
	): Promise<void> {
		const answer = await child(scope, request, Done, { writable });
		if (answer === null)
			throw new NeoError("UNAVAILABLE", "neod could not write to the disk");
		if (!answer.ok) throw new NeoError("CONFLICT", REFUSALS[answer.refusal]);
	}

	const lookAt = (scope: string, device: string, fsType: DataDiskFs) =>
		child<Look>(scope, { action: "peek", device, fsType }, Look, {
			mounts: true,
		});

	async function requireTool(path: string, what: string): Promise<void> {
		if (!(await deps.drives.exists?.(path)))
			throw new NeoError(
				"UNAVAILABLE",
				`${what} is not on this host. Run the neod installer again.`,
			);
	}

	/** Why an ext4 disk must not be looked into: its superblock records errors, or cannot be read. */
	async function ext4Refusal(
		scope: string,
		device: string,
	): Promise<"errors" | "unchecked" | null> {
		const found = ext4Superblock(await superblock(scope, ["-h", "--", device]));
		return found.unread ? "unchecked" : found.errors ? "errors" : null;
	}

	/** `dumpe2fs`; the device is the last argument. */
	const superblock = (scope: string, args: string[]) =>
		program(scope, deps.bins.dumpe2fs, args, {
			kind: "read",
			capture: true,
			properties: readerSandbox(args.at(-1) ?? ""),
		});

	/**
	 * Refuses when anything sits on the drive (a mapping, an array, a cache), asked of the kernel itself: `/sys/block` lists
	 * every partition it knows, also one the list of drives does not. What cannot be asked counts as taken. `but` is the
	 * volume the operation itself has open there.
	 */
	async function requireNothingOnTop(
		drive: Drive,
		but?: OpenVolume,
	): Promise<void> {
		const kname = drive.path.slice("/dev/".length);
		const base = `${DRIVES_FIXED.sysBlock}/${kname}`;
		const unknown = () =>
			new NeoError("UNAVAILABLE", "neod could not look at that drive");
		const inside = await deps.drives.listDir(base);
		if (inside === null) throw unknown();
		for (const dir of [
			base,
			...inside.filter((n) => n.startsWith(kname)).map((n) => `${base}/${n}`),
		]) {
			const holders = await deps.drives.listDir(`${dir}/holders`);
			if (holders === null) throw unknown();
			if (holders.some((h) => h !== but?.kname))
				throw new NeoError("CONFLICT", "Another device uses this drive");
		}
	}

	/** Every device of the host with that file system id, asked from the devices themselves and not from a cache. */
	async function devicesWith(scope: string, uuid: string): Promise<string[]> {
		const out = await program(
			scope,
			deps.bins.blkid,
			["-c", "/dev/null", "-t", `UUID=${uuid}`, "-o", "device"],
			{ kind: "read", capture: true, properties: readerSandbox("block-*") },
		);
		if (out.code === 2) return [];
		if (out.code !== 0)
			throw new NeoError("UNAVAILABLE", "neod could not read the drives");
		return out.stdout.split("\n").filter((l) => l !== "");
	}

	// ---- the units and folders of the slots ---------------------------------------------------------------------------------

	/** The unit of a slot; null when there is none. A unit that is not neod's is CONFLICT. */
	async function unitAt(slot: DataSlot): Promise<DataUnit | null> {
		const text = await deps.units.readOwnedUnit(dataDiskUnit(slot));
		if (text === null) return null;
		const unit = parseDataUnit(text);
		if (unit === null)
			throw new NeoError(
				"CONFLICT",
				"The unit of this disk was changed by hand",
			);
		return unit;
	}

	async function requireUnit(slot: DataSlot): Promise<DataUnit> {
		const unit = await unitAt(slot);
		if (unit === null)
			throw new NeoError("NOT_FOUND", "There is no data disk there");
		return unit;
	}

	/**
	 * The slot's folder as the installer made it: root's, empty and immutable. Only call after `requireBare`: on a mounted
	 * folder the flag read here would be the disk's.
	 */
	async function requireSlotFolder(slot: DataSlot): Promise<void> {
		const path = pathOf(slot);
		let info: Awaited<ReturnType<DataDiskDeps["lstat"]>>;
		try {
			info = await deps.lstat(path);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			throw new NeoError("UNAVAILABLE", NO_FOLDER);
		}
		if (!info.isDirectory() || info.uid !== deps.rootUid)
			throw new NeoError("CONFLICT", `${path} is not a folder of neod`);
		if ((await deps.readdir(path)).length > 0)
			throw new NeoError(
				"CONFLICT",
				`${path} is not empty. Move what is in it away first.`,
			);
		const out = await program(slot, deps.bins.lsattr, ["-d", "--", path], {
			kind: "read",
			capture: true,
		});
		const flags = out.stdout.split(/\s/)[0] ?? "";
		if (out.code !== 0 || flags === "")
			throw new NeoError("UNAVAILABLE", NO_FLAGS);
		if (!flags.includes("i")) throw new NeoError("UNAVAILABLE", NO_FOLDER);
	}

	/** What is mounted at a slot, asked in the host's own view. */
	async function stateAt(
		slot: DataSlot,
	): Promise<{ mounted: boolean; stale: boolean }> {
		const looks = await child(
			slot,
			{ action: "status", slots: [{ slot, path: pathOf(slot) }] },
			SlotLooks,
		);
		const look = looks?.slots[0];
		if (!look)
			throw new NeoError("UNAVAILABLE", "neod could not look at the disks");
		return { mounted: look.mounted, stale: look.stale };
	}

	/** Refused unless nothing at all is mounted at the slot. */
	async function requireBare(slot: DataSlot): Promise<void> {
		if ((await stateAt(slot)).mounted)
			throw new NeoError(
				"CONFLICT",
				`Something else is mounted at ${pathOf(slot)}. Unmount it first.`,
			);
	}

	/** Whether the slot's own path is a mount point of a drive the host still has, and of which partition. */
	async function mountedFrom(
		scope: string,
		path: string,
	): Promise<{ uuid: string | null; drive: Drive; partition: string } | null> {
		const { list } = await kit.readFresh(scope);
		for (const drive of list.drives)
			for (const part of drive.partitions)
				if (part.mountpoints.includes(path))
					return { uuid: part.uuid, drive, partition: part.path };
		return null;
	}

	/** The device number the kernel gives a partition: what the child must find at the folder before it writes. */
	async function deviceNumberOf(partition: string): Promise<string> {
		const kname = partition.slice("/dev/".length);
		const number = (
			await text(`${DRIVES_FIXED.sysClassBlock}/${kname}/dev`)
		).trim();
		if (!/^\d{1,5}:\d{1,7}$/.test(number))
			throw new NeoError("UNAVAILABLE", "neod could not look at that drive");
		return number;
	}

	/** The same for the file system of a slot, which for an encrypted disk is on the open volume. */
	async function mountedNumber(
		slot: DataSlot,
		unit: DataUnit,
		partition: string,
	): Promise<string> {
		if (unit.volume === null) return deviceNumberOf(partition);
		const open = await volumes.at(slot, unit.volume, partition);
		if (open === null)
			throw new NeoError("UNAVAILABLE", "The disk is not open");
		return open.device;
	}

	/** Refused when a second device carries the file system id: a unit names the id, not the device. */
	async function requireOneDevice(
		scope: string,
		uuid: string,
		partition?: string,
	): Promise<string | null> {
		const found = await devicesWith(scope, uuid);
		if (partition === undefined ? found.length > 1 : found.length !== 1)
			throw new NeoError("CONFLICT", TWINS);
		if (partition !== undefined && found[0] !== partition)
			throw new NeoError("CONFLICT", TWINS);
		return found[0] ?? null;
	}

	/** The device number of the disk a unit mounts; null when the host has no such disk. */
	async function unitDevice(uuid: string): Promise<string | null> {
		try {
			const link = `${HOST_ROOT}/dev/disk/by-uuid/${uuid}`;
			return await deviceNumberOf(
				`/dev/${basename(await deps.readlink(link))}`,
			);
		} catch {
			return null;
		}
	}

	/** Whether the kernel no longer has a block device of that number. A mount without one (major 0) is never "gone". */
	async function deviceGone(device: string): Promise<boolean> {
		if (device.startsWith("0:")) return false;
		try {
			await deps.lstat(`/sys/dev/block/${device}`);
			return false;
		} catch (error) {
			return (error as NodeJS.ErrnoException).code === "ENOENT";
		}
	}

	async function topAt(slot: DataSlot, unit: DataUnit): Promise<SlotTop> {
		// Asked first, so that a stranger under the volume's name is refused before anything is taken off.
		const open =
			unit.volume === null ? null : await volumes.at(slot, unit.volume);
		const table = await deps.drives.readText(HOST_MOUNTS, 4 * 1024 * 1024);
		if (table === null) return "other";
		const path = pathOf(slot);
		const mounts = parseMountinfo(table);
		// Taking the disk off would take along what is mounted inside it.
		if (mounts.some((m) => m.mountPoint.startsWith(`${path}/`))) return "other";
		const stack = mounts.filter((m) => m.mountPoint === path).map((m) => m.dev);
		const top = stack.at(-1);
		if (top === undefined) return "none";
		const ours =
			unit.volume === null
				? await unitDevice(unit.uuid)
				: (open?.device ?? null);
		// The volume of a disk that was pulled out stays open with nothing under it.
		if (top === ours && open?.gone) return "gone";
		if (top === ours)
			return stack.every((d) => d === ours) ? "ours" : "ours-over";
		return (await deviceGone(top)) ? "gone" : "other";
	}

	/**
	 * The one rule for taking something off a slot: the disk of its unit, and a mount of a disk the host no longer has, which
	 * holds nothing to lose. Anything else is left and refused. Mounts lie on each other: looked at again after each.
	 * `keep`: the disk of the unit may stay, for a start.
	 */
	async function freeSlot(
		slot: DataSlot,
		unit: DataUnit,
		keep = false,
	): Promise<void> {
		const path = pathOf(slot);
		let stopped = false;
		for (let tries = 0; tries < 8; tries += 1) {
			const top = await topAt(slot, unit);
			if (top === "other")
				throw new NeoError(
					"CONFLICT",
					`Something else is mounted at ${path}. Unmount it first.`,
				);
			if (top === "none") {
				if (!stopped && !keep) await stopUnit(slot);
				return;
			}
			if (keep && top !== "gone") return;
			if (top === "ours") {
				await stopUnit(slot);
				stopped = true;
				continue;
			}
			// Not a stop of the unit: that goes on to what lies under the top.
			const args = top === "gone" ? ["-l", "--", path] : ["--", path];
			const out = await program(slot, deps.bins.umount, args, {
				kind: "mount",
			});
			if (out.code !== 0) throw new NeoError("CONFLICT", BUSY_DISK);
		}
		throw new NeoError("CONFLICT", BUSY_DISK);
	}

	async function stopUnit(slot: DataSlot): Promise<void> {
		try {
			await deps.units.stop([dataDiskUnit(slot)]);
		} catch {
			throw new NeoError("CONFLICT", BUSY_DISK);
		}
	}

	/** Takes the disk off its slot, and closes it when it is encrypted. */
	async function letGo(slot: DataSlot, unit: DataUnit): Promise<void> {
		await freeSlot(slot, unit);
		if (unit.volume !== null) await volumes.close(slot, unit.volume);
	}

	/**
	 * Takes a slot away: its units stopped and removed. Neither the disk nor the slot folder is touched, and the keys of an
	 * encrypted disk stay: without them only its recovery key opens it.
	 */
	async function release(slot: DataSlot, unit: DataUnit): Promise<void> {
		await letGo(slot, unit);
		await deps.units.disableNow(dataDiskUnit(slot));
		if ((await stateAt(slot)).mounted)
			throw new NeoError("CONFLICT", BUSY_DISK);
		await deps.units.removeOwnedUnit(dropInName(shownId(unit)));
		await deps.units.removeOwnedUnit(volumeDropInName(slot));
		await deps.units.removeOwnedUnit(dataDiskOpenUnit(slot));
		await deps.units.removeOwnedUnit(dataDiskUnit(slot));
	}

	async function writeUnits(slot: DataSlot, unit: DataUnit): Promise<void> {
		// The unit first: one that is left alone by a stop in between is seen and can be taken away, a lone drop-in is not.
		await deps.units.writeOwnedUnit(
			dataDiskUnit(slot),
			renderDataUnit(slot, unit, deps.root),
		);
		if (unit.volume !== null) {
			await deps.units.writeOwnedUnit(
				dataDiskOpenUnit(slot),
				renderOpenUnit(slot, unit.volume),
			);
			await deps.units.writeOwnedUnit(
				volumeDropInName(slot),
				volumeDropInText(slot),
			);
		}
		await deps.units.writeOwnedUnit(dropInName(shownId(unit)), DROP_IN_TEXT);
	}

	async function uuidTakenElsewhere(slot: DataSlot, uuid: string) {
		for (const other of DATA_SLOTS) {
			if (other === slot) continue;
			const unit = await unitAt(other).catch(() => null);
			if (unit?.uuid === uuid) return true;
		}
		return false;
	}

	/**
	 * The drive of a disk a unit is written for without the owner looking: judged by the rule of every other operation, where
	 * only its being a data disk, its own open volume and its mount at that slot do not count.
	 */
	async function requireDataPlace(
		driveId: string,
		device: string,
		unit: DataUnit,
		slot: DataSlot,
	): Promise<void> {
		const { drive, facts } = await kit.find(driveId);
		const sigs = await kit.signatures(driveId, drive);
		if (sigs.get(device)?.type !== (unit.volume ? LUKS : unit.fsType))
			throw new NeoError("CONFLICT", CHANGED);
		kit.requireChangeable(
			besideItsMount(
				besideItsVolume(drive, await openPartition(slot, unit)),
				pathOf(slot),
			),
			facts,
			sigs,
		);
	}

	/** The partition the open volume of a unit lies on; null when it is closed or not encrypted. */
	async function openPartition(
		slot: DataSlot,
		unit: DataUnit,
	): Promise<string | null> {
		if (unit.volume === null) return null;
		const open = await volumes.at(slot, unit.volume);
		return open?.on.length === 1 ? `/dev/${open.on[0]}` : null;
	}

	/** The drive without the open volume on that partition. One on another partition still counts, and what is on top of it. */
	function besideItsVolume(drive: Drive, partition: string | null): Drive {
		if (partition === null) return drive;
		const partitions = drive.partitions.map((p) =>
			p.path === partition
				? { ...p, use: p.use.filter((u) => u !== "luks") }
				: p,
		);
		return {
			...drive,
			partitions,
			use: drive.use.filter(
				(u) => u !== "luks" || partitions.some((p) => p.use.includes("luks")),
			),
		};
	}

	/** Whether there is a unit at a slot; one that cannot be read counts. */
	const hasUnit = (slot: DataSlot): Promise<boolean> =>
		unitAt(slot).then(
			(unit) => unit !== null,
			() => true,
		);

	/** The pinned drive, after what a cut off set up left open on it was closed. */
	async function findCleared(driveId: string, expect: string) {
		const found = await kit.findPinned(driveId, expect);
		return (await volumes.closeLeft(found.drive, hasUnit))
			? kit.findPinned(driveId, expect)
			: found;
	}

	/**
	 * Works with the open volume of a partition and closes it again, also when that fails. The first error is the one told.
	 */
	async function withVolume<T>(
		scope: string,
		slot: DataSlot,
		volume: string,
		partition: string,
		work: (open: OpenVolume) => Promise<T>,
	): Promise<T> {
		let result: T;
		try {
			const open = await volumes.open(scope, slot, volume, partition);
			if (open === null) throw new NeoError("UNAVAILABLE", NOT_OPENED);
			result = await work(open);
		} catch (error) {
			await volumes.close(slot, volume).catch(() => {});
			throw error;
		}
		await volumes.close(slot, volume);
		return result;
	}

	/**
	 * Goes on with an encrypted disk whose keys may have been moved to the slot for it. When that is refused or fails, the keys
	 * that were there come back, unless a unit was left that needs these.
	 */
	async function withKeys<T>(
		scope: string,
		slot: DataSlot,
		keys: { volume: string | null; moved: boolean },
		work: () => Promise<T>,
	): Promise<T> {
		try {
			return await work();
		} catch (error) {
			const { volume, moved } = keys;
			if (moved && volume !== null && !(await hasUnit(slot)))
				await volumes
					.keys(scope, { action: "drop", slot, volume })
					.catch(() => {});
			throw error;
		}
	}

	/** The drive without its being a data disk and without its mount at that slot; everything else still counts. */
	function besideItsMount(drive: Drive, path: string): Drive {
		const elsewhere = drive.partitions.some((p) =>
			p.mountpoints.some((m) => m !== path),
		);
		const counts = (use: Drive["use"]): Drive["use"] =>
			use.filter((u) => u !== "data-disk" && (u !== "mounted" || elsewhere));
		return {
			...drive,
			use: counts(drive.use),
			partitions: drive.partitions.map((p) => ({
				...p,
				use: counts(p.use),
				mountpoints: p.mountpoints.filter((m) => m !== path),
			})),
		};
	}

	// ---- the operations -----------------------------------------------------------------------------------------------------

	/** A drive with nothing on it: no partition table, no partition, no signature. */
	const isBlank = (
		drive: Drive,
		sigs: Awaited<ReturnType<DriveKit["signatures"]>>,
	): boolean =>
		drive.partitions.length === 0 &&
		drive.table === null &&
		[...sigs.values()].every(
			(s) => s.type === null && (s.pttype ?? null) === null,
		);

	/** One operation at a time on a slot and on a drive, always taken in that order. */
	const exclusiveFor = <T>(
		slot: DataSlot,
		driveId: string,
		fn: () => Promise<T>,
	): Promise<T> =>
		kit.exclusive(slotKey(slot), () => kit.exclusive(driveId, fn));

	async function peek(args: {
		driveId: string;
		expect: string;
		partition: string | null;
	}): Promise<DataDiskPeekResult> {
		return kit.exclusive(args.driveId, async () => {
			const { drive, facts } = await findCleared(args.driveId, args.expect);
			const sigs = await kit.signatures(args.driveId, drive);
			kit.requireChangeable(drive, facts, sigs);
			if (args.partition !== null) kit.partitionOf(drive, args.partition);
			const paths =
				drive.partitions.length > 0
					? drive.partitions.map((p) => p.path)
					: [drive.path];
			const withFs = paths.filter((p) => (sigs.get(p)?.type ?? null) !== null);
			const blank = isBlank(drive, sigs);
			const partition =
				args.partition ?? (withFs.length === 1 ? (withFs[0] ?? null) : null);
			const nothingRead: DataDiskPeekResult = {
				blank,
				partitions: withFs,
				partition,
				fsType: null,
				label: null,
				uuid: null,
				sizeBytes: null,
				usedBytes: null,
				entries: [],
				more: 0,
				empty: false,
				marker: null,
				neod: null,
				// A table with no file system neod knows is nothing it can keep.
				cannotKeep: !blank && withFs.length === 0 ? "type" : null,
				encrypts: await volumes.rootEncrypted().catch(() => null),
			};
			if (partition === null) return nothingRead;
			const sig = sigs.get(partition);
			const found: DataDiskPeekResult = {
				...nothingRead,
				fsType: sig?.type ?? null,
				label: sig?.label ?? null,
				uuid: sig?.uuid ?? null,
				sizeBytes:
					drive.partitions.find((p) => p.path === partition)?.sizeBytes ??
					drive.sizeBytes,
			};
			const id = DataFsUuid.safeParse(sig?.uuid);
			if (sig?.type === LUKS && id.success) {
				const known = await volumes.keys(args.driveId, {
					action: "known",
					volume: id.data,
				});
				return {
					...found,
					cannotKeep: known.volume === null ? "type" : "key-here",
				};
			}
			const fsType = DataDiskFs.safeParse(sig?.type);
			if (!fsType.success) return { ...found, cannotKeep: "type" };
			if (!id.success) return { ...found, cannotKeep: "no-id" };
			if (fsType.data === "ext4") {
				const refusal = await ext4Refusal(args.driveId, partition);
				if (refusal !== null) return { ...found, cannotKeep: refusal };
			}
			const look = await lookAt(args.driveId, partition, fsType.data);
			if (look === null) return { ...found, cannotKeep: "unchecked" };
			return {
				...found,
				usedBytes: Math.max(0, look.totalBytes - look.freeBytes),
				entries: look.entries,
				more: look.more,
				empty: look.empty,
				marker: look.marker,
				neod: look.neod,
				cannotKeep: look.neodTaken ? "folder" : null,
			};
		});
	}

	async function erase(
		args: {
			driveId: string;
			expect: string;
			slot: DataSlot;
			holdsFiles: boolean;
			label: string;
		},
		ctx?: OpContext,
	) {
		await deps.hostBusy();
		const { slot } = args;
		return exclusiveFor(slot, args.driveId, async () => {
			if ((await unitAt(slot)) !== null) throw new NeoError("CONFLICT", TAKEN);
			await requireBare(slot);
			await requireSlotFolder(slot);
			const encrypted = await volumes.rootEncrypted();
			const { drive, facts } = await findCleared(args.driveId, args.expect);
			await volumes.requireNameFree(slot);
			const sameMedium = await kit.sameMedium(drive);
			const sigs = await kit.signatures(args.driveId, drive);
			kit.requireChangeable(drive, facts, sigs);
			if (encrypted) await requireTool(deps.bins.cryptsetup, "cryptsetup");
			await requireTool(deps.bins.mkfs, "mkfs.ext4");
			await requireTool(deps.bins.sfdisk, "sfdisk");
			const ownerGid = await loginGid();
			if (!args.holdsFiles && !isBlank(drive, sigs))
				throw new NeoError(
					"CONFLICT",
					"This drive is not empty. Look at it again.",
				);
			// Both keys are written before anything on the drive changes, so that no disk is ever locked with a key that is
			// nowhere. They go again when the disk was not made ready: then there is nothing they open.
			const volume = encrypted ? randomUUID() : null;
			if (volume !== null)
				await volumes.keys(args.driveId, { action: "make", slot, volume });
			try {
				return await overwrite({
					args,
					drive,
					sigs,
					sameMedium,
					ownerGid,
					volume,
					ctx,
				});
			} catch (error) {
				if (volume !== null) {
					await volumes.close(slot, volume).catch(() => {});
					await volumes
						.keys(args.driveId, { action: "drop", slot, volume })
						.catch(() => {});
				}
				throw error;
			}
		});
	}

	/** Puts one partition on a drive that was looked at, and a file system in it: in an encrypted volume when it has an id. */
	async function overwrite({
		args,
		drive,
		sigs,
		sameMedium,
		ownerGid,
		volume,
		ctx,
	}: {
		args: { driveId: string; slot: DataSlot; label: string };
		drive: Drive;
		sigs: Awaited<ReturnType<DriveKit["signatures"]>>;
		sameMedium: () => Promise<void>;
		ownerGid: number | null;
		/** The id the encrypted volume gets; null for a plain disk. */
		volume: string | null;
		ctx: OpContext | undefined;
	}) {
		await kit.recheck(args.driveId, drive, sigs);
		await requireNothingOnTop(drive);
		await kit.requireUnheld(args.driveId, drive);

		ctx?.progress?.({ step: "erase" });
		const old = drive.partitions
			.map((p) => p.path)
			.filter((p) => p !== drive.path);
		for (const [i, path] of [...old, drive.path].entries()) {
			await sameMedium();
			const wiped = await program(args.driveId, deps.bins.wipefs, [
				"--all",
				"--",
				path,
			]);
			if (wiped.code !== 0)
				throw new NeoError(
					"UNAVAILABLE",
					i === 0
						? "The old contents could not be cleared"
						: "The old contents could only be cleared in part. What was cleared is gone.",
				);
		}
		// The new table's id.
		const tableId = randomUUID();
		await sameMedium();
		const written = await program(
			args.driveId,
			deps.bins.sfdisk,
			["--wipe", "always", "--wipe-partitions", "always", "--", drive.path],
			{
				stdin: `label: gpt\nlabel-id: ${tableId}\ntype=${GPT_LINUX}, name=neod-data\n`,
				timeoutMs: 2 * MINUTE,
			},
		);
		const failed = "The drive could not be erased. It may be empty now.";
		if (written.code !== 0) throw new NeoError("UNAVAILABLE", failed);
		const settle = () =>
			program(args.driveId, deps.bins.udevadm, ["settle", "--timeout=15"]);
		await settle();
		const isNew = async ({ drive: d }: { drive: Drive }) =>
			d.partitions.length === 1 &&
			(await kit.tableIdOf(args.driveId, d.path)) === tableId;
		let after = await kit.find(args.driveId);
		let ready = await isNew(after);
		for (let tries = 0; tries < 10 && !ready; tries += 1) {
			await deps.sleep(1000);
			after = await kit.find(args.driveId);
			ready = await isNew(after);
		}
		const made = after.drive.partitions[0];
		if (!ready || made?.number !== 1) throw new NeoError("UNAVAILABLE", failed);
		let there = false;
		for (let tries = 0; tries < 10 && !there; tries += 1) {
			there =
				(
					await program(args.driveId, deps.bins.test, ["-e", made.path], {
						kind: "read",
						capture: true,
					})
				).code === 0;
			if (!there) await deps.sleep(1000);
		}
		if (!there) throw new NeoError("UNAVAILABLE", failed);

		ctx?.progress?.({ step: "format" });
		// Once more right before each write: the same drive with the table just written, and still free.
		const still = async (expected: Drive, open?: OpenVolume) => {
			const now = await kit.find(args.driveId);
			if (driveLayoutDigest(now.drive) !== driveLayoutDigest(expected))
				throw new NeoError("CONFLICT", CHANGED);
			kit.requireChangeable(
				besideItsVolume(now.drive, open ? made.path : null),
				now.facts,
				new Map(),
			);
			await requireNothingOnTop(now.drive, open);
			await sameMedium();
		};
		await still(after.drive);
		let target = made.path;
		let headerMissed = false;
		if (volume !== null) {
			const locks = await volumes.format(
				args.driveId,
				args.slot,
				volume,
				made.path,
			);
			if (locks === null) throw new NeoError("UNAVAILABLE", failed);
			headerMissed = !locks.header;
			await settle();
			let locked = await kit.find(args.driveId);
			const isLocked = async () =>
				(await isNew(locked)) && locked.drive.partitions[0]?.uuid === volume;
			for (let tries = 0; tries < 10 && !(await isLocked()); tries += 1) {
				await deps.sleep(1000);
				locked = await kit.find(args.driveId);
			}
			if (!(await isLocked())) throw new NeoError("UNAVAILABLE", failed);
			const open = await volumes.open(
				args.driveId,
				args.slot,
				volume,
				made.path,
			);
			if (open === null) throw new NeoError("UNAVAILABLE", failed);
			await settle();
			await still(locked.drive, open);
			target = open.path;
		}
		const formatted = await program(
			args.driveId,
			deps.bins.mkfs,
			[
				"-F",
				"-q",
				// 1 % kept for root instead of 5: on a large data disk the rest is a lot of room.
				"-m",
				"1",
				"-L",
				args.label === "" ? "neod-data" : args.label,
				"-E",
				[
					"lazy_itable_init=1,lazy_journal_init=1",
					// The owner's group may put things on the disk; the sticky bit keeps what is root's from being removed.
					...(ownerGid === null
						? []
						: [`root_owner=0:${ownerGid}`, "root_perms=01775"]),
				].join(","),
				"--",
				target,
			],
			{ timeoutMs: 10 * MINUTE },
		);
		if (formatted.code !== 0) throw new NeoError("UNAVAILABLE", failed);
		await settle();
		const uuid = DataFsUuid.safeParse(
			(await kit.probe(args.driveId, target)).uuid,
		);
		if (!uuid.success) throw new NeoError("UNAVAILABLE", failed);
		if (volume !== null) await volumes.close(args.slot, volume);
		const done = await kit.find(args.driveId);
		return {
			partition: made.path,
			uuid: uuid.data,
			driveId: args.driveId,
			expect: driveLayoutDigest(done.drive),
			encrypted: volume !== null,
			headerMissed,
		};
	}

	/** `checkFiles` with its programs in units; refused when the disk must not be mounted with what is on it. */
	async function check(
		scope: string,
		device: string,
		fsType: DataDiskFs,
	): Promise<void> {
		const bin = fsType === "ext4" ? deps.bins.e2fsck : deps.bins.xfsRepair;
		await requireTool(bin, fsType === "ext4" ? "e2fsck" : "xfs_repair");
		const long = { timeoutMs: 30 * MINUTE };
		const verdict = await checkFiles(fsType, device, {
			dumpe2fs: (args) => superblock(scope, args),
			// What it prints names files of the disk: it goes nowhere, not to the journal either.
			e2fsck: (args) =>
				program(scope, deps.bins.e2fsck, args, {
					...long,
					properties: [
						...readerSandbox(device),
						"StandardOutput=null",
						"StandardError=null",
					],
				}),
			// Its warnings go to stderr, and one of them says that there is a log to replay.
			xfsRepair: async (args) => {
				try {
					const out = await program(scope, deps.bins.xfsRepair, args, {
						...long,
						capture: true,
						maxOutputBytes: 4 * 1024 * 1024,
						// That warning comes early: what is cut off behind this is not needed.
						stderrBytes: 1024 * 1024,
						properties: readerSandbox(device),
					});
					// What it prints names files of the disk: it is searched and goes nowhere.
					return {
						code: out.code,
						warnings: `${out.stdout}${out.stderr ?? ""}`,
					};
				} catch (error) {
					// more than neod reads, so it was stopped: no answer about the files
					if (
						!(error instanceof NeoError) ||
						!error.message.endsWith("printed too much")
					)
						throw error;
					return { code: null, warnings: "" };
				}
			},
			replay: async () =>
				(
					await child(scope, { action: "replay", device, fsType }, Done, {
						mounts: true,
						timeoutMs: 10 * MINUTE,
					})
				)?.ok === true,
		});
		if (verdict === "sound") return;
		if (verdict === "errors") throw new NeoError("CONFLICT", ERRORS);
		const sentences = {
			unfinished: NOT_MOUNTED,
			unchecked: UNCHECKED,
			"unchecked-finished": UNCHECKED_FINISHED,
		};
		throw new NeoError("UNAVAILABLE", sentences[verdict]);
	}

	async function attach(
		args: {
			driveId: string;
			expect: string;
			partition: string;
			uuid: string;
			slot: DataSlot;
			diskId: string;
			takeOver: boolean;
		},
		ctx?: OpContext,
	) {
		await deps.hostBusy();
		const { slot, uuid, partition } = args;
		return kit.exclusive(slotKey(slot), () =>
			kit.exclusive(args.driveId, async () => {
				if ((await unitAt(slot)) !== null)
					throw new NeoError("CONFLICT", TAKEN);
				const { drive, facts } = await findCleared(args.driveId, args.expect);
				const sigs = await kit.signatures(args.driveId, drive);
				kit.requireChangeable(drive, facts, sigs);
				kit.partitionOf(drive, partition);
				const sig = sigs.get(partition);
				const notOurs = new NeoError(
					"INVALID",
					"neod can keep disks that were made for Linux",
				);
				const volume =
					sig?.type === LUKS ? DataFsUuid.safeParse(sig.uuid).data : null;
				if (volume === undefined) throw notOurs;
				if (volume === null) {
					if (!DataDiskFs.safeParse(sig?.type).success) throw notOurs;
					if (sig?.uuid !== uuid) throw new NeoError("CONFLICT", CHANGED);
				}
				const shown = volume ?? uuid;
				await requireOneDevice(args.driveId, shown, partition);
				/** Right before a write: the same drive, still free, and nothing on top of it. */
				const stillFree = async (open?: OpenVolume) => {
					await kit.recheck(args.driveId, drive, sigs, (d) =>
						besideItsVolume(d, open ? partition : null),
					);
					await requireNothingOnTop(drive, open);
				};
				// Everything attach can refuse the slot for is asked before the disk is written to, and again later.
				await requireBare(slot);
				await requireSlotFolder(slot);
				let keys = { volume, moved: false };
				if (volume !== null) {
					await volumes.requireNameFree(slot);
					await stillFree();
					// An encrypted disk is taken only when this system has its key, at this place or at another.
					const on = { slot, volume, device: partition };
					const found = await volumes.keys(args.driveId, {
						action: "fetch",
						...on,
					});
					if (found.volume === null) throw new NeoError("CONFLICT", NO_KEY);
					keys = { volume, moved: found.moved };
				}
				return withKeys(args.driveId, slot, keys, async () => {
					ctx?.progress?.({ step: "check-files" });
					/** Looks at the file system on `device`, which is the partition or the volume that is open on it. */
					const judge = async (
						device: string,
						found: { type: string | null; uuid: string | null } | undefined,
						open?: OpenVolume,
					): Promise<DataDiskFs> => {
						const fsType = DataDiskFs.safeParse(found?.type);
						if (!fsType.success) throw notOurs;
						if (found?.uuid !== uuid) throw new NeoError("CONFLICT", CHANGED);
						const refusal =
							fsType.data === "ext4"
								? await ext4Refusal(args.driveId, device)
								: null;
						if (refusal === "errors") throw new NeoError("CONFLICT", ERRORS);
						if (refusal !== null) throw new NeoError("UNAVAILABLE", UNCHECKED);
						// Everything a disk can be refused for is looked at before anything is written to it.
						const look = await lookAt(args.driveId, device, fsType.data);
						if (look === null) throw new NeoError("UNAVAILABLE", NOT_MOUNTED);
						if (look.neodTaken) throw new NeoError("CONFLICT", NEOD_TAKEN);
						if (
							look.marker !== null &&
							look.marker.diskId !== args.diskId &&
							!args.takeOver
						)
							throw new NeoError("CONFLICT", REFUSALS["marker-foreign"]);
						await stillFree(open);
						await check(args.driveId, device, fsType.data);
						return fsType.data;
					};
					// Closed again after the look: the unit written below is what opens it from then on.
					const fsType =
						volume === null
							? await judge(partition, sig)
							: await withVolume(
									args.driveId,
									slot,
									volume,
									partition,
									async (open) =>
										judge(
											open.path,
											await kit.probe(args.driveId, open.path),
											open,
										),
								);

					// The checks can take long on a large disk: the drive once more.
					await stillFree();
					// A copy of the disk may have been plugged in meanwhile.
					await requireOneDevice(args.driveId, shown, partition);
					ctx?.progress?.({ step: "protect" });
					await requireBare(slot);
					await requireSlotFolder(slot);
					const path = pathOf(slot);
					const unit: DataUnit = {
						uuid,
						volume,
						fsType,
						removable: drive.removable,
					};
					try {
						ctx?.progress?.({ step: "connect" });
						const notMounted = "The disk did not mount. It may be damaged.";
						try {
							await writeUnits(slot, unit);
							await deps.units.enableNow(dataDiskUnit(slot));
						} catch {
							throw new NeoError("UNAVAILABLE", notMounted);
						}
						const mounted = await mountedFrom(args.driveId, path);
						if (
							mounted?.uuid !== shown ||
							mounted.drive.id !== args.driveId ||
							mounted.partition !== partition
						)
							throw new NeoError("UNAVAILABLE", notMounted);
						ctx?.progress?.({ step: "folder" });
						await writes(
							args.driveId,
							{
								action: "prepare",
								root: path,
								device: await mountedNumber(slot, unit, partition),
								marker: {
									format: "neod-disk",
									v: 1,
									diskId: args.diskId,
									slot,
									fsUuid: uuid,
									createdAt: deps.now(),
								},
								takeOver: args.takeOver,
							},
							path,
						);
					} catch (error) {
						// Nothing half done stays behind; when that cannot be done either, the owner is told.
						try {
							await release(slot, unit);
						} catch {
							throw new NeoError("CONFLICT", STILL_TAKEN);
						}
						throw error;
					}
					return {
						fsType,
						removable: drive.removable,
						encrypted: volume !== null,
					};
				});
			}),
		);
	}

	/** What is in the open volume of a slot: the file system, and what its marker says. Read only. */
	async function inside(scope: string, open: OpenVolume) {
		const found = await kit.probe(scope, open.path);
		const fsType = DataDiskFs.safeParse(found.type);
		const uuid = DataFsUuid.safeParse(found.uuid);
		if (!fsType.success || !uuid.success)
			throw new NeoError("INVALID", NOT_OURS);
		const look = await lookAt(scope, open.path, fsType.data);
		if (look === null) throw new NeoError("UNAVAILABLE", NOT_MOUNTED);
		return { uuid: uuid.data, fsType: fsType.data, marker: look.marker };
	}

	function requireFits(uuid: string, fits: DataDiskFits): void {
		if ("only" in fits && fits.only !== uuid)
			throw new NeoError("CONFLICT", ANOTHER_THERE);
		if ("not" in fits && fits.not.includes(uuid))
			throw new NeoError("CONFLICT", ELSEWHERE);
	}

	/**
	 * An encrypted data disk of an earlier system: this system gets a key of its own for it, and the answer says what is in it.
	 * Where it has one already the recovery key is not needed. Without one the disk is opened read only with the recovery key
	 * first: the encrypted system disk of a server has the same form, with its password where a data disk has its key, so a
	 * keyslot is changed only when neod's marker is on the file system inside and that is a disk for this place. Only looks at the
	 * files; the attach that follows does the rest.
	 */
	async function unlock(args: {
		driveId: string;
		expect: string;
		partition: string;
		slot: DataSlot;
		fits: DataDiskFits;
	}) {
		await deps.hostBusy();
		const { slot, partition, driveId, fits } = args;
		return exclusiveFor(slot, driveId, async () => {
			if ((await unitAt(slot)) !== null) throw new NeoError("CONFLICT", TAKEN);
			await requireBare(slot);
			await requireSlotFolder(slot);
			const { drive, facts } = await findCleared(driveId, args.expect);
			await volumes.requireNameFree(slot);
			const sigs = await kit.signatures(driveId, drive);
			kit.requireChangeable(drive, facts, sigs);
			kit.partitionOf(drive, partition);
			const sig = sigs.get(partition);
			const volume = DataFsUuid.safeParse(sig?.uuid);
			if (sig?.type !== LUKS || !volume.success)
				throw new NeoError("INVALID", "That partition is not encrypted");
			await requireTool(deps.bins.cryptsetup, "cryptsetup");
			const id = volume.data;
			/** Right before a write: the same drive, still free, and the only one with that id. */
			const stillFree = async () => {
				await requireOneDevice(driveId, id, partition);
				await kit.recheck(driveId, drive, sigs);
				await requireNothingOnTop(drive);
			};
			await stillFree();
			const on = { slot, volume: id, device: partition };
			const held = await volumes.keys(driveId, { action: "fetch", ...on });
			if (held.volume !== null)
				return withKeys(driveId, slot, held, async () => {
					const found = await withVolume(
						driveId,
						slot,
						id,
						partition,
						async (open) => {
							const { uuid, fsType, marker } = await inside(driveId, open);
							requireFits(uuid, fits);
							return { uuid, fsType, marker };
						},
					);
					await stillFree();
					// The key may be in place because an earlier run was cut off right behind that. The disk is ready without it.
					await volumes
						.keys(driveId, { action: "finish", ...on })
						.catch(() => {});
					return found;
				});
			try {
				await volumes.keys(driveId, { action: "try", ...on });
				// open already, so this only finds it, and closes it again whatever is in it
				const found = await withVolume(
					driveId,
					slot,
					id,
					partition,
					async (open) => {
						const { uuid, fsType, marker } = await inside(driveId, open);
						if (marker === null || marker.fsUuid !== uuid)
							throw new NeoError("INVALID", NOT_OURS);
						requireFits(uuid, fits);
						return { uuid, fsType, marker };
					},
				);
				await stillFree();
				await volumes.keys(driveId, { action: "adopt", ...on });
				return found;
			} catch (error) {
				await volumes.close(slot, id).catch(() => {});
				await volumes.keys(driveId, { action: "clear", slot }).catch(() => {});
				throw error;
			}
		});
	}

	/** Mounts the disk of a slot unless it is mounted. */
	async function connect(
		slot: DataSlot,
		unit: DataUnit,
		there: boolean,
	): Promise<void> {
		if ((await topAt(slot, unit)) === "none") {
			await requireSlotFolder(slot);
			// Closed first unless it is open as it should be: a volume whose disk was pulled out leads nowhere, one that was
			// closed by hand still counts as open for its unit, and one that could not be closed by the last stop has a unit that
			// would open it a second time and fail.
			if (unit.volume !== null) {
				const open = await volumes.at(slot, unit.volume);
				const { ActiveState } = await deps.units.show(dataDiskOpenUnit(slot), [
					"ActiveState",
				]);
				if (open === null || open.gone || ActiveState !== "active")
					await volumes.close(slot, unit.volume);
			}
		}
		try {
			await deps.units.start(dataDiskUnit(slot));
		} catch {
			// The wait for the start ends before the mount does. A mount that finishes a long journal is left to it: closing the volume
			// would break it off.
			const { ActiveState } = await deps.units
				.show(dataDiskUnit(slot), ["ActiveState"])
				.catch(() => ({ ActiveState: "" }));
			if (ActiveState === "activating")
				throw new NeoError(
					"UNAVAILABLE",
					"The disk is still being checked. That can take a few minutes; it is connected when it is done.",
				);
			// Not left open with nothing mounted from it.
			if (unit.volume !== null)
				await volumes.close(slot, unit.volume).catch(() => {});
			throw new NeoError(
				"UNAVAILABLE",
				there
					? NOT_MOUNTED_HERE
					: "The disk did not mount. Check that it is connected.",
			);
		}
	}

	async function start(args: { slot: DataSlot }) {
		kit.requireFree(copyKey(args.slot));
		return kit.exclusive(slotKey(args.slot), async () => {
			const { slot } = args;
			const unit = await requireUnit(slot);
			await freeSlot(slot, unit, true);
			// a disk whose first part cannot be read any more still has its name
			const there =
				(await requireOneDevice(slot, shownId(unit))) !== null ||
				(await unitDevice(shownId(unit))) !== null;
			await connect(slot, unit, there).catch(async (error) => {
				// Asked for and there: the next start of the host tries it again. After the try and not before it, or a disk that takes the
				// host down with it would do so at every start.
				const wanted =
					there &&
					(await deps.units.setEnabled(dataDiskUnit(slot), true).then(
						() => true,
						() => false,
					));
				// promised only when it is so
				if (wanted && (error as Error).message === NOT_MOUNTED_HERE)
					throw new NeoError(
						"UNAVAILABLE",
						`${NOT_MOUNTED_HERE} The next start of the server tries it again.`,
					);
				throw error;
			});
			// A disk that was stopped is connected by the system again from now on.
			await deps.units.setEnabled(dataDiskUnit(slot), true).catch(() => {
				throw new NeoError(
					"UNAVAILABLE",
					"The disk is connected, but it would not be after a restart of the server. Try again.",
				);
			});
			return { ok: true as const };
		});
	}

	async function requireNoDockerStore(slot: DataSlot): Promise<void> {
		if ((await deps.dockerStoreAt()) === slot)
			throw new NeoError("CONFLICT", DOCKER_THERE);
	}

	async function diskAt(slot: DataSlot): Promise<StoreDisk | null> {
		const unit = await unitAt(slot);
		if (unit === null || (await topAt(slot, unit)) !== "ours") return null;
		const at = mountStateAt(await text(HOST_MOUNTS), pathOf(slot));
		if (at.device === null) return null;
		return {
			unit: { uuid: unit.uuid, volume: unit.volume } as StoreDisk["unit"],
			device: at.device,
			fsType: unit.fsType,
			readOnly: at.readOnly,
		};
	}

	/** Asked before anything waits, and again once nothing can begin to use the disk any more: a move of Docker's images could have just ended. */
	async function outOfUse<T>(
		slot: DataSlot,
		run: () => Promise<T>,
	): Promise<T> {
		const free = async () => {
			kit.requireFree(copyKey(slot));
			await requireNoDockerStore(slot);
		};
		await free();
		return kit.exclusive(slotKey(slot), async () => {
			await free();
			return run();
		});
	}

	/** Until `start`: neither a start of the host nor plugging it in connects the disk. An ejected one comes back by itself. */
	async function stop(args: { slot: DataSlot }) {
		return outOfUse(args.slot, async () => {
			const unit = await requireUnit(args.slot);
			await letGo(args.slot, unit);
			await deps.units.setEnabled(dataDiskUnit(args.slot), false).catch(() => {
				throw new NeoError(
					"UNAVAILABLE",
					"The disk is disconnected, but a restart of the server would connect it again. Try again.",
				);
			});
			return { ok: true as const };
		});
	}

	async function eject(args: {
		slot: DataSlot;
		driveId: string;
		expect: string;
	}) {
		return outOfUse(args.slot, () =>
			kit.exclusive(args.driveId, async () => {
				const unit = await requireUnit(args.slot);
				const { drive, facts } = await kit.findPinned(
					args.driveId,
					args.expect,
				);
				if (!drive.removable || drive.use.includes("system"))
					throw new NeoError(
						"CONFLICT",
						"Only a removable drive can be ejected",
					);
				if (!drive.partitions.some((p) => p.uuid === shownId(unit)))
					throw new NeoError("CONFLICT", "That disk is not on this drive");
				const path = pathOf(args.slot);
				if (drive.partitions.some((p) => p.mountpoints.some((m) => m !== path)))
					throw new NeoError(
						"CONFLICT",
						"Another part of this drive is in use. Unmount it first.",
					);
				// Powering it off takes the whole drive: whatever keeps a drive from being touched keeps it, only its own
				// mount aside. Taking it out stays possible while the disks of the machines cannot be told, or when it is
				// write protected.
				kit.requireChangeable(
					{
						...besideItsMount(
							besideItsVolume(drive, await openPartition(args.slot, unit)),
							path,
						),
						readOnly: false,
					},
					{ ...facts, machineDisksUnknown: false },
					await kit.signatures(args.driveId, drive),
				);
				await letGo(args.slot, unit);
				await program(args.driveId, deps.bins.blockdev, [
					"--flushbufs",
					drive.path,
				]);
				const kname = drive.path.slice("/dev/".length);
				if (
					!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(kname) ||
					!(await deps.canPowerOff(kname))
				)
					return { poweredOff: false };
				const off = await program(
					args.driveId,
					deps.bins.tee,
					[`/sys/block/${kname}/device/delete`],
					{ stdin: "1\n" },
				);
				if (off.code !== 0)
					throw new NeoError(
						"UNAVAILABLE",
						"The drive could not be switched off",
					);
				return { poweredOff: true };
			}),
		);
	}

	async function detach(args: { slot: DataSlot }) {
		return outOfUse(args.slot, async () => {
			await release(args.slot, await requireUnit(args.slot));
			return { ok: true as const };
		});
	}

	/**
	 * Refused unless the encrypted disk holds the file system neod remembers: its partition only shows the id of the volume, and
	 * the key at that place may be of another disk.
	 */
	async function requireInside(
		unit: DataUnit,
		volume: string,
		partition: string,
		slot: DataSlot,
	): Promise<void> {
		const compare = async (open: OpenVolume) => {
			const found = await kit.probe(slot, open.path);
			if (found.uuid !== unit.uuid || found.type !== unit.fsType)
				throw new NeoError("CONFLICT", ANOTHER_THERE);
		};
		const open = await volumes.at(slot, volume);
		if (open?.gone) await letGo(slot, unit);
		// left open where it is in use already
		else if (open !== null) return compare(open);
		await withVolume(slot, slot, volume, partition, compare);
	}

	async function restore(args: {
		slot: DataSlot;
		uuid: string;
		fsType: DataDiskFs;
		removable: boolean;
		encrypted: boolean;
	}) {
		const { slot, uuid, fsType, removable } = args;
		return kit.exclusive(slotKey(slot), async () => {
			const existing = await unitAt(slot);
			if (existing !== null && existing.uuid !== uuid)
				throw new NeoError("CONFLICT", TAKEN);
			if (await uuidTakenElsewhere(slot, uuid))
				throw new NeoError("CONFLICT", ALREADY);
			// The volume of an encrypted disk is the one its unit names, or the one this system has the key of this place for.
			let volume: string | null = existing?.volume ?? null;
			if (args.encrypted && volume === null) {
				volume = (await volumes.keys(slot, { action: "volume", slot })).volume;
				if (volume === null) throw new NeoError("CONFLICT", NO_KEY);
			}
			const unit: DataUnit = { uuid, volume, fsType, removable };
			const devices = await devicesWith(slot, shownId(unit));
			if (devices.length > 1) throw new NeoError("CONFLICT", TWINS);
			const write = async () => {
				if (!(await stateAt(slot)).mounted) await requireSlotFolder(slot);
				await writeUnits(slot, unit);
				// A disk that is not there makes this fail; the unit is written and the answer says it is not connected.
				await deps.units.enableNow(dataDiskUnit(slot)).catch(() => {});
				const { mounted } = await stateAt(slot);
				return { ok: true as const, mounted };
			};
			const device = devices[0];
			if (device === undefined) {
				// A disk that is away cannot be judged: only the unit that is there already is written again.
				if (
					existing === null ||
					existing.fsType !== fsType ||
					existing.removable !== removable
				)
					throw new NeoError("CONFLICT", "Connect the disk first");
				return write();
			}
			const { list } = await kit.readFresh(slot);
			const found = list.drives.find((d) =>
				d.partitions.some((p) => p.path === device),
			);
			if (!found)
				throw new NeoError(
					"CONFLICT",
					"That disk is in use and cannot be a data disk",
				);
			return kit.exclusive(found.id, async () => {
				await requireDataPlace(found.id, device, unit, slot);
				if (volume !== null) await requireInside(unit, volume, device, slot);
				return write();
			});
		});
	}

	async function folder(args: DataDiskFolderArgs) {
		return kit.exclusive(slotKey(args.slot), async () => {
			const unit = await requireUnit(args.slot);
			const path = pathOf(args.slot);
			const mounted = await mountedFrom(args.slot, path);
			if (mounted?.uuid !== shownId(unit))
				throw new NeoError("UNAVAILABLE", "The disk is not there");
			const owner =
				args.folder === "apps"
					? { uid: deps.rootUid, gid: await stacksGid() }
					: args.folder === "machines"
						? { uid: deps.rootUid, gid: deps.rootUid }
						: await neoOwner();
			await writes(
				args.slot,
				{
					action: "folder",
					root: path,
					device: await mountedNumber(args.slot, unit, mounted.partition),
					folder: args.folder,
					...owner,
					...(args.app ? { app: args.app } : {}),
				},
				path,
			);
			return { ok: true as const };
		});
	}

	/**
	 * Sees to the copies of an encrypted disk's header: the one here is made when it is missing and the disk is there, the one on the
	 * share is made anew. Answers which there are now; what is on the disk is not touched.
	 */
	async function header(args: { slot: DataSlot; share: string | null }) {
		const { slot, share } = args;
		return kit.exclusive(`header:${slot}`, async () => {
			const { volume, here } = await kit.exclusive(slotKey(slot), async () => {
				const unit = await requireUnit(slot);
				if (unit.volume === null)
					throw new NeoError("INVALID", "That disk is not encrypted");
				const on = { slot, volume: unit.volume };
				const devices = await devicesWith(slot, unit.volume);
				const [device] = devices;
				// not when it is away, or when a copy of the disk makes it unclear which is meant
				if (device !== undefined && devices.length === 1)
					await volumes
						.keys(slot, { action: "finish", ...on, device })
						.catch(() => {});
				const found = await volumes.keys(slot, { action: "has-header", ...on });
				return { volume: unit.volume, here: found.header };
			});
			if (!here || share === null)
				return { here, shared: false, olderLeft: false };
			const owner = await neoOwner();
			const copied = await volumes
				.keys(slot, { action: "copy-header", slot, volume, share, ...owner })
				.catch(() => null);
			return {
				here,
				shared: copied !== null,
				olderLeft: copied?.older === true,
			};
		});
	}

	async function status() {
		const units: [DataSlot, DataUnit][] = [];
		const unreadable: DataSlot[] = [];
		for (const slot of DATA_SLOTS)
			try {
				const unit = await unitAt(slot);
				if (unit) units.push([slot, unit]);
			} catch {
				unreadable.push(slot);
			}
		if (units.length === 0) return { slots: [], unreadable };
		const { list } = await kit.readFresh("datadisk.status");
		const looks = await child(
			"datadisk.status",
			{
				action: "status",
				slots: units.map(([slot]) => ({ slot, path: pathOf(slot) })),
			},
			SlotLooks,
		);
		if (looks === null)
			throw new NeoError("UNAVAILABLE", "neod could not look at the disks");
		const open = units.some(([, unit]) => unit.volume !== null)
			? await volumes.all()
			: new Map<DataSlot, OpenVolume>();
		const table = await text(HOST_MOUNTS);
		/** Whether what is on top at the place is this very device; what cannot be told is no reason to say no. */
		const onTop = async (slot: DataSlot, device: () => Promise<string>) => {
			const top = mountStateAt(table, pathOf(slot)).device;
			const its = await device().catch(() => null);
			return top === null || its === null || top === its;
		};
		const slots: DataDiskSlotStatus[] = [];
		for (const [slot, unit] of units) {
			const shown = await deps.units.show(dataDiskUnit(slot), [
				"ActiveState",
				"Result",
				"UnitFileState",
			]);
			const shownAs = shownId(unit);
			const drive = list.drives.find((d) =>
				d.partitions.some((p) => p.uuid === shownAs),
			);
			const part = drive?.partitions.find((p) => p.uuid === shownAs);
			const at = open.get(slot);
			const opened = at?.volume === unit.volume && !at?.gone;
			// Pulled out while it was open, and perhaps plugged in again under another name: what is open is still the disk that
			// left, so it counts as gone until a start has cleared it away.
			const left = at?.gone === true && at.volume === unit.volume;
			const look = looks.slots.find((l) => l.slot === slot);
			slots.push({
				slot,
				uuid: unit.uuid,
				fsType: unit.fsType,
				removable: unit.removable,
				unit: (shown.ActiveState ?? "").slice(0, 32),
				result: (shown.Result ?? "").slice(0, 32),
				comesBack: shown.UnitFileState !== "disabled",
				present: drive !== undefined && !left,
				encrypted: unit.volume !== null,
				locked: unit.volume !== null && drive !== undefined && !left && !opened,
				driveId: drive?.id ?? null,
				mounted: look?.mounted ?? false,
				ours:
					part?.mountpoints.includes(pathOf(slot)) === true &&
					(await onTop(slot, async () =>
						unit.volume === null
							? deviceNumberOf(part.path)
							: (at?.volume === unit.volume && at.device) || Promise.reject(),
					)),
				readOnly: look?.readOnly ?? false,
				markerDiskId: look?.markerDiskId ?? null,
				...(look?.markerUnread ? { markerUnread: true as const } : {}),
				markerFits:
					look?.markerFor?.slot === slot && look.markerFor.fsUuid === unit.uuid,
				totalBytes: look?.totalBytes ?? null,
				freeBytes: look?.freeBytes ?? null,
			});
		}
		return { slots, unreadable };
	}

	// ---- who owns what ------------------------------------------------------------------------------------------------------

	const text = async (path: string): Promise<string> =>
		(await deps.drives.readText(path, 1024 * 1024)) ?? "";

	async function neoOwner(): Promise<{ uid: number; gid: number }> {
		const found = lookupUser(await text(FIXED.passwd), NEO_USER);
		if (!found) throw new NeoError("UNAVAILABLE", "The neo user was not found");
		return { uid: found.uid, gid: found.gid };
	}

	async function stacksGid(): Promise<number> {
		const line = (await text(FIXED.group))
			.split("\n")
			.find((l) => l.startsWith(`${STACKS_GROUP}:`));
		const gid = Number(line?.split(":")[2]);
		if (!Number.isSafeInteger(gid) || gid <= 0)
			throw new NeoError("UNAVAILABLE", "Docker is not installed on this host");
		return gid;
	}

	/** The group of the user the owner signs in to the host as; null when the installer names none. */
	async function loginGid(): Promise<number | null> {
		const name = /^NEO_LOGIN_USER=["']?([a-z_][a-z0-9_-]{0,31})["']?$/m.exec(
			await text(FIXED.neoEnv),
		)?.[1];
		if (name === undefined || name === "root") return null;
		const found = lookupUser(await text(FIXED.passwd), name);
		return found && found.gid > 0 ? found.gid : null;
	}

	// ---- the start of the helper --------------------------------------------------------------------------------------------

	/**
	 * What an earlier helper was cut off with: a volume it had open, which would keep its drive locked, and a recovery key whose
	 * command was killed. The operations wait for it, so none finds its drive taken by this.
	 */
	async function tidy(): Promise<void> {
		await volumes.closeLeft(null, hasUnit).catch(() => {});
		const left = await deps.drives.listDir(DISK_KEY_HANDOFF).catch(() => null);
		if (left !== null && left.length > 0)
			await volumes
				.keys("datadisk.start", { action: "clear", slot: null })
				.catch(() => {});
	}
	let tidied: Promise<void> | null = null;
	const afterTidy =
		<A extends unknown[], R>(op: (...args: A) => Promise<R>) =>
		async (...args: A): Promise<R> => {
			await tidied;
			return op(...args);
		};

	return {
		atStart: () => {
			tidied ??= tidy();
			return tidied;
		},
		diskAt: afterTidy(diskAt),
		ops: {
			"datadisk.peek": afterTidy(peek),
			"datadisk.erase": afterTidy(erase),
			"datadisk.attach": afterTidy(attach),
			"datadisk.unlock": afterTidy(unlock),
			"datadisk.start": afterTidy(start),
			"datadisk.stop": afterTidy(stop),
			"datadisk.eject": afterTidy(eject),
			"datadisk.detach": afterTidy(detach),
			"datadisk.restore": afterTidy(restore),
			"datadisk.folder": afterTidy(folder),
			"datadisk.header": afterTidy(header),
			"datadisk.status": afterTidy(status),
		},
		unitNames: [],
	};
}

type DataDiskOp = Extract<keyof Handlers, `datadisk.${string}`>;
