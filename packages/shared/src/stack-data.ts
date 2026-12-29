import { z } from "zod";
import { fnv1a } from "./backup-paths.js";
import {
	DATA_DISK_FOLDER,
	DATA_DISKS_ROOT,
	type DataSlot,
	dataDiskPath,
} from "./data-disks.js";
import { MachinePlace, MachinePlaceView } from "./machines.js";
import { StackId, StackName } from "./stack-names.js";

// The place of an app's data: the system disk, or a data disk. What counts as data is one named volume of the compose file, or one
// folder inside the stack's own folder that a container has. On a data disk each lies in a folder of its own,
// `/srv/disks/<slot>/neod/apps/<stack>/<name>`; for Docker it is a volume bound to that folder, which neod writes into its override.
// Nothing here takes a path from a request: a request names a stack, a place and the ids below.

export const StackDataPlace = MachinePlace;
export type StackDataPlace = z.infer<typeof StackDataPlace>;

export const StackDataKind = z.enum(["volume", "folder"]);
export type StackDataKind = z.infer<typeof StackDataKind>;

const ID = "(?:vol|dir)-[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?-[0-9a-f]{8}";
/** One piece of an app's data: what it is, the end of its name, and a hash of the whole name. */
export const StackDataId = z.string().regex(new RegExp(`^${ID}$`));
export type StackDataId = z.infer<typeof StackDataId>;
/** The folder of one copy of it on a data disk: the id and a number, so that a later copy never meets an older one. */
export const StackDataFolder = z
	.string()
	.regex(new RegExp(`^${ID}\\.[1-9][0-9]{0,2}$`));
export type StackDataFolder = z.infer<typeof StackDataFolder>;

/** The most copies of one piece neod keeps names for. */
export const STACK_DATA_COPIES = 999;

/** `key`: the name of the volume in the compose file, or the folder's path inside the stack's folder. */
export function stackDataId(kind: StackDataKind, key: string): StackDataId {
	const slug = key
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.slice(-32)
		// one hyphen at each end is all there can be
		.replace(/^-|-$/g, "");
	const what = kind === "volume" ? "vol" : "dir";
	return `${what}-${slug === "" ? "data" : slug}-${fnv1a(`${kind}:${key}`)}`;
}

/** The volume Docker knows copy `n` by. It says the app and the data first, for whoever reads Docker's own list. */
export function stackDataVolume(
	stack: string,
	id: StackDataId,
	place: StackDataPlace,
	n: number,
): string {
	const slug = id.slice(4, -9);
	const hash = id.slice(-8);
	return `${`${stack}_${slug}`.slice(0, 44)}.${hash}.${place}.${n}`;
}

/** The hash of the data a volume named by `stackDataVolume` is, the same in every place; null for any other volume. */
export const stackDataVolumeHash = (volume: string): string | null =>
	/\.([0-9a-f]{8})\.(?:system|disk[1-8])\.[1-9][0-9]{0,2}$/.exec(volume)?.[1] ??
	null;

/** The folder of the apps' data on a data disk (`DATA_DISK_SUBFOLDERS`). */
export const STACK_DATA_FOLDER = "apps";
export const stackDataRoot = (slot: DataSlot): string =>
	`${dataDiskPath(slot)}/${DATA_DISK_FOLDER}/${STACK_DATA_FOLDER}`;
export const stackDataPath = (
	slot: DataSlot,
	stack: string,
	folder: StackDataFolder,
): string => `${stackDataRoot(slot)}/${stack}/${folder}`;

/** Which copy a path on a data disk is; null for any other path, also for one inside such a folder. */
export function stackDataAt(
	path: string,
): { slot: DataSlot; stack: string; folder: StackDataFolder } | null {
	const match = new RegExp(
		`^${DATA_DISKS_ROOT}/(disk[1-8])/${DATA_DISK_FOLDER}/${STACK_DATA_FOLDER}/([^/]+)/([^/]+)$`,
	).exec(path);
	const stack = StackName.safeParse(match?.[2]);
	const folder = StackDataFolder.safeParse(match?.[3]);
	return match && stack.success && folder.success
		? { slot: match[1] as DataSlot, stack: stack.data, folder: folder.data }
		: null;
}

/** One piece of the app's data that neod can move. */
export const StackDataItem = z.strictObject({
	id: StackDataId,
	kind: StackDataKind,
	/** The volume's name in the compose file, or `./folder`. */
	name: z.string(),
	place: StackDataPlace,
	placeName: z.string(),
	/** neod does not have the disk it lies on any more; another one may be at its place. */
	gone: z.boolean(),
	/** Where the app has it: the service, and the path in its container. Empty: the compose file does not use it now. */
	uses: z.array(z.strictObject({ service: z.string(), target: z.string() })),
	/** It lies where the compose file has it; else neod has given it another place, once or more often. */
	home: z.boolean(),
	/** What it takes, as far as Docker knows; null when that is not known. */
	bytes: z.number().nonnegative().nullable(),
});
export type StackDataItem = z.infer<typeof StackDataItem>;

/** What stays where it is, and why. */
export const StackDataFixed = z.strictObject({
	kind: StackDataKind,
	name: z.string(),
	reason: z.string(),
});
export type StackDataFixed = z.infer<typeof StackDataFixed>;

export const StackDataOldId = z.string().regex(/^[a-z0-9]{12}$/);
/** A copy no app uses. It stays until the owner deletes it. */
export const StackDataOld = z.strictObject({
	id: StackDataOldId,
	name: z.string(),
	place: StackDataPlace,
	placeName: z.string(),
	/** What it takes; null where nobody has counted. */
	bytes: z.number().nonnegative().nullable(),
	at: z.number(),
	/**
	 * `moved`: the app uses a newer copy. `kept`: the app was deleted and its data was not. `unused`: whole, made by a move that went back
	 * before the app wrote to it. `tried`: of a move that was ended in the middle; the app may have written here last. `unfinished`: a
	 * part of the data at most.
	 */
	why: z.enum(["moved", "kept", "unused", "tried", "unfinished"]),
	/**
	 * Of a move that was ended in the middle, where neod knows that the app ran on the new place: `here`, that is this copy; `inUse`, that is
	 * the one the app uses now. Null when nobody knows.
	 */
	ran: z.enum(["here", "inUse"]).nullable(),
	/** neod does not know its disk any more: it can only be taken off the list. */
	gone: z.boolean(),
	/** The disk with the data the app uses now is away: this may be the last copy that can be reached. */
	last: z.boolean(),
	/** Why neod does not delete it now, or null: the place in use is not shown to have the data. */
	held: z.string().nullable(),
});
export type StackDataOld = z.infer<typeof StackDataOld>;

/** An old copy in the list of all of them, with its app; `stackThere`: that app still exists. */
export const StackOldData = StackDataOld.extend({
	stack: z.string(),
	stackThere: z.boolean(),
});
export type StackOldData = z.infer<typeof StackOldData>;

export const StackDataView = z.strictObject({
	/** Where new data of this app goes. */
	place: StackDataPlace,
	places: z.array(MachinePlaceView),
	items: z.array(StackDataItem),
	fixed: z.array(StackDataFixed),
	old: z.array(StackDataOld),
	running: z.boolean(),
	/** The move that works on it now. */
	jobId: z.string().nullable(),
	/** Why nothing can be moved now, or null. */
	blocked: z.string().nullable(),
	/** A move is not over and nothing works on it: the owner can end it. */
	openMove: z.boolean(),
	/** neod compares both copies once more after a move that was cut off, and the app is off for that. The owner can end it (`openMove`). */
	comparing: z.object({ percent: z.number().nullable() }).nullable(),
	/** New data was to go to a disk neod does not have any more: a place has to be chosen again. */
	placeGone: z.boolean(),
	/** Why the data the app uses now is not at hand, or null: the app waits for that disk. */
	away: z.string().nullable(),
	/**
	 * While it is away: the other copy the app can go on with when the owner wants that (`useOther`), and since when that one is left as it
	 * is. `older`: neod knows that it is the older one. `skipped`: which copy may be newer than that and why neod cannot use it, or null.
	 * Null when there is none that can be reached for each piece.
	 */
	other: z
		.object({
			placeName: z.string(),
			at: z.number(),
			older: z.boolean(),
			skipped: z.string().nullable(),
		})
		.nullable(),
});
export type StackDataView = z.infer<typeof StackDataView>;

export const MoveStackDataInput = z.strictObject({
	opId: z.uuid(),
	name: StackName,
	/** The stack the caller was looking at. */
	id: StackId.optional(),
	to: StackDataPlace,
	/** Only these; left out: everything that is not there yet, and what the app gets later. */
	items: z.array(StackDataId).min(1).max(100).optional(),
	/** The app may be stopped for this. Without it a running app is not moved. */
	stop: z.boolean(),
});
export type MoveStackDataInput = z.infer<typeof MoveStackDataInput>;

export const StackDataCopyInput = z.strictObject({ id: StackDataOldId });
export type StackDataCopyInput = z.infer<typeof StackDataCopyInput>;
