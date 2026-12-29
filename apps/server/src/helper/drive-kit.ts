import { createHash } from "node:crypto";
import {
	type DataSlot,
	DRIVE_CHANGED_MESSAGE,
	type Drive,
	type DriveList,
	type DrivePartition,
	type DriveUse,
	driveLayoutDigest,
	NeoError,
} from "@neo/shared";
import type { MountInfoEntry } from "../mountinfo.js";
import { type DriveFacts, eligibility } from "./drive-eligibility.js";
import {
	analyse,
	cleanText,
	DRIVES_FIXED,
	type DrivesDeps,
	POOL_FS,
	type RawHost,
	readHost,
} from "./drives.js";
import type { RunChild } from "./limits.js";

// What every destructive operation on a drive does before it writes, in one place: the drive operations (drive-ops.ts) and the
// data disks (data-disks.ts) read the host, find the drive, probe it and judge it the same way, and share the one lock per drive.

/** Signatures that put a partition into a bigger thing, whatever the (possibly stale) cache says. */
const LVM_TYPES = new Set(["LVM2_member"]);
const RAID_TYPES = new Set([
	"linux_raid_member",
	"ddf_raid_member",
	"isw_raid_member",
]);

export interface DriveKitDeps {
	/** The reading of the host; its `run` is not used: reads go through `run` below, outside the sandbox. */
	drives: DrivesDeps;
	/** Starts systemd-run. */
	run: RunChild;
	bins: {
		systemdRun: string;
		blkid: string;
		test: string;
		od: string;
		wipefs: string;
	};
}

export type Signature = ReturnType<typeof parseBlkid> & {
	/** A member of a file system over several devices, which the signature alone does not say. */
	pool?: boolean;
};
export type Signatures = Map<string, Signature>;

/** A btrfs that says it spans more than one device (or does not say), in the types `withSignatures` reads. */
const BTRFS_POOL = "btrfs-pool";
/** Where a btrfs superblock says how many devices its file system has (8 bytes at 136 of the superblock at 64 KiB). */
const BTRFS_DEVICES_AT = "65672";

/** `KEY=VALUE` lines of `blkid -o export`: the keys of interest, each value without control characters and cut short. */
export function parseBlkid(text: string): {
	type: string | null;
	label: string | null;
	uuid: string | null;
	pttype: string | null;
	ptuuid: string | null;
} {
	const out: Record<string, string> = {};
	for (const line of text.split("\n").slice(0, 64)) {
		const eq = line.indexOf("=");
		if (eq < 1) continue;
		const key = line.slice(0, eq);
		if (!/^[A-Z_]{1,24}$/.test(key)) continue;
		const value = cleanText(line.slice(eq + 1), 128);
		if (value !== null) out[key] = value;
	}
	return {
		type: out.TYPE ?? null,
		label: out.LABEL ?? null,
		uuid: out.UUID ?? null,
		pttype: out.PTTYPE ?? null,
		ptuuid: out.PTUUID ?? null,
	};
}

/** The drive with the uses its signatures show (an LVM or RAID member the cache did not know about). */
export function withSignatures(
	drive: Drive,
	types: ReadonlyMap<string, string | null>,
): Drive {
	const added = new Set<DriveUse>();
	const partitions = drive.partitions.map((p): DrivePartition => {
		const type = types.get(p.path) ?? null;
		const uses = new Set<DriveUse>(p.use);
		if (type !== null && LVM_TYPES.has(type)) uses.add("lvm");
		if (type !== null && RAID_TYPES.has(type)) uses.add("raid");
		if (type !== null && (POOL_FS.has(type) || type === BTRFS_POOL))
			uses.add("pool");
		for (const u of uses) added.add(u);
		return { ...p, use: [...uses] };
	});
	const whole = types.get(drive.path) ?? null;
	if (whole !== null && LVM_TYPES.has(whole)) added.add("lvm");
	if (whole !== null && RAID_TYPES.has(whole)) added.add("raid");
	if (whole !== null && (POOL_FS.has(whole) || whole === BTRFS_POOL))
		added.add("pool");
	return {
		...drive,
		partitions,
		use: [...new Set<DriveUse>([...drive.use, ...added])],
	};
}

export const typesOf = (sigs: Signatures): Map<string, string | null> =>
	new Map([...sigs].map(([p, s]) => [p, s.pool ? BTRFS_POOL : s.type]));

export const lockMessage = (reason: string | null): string =>
	reason ?? "This drive cannot be changed";

export interface Fresh {
	raw: RawHost;
	drive: Drive;
	facts: DriveFacts;
	mounts: readonly MountInfoEntry[];
}

/**
 * The properties of a unit whose program reads what is on a stranger's disk, as root: nothing of the host to write, only the
 * devices named (to read), no capability, and a bound on its memory.
 */
export const readerSandbox = (devices: string): string[] => [
	"ProtectSystem=strict",
	"DevicePolicy=closed",
	`DeviceAllow=${devices} r`,
	"CapabilityBoundingSet=",
	"MemoryMax=50%",
];

const ANOTHER =
	"Another change to this drive is running. Wait until it is done.";

export interface UnitCall {
	/** A mount must happen in the host's own mount namespace, so a unit that mounts has no sandbox that would make a namespace. */
	kind: "read" | "write" | "mount";
	file: string;
	args: string[];
	stdin?: string;
	timeoutMs: number;
	maxOutputBytes?: number;
	label: string;
	/** The program's standard output comes back (a read); else it goes to the journal. */
	capture?: boolean;
	/** With `capture`: also this many bytes of its standard error. No property of the unit can put it anywhere else. */
	stderrBytes?: number;
	/** Further properties of the unit. */
	properties?: string[];
	/** How the unit's name begins, for one that is looked for later. */
	prefix?: string;
}

/** The key of the operations on a data disk's place. */
export const slotKey = (slot: DataSlot): string => `slot:${slot}`;
/** What a copy to a data disk holds, with the name of the machine behind it: only what takes the disk out of use waits for it. */
export const copyKey = (slot: DataSlot): string => `copy:${slot}`;

export function createDriveKit(
	deps: DriveKitDeps,
	/** Shared by the modules that change drives, so one drive is never changed by two of them at once. */
	busy: Set<string> = new Set(),
) {
	let seq = 0;
	const epoch = Date.now().toString(36);

	/** Runs a program in a transient unit outside this helper's sandbox and waits for it. */
	async function unit(
		scope: string,
		call: UnitCall,
	): Promise<{ code: number | null; stdout: string; stderr?: string }> {
		seq += 1;
		const hash = createHash("sha256").update(scope).digest("hex").slice(0, 10);
		const name = `${call.prefix ?? "neo-drive"}-${hash}-${epoch}-${seq}`;
		const sandbox =
			call.kind === "mount"
				? ["NoNewPrivileges=yes"]
				: [
						"NoNewPrivileges=yes",
						"PrivateNetwork=yes",
						"ProtectHome=yes",
						"PrivateTmp=yes",
					];
		const props = [
			...sandbox,
			...(call.properties ?? []),
			`RuntimeMaxSec=${Math.ceil(call.timeoutMs / 1000)}`,
			...(call.stdin === undefined
				? []
				: [
						"StandardInput=data",
						`StandardInputData=${Buffer.from(call.stdin, "utf8").toString("base64")}`,
					]),
		];
		const out = await deps.run({
			file: deps.bins.systemdRun,
			args: [
				"--no-ask-password",
				"--quiet",
				call.capture ? "--pipe" : "--wait",
				"--collect",
				`--unit=${name}`,
				"--description=neod drive operation",
				...props.map((p) => `--property=${p}`),
				"--",
				call.file,
				...call.args,
			],
			timeoutMs: call.timeoutMs + 10_000,
			maxOutputBytes: call.maxOutputBytes ?? 4096,
			...(call.stderrBytes ? { stderrBytes: call.stderrBytes } : {}),
			label: call.label,
		});
		return out;
	}

	/** The fresh read of the host: lsblk and pvs run outside the sandbox, everything else is read as before. */
	async function readFresh(
		scope: string,
	): Promise<{ raw: RawHost; list: DriveList; facts: DriveFacts }> {
		const outside: RunChild = async (call) => {
			if (call.file !== DRIVES_FIXED.lsblk && call.file !== DRIVES_FIXED.pvs)
				throw new NeoError("INTERNAL", "That program may not run here");
			return unit(scope, {
				kind: "read",
				file: call.file,
				args: call.args,
				timeoutMs: call.timeoutMs,
				maxOutputBytes: call.maxOutputBytes,
				label: call.label,
				capture: true,
			});
		};
		const raw = await readHost({ ...deps.drives, run: outside });
		const { list, facts } = analyse(raw);
		return { raw, list, facts };
	}

	/** `blkid -p` of one device, outside the sandbox: its signature, whatever the cache says. */
	async function probe(scope: string, path: string): Promise<Signature> {
		const out = await unit(scope, {
			kind: "read",
			file: deps.bins.blkid,
			args: ["-p", "-o", "export", "--", path],
			properties: readerSandbox(path),
			timeoutMs: 20_000,
			maxOutputBytes: 8192,
			label: "blkid",
			capture: true,
		});
		// 2: nothing found (a blank drive); anything else but 0 is a failure to look.
		if (out.code === 2) return parseBlkid("");
		if (out.code !== 0)
			throw new NeoError("UNAVAILABLE", "neod could not read that drive");
		return parseBlkid(out.stdout);
	}

	/**
	 * The id of the partition table, read from the drive: what `lsblk` shows comes from a list that may be behind. Null
	 * where it cannot be read.
	 */
	async function tableIdOf(
		scope: string,
		path: string,
	): Promise<string | null> {
		try {
			return (await probe(scope, path)).ptuuid?.toLowerCase() ?? null;
		} catch (error) {
			if (error instanceof NeoError) return null;
			throw error;
		}
	}

	/** The drive of a fingerprint in a fresh read. */
	async function find(driveId: string): Promise<Fresh> {
		const { raw, list, facts } = await readFresh(driveId);
		const drive = list.drives.find((d) => d.id === driveId);
		if (!drive)
			throw new NeoError(
				"NOT_FOUND",
				"That drive is not there any more. Look at the list again.",
			);
		return { raw, drive, facts, mounts: raw.mounts };
	}

	/**
	 * The drive the owner looked at: the one of the id whose layout digest is `expect`. The id alone does not tell media apart (a
	 * card reader keeps its serial and its `/dev` name when the card is swapped, so card B of the same size would be handled in
	 * place of card A). A call without a digest is never "the same".
	 */
	async function findPinned(
		driveId: string,
		expect: string | undefined,
	): Promise<Fresh> {
		const found = await find(driveId);
		if (driveLayoutDigest(found.drive) !== expect)
			throw new NeoError("CONFLICT", DRIVE_CHANGED_MESSAGE);
		return found;
	}

	const partitionOf = (drive: Drive, path: string): DrivePartition => {
		const found = drive.partitions.find((p) => p.path === path);
		if (!found)
			throw new NeoError("INVALID", "That partition is not on that drive");
		return found;
	};

	/** Probes the signatures of the drive and every partition. */
	async function signatures(scope: string, drive: Drive): Promise<Signatures> {
		const paths = [drive.path, ...drive.partitions.map((p) => p.path)];
		const all: Signatures = new Map();
		for (const path of [...new Set(paths)]) {
			const found = await probe(scope, path);
			all.set(
				path,
				found.type === "btrfs" && !(await oneDevice(scope, path))
					? { ...found, pool: true }
					: found,
			);
		}
		return all;
	}

	async function oneDevice(scope: string, path: string): Promise<boolean> {
		const out = await unit(scope, {
			kind: "read",
			file: deps.bins.od,
			args: [
				"-A",
				"n",
				"-t",
				"u8",
				"-j",
				BTRFS_DEVICES_AT,
				"-N",
				"8",
				"--",
				path,
			],
			timeoutMs: 20_000,
			label: "od",
			properties: readerSandbox(path),
			capture: true,
		});
		return out.code === 0 && out.stdout.trim() === "1";
	}

	/** Refuses a drive that cannot be opened for one program alone; `--no-act` writes nothing. */
	async function requireUnheld(scope: string, drive: Drive): Promise<void> {
		const out = await unit(scope, {
			kind: "write",
			file: deps.bins.wipefs,
			args: ["--all", "--no-act", "--", drive.path],
			timeoutMs: 60_000,
			label: "wipefs",
		});
		if (out.code !== 0)
			throw new NeoError(
				"CONFLICT",
				"Something is using this drive. Close it there and try again.",
			);
	}

	/** A drive neo may change (format, partition): the rule of the page, applied to what was just read and probed. */
	function requireChangeable(
		drive: Drive,
		facts: DriveFacts,
		sigs: Signatures,
	): void {
		const verdict = eligibility(withSignatures(drive, typesOf(sigs)), facts);
		if (!verdict.changeable)
			throw new NeoError("CONFLICT", lockMessage(verdict.lockedReason));
	}

	/**
	 * Right before the write: the drive is read once more and must be the same one (same name, same partitions, same sizes) and
	 * still changeable, so a drive swapped or changed since the first look is not written to. `without` leaves out what the
	 * operation itself has on the drive (the volume of a data disk it opened).
	 */
	async function recheck(
		driveId: string,
		before: Drive,
		sigs: Signatures,
		without: (drive: Drive) => Drive = (drive) => drive,
	): Promise<void> {
		const again = await find(driveId);
		// The same digest the owner's page pinned: also the table id and the partition UUIDs, so a swap in this window shows.
		if (driveLayoutDigest(again.drive) !== driveLayoutDigest(before))
			throw new NeoError(
				"CONFLICT",
				"The drive changed while neod was getting ready. Look at it again.",
			);
		requireChangeable(without(again.drive), again.facts, sigs);
	}

	/** The kernel's count of media of the drive; the returned check compares it. */
	async function sameMedium(drive: Drive): Promise<() => Promise<void>> {
		const kname = drive.path.slice("/dev/".length);
		const read = async (): Promise<string> => {
			const text = await deps.drives.readText(
				`${DRIVES_FIXED.sysBlock}/${kname}/diskseq`,
				64,
			);
			const count = text?.trim() ?? "";
			if (!/^\d{1,20}$/.test(count))
				throw new NeoError("UNAVAILABLE", "neod could not look at that drive");
			return count;
		};
		const first = await read();
		return async () => {
			if ((await read()) !== first)
				throw new NeoError(
					"CONFLICT",
					"The drive changed while neod was working on it. Look at it again.",
				);
		};
	}

	/** Refuses while an operation runs under this key or one below it. */
	function requireFree(key: string): void {
		if ([...busy].some((k) => k === key || k.startsWith(`${key}:`)))
			throw new NeoError(
				"CONFLICT",
				key.startsWith("copy:")
					? "The disk of a machine is being copied to this disk. Wait until that is done."
					: ANOTHER,
			);
	}

	/** One operation per drive (or per other key, a data disk's slot) at a time. */
	async function exclusive<T>(key: string, run: () => Promise<T>): Promise<T> {
		if (busy.has(key)) throw new NeoError("CONFLICT", ANOTHER);
		busy.add(key);
		try {
			return await run();
		} finally {
			busy.delete(key);
		}
	}

	return {
		unit,
		readFresh,
		probe,
		find,
		findPinned,
		partitionOf,
		signatures,
		requireChangeable,
		recheck,
		sameMedium,
		requireUnheld,
		tableIdOf,
		exclusive,
		requireFree,
	};
}

export type DriveKit = ReturnType<typeof createDriveKit>;
