import { mkdir, stat, statfs, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
	BoxFolder,
	type MemoryLocation,
	MountName,
	NeoError,
	neoFolder,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/open.js";
import { setting } from "../db/schema.js";
import { readLayout } from "../storage/layout.js";
import type { StorageService } from "../storage/service.js";
import { MemoryLater } from "./errors.js";
import type { MemoryNasBind } from "./nas-bind.js";
import { createNasGuard } from "./nas-guard.js";

// Where the conversations are: neod's own disk, or `<box>/memory` on the neo share. All of it is storage kind "neod".

/**
 * The one configured folder (`NEO_MEMORY_DIR`) and the folders beside it. Only `raw` is backed up. `restored` is where a
 * restore of neod leaves the backup's copy of it, until what is missing has been taken from there (`after-restore.ts`);
 * it is made and emptied by neod. `pending`: rows of "Only facts" sessions that wait for their facts; never in a backup.
 */
export const memoryDirs = (dir: string) => ({
	raw: dir,
	restored: `${dir}-restored`,
	deletions: `${dir}-deletions`,
	index: `${dir}-index`,
	model: `${dir}-model`,
	pending: `${dir}-pending`,
	/** An uploaded export of web chats, until its import ends. */
	import: `${dir}-import`,
});

/**
 * The file neod leaves in its folder on a share. Without it the folder is not ours (an unmounted share, a wrong export), and
 * nothing is read, written or made there.
 */
export const RAW_MARKER = ".neo-memory";

const SETTING_KEY = "memory.raw";

const RawPlace = z.discriminatedUnion("location", [
	z.object({ location: z.literal("disk") }),
	z.object({
		location: z.literal("nas"),
		share: MountName,
		folder: z.string().min(1).max(500),
	}),
]);
export type RawPlace = z.infer<typeof RawPlace>;

export const PlaceState = z.object({
	/** Where the conversations are now. */
	at: RawPlace,
	/** A move in progress: its target. */
	moving: RawPlace.optional(),
	/** The place before the last move, while files are still there. */
	leftover: RawPlace.optional(),
});
export type PlaceState = z.infer<typeof PlaceState>;

export type MemoryNas = Pick<StorageService, "ensureMounted" | "pathOf">;

/** What is left free on the target: 2 GB or 5 %, whichever is less. */
const KEEP_FREE_BYTES = 2 * 1024 ** 3;
const KEEP_FREE_SHARE = 0.05;

export interface LocationDeps {
	db: Db;
	clock: () => number;
	/** The folder on neod's own disk. */
	dir: string;
	/** The NAS shares; absent when this server has none. */
	nas?: MemoryNas;
	/** The root helper's bind of the share's folder (the real host); without it the folder below /mnt/neo is used. */
	bind?: MemoryNasBind;
	hostname: () => string;
	/** How long one operation on the NAS may take (10 s; tests shorten it). */
	nasLimitMs?: number;
	/** Told of every change of the places before it is kept; it may throw, and then nothing changes. */
	saving?: (state: PlaceState) => void;
	/** Replaces `statfs`, for tests. */
	statfs?: (
		path: string,
	) => Promise<{ bsize: number; blocks: number; bavail: number }>;
	log?: (message: string, detail?: Record<string, unknown>) => void;
}

export interface MemoryLocations {
	state(): PlaceState;
	save(state: PlaceState): void;
	/** The place a move to `location` goes to. */
	target(location: MemoryLocation): RawPlace;
	/**
	 * The folder of a place. A share is mounted first and must carry neod's mark; `create` makes folder and mark (the start of
	 * a move). Disk folders are made by whoever writes. Throws `MemoryLater`.
	 */
	root(place: RawPlace, options?: { create?: boolean }): Promise<string>;
	/** Runs one file operation on a place; on the NAS one at a time and with a time limit that grows with `bytes`. */
	io<T>(place: RawPlace, task: () => Promise<T>, bytes?: number): Promise<T>;
	/** Takes the bind down when nothing of Memory is on a NAS any more. Never throws. */
	release(): Promise<void>;
	/** Whether the disk or share of `root` is too full to take more. */
	low(place: RawPlace, root: string): Promise<boolean>;
	/** `share <name>, folder <path>` when a neo share is set up; null otherwise. */
	nasFolder(): string | null;
	/** For `StorageService.registerUser`: why a share cannot be removed. */
	usersOf(share: string): string[];
}

export function createLocations(deps: LocationDeps): MemoryLocations {
	const guard = createNasGuard(deps.nasLimitMs, deps.log);
	const io = <T>(place: RawPlace, task: () => Promise<T>, bytes?: number) =>
		place.location === "nas" ? guard.run(task, bytes) : task();
	/** The file system of a path, or of the nearest folder above one that is not made yet. */
	const spaceAt = async (path: string) => {
		const measure = deps.statfs ?? statfs;
		for (let at = path; ; at = dirname(at))
			try {
				return await measure(at);
			} catch (error) {
				const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
				if (!missing || dirname(at) === at) throw error;
			}
	};
	const state = (): PlaceState => {
		const row = deps.db
			.select()
			.from(setting)
			.where(eq(setting.key, SETTING_KEY))
			.get();
		if (!row) return { at: { location: "disk" } };
		// a row that does not read must not send neod back to an empty disk folder
		return PlaceState.parse(row.value);
	};
	const nasPlace = () => {
		const found = neoFolder(
			readLayout(deps.db, deps.hostname),
			"local",
			"memory",
		);
		return found ? { location: "nas" as const, ...found } : null;
	};
	return {
		state,
		save(next) {
			const value = PlaceState.parse(next);
			const now = deps.clock();
			deps.saving?.(value);
			deps.db
				.insert(setting)
				.values({ key: SETTING_KEY, value, updatedAt: now })
				.onConflictDoUpdate({
					target: setting.key,
					set: { value, updatedAt: now },
				})
				.run();
		},
		target(location) {
			if (location === "disk") return { location: "disk" };
			const place = nasPlace();
			if (!place)
				throw new NeoError("INVALID", "No NAS share is set up for neod");
			return place;
		},
		async root(place, options) {
			if (place.location === "disk") return deps.dir;
			const nas = deps.nas;
			if (!nas) throw new MemoryLater();
			try {
				await io(place, () => nas.ensureMounted(place.share));
				const { bind } = deps;
				const root = bind?.path ?? nas.pathOf(place.share, place.folder);
				/** The box's folder name: the helper takes that, never a path. */
				const box = BoxFolder.parse(place.folder.split("/")[0]);
				await bind?.ensure(place.share, box);
				const marker = join(root, RAW_MARKER);
				if (options?.create) {
					await io(place, () => mkdir(root, { recursive: true, mode: 0o700 }));
					await io(place, () => writeFile(marker, "", { mode: 0o600 }));
				} else
					await io(place, () => stat(marker)).catch(async (error) => {
						if (!bind || error instanceof MemoryLater) throw error;
						// the share was away and the bind went with it
						await bind.ensure(place.share, box, { again: true });
						await io(place, () => stat(marker));
					});
				return root;
			} catch (error) {
				throw error instanceof MemoryLater ? error : new MemoryLater(300);
			}
		},
		io,
		async release() {
			const { at, moving, leftover } = state();
			if ([at, moving, leftover].some((place) => place?.location === "nas"))
				return;
			await deps.bind?.release().catch(() => {
				deps.log?.("memory: the NAS folder could not be unmounted");
			});
		},
		async low(place, root) {
			const { bsize, blocks, bavail } = await io(place, () => spaceAt(root));
			return (
				bavail * bsize <
				Math.min(KEEP_FREE_BYTES, blocks * bsize * KEEP_FREE_SHARE)
			);
		},
		nasFolder() {
			const place = nasPlace();
			return place ? `share ${place.share}, folder ${place.folder}` : null;
		},
		usersOf(share) {
			const { at, moving, leftover } = state();
			return [at, moving, leftover].some(
				(place) => place?.location === "nas" && place.share === share,
			)
				? ["Memory keeps conversations there"]
				: [];
		},
	};
}
