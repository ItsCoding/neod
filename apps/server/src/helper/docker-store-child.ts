import { spawn } from "node:child_process";
import { constants, type Stats } from "node:fs";
import {
	lstat,
	mkdir,
	open,
	readdir,
	readFile,
	rename,
	rm,
	rmdir,
	stat,
	unlink,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DockerPlace } from "@neo/shared";
import { z } from "zod";
import { deviceNumber, mountStateAt } from "./disk-child.js";

// The only code of the helper that reads or writes inside Docker's store. The helper starts it in a unit of its own
// (helper/docker-store.ts) that can write to one folder and has the capabilities of the one action. What is in the store was made
// by strangers: nothing in it is ever opened by name here, executed or followed. rsync copies and compares it (links as links, one
// file system only), rm removes it, du measures it. Their output can hold names out of the store, so none of it is passed on.
//
// The names in a place's folder. A store is whole exactly when it has one of the first four: it gets it by a rename, after it was
// compared and written to the disk.
export const STORE_NAMES = {
	/** In use, or on a data disk what a move back left. */
	store: "containerd",
	/** On the system disk: from before the move (docker/neo-docker-store.sh gives it that name). */
	old: "containerd.neo-old",
	/** On the system disk: older than that one, only there to be deleted. */
	older: "containerd.neo-older",
	/** On the system disk: copied back, not in use yet. */
	fresh: "containerd.neo-new",
	/** Not finished. */
	part: "containerd.neo-part",
	/** Being removed. */
	gone: "containerd.neo-gone",
} as const;
/** Which containers there were when a place was left, or copied to: the start of each id. */
const NOTE = "containerd.neo-note";
/** Of 64: enough to tell the containers of one host apart, and a list of thousands still fits into one argument. */
export const NOTE_ID_LENGTH = 16;
export const NOTE_IDS_MAX = 5000;
const Containers = z
	.array(z.string().regex(/^[0-9a-f]{16}$/))
	.max(NOTE_IDS_MAX);
/** What every store of containerd has. */
const METADATA = "io.containerd.metadata.v1.bolt";
const HOST_MOUNTS = "/proc/1/mountinfo";

const Path = z
	.string()
	.min(2)
	.max(512)
	.regex(/^\/[A-Za-z0-9._/-]+$/)
	.refine((p) => p.split("/").every((s) => s !== "." && s !== ".."));

/** The folder that holds a place's store. */
export const Spot = z.strictObject({
	dir: Path,
	/** The mount it must lie on, and that mount's device; null for a folder of the root file system. */
	on: z
		.strictObject({
			mount: Path,
			device: z.string().regex(/^\d{1,5}:\d{1,7}$/),
		})
		.nullable(),
});
export type Spot = z.infer<typeof Spot>;

const Whole = z.enum(["store", "old", "older", "fresh"]);
const Side = z.strictObject({ spot: Spot, name: Whole });

export const StoreChildRequest = z.discriminatedUnion("action", [
	z.strictObject({
		action: z.literal("look"),
		spots: z.array(z.strictObject({ place: DockerPlace, spot: Spot })).max(9),
	}),
	/** The empty folder a copy goes into. `becomes`: the name it is to have when it is whole, which must be free. */
	z.strictObject({ action: z.literal("make"), spot: Spot, becomes: Whole }),
	z.strictObject({ action: z.literal("copy"), from: Side, to: Spot }),
	z.strictObject({ action: z.literal("compare"), from: Side, to: Spot }),
	z.strictObject({
		action: z.literal("seal"),
		spot: Spot,
		becomes: Whole,
		containers: Containers,
	}),
	z.strictObject({
		action: z.literal("note"),
		spot: Spot,
		containers: Containers,
	}),
	z.strictObject({ action: z.literal("discard"), spot: Spot }),
	z.strictObject({ action: z.literal("remove"), spot: Spot, name: Whole }),
	z.strictObject({ action: z.literal("measure"), side: Side }),
	/** Takes BuildKit's index away: it names layers an empty store does not have. */
	z.strictObject({ action: z.literal("cache-aside"), dir: Path }),
]);
export type StoreChildRequest = z.infer<typeof StoreChildRequest>;

export const STORE_REFUSALS = [
	"not-mounted",
	"link",
	"exists",
	"missing",
	"no-room",
	"failed",
	"differs",
] as const;
export const StoreLook = z.strictObject({
	place: DockerPlace,
	store: z.boolean(),
	old: z.boolean(),
	older: z.boolean(),
	fresh: z.boolean(),
	/** Something unfinished, or half removed. */
	rest: z.boolean(),
	/** Null: there is none, or not one of neod's. */
	note: Containers.nullable(),
});
export type StoreLook = z.infer<typeof StoreLook>;
export const StoreChildAnswer = z.union([
	z.strictObject({
		ok: z.literal(true),
		looks: z.array(StoreLook).optional(),
		bytes: z.number().int().nonnegative().optional(),
	}),
	z.strictObject({ ok: z.literal(false), refusal: z.enum(STORE_REFUSALS) }),
]);
export type StoreChildAnswer = z.infer<typeof StoreChildAnswer>;

export interface StoreChildDeps {
	/** The uid that owns what neod makes (0). */
	rootUid: number;
	/** The device mounted at a path by the host's table and the one this process reaches there; null when they differ. */
	deviceAt: (
		path: string,
	) => Promise<{ device: string; readOnly: boolean } | null>;
	/** Whether something is mounted over this folder: what is seen there is then not what lies on this disk. */
	covered: (path: string) => Promise<boolean>;
	bins: { rsync: string; rm: string; du: string; sync: string };
	/** Tests: what rsync cannot do without root is left out. */
	rsyncArgs: readonly string[];
	/** A device other than the folder's on the way to it means a mount inside; tests have one file system. */
	sameDevice: boolean;
	/** The folders from here on are looked at: "" is the root of the host; a test has its own folder for that. */
	base: string;
}

class Refused extends Error {
	constructor(readonly refusal: (typeof STORE_REFUSALS)[number]) {
		super(refusal);
	}
}

/**
 * Everything of a file: links as links, hard links, owners by number, modes, times to the nanosecond, devices (whiteouts are
 * character devices 0:0), ACLs, every extended attribute root can read (`trusted.overlay.*`, `security.capability`), holes.
 */
export const RSYNC_ARGS = [
	"--archive",
	"--hard-links",
	"--acls",
	"--xattrs",
	"--sparse",
	"--numeric-ids",
	"--one-file-system",
	"--modify-window=-1",
] as const;

const lstatOrNull = async (path: string): Promise<Stats | null> => {
	try {
		return await lstat(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
};

/** Runs a fixed program; its output is counted and searched, never kept or passed on. */
function program(
	file: string,
	args: string[],
	onLine: (line: string) => void = () => {},
): Promise<{ code: number | null; full: boolean }> {
	return new Promise((resolve, reject) => {
		const child = spawn(file, args, {
			stdio: ["ignore", "pipe", "pipe"],
			env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LC_ALL: "C" },
			cwd: "/",
		});
		let rest = "";
		let full = false;
		child.stdout.setEncoding("utf8").on("data", (text: string) => {
			const lines = (rest + text).split("\n");
			// a line without an end is of no use, however long it gets
			rest = (lines.pop() ?? "").slice(0, 4096);
			for (const line of lines) if (line !== "") onLine(line);
		});
		child.stderr.setEncoding("utf8").on("data", (text: string) => {
			if (/No space left on device|Disk quota exceeded/.test(text)) full = true;
		});
		child.on("error", reject);
		child.on("close", (code) => {
			if (rest !== "") onLine(rest);
			resolve({ code, full });
		});
	});
}

async function flush(path: string): Promise<void> {
	const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY);
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
}

export async function runStoreChild(
	request: StoreChildRequest,
	deps: StoreChildDeps,
): Promise<StoreChildAnswer> {
	/** A real folder of root's, not reached through a link. Null when there is nothing of that name. */
	async function folder(path: string): Promise<Stats | null> {
		const info = await lstatOrNull(path);
		if (info === null) return null;
		if (!info.isDirectory() || info.uid !== deps.rootUid)
			throw new Refused("link");
		return info;
	}

	/** The folder of a place, each step to it looked at, on the file system it must be on. `read`: nothing is written there. */
	async function ready(spot: Spot, read = false): Promise<Stats> {
		const { dir, on } = spot;
		if (on !== null) {
			const at = await deps.deviceAt(on.mount);
			if (at?.device !== on.device || (at.readOnly && !read))
				throw new Refused("not-mounted");
		}
		if (on !== null && !dir.startsWith(`${on.mount}/`))
			throw new Refused("link");
		const start = on === null ? deps.base : on.mount;
		let path = start;
		let info: Stats | null = null;
		const base = on === null ? null : await stat(on.mount);
		for (const name of dir.slice(start.length).split("/").filter(Boolean)) {
			path = `${path}/${name}`;
			info = await folder(path);
			if (info === null) throw new Refused("missing");
			if (base && deps.sameDevice && info.dev !== base.dev)
				throw new Refused("not-mounted");
		}
		if (info === null) throw new Refused("missing");
		return info;
	}

	/** Whether a whole store has this name. An empty folder is none: that is what a move leaves in the place of the old one. */
	async function whole(dir: string, name: string): Promise<boolean> {
		const path = join(dir, name);
		if ((await folder(path)) === null) return false;
		return (await folder(join(path, METADATA))) !== null;
	}

	async function requireFree(path: string): Promise<void> {
		if ((await lstatOrNull(path)) !== null) throw new Refused("exists");
	}

	async function erase(dir: string, name: string): Promise<void> {
		const path = join(dir, name);
		if ((await folder(path)) === null) return;
		// under a name nothing takes for a store, before the first file goes
		const gone = join(dir, STORE_NAMES.gone);
		if (path !== gone && (await folder(gone)) !== null)
			await erase(dir, STORE_NAMES.gone);
		if (path !== gone) await rename(path, gone);
		await flush(dir);
		const { code } = await program(deps.bins.rm, [
			"--recursive",
			"--force",
			"--one-file-system",
			"--",
			gone,
		]);
		if (code !== 0) throw new Refused("failed");
	}

	async function look(place: DockerPlace, spot: Spot): Promise<StoreLook> {
		const none = {
			place,
			store: false,
			old: false,
			older: false,
			fresh: false,
			rest: false,
			note: null,
		};
		try {
			await ready(spot, true);
		} catch (error) {
			if (error instanceof Refused) return none;
			throw error;
		}
		const has = (name: string) =>
			whole(spot.dir, name).catch((error) => {
				if (error instanceof Refused) return false;
				throw error;
			});
		const note = await readFile(join(spot.dir, NOTE), {
			encoding: "utf8",
			flag: constants.O_RDONLY | constants.O_NOFOLLOW,
		}).catch(() => null);
		const ids = Containers.safeParse(note?.split("\n").filter(Boolean));
		return {
			place,
			// with a data disk's store over it, Docker's path shows that one
			store:
				!(await deps.covered(join(spot.dir, STORE_NAMES.store))) &&
				(await has(STORE_NAMES.store)),
			old: await has(STORE_NAMES.old),
			older: await has(STORE_NAMES.older),
			fresh: await has(STORE_NAMES.fresh),
			rest:
				(await lstatOrNull(join(spot.dir, STORE_NAMES.part))) !== null ||
				(await lstatOrNull(join(spot.dir, STORE_NAMES.gone))) !== null,
			note: ids.success ? ids.data : null,
		};
	}

	/** Both ends of a copy, looked at again right before. */
	async function ends(from: z.infer<typeof Side>, to: Spot) {
		await ready(from.spot, true);
		await ready(to);
		const source = join(from.spot.dir, STORE_NAMES[from.name]);
		const target = join(to.dir, STORE_NAMES.part);
		if (!(await whole(from.spot.dir, STORE_NAMES[from.name])))
			throw new Refused("missing");
		if ((await folder(target)) === null) throw new Refused("missing");
		return { source, target };
	}

	async function writeNote(spot: Spot, containers: string[]): Promise<void> {
		const path = join(spot.dir, NOTE);
		const temp = `${path}.new`;
		await rm(temp, { force: true });
		await writeFile(temp, containers.map((id) => `${id}\n`).join(""), {
			mode: 0o600,
			flag: "wx",
			flush: true,
		});
		await rename(temp, path);
		await flush(spot.dir);
	}

	async function act(): Promise<StoreChildAnswer> {
		switch (request.action) {
			case "look": {
				const looks: StoreLook[] = [];
				for (const { place, spot } of request.spots)
					looks.push(await look(place, spot));
				return { ok: true, looks };
			}
			case "make": {
				const { spot } = request;
				if (spot.on !== null) {
					// `neod` is there on every data disk; the folder in it is made with the first move
					const parent = { ...spot, dir: join(spot.dir, "..") };
					await ready(parent);
					if ((await lstatOrNull(spot.dir)) === null) {
						await mkdir(spot.dir, { mode: 0o700 });
						await flush(parent.dir);
					}
				}
				await ready(spot);
				const becomes = join(spot.dir, STORE_NAMES[request.becomes]);
				// `back` of docker/neo-docker-store.sh leaves an empty folder of that name when the power goes between the exchange of the
				// names and the end: no copy, shown nowhere and offered to nobody to delete. Only an empty folder goes by this.
				await rmdir(becomes).catch(() => {});
				await requireFree(becomes);
				await requireFree(join(spot.dir, STORE_NAMES.part));
				// what an earlier store here was left with says nothing about this one
				await unlink(join(spot.dir, NOTE)).catch((error) => {
					if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				});
				await mkdir(join(spot.dir, STORE_NAMES.part), { mode: 0o700 });
				await flush(spot.dir);
				return { ok: true };
			}
			case "copy": {
				const { source, target } = await ends(request.from, request.to);
				const { code, full } = await program(deps.bins.rsync, [
					...deps.rsyncArgs,
					"--",
					`${source}/`,
					`${target}/`,
				]);
				// 24, a file that went meanwhile, is a failure too: nothing may work in there
				if (code !== 0) throw new Refused(full ? "no-room" : "failed");
				if ((await program(deps.bins.sync, ["-f", target])).code !== 0)
					throw new Refused("failed");
				return { ok: true };
			}
			case "compare": {
				const { source, target } = await ends(request.from, request.to);
				let lines = 0;
				const { code } = await program(
					deps.bins.rsync,
					[
						...deps.rsyncArgs,
						"--dry-run",
						"--checksum",
						"--delete",
						// what is different, without its name
						"--out-format=%i",
						"--",
						`${source}/`,
						`${target}/`,
					],
					() => {
						lines += 1;
					},
				);
				if (code !== 0) throw new Refused("failed");
				if (lines > 0) throw new Refused("differs");
				return { ok: true };
			}
			case "seal": {
				const { spot } = request;
				await ready(spot);
				const part = join(spot.dir, STORE_NAMES.part);
				const to = join(spot.dir, STORE_NAMES[request.becomes]);
				if (!(await whole(spot.dir, STORE_NAMES.part)))
					throw new Refused("missing");
				await requireFree(to);
				if ((await program(deps.bins.sync, ["-f", part])).code !== 0)
					throw new Refused("failed");
				// before the name: a whole store always says whose it is
				await writeNote(spot, request.containers);
				await rename(part, to);
				await flush(spot.dir);
				return { ok: true };
			}
			case "note": {
				await ready(request.spot);
				await writeNote(request.spot, request.containers);
				return { ok: true };
			}
			case "discard": {
				await ready(request.spot);
				await erase(request.spot.dir, STORE_NAMES.gone);
				await erase(request.spot.dir, STORE_NAMES.part);
				return { ok: true };
			}
			case "remove": {
				await ready(request.spot);
				if (!(await whole(request.spot.dir, STORE_NAMES[request.name])))
					throw new Refused("missing");
				await erase(request.spot.dir, STORE_NAMES[request.name]);
				return { ok: true };
			}
			case "measure": {
				const { spot, name } = request.side;
				await ready(spot, true);
				if ((await folder(join(spot.dir, STORE_NAMES[name]))) === null)
					throw new Refused("missing");
				let bytes = 0;
				const { code } = await program(
					deps.bins.du,
					[
						"--summarize",
						"--one-file-system",
						"--block-size=1",
						"--",
						join(spot.dir, STORE_NAMES[name]),
					],
					(line) => {
						bytes = Number(/^(\d+)\t/.exec(line)?.[1] ?? bytes);
					},
				);
				// 1: a file went while it looked, which is no matter for a size while Docker runs
				if (code !== 0 && code !== 1) throw new Refused("failed");
				return { ok: true, bytes };
			}
			case "cache-aside": {
				const cache = join(request.dir, "buildkit");
				if ((await folder(cache)) === null || !(await readdir(cache)).length)
					return { ok: true };
				const aside = `${cache}.neo-old`;
				const remove = async () => {
					if ((await folder(aside)) === null) return 0;
					return (
						await program(deps.bins.rm, [
							"--recursive",
							"--force",
							"--one-file-system",
							"--",
							aside,
						])
					).code;
				};
				// one that a cut left
				if ((await remove()) !== 0) throw new Refused("failed");
				await rename(cache, aside);
				await flush(request.dir);
				// an index of layers that are gone is of no use to anybody; what cannot be removed is in nobody's way
				await remove().catch(() => {});
				return { ok: true };
			}
		}
	}

	try {
		return await act();
	} catch (error) {
		if (error instanceof Refused) return { ok: false, refusal: error.refusal };
		const code = (error as NodeJS.ErrnoException).code ?? "";
		if (["ENOSPC", "EDQUOT"].includes(code))
			return { ok: false, refusal: "no-room" };
		throw error;
	}
}

export const realStoreChildDeps = (): StoreChildDeps => ({
	rootUid: 0,
	deviceAt: async (path) => {
		const state = mountStateAt(await readFile(HOST_MOUNTS, "utf8"), path);
		return state.device !== null &&
			deviceNumber((await stat(path, { bigint: true })).dev) === state.device
			? { device: state.device, readOnly: state.readOnly }
			: null;
	},
	covered: async (path) =>
		mountStateAt(await readFile(HOST_MOUNTS, "utf8"), path).mounted,
	bins: {
		rsync: "/usr/bin/rsync",
		rm: "/usr/bin/rm",
		du: "/usr/bin/du",
		sync: "/usr/bin/sync",
	},
	rsyncArgs: RSYNC_ARGS,
	sameDevice: true,
	base: "",
});

async function main(): Promise<void> {
	const request = StoreChildRequest.parse(JSON.parse(process.argv[2] ?? ""));
	process.stdout.write(
		JSON.stringify(await runStoreChild(request, realStoreChildDeps())),
	);
}

if (process.argv[1] === fileURLToPath(import.meta.url))
	main().catch(() => process.exit(2));
