import { existsSync, statfsSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { type VmDriver, vmOn } from "@neo/host";
import { type BoxId, NeoError, type VmPoolName } from "@neo/shared";

/**
 * Gives the reserved space back; safe to call more than once. `progress(writtenBytes)` tells the guard how much of the
 * reserved amount is on disk by now: the reservation shrinks to what is still to be written, so bytes that already
 * count in the free space are not counted a second time. It never makes a reservation grow.
 */
export type Release = (() => void) & {
	progress?: (writtenBytes: number) => void;
};

/** What a disk-consuming operation asks the guard for. */
export type SpaceNeed =
	| {
			bytes: number;
			purpose: "create" | "disk" | "snapshot" | "upload" | "image";
			/** The box whose pool the bytes go to; box 1 when absent. */
			box?: BoxId;
			/** The place of a machine's disk the bytes go to (`create`, `disk`, `snapshot`); the system disk when absent. */
			pool?: VmPoolName;
	  }
	| {
			/**
			 * The staging copy plus the output file (twice the disk). Asked of the file systems of these two directories (the
			 * exports folder or the NAS folder), not of the VM pool: an export never writes into `neo-vms`.
			 */
			bytes: number;
			purpose: "export";
			staging: string;
			output: string;
	  };

/** What a disk-consuming operation asks the guard before it starts. */
export interface DiskGuard {
	/**
	 * Throws `NeoError("CONFLICT", ...)` when the pool does not have room for `need.bytes` for this purpose. For
	 * `upload` and `export`, `bytes` is two copies (staging and destination): each place is asked for half, or the
	 * whole of it once when both are on one filesystem.
	 *
	 * On success the bytes stay reserved, so a request that arrives meanwhile sees less room. The caller calls the
	 * returned release when the work has ended (or failed), and its `progress` while the work writes. A guard that does
	 * not reserve returns a release that does nothing.
	 */
	check(need: SpaceNeed): Promise<Release>;
	/**
	 * Takes the reservation of work that was admitted before a restart of neo, without asking whether the room is there
	 * (the work is running: its bytes are already missing from the free space). `writtenBytes` of `need.bytes` are on
	 * disk already. A guard that does not reserve answers with a release that does nothing.
	 */
	restore?(need: SpaceNeed & { writtenBytes: number }): Promise<Release>;
	/**
	 * The size of the largest file a download or upload may bring right now (to the pool of `box`, box 1 when absent): its staging copy and its library copy must
	 * both fit. Nothing is reserved. A guard without it (the permissive one) sets no limit.
	 */
	headroom?(box?: BoxId): Promise<number>;
	/**
	 * Whether a directory is on the file system of the VM pool, so that both draw on one pool of free space (a backup of a
	 * running machine has the pool copy of a disk and the staged copies side by side). A file system that cannot be told
	 * counts as shared. A guard without it (the permissive one) says no. `pool`: the place of the disk, the system disk when absent.
	 */
	samePool?(dir: string, pool?: VmPoolName): Promise<boolean>;
	/**
	 * The bytes of the VM pool's file system that Disk > VM reserve keeps free right now. A caller that adds up the room a job
	 * needs on that file system adds this too, so that it agrees with `check`. A guard without it (the permissive one) keeps none.
	 */
	reserveBytes?(pool?: VmPoolName): Promise<number>;
}

/** Lets everything through (tests and the mock without a pool). */
export const permissiveGuard: DiskGuard = {
	async check() {
		return () => {};
	},
	async restore() {
		return () => {};
	},
	async samePool() {
		return false;
	},
};

export interface Space {
	capacityBytes: number;
	availableBytes: number;
}

export interface DiskGuardOptions {
	driver: Pick<VmDriver, "pools">;
	/** Disk > VM reserve, read at every check. */
	reservePercent: () => number;
	/** Where uploads are staged; its filesystem must have room for the copy too. */
	stagingDir?: string;
	/** `fs.statfs` of a directory (a seam for tests). */
	statfs?: (path: string) => Space;
	/**
	 * The filesystem a directory lives on, to know when two places share free space (a seam for tests). `undefined`
	 * when it cannot be told, or when one device id does not mean one pool of free space (btrfs subvolumes, ZFS
	 * datasets): the places are then assumed to share their space.
	 */
	deviceOf?: (path: string) => string | number | undefined;
}

/** `statfs.type` magic numbers of file systems whose sub-volumes have their own device id but one pool of space. */
const BTRFS_MAGIC = 0x9123683e;
const ZFS_MAGIC = 0x2fc12fc1;
export const sharesSpaceAcrossDevices = (fsType: number): boolean =>
	fsType === BTRFS_MAGIC || fsType === ZFS_MAGIC;

const GIB = 2 ** 30;
const gib = (bytes: number): string => (bytes / GIB).toFixed(1);

/**
 * Why `bytes` do not fit in `space` (after `reserved` bytes that other work has been promised): the free room minus the bytes would
 * drop below `capacity * reserve / 100`. Null when they fit (exactly at the reserve is allowed). The one rule and the one sentence
 * of everything that writes much on this host's disk: the machines' guard above, and the backup jobs (`backups/space.ts`).
 */
export function spaceProblem(
	space: Space,
	bytes: number,
	reservePercent: number,
	reserved = 0,
): string | null {
	const reserve = Math.floor((space.capacityBytes * reservePercent) / 100);
	const free = space.availableBytes - reserved;
	if (free - bytes >= reserve) return null;
	return `Not enough free disk space: ${gib(bytes)} GB needed, ${gib(Math.max(free, 0))} GB free, ${gib(reserve)} GB are kept free (Disk > VM reserve ${reservePercent} %)`;
}

/** The nearest directory that exists: a staging directory is created on the first upload. */
function nearestExisting(path: string): string {
	let dir = path;
	while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir);
	return dir;
}

function filesystemSpace(path: string): Space {
	const s = statfsSync(nearestExisting(path), { bigint: false });
	return {
		capacityBytes: s.blocks * s.bsize,
		availableBytes: s.bavail * s.bsize,
	};
}

function filesystemDevice(path: string): number | undefined {
	try {
		const dir = nearestExisting(path);
		if (sharesSpaceAcrossDevices(statfsSync(dir).type)) return undefined;
		return statSync(dir).dev;
	} catch {
		return undefined;
	}
}

/**
 * The real check. A place refuses when `available - reserved - bytes` would drop below `capacity * reserve / 100`
 * (exactly at the reserve is allowed). Creates, disks and snapshots are asked of the pool they go to; uploads of the
 * `neo-iso` pool and of the filesystem the staging directory lives on. Places on one filesystem share their free space
 * and their reservations.
 */
export function createDiskGuard(opts: DiskGuardOptions): DiskGuard {
	const statfs = opts.statfs ?? filesystemSpace;
	const deviceOf = opts.deviceOf ?? filesystemDevice;
	/** Bytes promised to work still in flight, per filesystem. */
	const reserved = new Map<string, number>();

	/** Places with the same key are one filesystem. An unknown device gets a key of its own and counts as shared. */
	function keyOf(path: string): { key: string; known: boolean } {
		const dev = deviceOf(path);
		return dev === undefined
			? { key: "unknown", known: false }
			: { key: `dev:${dev}`, known: true };
	}

	interface Place {
		key: string;
		space: Space;
		bytes: number;
		/**
		 * Where in the stream of written bytes this place starts: work that writes the places one after the other (the
		 * staging copy, then the destination) has `start` = the bytes of the places before it.
		 */
		start: number;
	}

	interface Located {
		key: string;
		known: boolean;
		space: Space;
	}

	function enforce({ key, space, bytes }: Place): void {
		const problem = spaceProblem(
			space,
			bytes,
			opts.reservePercent(),
			reserved.get(key) ?? 0,
		);
		if (problem) throw new NeoError("CONFLICT", problem);
	}

	async function pool(
		name: VmPoolName | "neo-iso",
		box: BoxId = "local",
	): Promise<{ space: Space; key: string; known: boolean }> {
		// The cached numbers of a pool lag behind work that has finished: read the directory again.
		const driver =
			box === "local" ? opts.driver : vmOn(opts.driver as VmDriver, box);
		const found = (await driver.pools({ refresh: true })).find(
			(p) => p.name === name,
		);
		if (!found?.active)
			throw new NeoError(
				"UNAVAILABLE",
				`The storage pool ${name} is not available`,
			);
		return {
			space: {
				capacityBytes: found.capacityBytes,
				availableBytes: found.availableBytes,
			},
			// A pool of another box is its own file system: this host's statfs cannot tell about it.
			...(box === "local"
				? keyOf(found.path)
				: { key: `box:${box}:${name}`, known: true }),
		};
	}

	/** A directory's file system, asked with `statfs`; the directory may not exist yet. */
	function located(path: string, what: string): Located {
		let space: Space;
		try {
			space = statfs(path);
		} catch {
			throw new NeoError("UNAVAILABLE", `The ${what} is not available`);
		}
		return { ...keyOf(path), space };
	}

	/**
	 * Two copies of the same bytes, `first` written before `second` (a staging file, then the destination): each place
	 * is asked for half, the whole once when both are one filesystem, and both copies in each place when it cannot be
	 * told (or btrfs/ZFS), because they may share their space.
	 */
	function twoCopies(
		first: Located,
		second: Located,
		combined: Space,
	): (bytes: number) => Place[] {
		return (bytes) => {
			const half = Math.ceil(bytes / 2);
			if (first.key === second.key)
				// One filesystem holds both copies at the same time: ask for all of it.
				return [{ key: second.key, space: combined, bytes, start: 0 }];
			if (!first.known || !second.known)
				return [
					{ key: second.key, space: second.space, bytes, start: 0 },
					{ key: first.key, space: first.space, bytes, start: 0 },
				];
			return [
				{ key: first.key, space: first.space, bytes: half, start: 0 },
				{ key: second.key, space: second.space, bytes: half, start: half },
			];
		};
	}

	/** The places a request of this purpose is asked of, as a function of the bytes (the spaces are read once). */
	async function placesFor(
		need: Pick<SpaceNeed, "purpose"> & {
			staging?: string;
			output?: string;
			box?: BoxId;
			pool?: VmPoolName;
		},
	): Promise<(bytes: number) => Place[]> {
		if (need.purpose === "export") {
			if (!need.staging || !need.output)
				throw new NeoError("INVALID", "An export names its two folders");
			const staging = located(need.staging, "export staging area");
			const output = located(need.output, "export folder");
			return twoCopies(staging, output, output.space);
		}
		// an image copied into a library lies in neo-iso
		if (need.purpose === "image") {
			const iso = await pool("neo-iso", need.box);
			return (bytes) => [{ key: iso.key, space: iso.space, bytes, start: 0 }];
		}
		if (need.purpose !== "upload") {
			const vms = await pool(need.pool ?? "neo-vms", need.box);
			return (bytes) => [{ key: vms.key, space: vms.space, bytes, start: 0 }];
		}
		const iso = await pool("neo-iso", need.box);
		if (!opts.stagingDir)
			return (bytes) => [
				{
					key: iso.key,
					space: iso.space,
					bytes: Math.ceil(bytes / 2),
					start: 0,
				},
			];
		const staging = located(opts.stagingDir, "upload staging area");
		return twoCopies(staging, iso, iso.space);
	}

	const passes = (places: Place[]): boolean => {
		try {
			for (const place of places) enforce(place);
			return true;
		} catch {
			return false;
		}
	};

	const addReserved = (key: string, delta: number): void => {
		const next = (reserved.get(key) ?? 0) + delta;
		if (next > 0) reserved.set(key, next);
		else reserved.delete(key);
	};

	/** Takes the room of `places` (no await between the check and this call) and hands back its release. */
	function take(places: Place[]): Release {
		const held = places.map((p) => p.bytes);
		for (const place of places) addReserved(place.key, place.bytes);
		let released = false;
		const release: Release = () => {
			if (released) return;
			released = true;
			places.forEach((place, i) => {
				addReserved(place.key, -(held[i] ?? 0));
			});
		};
		release.progress = (writtenBytes) => {
			if (released || !Number.isFinite(writtenBytes) || writtenBytes <= 0)
				return;
			places.forEach((place, i) => {
				const onDisk = Math.min(
					Math.max(writtenBytes - place.start, 0),
					place.bytes,
				);
				const left = place.bytes - onDisk;
				const before = held[i] ?? 0;
				if (left >= before) return; // never grows
				held[i] = left;
				addReserved(place.key, left - before);
			});
		};
		return release;
	}

	const validate = (bytes: number): void => {
		if (!Number.isFinite(bytes) || bytes < 0)
			throw new NeoError("INVALID", "The space to check must be a size");
	};

	return {
		async check(need) {
			validate(need.bytes);
			const places = (await placesFor(need))(need.bytes);
			// No await from here to the reservation: concurrent checks see each other.
			for (const place of places) enforce(place);
			return take(places);
		},

		async restore(need) {
			validate(need.bytes);
			validate(need.writtenBytes);
			const places = (await placesFor(need))(need.bytes);
			const release = take(places);
			release.progress?.(need.writtenBytes);
			return release;
		},

		async samePool(dir, name = "neo-vms") {
			const vms = await pool(name);
			const there = keyOf(dir);
			return !vms.known || !there.known || vms.key === there.key;
		},

		async reserveBytes(name = "neo-vms") {
			const vms = await pool(name);
			return Math.floor(
				(vms.space.capacityBytes * opts.reservePercent()) / 100,
			);
		},

		async headroom(box = "local") {
			const make = await placesFor({ purpose: "upload", ...boxNeed(box) });
			// The largest file whose staging copy and library copy (twice its size) still pass the check.
			let low = 0;
			let high = 2 ** 40;
			while (low < high) {
				const mid = Math.ceil((low + high) / 2);
				if (passes(make(2 * mid))) low = mid;
				else high = mid - 1;
			}
			return low;
		},
	};
}

/** The `box` of a `SpaceNeed`: left out for box 1, so that a request on one box looks exactly as it always did. */
export const boxNeed = (box: BoxId): { box?: BoxId } =>
	box === "local" ? {} : { box };

/** The same for the `pool`: left out for the system disk. */
export const poolNeed = (pool: VmPoolName): { pool?: VmPoolName } =>
	pool === "neo-vms" ? {} : { pool };
