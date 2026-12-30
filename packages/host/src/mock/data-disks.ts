import { readFileSync } from "node:fs";
import {
	DATA_FOLDER_THERE,
	DATA_SLOTS,
	type DataDiskAttachArgs,
	type DataDiskAttachResult,
	type DataDiskEjectArgs,
	type DataDiskEraseArgs,
	type DataDiskEraseResult,
	type DataDiskFolderArgs,
	type DataDiskFs,
	type DataDiskHeaderArgs,
	type DataDiskHeaderResult,
	DataDiskKeepProblem,
	type DataDiskPeekArgs,
	type DataDiskPeekResult,
	type DataDiskRestoreArgs,
	type DataDiskStatus,
	type DataDiskUnlockArgs,
	type DataDiskUnlockResult,
	type DataSlot,
	type Drive,
	type DrivePartition,
	dataDiskPath,
	driveLayoutDigest,
	NeoError,
} from "@neo/shared";

// The data disks of the mock host: the helper's `datadisk.*` on the mock drive list. The rules are the real helper's,
// simplified, with the same refusals in the same words. Nothing here touches a device or a folder.

const GIB = 1000 ** 3;
const MIB = 2 ** 20;

/** What the files of a mock disk are, by the file system's id: what `peek` shows before the owner decides. */
const CONTENTS: Readonly<Record<string, { names: string[]; used: number }>> = {
	"e4b6c1a0-5d2e-4a52-8f0b-2c9d3a7e1003": {
		names: [
			"documents",
			"movies",
			"music",
			"old-mail",
			"photos",
			"scans",
			"vm-2025",
		],
		used: 1200 * GIB,
	},
};

const NO_KEY =
	"This disk is encrypted and this system has no key for it. On the server, run: sudo neo disks use-again";
const ANOTHER_THERE =
	"neod remembers another disk at this place. Choose another place, or connect that disk there.";

/** What the mock keeps of a slot: what a mount unit would hold, and what is on the disk's marker. */
interface Slot {
	uuid: string;
	/** The id of the encrypted volume, which is what the partition shows; null for a plain disk. */
	volume: string | null;
	fsType: DataDiskFs;
	removable: boolean;
	diskId: string | null;
	mounted: boolean;
	/** The owner stopped it: a real host does not connect it by itself. */
	stopped: boolean;
}

/** What can be wrong with a data disk of the mock host. */
export type MockDiskTrouble =
	| "missing"
	| "failed"
	| "read-only"
	| "wrong"
	| "errors"
	| "connecting"
	| "unreadable";
export interface MockDataDiskTroubles {
	slots: ReadonlyMap<DataSlot, MockDiskTrouble>;
	/** What a look at a drive answers instead: why its files cannot be kept, `foreign`, an encrypted disk this system has no key for, or
	 * `things`, a disk with nothing but what neod kept on it. */
	peek: DataDiskKeepProblem | "foreign" | "things" | null;
}

const TROUBLES: readonly string[] = [
	"missing",
	"failed",
	"read-only",
	"wrong",
	"errors",
	"connecting",
	"unreadable",
] satisfies MockDiskTrouble[];

/**
 * The file `NEO_MOCK_DATA_DISKS` names, read again at every look, so that a disk can be pulled out of the mock host while it runs. A line is
 * `disk1 missing` (or another `MockDiskTrouble`) or `peek errors` (a `DataDiskKeepProblem`, `foreign` or `things`). No file: nothing is wrong.
 */
export function readMockDataDisks(
	path: string | undefined,
): MockDataDiskTroubles {
	const slots = new Map<DataSlot, MockDiskTrouble>();
	let peek: MockDataDiskTroubles["peek"] = null;
	let text = "";
	try {
		if (path) text = readFileSync(path, "utf8");
	} catch {
		// not written yet
	}
	for (const line of text.split("\n")) {
		const [what, how = ""] = line.trim().split(/\s+/);
		const slot = DATA_SLOTS.find((s) => s === what);
		if (slot && TROUBLES.includes(how)) slots.set(slot, how as MockDiskTrouble);
		if (what === "peek")
			peek =
				how === "foreign" || how === "things"
					? how
					: (DataDiskKeepProblem.safeParse(how).data ?? null);
	}
	return { slots, peek };
}

export interface MockDriveTable {
	drives: () => Drive[];
	find: (driveId: string, expect: string) => Drive;
	/** Recomputes what the page shows for a drive (mounted, lock). */
	refresh: (drive: Drive) => void;
	/** A lock that stays whatever is mounted; null takes it away. */
	lock: (driveId: string, reason: string | null) => void;
}

export interface MockDataDisks {
	peek(args: DataDiskPeekArgs): DataDiskPeekResult;
	erase(
		args: DataDiskEraseArgs,
		progress?: (p: { step: "erase" | "format" }) => void,
	): Promise<DataDiskEraseResult>;
	attach(
		args: DataDiskAttachArgs,
		progress?: (p: {
			step: "check-files" | "connect" | "protect" | "folder";
		}) => void,
	): Promise<DataDiskAttachResult>;
	unlock(args: DataDiskUnlockArgs): DataDiskUnlockResult;
	start(args: { slot: DataSlot }): { ok: true };
	stop(args: { slot: DataSlot }): { ok: true };
	eject(args: DataDiskEjectArgs): { poweredOff: boolean };
	detach(args: { slot: DataSlot }): { ok: true };
	restore(args: DataDiskRestoreArgs): { ok: true; mounted: boolean };
	folder(args: DataDiskFolderArgs): { ok: true };
	header(args: DataDiskHeaderArgs): DataDiskHeaderResult;
	status(): DataDiskStatus;
}

export function createMockDataDisks(
	table: MockDriveTable,
	opts: {
		stepMs: number;
		encrypted?: boolean;
		/** What is wrong now; default: nothing. */
		troubles?: () => MockDataDiskTroubles;
	},
): MockDataDisks {
	const slots = new Map<DataSlot, Slot>();
	/** The folders of apps' data made so far, by the file system they are on. */
	const appData = new Set<string>();
	/** The marker on each file system neod connected once, by its id: it stays on the disk when the unit goes. */
	const markers = new Map<string, { diskId: string; slot: DataSlot }>();
	const markerOn = (fsUuid: string | null) => {
		const marker = fsUuid === null ? undefined : markers.get(fsUuid);
		return fsUuid !== null && marker ? { ...marker, fsUuid } : null;
	};
	/** What is in each encrypted volume, by its id. */
	const inside = new Map<string, { uuid: string; fsType: DataDiskFs }>();
	/** The volume the key of each place is for, and those this system has any key of: the real helper keeps the old ones. */
	const keys = new Map<DataSlot, string>();
	const known = new Set<string>();
	let made = 0;
	const wait = () =>
		new Promise<void>((resolve) => setTimeout(resolve, opts.stepMs));

	const requireChangeable = (drive: Drive): void => {
		if (!drive.changeable)
			throw new NeoError(
				"CONFLICT",
				drive.lockedReason ?? "This drive cannot be changed",
			);
	};
	const partitionOf = (drive: Drive, path: string): DrivePartition => {
		const found = drive.partitions.find((p) => p.path === path);
		if (!found)
			throw new NeoError("INVALID", "That partition is not on that drive");
		return found;
	};
	const slotAt = (slot: DataSlot): Slot => {
		const found = slots.get(slot);
		if (!found) throw new NeoError("NOT_FOUND", "There is no data disk there");
		return found;
	};
	const troubleAt = (slot: DataSlot): MockDiskTrouble | null =>
		opts.troubles?.().slots.get(slot) ?? null;
	const whereIs = ({ uuid, volume }: Pick<Slot, "uuid" | "volume">) => {
		const shown = volume ?? uuid;
		for (const drive of table.drives()) {
			const part = drive.partitions.find((p) => p.uuid === shown);
			if (part) return { drive, part };
		}
		return null;
	};

	/** The mounts and the lock of the drive a slot is on, as they are now. */
	const apply = (slot: DataSlot, state: Slot): void => {
		const at = whereIs(state);
		if (!at) return;
		const path = dataDiskPath(slot);
		at.part.mountpoints = state.mounted ? [path] : [];
		at.part.usedBytes = state.mounted
			? (CONTENTS[state.uuid]?.used ?? 2 * GIB)
			: null;
		at.drive.use = [
			...at.drive.use.filter((u) => u !== "data-disk"),
			"data-disk",
		];
		table.lock(at.drive.id, "A data disk of neod");
		table.refresh(at.drive);
	};

	const release = (slot: DataSlot, state: Slot): void => {
		const at = whereIs(state);
		slots.delete(slot);
		if (!at) return;
		at.part.mountpoints = [];
		at.part.usedBytes = null;
		at.drive.use = at.drive.use.filter((u) => u !== "data-disk");
		table.lock(at.drive.id, null);
		table.refresh(at.drive);
	};

	return {
		peek({ driveId, expect, partition }) {
			const drive = table.find(driveId, expect);
			requireChangeable(drive);
			if (partition !== null) partitionOf(drive, partition);
			const withFs = drive.partitions.filter((p) => p.fsType !== null);
			const blank = drive.partitions.length === 0 && drive.table === null;
			const part =
				partition !== null
					? partitionOf(drive, partition)
					: withFs.length === 1
						? withFs[0]
						: undefined;
			const nothingRead: DataDiskPeekResult = {
				blank,
				partitions: withFs.map((p) => p.path),
				partition: part?.path ?? null,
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
				cannotKeep: !blank && withFs.length === 0 ? "type" : null,
				encrypts: opts.encrypted === true,
			};
			if (!part) return nothingRead;
			const found = {
				...nothingRead,
				fsType: part.fsType,
				label: part.label,
				uuid: part.uuid,
				sizeBytes: part.sizeBytes,
				marker: markerOn(part.uuid),
				neod: [...appData].some((made) => made.startsWith(`${part.uuid}/`))
					? ["apps" as const]
					: null,
			};
			const instead = opts.troubles?.().peek ?? null;
			if (instead === "foreign" || instead === "key-here")
				return {
					...found,
					fsType: "crypto_LUKS",
					label: null,
					marker: null,
					cannotKeep: instead === "foreign" ? "type" : instead,
				};
			if (instead === "things")
				return {
					...found,
					usedBytes: 40 * GIB,
					empty: true,
					neod: ["apps", "machines"],
				};
			if (instead !== null) return { ...found, cannotKeep: instead };
			if (part.fsType === "crypto_LUKS" && known.has(part.uuid ?? ""))
				return { ...found, marker: null, cannotKeep: "key-here" };
			if (part.fsType !== "ext4" && part.fsType !== "xfs")
				return { ...found, cannotKeep: "type" };
			const contents = part.uuid ? CONTENTS[part.uuid] : undefined;
			return {
				...found,
				usedBytes: contents?.used ?? 0,
				entries: contents?.names ?? [],
				empty: (contents?.names.length ?? 0) === 0,
			};
		},

		async erase({ driveId, expect, slot, holdsFiles, label }, progress) {
			if (slots.has(slot))
				throw new NeoError(
					"CONFLICT",
					"That place is taken by another data disk",
				);
			const drive = table.find(driveId, expect);
			requireChangeable(drive);
			if (!holdsFiles && (drive.partitions.length > 0 || drive.table !== null))
				throw new NeoError(
					"CONFLICT",
					"This drive is not empty. Look at it again.",
				);
			progress?.({ step: "erase" });
			await wait();
			made += 1;
			const uuid = `00000000-0000-4000-8000-${made.toString(16).padStart(12, "0")}`;
			const path = `${drive.path}${/\d$/.test(drive.path) ? "p" : ""}1`;
			// the new table first, as on a real drive: a cut here leaves a partition with no file system
			const part = {
				path,
				number: 1,
				start: MIB,
				sizeBytes: drive.sizeBytes - 2 * MIB,
				fsType: null as string | null,
				label: null as string | null,
				uuid: null as string | null,
				mountpoints: [],
				usedBytes: null,
				use: [],
			};
			drive.table = "gpt";
			drive.tableId = uuid;
			drive.partitions = [part];
			drive.use = [];
			table.refresh(drive);
			progress?.({ step: "format" });
			await wait();
			if (opts.encrypted) {
				const volume = uuid.replace(/^0/, "e");
				inside.set(volume, { uuid, fsType: "ext4" });
				keys.set(slot, volume);
				known.add(volume);
				Object.assign(part, { fsType: "crypto_LUKS", uuid: volume });
			} else
				Object.assign(part, {
					fsType: "ext4",
					label: label === "" ? "neod-data" : label,
					uuid,
				});
			table.refresh(drive);
			return {
				partition: path,
				uuid,
				driveId,
				expect: driveLayoutDigest(drive),
				encrypted: opts.encrypted === true,
				headerMissed: false,
			};
		},

		async attach(args, progress) {
			if (slots.has(args.slot))
				throw new NeoError(
					"CONFLICT",
					"That place is taken by another data disk",
				);
			const drive = table.find(args.driveId, args.expect);
			requireChangeable(drive);
			const part = partitionOf(drive, args.partition);
			const volume = part.fsType === "crypto_LUKS" ? part.uuid : null;
			if (volume !== null && !known.has(volume))
				throw new NeoError("CONFLICT", NO_KEY);
			const found = volume === null ? part : inside.get(volume);
			if (found?.fsType !== "ext4" && found?.fsType !== "xfs")
				throw new NeoError(
					"INVALID",
					"neod can keep disks that were made for Linux",
				);
			if (found.uuid !== args.uuid)
				throw new NeoError(
					"CONFLICT",
					"The disk changed since you looked at it. Look at it again.",
				);
			const fsType = found.fsType;
			const marker = markers.get(args.uuid);
			if (marker && marker.diskId !== args.diskId && !args.takeOver)
				throw new NeoError(
					"CONFLICT",
					"This disk was a data disk of another neod. Look at it again.",
				);
			for (const step of [
				"check-files",
				"protect",
				"connect",
				"folder",
			] as const) {
				progress?.({ step });
				await wait();
			}
			if (volume !== null) keys.set(args.slot, volume);
			const state: Slot = {
				uuid: args.uuid,
				volume,
				fsType,
				removable: drive.removable,
				diskId: args.diskId,
				mounted: true,
				stopped: false,
			};
			slots.set(args.slot, state);
			markers.set(args.uuid, { diskId: args.diskId, slot: args.slot });
			apply(args.slot, state);
			return {
				fsType,
				removable: drive.removable,
				encrypted: volume !== null,
			};
		},

		unlock({ driveId, expect, partition, slot, fits }) {
			if (slots.has(slot))
				throw new NeoError(
					"CONFLICT",
					"That place is taken by another data disk",
				);
			const drive = table.find(driveId, expect);
			requireChangeable(drive);
			const part = partitionOf(drive, partition);
			const found = part.uuid === null ? undefined : inside.get(part.uuid);
			if (part.fsType !== "crypto_LUKS" || !found)
				throw new NeoError("INVALID", "That partition is not encrypted");
			if (!known.has(part.uuid ?? ""))
				throw new NeoError(
					"CONFLICT",
					"This system has no key for this disk. On the server, run: sudo neo disks use-again",
				);
			if ("only" in fits && fits.only !== found.uuid)
				throw new NeoError("CONFLICT", ANOTHER_THERE);
			if ("not" in fits && fits.not.includes(found.uuid))
				throw new NeoError(
					"CONFLICT",
					"neod remembers this disk at another place (sudo neo disks list). Use that place.",
				);
			return { ...found, marker: markerOn(found.uuid) };
		},

		start({ slot }) {
			const state = slotAt(slot);
			const trouble = troubleAt(slot);
			if (!whereIs(state) || trouble === "missing")
				throw new NeoError(
					"UNAVAILABLE",
					"The disk did not mount. Check that it is connected.",
				);
			if (trouble !== null) {
				state.stopped = false;
				throw new NeoError(
					"UNAVAILABLE",
					"The disk did not mount, although it is there. It may have errors. The next start of the server tries it again.",
				);
			}
			state.mounted = true;
			state.stopped = false;
			apply(slot, state);
			return { ok: true };
		},

		stop({ slot }) {
			const state = slotAt(slot);
			state.mounted = false;
			state.stopped = true;
			apply(slot, state);
			return { ok: true };
		},

		eject({ slot, driveId, expect }) {
			const state = slotAt(slot);
			const drive = table.find(driveId, expect);
			if (!drive.removable)
				throw new NeoError("CONFLICT", "Only a removable drive can be ejected");
			if (whereIs(state)?.drive !== drive)
				throw new NeoError("CONFLICT", "That disk is not on this drive");
			state.mounted = false;
			apply(slot, state);
			return { poweredOff: true };
		},

		detach({ slot }) {
			release(slot, slotAt(slot));
			return { ok: true };
		},

		restore({ slot, uuid, fsType, removable, encrypted }) {
			const existing = slots.get(slot);
			if (existing && existing.uuid !== uuid)
				throw new NeoError(
					"CONFLICT",
					"That place is taken by another data disk",
				);
			const volume = encrypted ? (keys.get(slot) ?? null) : null;
			if (encrypted && volume === null) throw new NeoError("CONFLICT", NO_KEY);
			if (volume !== null && inside.get(volume)?.uuid !== uuid)
				throw new NeoError("CONFLICT", ANOTHER_THERE);
			const state: Slot = existing ?? {
				uuid,
				volume,
				fsType,
				removable,
				diskId: markers.get(uuid)?.diskId ?? null,
				mounted: false,
				stopped: false,
			};
			state.mounted = whereIs(state) !== null;
			slots.set(slot, state);
			apply(slot, state);
			return { ok: true, mounted: state.mounted };
		},

		folder({ slot, app }) {
			if (!slotAt(slot).mounted)
				throw new NeoError("UNAVAILABLE", "The disk is not there");
			if (app) {
				const made = `${slotAt(slot).uuid}/${app.stack}/${app.data}`;
				if (appData.has(made))
					throw new NeoError("CONFLICT", DATA_FOLDER_THERE);
				appData.add(made);
			}
			return { ok: true };
		},

		header({ slot, share }) {
			if (slotAt(slot).volume === null)
				throw new NeoError("INVALID", "That disk is not encrypted");
			return { here: true, shared: share !== null, olderLeft: false };
		},

		status() {
			return {
				slots: DATA_SLOTS.flatMap((slot) => {
					const state = slots.get(slot);
					const trouble = troubleAt(slot);
					if (!state || trouble === "unreadable") return [];
					const at = trouble === "missing" ? null : whereIs(state);
					const total = at?.part.sizeBytes ?? null;
					// a disk that comes back is connected by `start`, as on a real host
					if (
						trouble !== null &&
						trouble !== "read-only" &&
						trouble !== "wrong" &&
						trouble !== "errors"
					)
						state.mounted = false;
					const mounted = state.mounted && at !== null;
					const unread = mounted && trouble === "errors";
					return [
						{
							slot,
							uuid: state.uuid,
							fsType: state.fsType,
							removable: state.removable,
							unit: mounted
								? "active"
								: trouble === "connecting"
									? "activating"
									: trouble === "failed"
										? "failed"
										: "inactive",
							result: trouble === "failed" ? "exit-code" : "success",
							comesBack: !state.stopped,
							present: at !== null,
							encrypted: state.volume !== null,
							locked: state.volume !== null && at !== null && !mounted,
							driveId: at?.drive.id ?? null,
							mounted,
							ours: mounted && trouble !== "wrong",
							readOnly: mounted && trouble === "read-only",
							markerDiskId: mounted && !unread ? state.diskId : null,
							...(unread ? { markerUnread: true as const } : {}),
							markerFits:
								mounted && !unread && markers.get(state.uuid)?.slot === slot,
							totalBytes: mounted ? total : null,
							freeBytes:
								mounted && total !== null
									? Math.max(0, total - (at?.part.usedBytes ?? 0))
									: null,
						},
					];
				}),
				unreadable: DATA_SLOTS.filter(
					(slot) => slots.has(slot) && troubleAt(slot) === "unreadable",
				),
			};
		},
	};
}
