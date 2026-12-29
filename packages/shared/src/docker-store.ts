import { z } from "zod";
import { DATA_SLOTS, type DataSlot, dataDiskPath } from "./data-disks.js";

// Docker's store: its images, layers, the writable layers of containers and the content of the build cache, all of it in
// /var/lib/containerd. The owner can have it on a data disk (Disk > Drives). Volumes and stacks are not in it.

export const DOCKER_PLACES = ["system", ...DATA_SLOTS] as const;
/** Where Docker's store lies: the system disk or a data disk's place. Never a path. */
export const DockerPlace = z.enum(DOCKER_PLACES);
export type DockerPlace = z.infer<typeof DockerPlace>;

/** The path Docker always uses. On a data disk the folder below is put over it. */
export const DOCKER_STORE = "/var/lib/containerd";
/** Below a data disk's own `neod` folder. */
export const DOCKER_STORE_FOLDER = "docker";
export const dockerStorePath = (place: DockerPlace): string =>
	place === "system"
		? DOCKER_STORE
		: `${dataDiskPath(place)}/neod/${DOCKER_STORE_FOLDER}/containerd`;
/** The unit that puts it there, and the drop-in that makes containerd and Docker wait for it. */
export const DOCKER_STORE_UNIT = "neo-docker-store.service";

const Bytes = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const DockerStoreNoArgs = z.strictObject({});
export const DockerStorePlaceArgs = z.strictObject({ place: DockerPlace });
export type DockerStorePlaceArgs = z.infer<typeof DockerStorePlaceArgs>;
export const DockerStoreSwitchArgs = z.strictObject({
	place: DockerPlace,
	/** The move that was just made is taken back. */
	undo: z.boolean().optional(),
});

/** Why Docker's store cannot be moved on this host, as root sees it. */
export const DockerStoreProblem = z.enum([
	/** rsync is missing, or too old to be used as root on what strangers made. */
	"no-tool",
	/** containerd or Docker is set to keep its data somewhere else. */
	"own-root",
	/** Containers run on while Docker is stopped (`live-restore`), so nothing can be copied whole. */
	"live-restore",
	/** Something else is mounted at Docker's path. */
	"mounted",
	/** The installer has not put neod's part for this on the host yet. */
	"not-installed",
	/** Somebody changed neod's unit by hand. */
	"unit",
]);
export type DockerStoreProblem = z.infer<typeof DockerStoreProblem>;
export const DOCKER_STORE_PROBLEMS: Record<DockerStoreProblem, string> = {
	"no-tool":
		"rsync 3.4 or newer is needed for this and is not on this server (sudo apt-get install rsync)",
	"own-root":
		"Docker or containerd is set to keep its data somewhere else on this server, so neod does not move it",
	"live-restore":
		"Docker is set to keep containers running while it is stopped (live-restore), so its images cannot be copied",
	mounted: `Something else is mounted at ${DOCKER_STORE}, so neod does not move Docker's images`,
	"not-installed":
		"This server does not have neod's part for this yet. Run the neod installer again.",
	unit: `The unit ${DOCKER_STORE_UNIT} was changed by hand, so neod does not touch it`,
};

/** Why nothing goes away from the system disk while an old copy lies there. */
export const DOCKER_OLD_COPY_FIRST =
	"There is still an old copy of Docker's images on the system disk. Delete it first (Disk > Drives, Delete the old copy).";

export const DockerStoreStatus = z.strictObject({
	/** Where Docker's store is by the units of this host: what the next start uses. */
	place: DockerPlace,
	/** Docker answers systemd as running. */
	running: z.boolean(),
	/** The data disk's store is at Docker's path now. Always true for the system disk. */
	inPlace: z.boolean(),
	/** neod keeps Docker stopped (a move that is not finished). */
	held: z.boolean(),
	/** Whole stores nothing uses: what a move left behind. */
	copies: z.array(DockerPlace).max(DOCKER_PLACES.length),
	/** Where something unfinished or half deleted lies: nothing can be copied there before it is gone. */
	rests: z.array(DockerPlace).max(DOCKER_PLACES.length),
	/** The one on the system disk has every container there is now: it can be used again as it is. */
	oldFits: z.boolean(),
	problem: DockerStoreProblem.nullable(),
});
export type DockerStoreStatus = z.infer<typeof DockerStoreStatus>;

export const DockerStoreMeasured = z.strictObject({
	/** What the store takes on its disk. */
	bytes: Bytes,
});

export const DockerStoreCopyProgress = z.strictObject({
	step: z.enum(["copy", "compare"]),
	writtenBytes: Bytes,
});
export type DockerStoreCopyProgress = z.infer<typeof DockerStoreCopyProgress>;

export const DockerStoreLeft = z.strictObject({
	/** `old`: the copy from before the move is in use again. `empty`: Docker starts without images and layers. */
	used: z.enum(["old", "empty"]),
});
export type DockerStoreLeft = z.infer<typeof DockerStoreLeft>;

/** A big store of many small files on a slow drive takes hours. */
export const DOCKER_STORE_COPY_TIMEOUT_MS = 24 * 3_600_000;

// ---- the page ---------------------------------------------------------------------------------------------------------------

export const DockerPlaceView = z.strictObject({
	place: DockerPlace,
	/** What the owner calls it. */
	name: z.string(),
	encrypted: z.boolean(),
	freeBytes: Bytes.nullable(),
	/** Why the store cannot go there now, or null. */
	refused: z.string().nullable(),
});
export type DockerPlaceView = z.infer<typeof DockerPlaceView>;

export const DockerStoreView = z.strictObject({
	place: DockerPlace,
	/** What the owner calls the place it is at. */
	placeName: z.string(),
	/** Why Docker does not run now because of this; null when it is not held. */
	held: z.string().nullable(),
	/** The disk Docker's store is on is not connected: the owner can go back to the system disk without it. */
	diskGone: z.boolean(),
	/** Why nothing can be moved on this server now, or null. */
	refused: z.string().nullable(),
	/** The size of the store, as last measured. */
	bytes: Bytes.nullable(),
	/** How long a move takes at least, in seconds; a guess. */
	seconds: z.number().int().nonnegative().nullable(),
	/** The other places it could go to. */
	places: z.array(DockerPlaceView).max(DOCKER_PLACES.length),
	/** What moves left behind, for the owner to delete. */
	copies: z.array(
		z.strictObject({
			place: DockerPlace,
			name: z.string(),
			path: z.string(),
			bytes: Bytes.nullable(),
		}),
	),
	/** What going back without the disk would lose. Only while `diskGone`. */
	loss: z
		.strictObject({
			/** The old copy on the system disk can be used as it is. */
			oldCopy: z.boolean(),
			/** Images built here, which no registry has. */
			builtHere: z.array(z.string()).max(200),
			/** Containers that belong to no stack of neod: they have to be made again by hand. */
			byHand: z.array(z.string()).max(200),
		})
		.nullable(),
	jobId: z.string().nullable(),
});
export type DockerStoreView = z.infer<typeof DockerStoreView>;

export const DockerStoreMoveInput = z.strictObject({
	to: DockerPlace,
	/** The owner was told that every app stops while it is copied. */
	stopApps: z.literal(true),
});
export type DockerStoreMoveInput = z.infer<typeof DockerStoreMoveInput>;

export const isDataPlace = (place: DockerPlace): place is DataSlot =>
	place !== "system";
