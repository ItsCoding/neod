import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, mkdir, rmdir, statfs } from "node:fs/promises";
import { join } from "node:path";
import {
	DRIVE_ALIGN_BYTES,
	DRIVES_MEDIA_ROOT,
	type Drive,
	type DriveFs,
	type DrivePartition,
	type DriveUse,
	driveLabelProblem,
	NeoError,
	partitionFit,
} from "@neo/shared";
import { lookupUser } from "../backups/neo-self/system.js";
import { type DriveFacts, eligibility } from "./drive-eligibility.js";
import {
	createDriveKit,
	type DriveKit,
	lockMessage,
	type Signatures,
	typesOf,
	withSignatures,
} from "./drive-kit.js";
import { DRIVE_MKFS, type DrivesDeps, defaultDrivesDeps } from "./drives.js";
import { refuseWhileHostBusy } from "./host-settings.js";
import { FIXED, type RunChild, runChild } from "./limits.js";
import type { Handlers, OpsModule } from "./ops.js";

/**
 * The drive operations of Disk > Drives (milestone D2): `drive.mount`, `drive.unmount`, `drive.eject`, `drive.format` and
 * `drive.partition`. They are destructive and run as root, so each one follows the same order and takes nothing on trust:
 *
 *  1. The arguments were validated by zod (shapes only: a `/dev/<name>` path, a drive id, a file system, a label, sizes).
 *  2. The drive is looked up by its id in a FRESH read of the host, made as root outside this helper's sandbox (`lsblk` in a
 *     transient unit, because the helper's own `PrivateDevices=yes` hides the device nodes and leaves only the udev cache). The
 *     id is the drive's fingerprint: a drive that is gone, or another drive at the same `/dev` name, is refused. The path the
 *     caller named must belong to that drive. Nothing of an earlier `disk.drives` answer is trusted.
 *  3. Every partition (and the drive itself) is probed for its signature with `blkid -p`, again outside the sandbox: an LVM or
 *     RAID member that the cache did not show locks the drive like one that it did.
 *  4. The rule of `eligibility` (the same pure function the Drives page used) is applied to what was just read. Format and
 *     partition need a changeable drive. Mount, unmount and eject need a removable drive; mounts that neo made itself under
 *     `/media/neo` do not lock it for them, anything else does.
 *  5. Only then a program runs, always with a fixed path and an argv built here, in a transient systemd unit: the programs need
 *     CAP_SYS_ADMIN and the device nodes, which this helper's sandbox does not give (the NFS mounts and the apt units work the
 *     same way). Nothing of the request reaches a shell, an option or a path other than the validated `/dev` name that the fresh
 *     read confirmed.
 *
 * One operation per drive at a time (`CONFLICT` for the second). The protocol journals every call with its arguments.
 */

const MIB = DRIVE_ALIGN_BYTES;
/** statfs `f_type` of a tmpfs. */
export const TMPFS_MAGIC = 0x01021994;
/**
 * Written by install stage 63 (on /run: root's, gone after a reboot) when it left media-neo.mount for the next boot because a
 * drive was mounted below /media/neo. install/stages/63-drives.sh and tests/unit-scripts/drives-media-tmpfs.test.ts use the same path.
 */
export const DRIVES_TMPFS_DEFERRED_MARKER = "/run/neo-media-tmpfs-deferred";
const KNAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MOUNT_NAME = /^[A-Za-z0-9._-]{1,64}$/;

/** The file systems neo mounts, and the ones that have no owner of their own (neo's uid and gid are put on the whole mount). */
const MOUNTABLE: Readonly<Record<string, { owner: boolean }>> = {
	ext2: { owner: false },
	ext3: { owner: false },
	ext4: { owner: false },
	xfs: { owner: false },
	btrfs: { owner: false },
	vfat: { owner: true },
	exfat: { owner: true },
};

/** GPT type of a Linux file system and of a "basic data" partition (what Windows, macOS and cameras read). */
const GPT_LINUX = "0FC63DAF-8483-4772-8E79-3D69D8477DE4";
const GPT_BASIC_DATA = "EBD0A0A2-B9E5-4433-87C0-68B6B72699C7";

export interface DriveBins {
	systemdRun: string;
	blkid: string;
	od: string;
	mount: string;
	umount: string;
	wipefs: string;
	sfdisk: string;
	blockdev: string;
	udevadm: string;
	tee: string;
	test: string;
	mkfs: Record<DriveFs, string>;
}

export const DRIVE_BINS: DriveBins = {
	systemdRun: FIXED.systemdRun,
	blkid: "/usr/sbin/blkid",
	mount: "/usr/bin/mount",
	umount: "/usr/bin/umount",
	wipefs: "/usr/sbin/wipefs",
	sfdisk: "/usr/sbin/sfdisk",
	blockdev: "/usr/sbin/blockdev",
	udevadm: "/usr/bin/udevadm",
	tee: "/usr/bin/tee",
	test: "/usr/bin/test",
	od: "/usr/bin/od",
	mkfs: DRIVE_MKFS,
};

export interface DriveOpsDeps {
	/** The reading of the host (files, the mount table, the loop aid); its `run` is not used: reads go through `run` below. */
	drives: DrivesDeps;
	/** Starts systemd-run (the only program this module starts itself). */
	run: RunChild;
	bins: DriveBins;
	/** `/media/neo`; tests use a temporary folder. */
	mediaRoot: string;
	passwd: string;
	neoUser: string;
	/** The uid that must own the media folder (0). Tests use their own. */
	rootUid: number;
	lstat: (path: string) => Promise<Stats>;
	/** The file system type (statfs `f_type`) of the folder; `/media/neo` must be a tmpfs (`TMPFS_MAGIC`). */
	fsType: (path: string) => Promise<number>;
	/**
	 * Whether install stage 63 left the tmpfs for the next boot because a drive was mounted below `/media/neo` (the marker
	 * `DRIVES_TMPFS_DEFERRED_MARKER`: a root-owned file on /run, so it is gone after a reboot). Only then is a `/media/neo` that is
	 * not a tmpfs accepted, with the root-owned folder check alone.
	 */
	tmpfsDeferred: () => Promise<boolean>;
	mkdir: (path: string) => Promise<void>;
	rmdir: (path: string) => Promise<void>;
	/** Whether `/sys/block/<name>/device/delete` exists (a SCSI or USB device that can be switched off). */
	canPowerOff: (kname: string) => Promise<boolean>;
	sleep: (ms: number) => Promise<void>;
	/** Refuses while an update, a restore or a package run is on the host (`refuseWhileHostBusy`). */
	hostBusy: () => Promise<void>;
}

export const defaultDriveOpsDeps = (): DriveOpsDeps => ({
	drives: defaultDrivesDeps(),
	run: runChild,
	hostBusy: () => refuseWhileHostBusy(runChild),
	bins: DRIVE_BINS,
	mediaRoot: DRIVES_MEDIA_ROOT,
	passwd: FIXED.passwd,
	neoUser: "neo",
	rootUid: 0,
	lstat: (p) => lstat(p),
	fsType: async (p) => Number((await statfs(p)).type),
	tmpfsDeferred: async () => {
		try {
			const info = await lstat(DRIVES_TMPFS_DEFERRED_MARKER);
			return info.isFile() && info.uid === 0;
		} catch {
			return false;
		}
	},
	mkdir: async (p) => {
		await mkdir(p, { mode: 0o755 });
	},
	rmdir: (p) => rmdir(p),
	canPowerOff: async (kname) => {
		try {
			await lstat(`/sys/block/${kname}/device/delete`);
			return true;
		} catch {
			return false;
		}
	},
	sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
});

// ---- pure pieces ----------------------------------------------------------------------------------------------------------

export { parseBlkid } from "./drive-kit.js";

/** The `sfdisk` input for a new GPT: one line per partition with its size in MiB (aligned) and the type of its file system. */
export function buildSfdiskScript(
	sizes: readonly number[],
	fss: readonly DriveFs[],
	/** The id the new table gets; sfdisk makes one up without it. */
	tableId?: string,
): string {
	const lines = ["label: gpt"];
	if (tableId !== undefined) lines.push(`label-id: ${tableId}`);
	sizes.forEach((size, i) => {
		if (!Number.isSafeInteger(size) || size <= 0 || size % MIB !== 0)
			throw new NeoError("INVALID", "A partition size is not a whole MiB");
		const type = fss[i] === "ext4" ? GPT_LINUX : GPT_BASIC_DATA;
		lines.push(`size=${size / MIB}MiB, type=${type}`);
	});
	return `${lines.join("\n")}\n`;
}

/** The mount options of a file system: never a set-user-id file or a device node; neo's uid and gid on FAT and exFAT. */
export function mountOptions(
	fs: string,
	owner: { uid: number; gid: number } | null,
	readOnly: boolean,
): string {
	const spec = Object.hasOwn(MOUNTABLE, fs) ? MOUNTABLE[fs] : undefined;
	if (!spec) throw new NeoError("INVALID", "That file system is not supported");
	const options = ["nosuid", "nodev"];
	if (readOnly) options.push("ro");
	if (spec.owner) {
		if (owner === null)
			throw new NeoError("UNAVAILABLE", "The neo user was not found");
		options.push(`uid=${owner.uid}`, `gid=${owner.gid}`, "umask=0022");
		if (fs === "vfat")
			options.push("shortname=mixed", "iocharset=utf8", "flush");
		if (fs === "exfat") options.push("iocharset=utf8");
	}
	// An ext stick can carry errors=panic in its superblock; an option on the command line is read after the superblock's.
	if (fs === "ext2" || fs === "ext3" || fs === "ext4")
		options.push("errors=remount-ro");
	return options.join(",");
}

/** A folder name for a mount: the label (or the UUID, or the device name) with only `A-Z a-z 0-9 . _ -`, never starting with a dot. */
export function mountName(
	label: string | null,
	uuid: string | null,
	kname: string,
): string {
	const clean = (v: string | null): string =>
		(v ?? "")
			.replace(/[^A-Za-z0-9._-]+/g, "_")
			.replace(/^[._-]+/, "")
			.replace(/_+$/, "")
			.slice(0, 32);
	const fromLabel = clean(label);
	if (fromLabel !== "") return fromLabel;
	const fromUuid = clean(uuid)
		.replace(/[^A-Za-z0-9]/g, "")
		.slice(0, 8);
	if (fromUuid !== "") return fromUuid;
	return clean(kname) || "drive";
}

/** The first name of `base`, `base-2`, `base-3` ... that no mount and no folder has. */
export function uniqueName(
	base: string,
	taken: (name: string) => boolean,
): string {
	if (!taken(base)) return base;
	for (let n = 2; n < 100; n += 1) {
		const name = `${base.slice(0, 58)}-${n}`;
		if (!taken(name)) return name;
	}
	throw new NeoError("CONFLICT", "There are too many drives mounted");
}

const underMedia = (mediaRoot: string, mountPoint: string): boolean =>
	mountPoint.startsWith(`${mediaRoot}/`) &&
	MOUNT_NAME.test(mountPoint.slice(mediaRoot.length + 1));

/**
 * The drive as the mount, unmount and eject operations judge it: the mounts neo made itself (below the media folder) are not
 * what keeps a drive from being handled, and a write-protected drive may still be mounted read-only. Everything else stays.
 */
export function withoutNeoMounts(drive: Drive, mediaRoot: string): Drive {
	const partitions = drive.partitions.map((p): DrivePartition => {
		const mountpoints = p.mountpoints.filter((m) => !underMedia(mediaRoot, m));
		const dropMounted = mountpoints.length === 0;
		return {
			...p,
			mountpoints,
			use: dropMounted ? p.use.filter((u) => u !== "mounted") : p.use,
		};
	});
	const stillMounted = partitions.some((p) => p.mountpoints.length > 0);
	const use: DriveUse[] = drive.use.filter(
		(u) => u !== "mounted" || stillMounted,
	);
	return { ...drive, partitions, use, readOnly: false };
}

/** A label the file system can take (length, and no dot on FAT32): refused before anything is written. */
function requireLabel(fs: DriveFs, label: string): void {
	const problem = driveLabelProblem(fs, label);
	if (problem !== null) throw new NeoError("INVALID", problem);
}

// ---- the module -----------------------------------------------------------------------------------------------------------

export function createDriveOpsModule(
	deps: DriveOpsDeps,
	kit: DriveKit = createDriveKit(deps),
): OpsModule {
	const {
		unit,
		readFresh,
		findPinned,
		partitionOf,
		signatures,
		requireChangeable,
		recheck,
		exclusive,
	} = kit;

	/** A removable drive neo may mount, unmount or eject: its own mounts and a write protection do not lock it. */
	function requireHandleable(
		drive: Drive,
		facts: DriveFacts,
		sigs: Signatures,
		/** Unmount or eject: it stays possible while the disks of the machines cannot be told. */
		takingOut = false,
	): Drive {
		if (!drive.removable)
			throw new NeoError(
				"CONFLICT",
				"Only a removable drive can be mounted here",
			);
		const adjusted = withoutNeoMounts(
			withSignatures(drive, typesOf(sigs)),
			deps.mediaRoot,
		);
		const verdict = eligibility(
			adjusted,
			takingOut ? { ...facts, machineDisksUnknown: false } : facts,
		);
		if (!verdict.changeable)
			throw new NeoError("CONFLICT", lockMessage(verdict.lockedReason));
		return adjusted;
	}

	async function neoOwner(): Promise<{ uid: number; gid: number } | null> {
		const text = await deps.drives.readText(deps.passwd, 1024 * 1024);
		return text === null ? null : lookupUser(text, deps.neoUser);
	}

	async function checkMediaRoot(): Promise<void> {
		let info: Stats;
		try {
			info = await deps.lstat(deps.mediaRoot);
		} catch {
			throw new NeoError(
				"UNAVAILABLE",
				"The folder for drives is missing. Run the neod installer again.",
			);
		}
		if (
			!info.isDirectory() ||
			info.uid !== deps.rootUid ||
			(info.mode & 0o022) !== 0
		)
			throw new NeoError("UNAVAILABLE", "The folder for drives is not root's");
		// The folder is a tmpfs (media-neo.mount), so that the label-named folders never reach the root disk. The one exception is
		// a host where stage 63 left the tmpfs for the next boot because a drive was already mounted there (marker on /run, gone
		// after a reboot): there the root-owned folder above is all that is checked.
		let type = -1;
		try {
			type = await deps.fsType(deps.mediaRoot);
		} catch {
			// unreadable: not a tmpfs
		}
		if (type !== TMPFS_MAGIC && !(await deps.tmpfsDeferred()))
			throw new NeoError(
				"UNAVAILABLE",
				"The folder for drives is not a tmpfs (media-neo.mount is not mounted). Run the neod installer again or restart the host.",
			);
	}

	async function removeFolder(path: string): Promise<void> {
		try {
			await deps.rmdir(path);
		} catch {
			// not empty or still a mount point: it stays
		}
	}

	/** Unmounts what neo mounted under the media folder for a partition; busy is CONFLICT. */
	async function unmountAll(
		scope: string,
		mountpoints: readonly string[],
	): Promise<number> {
		let count = 0;
		for (const mountPoint of mountpoints) {
			if (!underMedia(deps.mediaRoot, mountPoint)) continue;
			const out = await unit(scope, {
				kind: "mount",
				file: deps.bins.umount,
				args: [mountPoint],
				timeoutMs: 90_000,
				label: "umount",
			});
			if (out.code === 32)
				throw new NeoError(
					"CONFLICT",
					"Something is still using this drive. Close it there and try again.",
				);
			if (out.code !== 0)
				throw new NeoError("UNAVAILABLE", "The drive could not be unmounted");
			await removeFolder(mountPoint);
			count += 1;
		}
		return count;
	}

	async function mkfs(
		scope: string,
		path: string,
		fs: DriveFs,
		label: string,
		whole: boolean,
		owner: { uid: number; gid: number } | null,
		sameMedium: () => Promise<void>,
	): Promise<void> {
		await sameMedium();
		const wipe = await unit(scope, {
			kind: "write",
			file: deps.bins.wipefs,
			args: ["--all", "--", path],
			timeoutMs: 60_000,
			label: "wipefs",
		});
		if (wipe.code !== 0)
			throw new NeoError(
				"UNAVAILABLE",
				"The old contents could not be cleared",
			);
		const bin = deps.bins.mkfs[fs];
		const args: string[] =
			fs === "ext4"
				? [
						"-F",
						"-q",
						...(label === "" ? [] : ["-L", label]),
						...(owner === null
							? []
							: ["-E", `root_owner=${owner.uid}:${owner.gid}`]),
						"--",
						path,
					]
				: fs === "exfat"
					? [...(label === "" ? [] : ["-L", label]), path]
					: [
							...(whole ? ["-I"] : []),
							...(label === "" ? [] : ["-n", label.toUpperCase()]),
							"--",
							path,
						];
		await sameMedium();
		const out = await unit(scope, {
			kind: "write",
			file: bin,
			args,
			timeoutMs: 10 * 60_000,
			label: "mkfs",
		});
		if (out.code !== 0)
			throw new NeoError(
				"UNAVAILABLE",
				"The file system could not be made. The drive may be empty now.",
			);
	}

	async function requireTool(fs: DriveFs): Promise<void> {
		const there = await deps.drives.exists?.(deps.bins.mkfs[fs]);
		if (!there)
			throw new NeoError(
				"UNAVAILABLE",
				fs === "ext4"
					? "ext4 cannot be made on this host (install the package e2fsprogs)"
					: fs === "exfat"
						? "exFAT is not installed on this host (package exfatprogs)"
						: "FAT32 is not installed on this host (package dosfstools)",
			);
	}

	/** The partition table program is there (package fdisk; a minimal image may not have it). */
	async function requireSfdisk(): Promise<void> {
		if (!(await deps.drives.exists?.(deps.bins.sfdisk)))
			throw new NeoError(
				"UNAVAILABLE",
				"Partitions cannot be made on this host (install the package fdisk)",
			);
	}

	async function nodeThere(scope: string, path: string): Promise<boolean> {
		const out = await unit(scope, {
			kind: "read",
			file: deps.bins.test,
			args: ["-e", path],
			timeoutMs: 10_000,
			label: "test",
			capture: true,
		});
		return out.code === 0;
	}

	// ---- the operations -----------------------------------------------------------------------------------------------------

	async function mount(args: {
		partition: string;
		driveId: string;
		expect: string;
	}): Promise<{ mountPoint: string }> {
		return exclusive(args.driveId, async () => {
			const { drive, facts, mounts } = await findPinned(
				args.driveId,
				args.expect,
			);
			const sigs = await signatures(args.driveId, drive);
			const adjusted = requireHandleable(drive, facts, sigs);
			const part = partitionOf(adjusted, args.partition);
			if (
				drive.partitions.find((p) => p.path === part.path)?.mountpoints.length
			)
				throw new NeoError("CONFLICT", "That partition is already mounted");
			const sig = sigs.get(part.path);
			const fs = sig?.type ?? null;
			if (fs === null)
				throw new NeoError(
					"INVALID",
					"There is no file system on that partition",
				);
			if (!Object.hasOwn(MOUNTABLE, fs))
				throw new NeoError("INVALID", `neod cannot mount a ${fs} file system`);
			const owner = await neoOwner();
			const options = mountOptions(fs, owner, drive.readOnly);
			await checkMediaRoot();
			const kname = args.partition.slice("/dev/".length);
			const base = mountName(
				sig?.label ?? part.label,
				sig?.uuid ?? part.uuid,
				kname,
			);
			const taken = new Set(
				mounts
					.map((m) => m.mountPoint)
					.filter((m) => underMedia(deps.mediaRoot, m)),
			);
			let mountPoint = "";
			for (let tries = 0; tries < 20; tries += 1) {
				const name = uniqueName(base, (n) =>
					taken.has(join(deps.mediaRoot, n)),
				);
				const candidate = join(deps.mediaRoot, name);
				try {
					await deps.mkdir(candidate);
					mountPoint = candidate;
					break;
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "EEXIST")
						throw new NeoError(
							"UNAVAILABLE",
							"The mount folder could not be made",
						);
					taken.add(candidate);
				}
			}
			if (mountPoint === "")
				throw new NeoError("CONFLICT", "There are too many drives mounted");
			const made = await deps.lstat(mountPoint).catch(() => null);
			if (!made?.isDirectory() || made.uid !== deps.rootUid) {
				await removeFolder(mountPoint);
				throw new NeoError("UNAVAILABLE", "The mount folder is not root's");
			}
			const out = await unit(args.driveId, {
				kind: "mount",
				file: deps.bins.mount,
				args: ["-t", fs, "-o", options, args.partition, mountPoint],
				timeoutMs: 90_000,
				label: "mount",
			});
			if (out.code !== 0) {
				await removeFolder(mountPoint);
				throw new NeoError(
					"UNAVAILABLE",
					"The drive could not be mounted. It may be damaged or in use.",
				);
			}
			// What the host says now, not what the program said. The mount lands in the host's mount
			// namespace; the helper's own /proc/self/mountinfo may not show it (a private root), so ask
			// outside the sandbox like every other read.
			const again = await readFresh(args.driveId);
			const nowPart = again.list.drives
				.find((d) => d.id === args.driveId)
				?.partitions.find((p) => p.path === args.partition);
			if (!nowPart?.mountpoints.includes(mountPoint))
				throw new NeoError("UNAVAILABLE", "The drive did not mount");
			return { mountPoint };
		});
	}

	async function unmount(args: {
		partition: string;
		driveId: string;
		expect: string;
	}): Promise<{ ok: true }> {
		return exclusive(args.driveId, async () => {
			const { drive, facts } = await findPinned(args.driveId, args.expect);
			const sigs = await signatures(args.driveId, drive);
			requireHandleable(drive, facts, sigs, true);
			const part = partitionOf(drive, args.partition);
			const ours = part.mountpoints.filter((m) =>
				underMedia(deps.mediaRoot, m),
			);
			if (ours.length === 0)
				throw new NeoError("INVALID", "neod did not mount that partition");
			await unmountAll(args.driveId, ours);
			return { ok: true as const };
		});
	}

	async function eject(args: {
		driveId: string;
		expect: string;
	}): Promise<{ poweredOff: boolean }> {
		return exclusive(args.driveId, async () => {
			const { drive, facts } = await findPinned(args.driveId, args.expect);
			const sigs = await signatures(args.driveId, drive);
			requireHandleable(drive, facts, sigs, true);
			for (const part of drive.partitions)
				await unmountAll(args.driveId, part.mountpoints);
			// Whatever is still waiting in the cache of the device goes to it before it is switched off.
			await unit(args.driveId, {
				kind: "write",
				file: deps.bins.blockdev,
				args: ["--flushbufs", drive.path],
				timeoutMs: 60_000,
				label: "blockdev",
			});
			const kname = drive.path.slice("/dev/".length);
			if (!KNAME.test(kname) || !(await deps.canPowerOff(kname)))
				return { poweredOff: false };
			const off = await unit(args.driveId, {
				kind: "write",
				file: deps.bins.tee,
				args: [`/sys/block/${kname}/device/delete`],
				stdin: "1\n",
				timeoutMs: 60_000,
				label: "tee",
			});
			if (off.code !== 0)
				throw new NeoError(
					"UNAVAILABLE",
					"The drive could not be switched off",
				);
			return { poweredOff: true };
		});
	}

	async function format(args: {
		target: string;
		driveId: string;
		expect: string;
		fs: DriveFs;
		label: string;
	}): Promise<{ ok: true }> {
		return exclusive(args.driveId, async () => {
			// The schema refuses these already; mkfs.fat fails on a dot AFTER wipefs, so the helper checks again before it writes.
			requireLabel(args.fs, args.label);
			await deps.hostBusy();
			const { drive, facts } = await findPinned(args.driveId, args.expect);
			const sameMedium = await kit.sameMedium(drive);
			const whole = args.target === drive.path;
			if (!whole) partitionOf(drive, args.target);
			const sigs = await signatures(args.driveId, drive);
			requireChangeable(drive, facts, sigs);
			await requireTool(args.fs);
			const owner = await neoOwner();
			await recheck(args.driveId, drive, sigs);
			await kit.requireUnheld(args.driveId, drive);
			await mkfs(
				args.driveId,
				args.target,
				args.fs,
				args.label,
				whole,
				owner,
				sameMedium,
			);
			return { ok: true as const };
		});
	}

	async function partition(args: {
		driveId: string;
		expect: string;
		table: "gpt";
		parts: { sizeBytes: number | "rest"; fs: DriveFs; label: string }[];
	}): Promise<{
		partitions: {
			path: string;
			sizeBytes: number;
			fs: DriveFs;
			label: string;
		}[];
	}> {
		return exclusive(args.driveId, async () => {
			for (const p of args.parts) requireLabel(p.fs, p.label);
			await deps.hostBusy();
			const { drive, facts } = await findPinned(args.driveId, args.expect);
			const sameMedium = await kit.sameMedium(drive);
			const sigs = await signatures(args.driveId, drive);
			requireChangeable(drive, facts, sigs);
			const fit = partitionFit(drive.sizeBytes, args.parts);
			if (!fit.ok) throw new NeoError("INVALID", fit.reason);
			await requireSfdisk();
			for (const p of args.parts) await requireTool(p.fs);
			const owner = await neoOwner();
			// The new table's id.
			const tableId = randomUUID();
			const script = buildSfdiskScript(
				fit.sizes,
				args.parts.map((p) => p.fs),
				tableId,
			);
			await recheck(args.driveId, drive, sigs);
			await kit.requireUnheld(args.driveId, drive);
			await sameMedium();
			const written = await unit(args.driveId, {
				kind: "write",
				file: deps.bins.sfdisk,
				args: [
					"--wipe",
					"always",
					"--wipe-partitions",
					"always",
					"--",
					drive.path,
				],
				stdin: script,
				timeoutMs: 120_000,
				label: "sfdisk",
			});
			if (written.code !== 0)
				throw new NeoError(
					"UNAVAILABLE",
					"The partition table could not be written. The drive may be empty now.",
				);
			await unit(args.driveId, {
				kind: "write",
				file: deps.bins.udevadm,
				args: ["settle", "--timeout=15"],
				timeoutMs: 30_000,
				label: "udevadm",
			});
			// The kernel knows the new partitions; read again to find their names.
			let made: DrivePartition[] | undefined;
			for (let attempt = 0; attempt < 10 && !made; attempt += 1) {
				const again = await readFresh(args.driveId);
				const found = again.list.drives.find((d) => d.id === args.driveId);
				if (
					found?.partitions.length === args.parts.length &&
					(await kit.tableIdOf(args.driveId, found.path)) === tableId
				)
					made = found.partitions.slice().sort((a, b) => a.number - b.number);
				else await deps.sleep(1000);
			}
			if (!made || made.some((p, i) => p.number !== i + 1))
				throw new NeoError(
					"UNAVAILABLE",
					"The new partitions did not appear. Unplug the drive and plug it in again.",
				);
			const result: {
				path: string;
				sizeBytes: number;
				fs: DriveFs;
				label: string;
			}[] = [];
			for (const [i, spec] of args.parts.entries()) {
				const target = made[i] as DrivePartition;
				let there = false;
				for (let attempt = 0; attempt < 10 && !there; attempt += 1) {
					there = await nodeThere(args.driveId, target.path);
					if (!there) await deps.sleep(1000);
				}
				if (!there)
					throw new NeoError(
						"UNAVAILABLE",
						"The new partitions did not appear. Unplug the drive and plug it in again.",
					);
				await mkfs(
					args.driveId,
					target.path,
					spec.fs,
					spec.label,
					false,
					owner,
					sameMedium,
				);
				result.push({
					path: target.path,
					sizeBytes: target.sizeBytes,
					fs: spec.fs,
					label: spec.label,
				});
			}
			return { partitions: result };
		});
	}

	return {
		ops: {
			"drive.mount": mount,
			"drive.unmount": unmount,
			"drive.eject": eject,
			"drive.format": format,
			"drive.partition": partition,
		} satisfies Partial<Handlers>,
		unitNames: [],
	};
}
