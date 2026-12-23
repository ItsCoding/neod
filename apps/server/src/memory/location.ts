import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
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

// Where the conversations are: neod's own disk, or `<box>/memory` on the neo share. All of it is storage kind "neod".

/** The one configured folder (`NEO_MEMORY_DIR`) and the folders beside it. Only `raw` is backed up. */
export const memoryDirs = (dir: string) => ({
	raw: dir,
	deletions: `${dir}-deletions`,
	index: `${dir}-index`,
	model: `${dir}-model`,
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

const PlaceState = z.object({
	/** Where the conversations are now. */
	at: RawPlace,
	/** A move in progress: its target. */
	moving: RawPlace.optional(),
	/** The place before the last move, while files are still there. */
	leftover: RawPlace.optional(),
});
export type PlaceState = z.infer<typeof PlaceState>;

export type MemoryNas = Pick<StorageService, "ensureMounted" | "pathOf">;

export interface LocationDeps {
	db: Db;
	clock: () => number;
	/** The folder on neod's own disk. */
	dir: string;
	/** The NAS shares; absent when this server has none. */
	nas?: MemoryNas;
	hostname: () => string;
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
	/** `share <name>, folder <path>` when a neo share is set up; null otherwise. */
	nasFolder(): string | null;
	/** For `StorageService.registerUser`: why a share cannot be removed. */
	usersOf(share: string): string[];
}

export function createLocations(deps: LocationDeps): MemoryLocations {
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
				await nas.ensureMounted(place.share);
				const root = nas.pathOf(place.share, place.folder);
				const marker = join(root, RAW_MARKER);
				if (options?.create) {
					await mkdir(root, { recursive: true, mode: 0o700 });
					await writeFile(marker, "", { mode: 0o600 });
				} else await stat(marker);
				return root;
			} catch {
				throw new MemoryLater(300);
			}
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
