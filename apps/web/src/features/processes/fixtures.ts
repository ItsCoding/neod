import type {
	NasAnswer,
	ProcessesOverviewEvent,
	ProcessUse,
	ShareLive,
} from "@neo/shared";

/** Neutral processes for the tests of the Processes part: the people of the approved mock. */

export const MB = 1_000_000;
export const KB = 1_000;

export function proc(
	over: Partial<ProcessUse> & { pid: number; name: string },
): ProcessUse {
	return {
		startTime: 100 + over.pid,
		program: over.name,
		command: `/usr/bin/${over.name}`,
		user: "root",
		app: { kind: "host", name: "Host", service: null },
		kernel: false,
		cpuPct: 0,
		rssBytes: 0,
		readBps: 0,
		writeBps: 0,
		net: null,
		netSharedWith: 0,
		nas: [],
		...over,
	};
}

const immich = (service: string): ProcessUse["app"] => ({
	kind: "stack",
	name: "immich",
	service,
});

type File = ProcessUse["nas"][number]["files"][number];

export function file(over: Partial<File> = {}): File {
	return {
		path: "/2024/IMG_0412.HEIC",
		place: "share",
		inside: null,
		kind: "file",
		movedBytes: 0,
		deleted: false,
		...over,
	};
}

export const IMMICH = proc({
	pid: 4181,
	name: "immich-server",
	command: "node /usr/src/app/server/dist/main.js",
	app: immich("immich-server"),
	cpuPct: 38.2,
	rssBytes: 640 * MB,
	readBps: 12.4 * MB,
	writeBps: 310 * KB,
	net: { rxBps: 42 * KB, txBps: 1.1 * MB, basis: "own" },
	nas: [
		{
			share: "photos",
			certainty: "likely",
			folders: false,
			more: 7,
			files: [
				file({
					inside: "/usr/src/app/upload/library/2024/IMG_0412.HEIC",
					movedBytes: 24 * MB,
				}),
				file({ path: "/2024/IMG_0413.HEIC", movedBytes: 6 * MB }),
				file({ path: "/2024/IMG_0415.MOV" }),
				file({ path: "/2024", kind: "folder", movedBytes: null }),
				file({ path: null, deleted: true, movedBytes: null }),
			],
		},
	],
});

export const ML = proc({
	pid: 4302,
	name: "python3",
	command: "python3 -m immich_ml",
	app: immich("machine-learning"),
	cpuPct: 71.5,
	rssBytes: 1_200 * MB,
	readBps: 900 * KB,
	net: { rxBps: 3 * KB, txBps: KB, basis: "own" },
	nas: [
		{
			share: "photos",
			certainty: "possible",
			folders: false,
			more: 0,
			files: [file({ path: "/2024/IMG_0398.HEIC" })],
		},
	],
});

/** One of the three processes of the database container: its network numbers are the container's. */
export const postgres = (
	pid: number,
	command: string,
	over: Partial<ProcessUse> = {},
) =>
	proc({
		pid,
		name: "postgres",
		command,
		user: "999",
		app: immich("database"),
		net: { rxBps: 5 * KB, txBps: 7 * KB, basis: "app" },
		netSharedWith: 2,
		...over,
	});

export const PG1 = postgres(4410, "postgres: checkpointer", {
	cpuPct: 4.1,
	rssBytes: 190 * MB,
	readBps: 80 * KB,
	writeBps: 1.1 * MB,
});
export const PG2 = postgres(4411, "postgres: walwriter", {
	cpuPct: 0.8,
	rssBytes: 41 * MB,
	writeBps: 420 * KB,
});
export const PG3 = postgres(4412, "postgres: immich immich [local] idle", {
	cpuPct: 0.02,
	rssBytes: 36 * MB,
});

export const JELLYFIN = proc({
	pid: 2650,
	name: "jellyfin",
	command: "/jellyfin/jellyfin",
	user: "1000",
	app: { kind: "stack", name: "jellyfin", service: "jellyfin" },
	cpuPct: 1.8,
	rssBytes: 480 * MB,
	net: { rxBps: 2 * KB, txBps: 3 * KB, basis: "own" },
	nas: [
		{
			share: "media",
			certainty: "open",
			folders: true,
			more: 0,
			// a folder never moves, but the number is kept here to prove the badge stays away from an `open` holder
			files: [
				file({
					path: "/Movies",
					inside: "/media/Movies",
					kind: "folder",
					movedBytes: MB,
				}),
			],
		},
	],
});

export const FILEBROWSER = proc({
	pid: 5120,
	name: "filebrowser",
	command: "filebrowser --config /config/settings.json",
	user: "1000",
	app: { kind: "service", name: "filebrowser", service: null },
	rssBytes: 38 * MB,
	net: { rxBps: 0, txBps: 0, basis: "own" },
	nas: [
		{
			share: "media",
			certainty: "open",
			folders: false,
			more: 0,
			files: [file({ path: "/srv/Home Videos/beach-2019.mov", place: "app" })],
		},
	],
});

export const CADDY = proc({
	pid: 4101,
	name: "caddy",
	command: "/opt/neo/caddy/caddy run",
	user: "caddy",
	app: { kind: "service", name: "neo-caddy", service: null },
	cpuPct: 1.2,
	rssBytes: 60 * MB,
	net: { rxBps: 1.2 * MB, txBps: 1.2 * MB, basis: "tcp" },
});

export const KERNEL = proc({
	pid: 2,
	name: "Kernel",
	program: "kernel",
	command: "",
	user: "",
	app: { kind: "kernel", name: "Kernel", service: null },
	kernel: true,
	cpuPct: 1.4,
});

export const NFS = proc({
	pid: 0,
	startTime: 0,
	name: "NFS client (kernel)",
	program: "nfs-client",
	command: "",
	user: "",
	app: { kind: "kernel", name: "Kernel", service: null },
	kernel: true,
	net: { rxBps: 12.3 * MB, txBps: 180 * KB, basis: "tcp" },
});

export const ALL: ProcessUse[] = [
	IMMICH,
	ML,
	PG1,
	PG2,
	PG3,
	JELLYFIN,
	FILEBROWSER,
	CADDY,
	KERNEL,
	NFS,
];

export function share(name: string, over: Partial<ShareLive> = {}): ShareLive {
	return {
		share: name,
		members: [name],
		mounted: true,
		readBps: 0,
		writeBps: 0,
		requestsPerSec: 0,
		ops: { data: 0, list: 0, check: 0 },
		neodChecks: 0,
		judgement: {
			share: name,
			traffic: "none",
			named: "nobody",
			reason: null,
			partial: false,
			holders: [],
		},
		...over,
	};
}

type Judgement = ShareLive["judgement"];

export function holder(
	key: string,
	certainty: Judgement["holders"][number]["certainty"],
	over: Partial<Judgement["holders"][number]> = {},
): Judgement["holders"][number] {
	return {
		key,
		certainty,
		direction: certainty === "open" ? null : "read",
		alsoPossible: null,
		moved: false,
		...over,
	};
}

/** A share with its judgement in one go. */
export function judged(
	name: string,
	judgement: Partial<Judgement>,
	over: Partial<ShareLive> = {},
): ShareLive {
	return share(name, {
		...over,
		judgement: { ...share(name).judgement, ...judgement },
	});
}

export function answer(over: Partial<NasAnswer> = {}): NasAnswer {
	return {
		state: "idle",
		share: null,
		direction: null,
		rateBps: 0,
		requestsPerSec: 0,
		who: null,
		why: null,
		file: null,
		openNames: [],
		moreShares: 0,
		...over,
	};
}

/** The mock's busy moment: immich reads a photo. */
export const BUSY = answer({
	state: "data",
	share: "photos",
	direction: "read",
	rateBps: 12 * MB,
	requestsPerSec: 140,
	who: { certainty: "likely", names: ["immich-server"], more: 0 },
	why: "moved",
	file: "/2024/IMG_0412.HEIC",
});

type Sample = Extract<ProcessesOverviewEvent, { kind: "sample" }>;

export function sample(
	processes: ProcessUse[] = ALL,
	over: Partial<Sample> = {},
): Sample {
	return {
		kind: "sample",
		at: 1_000,
		windowMs: 6_000,
		stale: false,
		answer: answer(),
		processes,
		totalProcesses: 214,
		truncated: false,
		shares: [share("photos"), share("media"), share("backups")],
		...over,
	};
}
