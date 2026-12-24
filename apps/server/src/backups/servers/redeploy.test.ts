import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import type * as FsPromises from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseProjects, parseStandalone } from "@neo/host";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { backupItem } from "../../db/schema.js";
import { stampOf } from "../docker/service.js";
import {
	APP,
	anon,
	type Box,
	inspectLines,
	type Mount,
	mountpointOf,
	standaloneLine,
} from "./redeploy-fixtures.test-support.js";
import { type ServersRig, serversRig } from "./test-support.js";
import { readMemory } from "./volumes.js";

// The owner's fault: an app deployed again has new unnamed volumes (and, for a container Compose did not start, a new name), and
// the item still names the old ones. The server here answers with recorded inspect lines, read by the real parser.

// The restore area on another file system than the folder a backup is unpacked in: a rename there fails with EXDEV.
const otherDisk = vi.hoisted(() => ({ prefix: null as string | null }));
vi.mock("node:fs/promises", async (original) => {
	const real = await original<typeof FsPromises>();
	return {
		...real,
		rename: async (from: string, to: string) => {
			if (otherDisk.prefix && String(to).startsWith(otherDisk.prefix))
				throw Object.assign(new Error("cross-device link not permitted"), {
					code: "EXDEV",
				});
			return real.rename(from, to);
		},
	};
});

let t: ServersRig;
/** What the server runs now: the compose app's inspect lines and the other containers'. */
let composeLines = "";
let otherLines = "";

beforeEach(async () => {
	t = await serversRig();
	composeLines = "";
	otherLines = "";
	t.remote.projects = async () => parseProjects(composeLines);
	t.remote.standalone = async () => parseStandalone(otherLines);
	// the fake server's own docker does not know these apps: the calls are only recorded
	t.remote.compose = async (_conn, spec) => {
		t.remote.composeCalls.push({ ...spec });
	};
	t.remote.container = async (_conn, spec) => {
		t.remote.containerCalls.push({ ...spec });
	};
});
afterEach(async () => {
	otherDisk.prefix = null;
	await t.close();
});

const onServer = (path: string) => join(t.remote.root, path);
const put = (path: string, text: string) => {
	mkdirSync(dirname(onServer(path)), { recursive: true });
	writeFileSync(onServer(path), text);
};
const fill = (volume: string, text: string) =>
	put(`${mountpointOf(volume)}/f.txt`, text);

const UPLOADS = anon("a1");
const CACHE = anon("b2");
const WORK = anon("c3");
const UPLOADS2 = anon("d4");
const CACHE2 = anon("e5");
const WORK2 = anon("f6");
const DB = `${APP}_db`;

/** The app before (and after) a redeploy: two services with `/data`, one of them with two unnamed volumes, and a named one. */
const boxes = (uploads: string, cache: string, work: string): Box[] => [
	{
		service: "app",
		mounts: [
			{ volume: uploads, at: "/data" },
			{ volume: cache, at: "/cache" },
		],
	},
	{ service: "worker", mounts: [{ volume: work, at: "/data" }] },
	{ service: "db", mounts: [{ volume: DB, at: "/var/lib/db" }] },
];
const BEFORE = () => inspectLines(boxes(UPLOADS, CACHE, WORK), "1");
const AFTER = () => inspectLines(boxes(UPLOADS2, CACHE2, WORK2), "2");

function seed() {
	for (const [volume, text] of [
		[UPLOADS, "uploads 1"],
		[CACHE, "cache 1"],
		[WORK, "work 1"],
		[DB, "db 1"],
		[UPLOADS2, "uploads 2"],
		[CACHE2, "cache 2"],
		[WORK2, "work 2"],
	] as const)
		fill(volume, text);
}

async function added(kind: "project" | "container" = "project", name = APP) {
	const server = await t.addServer();
	const done = await t.servers.backUpFound({
		id: server.id,
		names: [{ kind, name }],
	});
	return { server: server.id, item: done.made[0] as string };
}

/** The app as the fixtures' "before", added as an item. */
async function app() {
	seed();
	composeLines = BEFORE();
	return added();
}

const stored = (item: string) =>
	t.rig.h.db.select().from(backupItem).where(eq(backupItem.id, item)).get()
		?.config as {
		container?: string;
		volumes: { name: string; enabled: boolean }[];
		bindMounts: { source: string; enabled: boolean }[];
		dumps?: { service: string }[];
	};

const switches = (item: string) =>
	Object.fromEntries(stored(item).volumes.map((v) => [v.name, v.enabled]));

/** Puts a stored configuration as an earlier neod left it (no identity was ever learned for these names). */
function asBefore(item: string, patch: Record<string, unknown>) {
	const config = { ...stored(item), ...patch };
	t.rig.h.db
		.update(backupItem)
		.set({ config })
		.where(eq(backupItem.id, item))
		.run();
	t.rig.h.db.$client
		.prepare("delete from setting where key like 'backups.servers.%'")
		.run();
}

const lastRun = (item: string) => t.items.runs({ itemId: item })[0];
const snapshots = () => t.rig.restic.repo?.snapshots ?? [];
const lastSnapshot = () => snapshots().at(-1);
const manifestOf = (snap: ReturnType<typeof lastSnapshot>) =>
	JSON.parse(String(snap?.files?.get("/dumps/.neo-server.json"))) as {
		roots: { path: string; what: string; name: string | null }[];
	};
const volumesIn = (snap: ReturnType<typeof lastSnapshot>) =>
	manifestOf(snap)
		.roots.filter((r) => r.what === "volume")
		.map((r) => r.name)
		.sort();
const inMirror = (item: string, volume: string) =>
	existsSync(join(t.mirrorRoot, item, mountpointOf(volume), "f.txt"));

describe("an app that was deployed again", () => {
	test("the next backup follows the unnamed volumes to their new names, keeps the switches and says so", async () => {
		const { item } = await app();
		await t.items.setConfig(item, {
			kind: "server-project",
			...stored(item),
			volumes: stored(item).volumes.map((v) => ({
				...v,
				enabled: v.name !== CACHE,
			})),
		} as never);
		await t.backup(item);
		expect(lastRun(item)).toMatchObject({ result: "succeeded" });
		expect(volumesIn(lastSnapshot())).toEqual([UPLOADS, WORK, DB].sort());

		composeLines = AFTER();
		await t.backup(item);
		expect(lastRun(item)).toMatchObject({ result: "succeeded" });
		expect(switches(item)).toEqual({
			[UPLOADS2]: true,
			[CACHE2]: false,
			[WORK2]: true,
			[DB]: true,
		});
		expect(volumesIn(lastSnapshot())).toEqual([UPLOADS2, WORK2, DB].sort());
		expect(lastRun(item)?.error).toContain("unnamed volume of app, /data");
		expect(lastRun(item)?.error).toContain("unnamed volume of worker, /data");
		expect(t.items.get(item)).toMatchObject({ state: "protected" });
		// the old volumes' copies go once the new state is in the repository, and are not in the new backup
		expect(inMirror(item, UPLOADS)).toBe(false);
		expect(inMirror(item, UPLOADS2)).toBe(true);
		const call = t.rig.restic.calledWith("backup").at(-1);
		expect(call?.args).toContain(`--exclude=/mirror${mountpointOf(UPLOADS)}`);
		// the older backup keeps its own names
		expect(volumesIn(snapshots()[0])).toEqual([UPLOADS, WORK, DB].sort());
		// the stored settings are still what the release before reads: names and switches only
		for (const v of stored(item).volumes)
			expect(Object.keys(v).sort()).toEqual(["enabled", "name"]);
	});

	test("the old copy stays in the mirror until a backup of the new state is in the repository", async () => {
		const { item } = await app();
		await t.backup(item);
		composeLines = AFTER();
		const pull = t.remote.pull.bind(t.remote);
		t.remote.pull = async (conn, spec, io) =>
			spec.dryRun ? pull(conn, spec, io) : { code: 12 };
		await t.backup(item);
		expect(lastRun(item)).toMatchObject({ result: "failed" });
		expect(inMirror(item, UPLOADS)).toBe(true);
		// still there through a second failure, when the settings already name the new volume
		await t.backup(item);
		expect(inMirror(item, UPLOADS)).toBe(true);
		t.remote.pull = pull;
		await t.backup(item);
		expect(lastRun(item)).toMatchObject({ result: "succeeded" });
		expect(inMirror(item, UPLOADS)).toBe(false);
	});

	test("entries saved before, whose volumes are gone: replaced by the app's new ones, and the run says what changed", async () => {
		const { item } = await app();
		await t.backup(item);
		asBefore(item, {});
		composeLines = AFTER();
		await t.backup(item);
		expect(lastRun(item)).toMatchObject({ result: "succeeded" });
		expect(switches(item)).toEqual({
			[UPLOADS2]: true,
			[CACHE2]: true,
			[WORK2]: true,
			[DB]: true,
		});
		expect(lastRun(item)?.error).toContain("taken off the list");
		expect(lastRun(item)?.error).toContain("unnamed volume of app, /cache");
		expect(inMirror(item, UPLOADS)).toBe(false);
		const config = (await t.items.getConfig(item)) as unknown as {
			volumes: { name: string; isNew?: boolean }[];
			changes?: { lines: string[] };
		};
		expect(config.volumes.find((v) => v.name === UPLOADS2)?.isNew).toBe(true);
		expect(config.changes?.lines.join(" ")).toContain("taken off the list");
	});

	test("one of the gone entries was switched off: the new ones are included and named, with a word about it", async () => {
		const { item } = await app();
		asBefore(item, {
			volumes: stored(item).volumes.map((v) => ({
				...v,
				enabled: v.name !== CACHE,
			})),
		});
		composeLines = AFTER();
		await t.backup(item);
		expect(switches(item)[CACHE2]).toBe(true);
		expect(lastRun(item)?.error).toContain("was switched off");
		expect(lastRun(item)?.error).toContain("unnamed volume of app, /cache");
	});

	test("when the old and the new ones do not add up, nothing is taken off and the backup is not called complete", async () => {
		const { item } = await app();
		await t.backup(item);
		asBefore(item, {});
		// the app comes back with one unnamed volume less
		composeLines = inspectLines(
			[
				{ service: "app", mounts: [{ volume: UPLOADS2, at: "/data" }] },
				{ service: "worker", mounts: [{ volume: WORK2, at: "/data" }] },
				{ service: "db", mounts: [{ volume: DB, at: "/var/lib/db" }] },
			],
			"2",
		);
		await t.backup(item);
		expect(lastRun(item)).toMatchObject({ result: "succeeded" });
		expect(lastRun(item)?.error).toContain(
			"no container of the app has it now",
		);
		expect(lastRun(item)?.error).toContain(
			"cannot tell which new unnamed volume took whose place",
		);
		// the three of before and the two of now, and the named one
		expect(Object.keys(switches(item))).toHaveLength(6);
		expect(switches(item)).toMatchObject({
			[UPLOADS]: true,
			[CACHE]: true,
			[WORK]: true,
			[UPLOADS2]: true,
			[WORK2]: true,
		});
		expect(t.items.get(item).state).toBe("incomplete");
		expect(t.items.get(item).missingGone).toHaveLength(3);
		// the old ones' last copies stay in the newest backup
		expect(volumesIn(lastSnapshot())).toEqual(
			[UPLOADS, CACHE, WORK, UPLOADS2, WORK2, DB].sort(),
		);
	});

	test("entries without a place are paired at the first look only: later nothing is guessed", async () => {
		const { item } = await app();
		await t.backup(item);
		asBefore(item, {});
		// the app's services are gone at the first look
		composeLines = inspectLines(
			boxes(UPLOADS, CACHE, WORK).filter((b) => b.service === "db"),
			"1",
		);
		await t.backup(item);
		// as many unnamed volumes as before turn up later: they may be anything
		composeLines = AFTER();
		await t.backup(item);
		expect(Object.keys(switches(item))).toHaveLength(7);
		expect(lastRun(item)?.error).not.toContain("taken off the list");
		expect(t.items.get(item).missingGone).toHaveLength(3);
	});

	test("during a rolling update both containers are there: both volumes are copied, later only the new one", async () => {
		const { item } = await app();
		await t.items.setConfig(item, {
			kind: "server-project",
			...stored(item),
			volumes: stored(item).volumes.map((v) => ({
				...v,
				enabled: v.name !== CACHE,
			})),
		} as never);
		await t.backup(item);
		composeLines = `${BEFORE()}\n${AFTER()}`;
		await t.backup(item);
		expect(lastRun(item)).toMatchObject({ result: "succeeded" });
		expect(volumesIn(lastSnapshot())).toEqual(
			[UPLOADS, UPLOADS2, WORK, WORK2, DB].sort(),
		);
		expect(switches(item)[CACHE2]).toBe(false);
		composeLines = AFTER();
		await t.backup(item);
		expect(Object.keys(switches(item)).sort()).toEqual(
			[UPLOADS2, CACHE2, WORK2, DB].sort(),
		);
		expect(switches(item)[CACHE2]).toBe(false);
		expect(t.items.get(item)).toMatchObject({ state: "protected" });
	});

	test("a container that is down is still read; one that was removed leaves its volume kept and the backup incomplete", async () => {
		const { item } = await app();
		composeLines = inspectLines(
			boxes(UPLOADS, CACHE, WORK).map((b) => ({ ...b, running: false })),
			"1",
		);
		await t.backup(item);
		expect(lastRun(item)).toMatchObject({ result: "succeeded" });
		expect(t.items.get(item)).toMatchObject({ state: "protected" });

		composeLines = inspectLines(
			boxes(UPLOADS, CACHE, WORK).filter((b) => b.service !== "worker"),
			"1",
		);
		await t.backup(item);
		expect(lastRun(item)).toMatchObject({ result: "succeeded" });
		expect(t.items.get(item)).toMatchObject({
			state: "incomplete",
			missing: ["unnamed volume of worker, /data"],
		});
		// the last copy of it is still in the newest backup
		expect(volumesIn(lastSnapshot())).toContain(WORK);
		expect(inMirror(item, WORK)).toBe(true);
	});

	test("docker cannot read a container: the run fails and the scan changes nothing", async () => {
		const { server, item } = await app();
		await t.backup(item);
		composeLines = inspectLines(
			boxes(UPLOADS2, CACHE2, WORK2).map((b) =>
				b.service === "app" ? { ...b, partial: true } : b,
			),
			"2",
		);
		await t.servers.rescan(server);
		expect(Object.keys(switches(item))).toContain(UPLOADS);
		await t.backup(item);
		expect(lastRun(item)).toMatchObject({ result: "failed" });
		expect(Object.keys(switches(item))).toContain(UPLOADS);
	});

	test("the daily scan follows the new names too, before the next backup", async () => {
		const { server, item } = await app();
		composeLines = AFTER();
		await t.servers.rescan(server);
		expect(Object.keys(switches(item)).sort()).toEqual(
			[UPLOADS2, CACHE2, WORK2, DB].sort(),
		);
		// the next run still says what changed, and only that run
		await t.backup(item);
		expect(lastRun(item)?.error).toContain("followed to the new volume");
		await t.backup(item);
		expect(lastRun(item)).toMatchObject({ result: "succeeded", error: null });
	});
});

describe("volumes and bind mounts an app gets later, and ones that go", () => {
	test("a new volume and a new bind mount are found, included and named", async () => {
		const { item } = await app();
		await t.backup(item);
		put("/srv/extra/e.txt", "extra");
		fill(`${APP}_logs`, "logs");
		const more: Mount[] = [
			{ volume: `${APP}_logs`, at: "/logs" },
			{ bind: "/srv/extra", at: "/extra" },
			{ bind: "/var/run/docker.sock", at: "/var/run/docker.sock" },
		];
		composeLines = inspectLines(
			boxes(UPLOADS, CACHE, WORK).map((b) =>
				b.service === "app" ? { ...b, mounts: [...b.mounts, ...more] } : b,
			),
			"1",
		);
		await t.backup(item);
		expect(lastRun(item)).toMatchObject({ result: "succeeded" });
		expect(switches(item)[`${APP}_logs`]).toBe(true);
		expect(stored(item).bindMounts).toEqual([
			{ source: "/srv/extra", enabled: true },
		]);
		expect(lastRun(item)?.error).toContain(`volume ${APP}_logs`);
		expect(lastRun(item)?.error).toContain("/srv/extra");
		expect(volumesIn(lastSnapshot())).toContain(`${APP}_logs`);
		expect(manifestOf(lastSnapshot()).roots.map((r) => r.path)).toContain(
			"/srv/extra",
		);
	});

	test("a named volume that is gone: the rest is copied, the item stays incomplete until it is switched off", async () => {
		const { item } = await app();
		await t.backup(item);
		composeLines = inspectLines(
			boxes(UPLOADS, CACHE, WORK).filter((b) => b.service !== "db"),
			"1",
		);
		await t.backup(item);
		expect(lastRun(item)).toMatchObject({ result: "succeeded" });
		expect(lastRun(item)?.error).toContain(
			`Not copied: volume ${DB} (no container of the app has it now)`,
		);
		expect(t.items.get(item)).toMatchObject({
			state: "incomplete",
			missing: [`volume ${DB}`],
		});
		expect(
			t.items.attention().find((a) => a.id === `backup-incomplete:${item}`)
				?.detail,
		).toContain("Switch it off");
		await t.items.setConfig(item, {
			kind: "server-project",
			...stored(item),
			volumes: stored(item).volumes.map((v) => ({
				...v,
				enabled: v.name !== DB,
			})),
		} as never);
		expect(t.items.get(item)).toMatchObject({ state: "protected" });
		await t.backup(item);
		expect(volumesIn(lastSnapshot())).not.toContain(DB);
		expect(inMirror(item, DB)).toBe(false);
	});

	test("when nothing at all is left to copy, the backup fails and names what is gone", async () => {
		const { item } = await app();
		await t.backup(item);
		composeLines = inspectLines([{ service: "app", mounts: [] }], "2");
		await t.backup(item);
		expect(lastRun(item)).toMatchObject({ result: "failed" });
		expect(lastRun(item)?.error).toContain("nothing to copy");
		expect(lastRun(item)?.error).toContain(`volume ${DB}`);
		expect(inMirror(item, DB)).toBe(true);
	});

	test("a service scaled to two containers: both volumes, and one less later", async () => {
		seed();
		const two = (names: string[]): string =>
			inspectLines(
				names.map((volume, i) => ({
					service: "app",
					name: `app-${APP}-${i}`,
					mounts: [{ volume, at: "/data" }],
				})),
				"1",
			);
		composeLines = two([UPLOADS, CACHE]);
		const { item } = await added();
		await t.backup(item);
		expect(volumesIn(lastSnapshot())).toEqual([UPLOADS, CACHE].sort());
		composeLines = two([UPLOADS2, CACHE2]);
		await t.backup(item);
		expect(volumesIn(lastSnapshot())).toEqual([UPLOADS2, CACHE2].sort());
		composeLines = two([UPLOADS2]);
		await t.backup(item);
		expect(Object.keys(switches(item))).toEqual([UPLOADS2]);
		expect(t.items.get(item)).toMatchObject({ state: "protected" });
	});
});

describe("restoring a backup made before a redeploy", () => {
	const firstPoint = async (item: string) =>
		(await t.items.points(item)).at(-1)?.pointId as string;
	const stamp = () => stampOf(t.rig.h.now.value, t.rig.zone.value);
	const read = (path: string) => readFileSync(onServer(path), "utf8");

	/** A backup, a redeploy, and what the app wrote into its new volumes since. */
	async function redeployed() {
		const made = await app();
		await t.backup(made.item);
		composeLines = AFTER();
		await t.backup(made.item);
		return made;
	}

	async function restore(
		item: string,
		what: Record<string, unknown>,
		where: "copy" | "in-place",
		pointId?: string,
	) {
		const { jobId } = await t.items.restore({
			itemId: item,
			pointId: pointId ?? (await firstPoint(item)),
			what: what as never,
			where,
			...(where === "in-place" ? { confirm: t.items.get(item).name } : {}),
		});
		await t.rig.done(jobId);
		return t.rig.h.jobs.get(jobId);
	}

	test("one volume, picked by its new name, in place: it goes into the volume at that place now", async () => {
		const { item } = await redeployed();
		const job = await restore(
			item,
			{ kind: "volume", name: UPLOADS2 },
			"in-place",
		);
		expect(job?.state).toBe("succeeded");
		expect(read(`${mountpointOf(UPLOADS2)}/f.txt`)).toBe("uploads 1");
		expect(read(`${mountpointOf(CACHE2)}/f.txt`)).toBe("cache 2");
		// nothing was written into the volume of the old name
		expect(t.remote.moves.map((m) => m.from)).toEqual([mountpointOf(UPLOADS2)]);
	});

	test("the whole app as a copy lands next to the volumes of now", async () => {
		const { item } = await redeployed();
		const s = stamp();
		const job = await restore(item, { kind: "whole" }, "copy");
		expect(job?.state).toBe("succeeded");
		expect(read(`${mountpointOf(UPLOADS2)}.neo-restored-${s}/f.txt`)).toBe(
			"uploads 1",
		);
		expect(read(`${mountpointOf(WORK2)}.neo-restored-${s}/f.txt`)).toBe(
			"work 1",
		);
		expect(
			existsSync(onServer(`${mountpointOf(UPLOADS)}.neo-restored-${s}`)),
		).toBe(false);
	});

	test("picked files of an old volume go into the volume at that place now", async () => {
		const { item } = await redeployed();
		const s = stamp();
		const job = await restore(
			item,
			{ kind: "paths", paths: [`/mirror${mountpointOf(WORK)}/f.txt`] },
			"copy",
		);
		expect(job?.state).toBe("succeeded");
		expect(read(`${mountpointOf(WORK2)}/f.txt.neo-restored-${s}`)).toBe(
			"work 1",
		);
	});

	test("two containers are at that place now: in place is refused, a copy goes to a folder on this host", async () => {
		const { item } = await redeployed();
		composeLines = `${AFTER()}\n${inspectLines(
			[{ service: "app", mounts: [{ volume: anon("77"), at: "/data" }] }],
			"3",
		)}`;
		const refused = await restore(
			item,
			{ kind: "volume", name: UPLOADS2 },
			"in-place",
		);
		expect(refused?.state).toBe("failed");
		expect(refused?.message).toContain("cannot tell");
		expect(refused?.message).toContain("as a copy");
		expect(t.remote.moves).toEqual([]);
		expect(t.remote.composeCalls).toEqual([]);

		const copy = await restore(
			item,
			{ kind: "volume", name: UPLOADS2 },
			"copy",
		);
		expect(copy?.state).toBe("succeeded");
		const to = (copy?.result as { restoredTo: string } | undefined)
			?.restoredTo as string;
		expect(to.startsWith(t.restoredRoot)).toBe(true);
		expect(readFileSync(join(to, "f.txt"), "utf8")).toBe("uploads 1");
	});

	test("an old backup whose volume neod never identified is restored to a folder, never in place", async () => {
		const { item } = await app();
		await t.backup(item);
		const point = await firstPoint(item);
		// as a release without the identity file left it
		lastSnapshot()?.files?.delete("/dumps/.neo-volumes.json");
		asBefore(item, {});
		composeLines = AFTER();
		await t.backup(item);
		const refused = await restore(item, { kind: "whole" }, "in-place", point);
		expect(refused?.state).toBe("failed");
		expect(refused?.message).toContain("as a copy");
		expect(t.remote.moves).toEqual([]);
		const s = stamp();
		const copy = await restore(item, { kind: "whole" }, "copy", point);
		expect(copy?.state).toBe("succeeded");
		const result = copy?.result as {
			restoredToAll: string[];
			restoredHere: string[];
			restoredHereDir: string;
		};
		// nothing says which volume of now the old ones were: they land in a folder here, not beside a volume nothing uses
		expect(result.restoredHere).toHaveLength(3);
		for (const here of result.restoredHere)
			expect(here.startsWith(`${result.restoredHereDir}/`)).toBe(true);
		expect(result.restoredHereDir.startsWith(t.restoredRoot)).toBe(true);
		expect(result.restoredToAll).toEqual([
			`${mountpointOf(DB)}.neo-restored-${s}`,
		]);
		// one of them by name: the backup holds it, but nothing says under which of the old names
		const one = await restore(
			item,
			{ kind: "volume", name: UPLOADS2 },
			"copy",
			point,
		);
		expect(one?.state).toBe("failed");
		expect(one?.message).toContain("cannot tell which one this is");
		expect(one?.message).toContain("as a copy");
		expect(
			existsSync(onServer(`${mountpointOf(UPLOADS)}.neo-restored-${s}`)),
		).toBe(false);
	});

	test("an older backup without the identity file still finds its place from what neod learned since", async () => {
		const { item } = await app();
		await t.backup(item);
		const point = await firstPoint(item);
		lastSnapshot()?.files?.delete("/dumps/.neo-volumes.json");
		composeLines = AFTER();
		await t.backup(item);
		rmSync(onServer(mountpointOf(UPLOADS)), { recursive: true });
		const job = await restore(
			item,
			{ kind: "volume", name: UPLOADS2 },
			"in-place",
			point,
		);
		expect(job?.state).toBe("succeeded");
		expect(read(`${mountpointOf(UPLOADS2)}/f.txt`)).toBe("uploads 1");
	});
});

describe("a container that Coolify recreates under a new name", () => {
	const OLD = `${APP}-101010000001`;
	const NEW = `${APP}-121212000002`;
	const DATA = anon("12");
	const DATA2 = anon("34");

	async function container() {
		fill(DATA, "data 1");
		fill(DATA2, "data 2");
		otherLines = standaloneLine(OLD, [{ volume: DATA, at: "/data" }]);
		return added("container", OLD);
	}

	test("the item follows it, with its unnamed volume, and the scan does not report a new container", async () => {
		const { server, item } = await container();
		const name = t.items.get(item).name;
		await t.backup(item);
		otherLines = standaloneLine(NEW, [{ volume: DATA2, at: "/data" }]);
		await t.servers.rescan(server);
		expect(t.servers.get(server).scan?.new).toEqual([]);
		await t.backup(item);
		expect(lastRun(item)).toMatchObject({ result: "succeeded" });
		expect(stored(item).container).toBe(NEW);
		expect(switches(item)).toEqual({ [DATA2]: true });
		expect(t.items.get(item)).toMatchObject({ name, state: "protected" });
		expect(volumesIn(lastSnapshot())).toEqual([DATA2]);
	});

	test("a backup follows it without a scan, and an older backup restores in place into it", async () => {
		const { item } = await container();
		await t.backup(item);
		otherLines = standaloneLine(NEW, [{ volume: DATA2, at: "/data" }]);
		await t.backup(item);
		expect(lastRun(item)?.error).toContain(NEW);
		const { jobId } = await t.items.restore({
			itemId: item,
			pointId: (await t.items.points(item)).at(-1)?.pointId as string,
			what: { kind: "whole" },
			where: "in-place",
			confirm: t.items.get(item).name,
		});
		await t.rig.done(jobId);
		expect(t.rig.h.jobs.get(jobId)?.state).toBe("succeeded");
		expect(t.remote.containerCalls.map((c) => c.name)).toEqual([NEW, NEW]);
		expect(readFileSync(onServer(`${mountpointOf(DATA2)}/f.txt`), "utf8")).toBe(
			"data 1",
		);
	});

	test("a database follows too: its dump goes on, and an older dump loads into the new container", async () => {
		const image = { image: "postgres:16", envKeys: ["POSTGRES_PASSWORD"] };
		fill(DATA, "data 1");
		fill(DATA2, "data 2");
		otherLines = standaloneLine(OLD, [{ volume: DATA, at: "/data" }], image);
		t.remote.standaloneContainers = () =>
			parseStandalone(otherLines).map((c) => ({
				id: c.id,
				name: c.name,
				image: c.image ?? "",
				running: c.running,
			}));
		const { item } = await added("container", OLD);
		await t.backup(item);
		expect(lastRun(item)).toMatchObject({ result: "succeeded" });
		otherLines = standaloneLine(NEW, [{ volume: DATA2, at: "/data" }], image);
		await t.backup(item);
		expect(lastRun(item)).toMatchObject({ result: "succeeded" });
		expect(stored(item).dumps?.map((d) => d.service)).toEqual([NEW]);
		expect(lastSnapshot()?.tags).toContain(`dump:${NEW}`);
		const older = (await t.items.points(item)).at(-1)?.pointId as string;
		const { jobId } = await t.items.restore({
			itemId: item,
			pointId: older,
			what: { kind: "dump", service: NEW, engine: "postgres" } as never,
			where: "in-place",
			confirm: NEW,
		});
		await t.rig.done(jobId);
		expect(t.rig.h.jobs.get(jobId)).toMatchObject({ state: "succeeded" });
	});

	test("two of them run during a deployment: the backup says so and changes nothing", async () => {
		const { item } = await container();
		otherLines = [
			standaloneLine(NEW, [{ volume: DATA2, at: "/data" }]),
			standaloneLine(`${APP}-131313000003`, [{ volume: DATA2, at: "/data" }]),
		].join("\n");
		await t.backup(item);
		expect(lastRun(item)).toMatchObject({ result: "failed" });
		expect(lastRun(item)?.error).toContain("being deployed");
		expect(stored(item).container).toBe(OLD);
	});
});

/** The item with one of its volumes switched. */
const turn = (item: string, volume: string, enabled: boolean) =>
	t.items.setConfig(item, {
		kind: "server-project",
		...stored(item),
		volumes: stored(item).volumes.map((v) =>
			v.name === volume ? { ...v, enabled } : v,
		),
	} as never);

const withLogs = () => {
	fill(`${APP}_logs`, "logs");
	return inspectLines(
		boxes(UPLOADS, CACHE, WORK).map((b) =>
			b.service === "app"
				? {
						...b,
						mounts: [...b.mounts, { volume: `${APP}_logs`, at: "/logs" }],
					}
				: b,
		),
		"1",
	);
};

describe("back up all found", () => {
	test("leaves the settings of a container that has an item, under its Coolify name too", async () => {
		const name = `${APP}-101010000001`;
		const data = anon("12");
		fill(data, "data 1");
		// the server is added before the container is there, so it is on no ignored list
		const server = (await t.addServer()).id;
		otherLines = standaloneLine(name, [{ volume: data, at: "/data" }]);
		const first = await t.servers.backUpFound({
			id: server,
			names: [{ kind: "container", name: name as never }],
		});
		const item = first.made[0] as string;
		await t.items.setConfig(item, {
			kind: "server-container",
			...stored(item),
			volumes: [{ name: data, enabled: false }],
			stopDuringBackup: true,
			commands: { before: "true" },
		} as never);
		const before = stored(item);

		seed();
		composeLines = BEFORE();
		const done = await t.servers.backUpFound({ id: server });
		expect(done.made).toHaveLength(1);
		expect(done.made).not.toContain(item);
		expect(stored(item)).toEqual(before);
	});
});

describe("protected only when the newest backup holds everything that is switched on", () => {
	const incomplete = (item: string, missing: string[]) =>
		expect(t.items.get(item)).toMatchObject({ state: "incomplete", missing });
	const attentionOf = (item: string) =>
		t.items.attention().find((a) => a.id === `backup-incomplete:${item}`);

	test("a part that came back is not held until a backup took it", async () => {
		const { server, item } = await app();
		await t.backup(item);
		composeLines = inspectLines(
			boxes(UPLOADS, CACHE, WORK).filter((b) => b.service !== "db"),
			"1",
		);
		await t.backup(item);
		incomplete(item, [`volume ${DB}`]);
		composeLines = BEFORE();
		await t.servers.rescan(server);
		incomplete(item, [`volume ${DB}`]);
		await t.backup(item);
		expect(t.items.get(item)).toMatchObject({ state: "protected" });
	});

	test("a volume the scan found is not held until a backup took it", async () => {
		const { server, item } = await app();
		await t.backup(item);
		composeLines = withLogs();
		await t.servers.rescan(server);
		incomplete(item, [`volume ${APP}_logs`]);
		await t.backup(item);
		expect(t.items.get(item)).toMatchObject({ state: "protected" });
	});

	test("a volume the scan followed to its new name is not held until a backup took it", async () => {
		const { server, item } = await app();
		await t.backup(item);
		composeLines = AFTER();
		await t.servers.rescan(server);
		expect(t.items.get(item)).toMatchObject({ state: "incomplete" });
		await t.backup(item);
		expect(t.items.get(item)).toMatchObject({ state: "protected" });
	});

	test("a volume switched on is not held until a backup took it", async () => {
		const { item } = await app();
		await turn(item, CACHE, false);
		await t.backup(item);
		await turn(item, CACHE, true);
		incomplete(item, ["unnamed volume of app, /cache"]);
		await t.backup(item);
		expect(t.items.get(item)).toMatchObject({ state: "protected" });
	});

	test("an item of the release before is taken to hold what was switched on, and nothing found since", async () => {
		const { server, item } = await app();
		await t.backup(item);
		asBefore(item, {});
		composeLines = withLogs();
		await t.servers.rescan(server);
		incomplete(item, [`volume ${APP}_logs`]);
	});

	test("Home says what cannot be copied and what only waits for the next backup, apart", async () => {
		const { server, item } = await app();
		await t.backup(item);
		composeLines = inspectLines(
			boxes(UPLOADS, CACHE, WORK).filter((b) => b.service !== "db"),
			"1",
		);
		await t.servers.rescan(server);
		expect(attentionOf(item)?.detail).toContain("Cannot be copied");
		expect(attentionOf(item)?.detail).toContain("Switch it off");
		expect(attentionOf(item)?.detail).not.toContain("next backup");
		composeLines = BEFORE();
		await t.servers.rescan(server);
		expect(attentionOf(item)?.detail).not.toContain("Cannot be copied");
		expect(attentionOf(item)?.detail).toContain("next backup");
	});
});

describe("a copy into the restore area of this host", () => {
	/** A backup made before the change, whose unnamed volumes neod cannot place. */
	async function unplaced() {
		const { item } = await app();
		await t.backup(item);
		const point = (await t.items.points(item)).at(-1)?.pointId as string;
		lastSnapshot()?.files?.delete("/dumps/.neo-volumes.json");
		asBefore(item, {});
		composeLines = AFTER();
		await t.backup(item);
		return { item, point };
	}

	async function copyAll(item: string, point: string) {
		const { jobId } = await t.items.restore({
			itemId: item,
			pointId: point,
			what: { kind: "whole" },
			where: "copy",
		});
		await t.rig.done(jobId);
		return t.rig.h.jobs.get(jobId);
	}

	/** Room for the unpacking folder, none where the restore area is. */
	const fullRestoreArea = () => {
		t.rig.jobDeps.statfs = (dir: string) => ({
			capacityBytes: 2 ** 40,
			availableBytes: dir.startsWith(t.restoredRoot) ? 0 : 2 ** 40,
		});
	};

	test("is moved there, so that it needs no room twice", async () => {
		const { item, point } = await unplaced();
		fullRestoreArea();
		const job = await copyAll(item, point);
		expect(job?.state).toBe("succeeded");
		expect(readdirSync(t.restoredRoot)).toHaveLength(1);
	});

	test("on another disk it is copied only when there is room for it", async () => {
		const { item, point } = await unplaced();
		otherDisk.prefix = t.restoredRoot;
		fullRestoreArea();
		const job = await copyAll(item, point);
		expect(job?.state).toBe("failed");
		expect(job?.message).toContain("restore area");
		expect(readdirSync(t.restoredRoot)).toEqual([]);
	});

	test("on another disk with room it is copied", async () => {
		const { item, point } = await unplaced();
		otherDisk.prefix = t.restoredRoot;
		const job = await copyAll(item, point);
		expect(job?.state).toBe("succeeded");
		const { restoredHere: here } = (job?.result ?? {}) as {
			restoredHere: string[];
		};
		expect(here).toHaveLength(3);
		expect(here.map((p) => readFileSync(join(p, "f.txt"), "utf8"))).toContain(
			"uploads 1",
		);
	});
});

describe("smaller faults of following a redeploy", () => {
	test("a replaced volume below a folder that is backed up is neither left out nor removed", async () => {
		const { item } = await app();
		await t.backup(item);
		put(`/var/lib/docker/volumes/${UPLOADS}/_data/f.txt`, "uploads 1");
		composeLines = inspectLines(
			boxes(UPLOADS2, CACHE2, WORK2).map((b) =>
				b.service === "app"
					? {
							...b,
							mounts: [
								...b.mounts,
								{ bind: "/var/lib/docker/volumes", at: "/all" },
							],
						}
					: b,
			),
			"2",
		);
		await t.backup(item);
		expect(lastRun(item)).toMatchObject({ result: "succeeded" });
		const call = t.rig.restic.calledWith("backup").at(-1);
		expect(call?.args.filter((a) => a.startsWith("--exclude="))).toEqual([]);
		expect(inMirror(item, UPLOADS)).toBe(true);
	});

	test("a mount point that no backup may copy is not remembered", async () => {
		const { item } = await app();
		composeLines = BEFORE().replaceAll(mountpointOf(UPLOADS), "/");
		await t.servers.rescan(t.items.get(item).group.replace("server:", ""));
		expect(readMemory(t.rig.h.db, item).volumes[UPLOADS]?.mountpoint).not.toBe(
			"/",
		);
	});

	test("without Coolify's labels a service is still followed by its place", async () => {
		const unlabelled = (lines: string) =>
			lines
				.replaceAll('"service":"app"', `"service":"${APP}-101010000001"`)
				.replaceAll('"coolifyProject":"home"', '"coolifyProject":null');
		seed();
		composeLines = unlabelled(BEFORE());
		const { item } = await added();
		await t.backup(item);
		composeLines = unlabelled(AFTER()).replaceAll(
			"101010000001",
			"121212000002",
		);
		await t.backup(item);
		expect(t.items.get(item)).toMatchObject({ state: "protected" });
		expect(Object.keys(switches(item))).toHaveLength(4);
	});

	test("a scan that looked before a redeploy does not put the old names back", async () => {
		const { server, item } = await app();
		await t.backup(item);
		let looked = false;
		t.remote.projects = async () => {
			if (looked) return parseProjects(composeLines);
			looked = true;
			const old = parseProjects(composeLines);
			// while the server is being asked, the app is deployed again and backed up
			composeLines = AFTER();
			await t.backup(item);
			return old;
		};
		await t.servers.rescan(server);
		expect(Object.keys(switches(item)).sort()).toEqual(
			[UPLOADS2, CACHE2, WORK2, DB].sort(),
		);
		expect(t.items.get(item)).toMatchObject({ state: "protected" });
	});

	test("what does not fit into an item is counted as missing", async () => {
		const { item } = await app();
		composeLines = inspectLines(
			boxes(UPLOADS, CACHE, WORK).map((b) =>
				b.service === "app"
					? {
							...b,
							mounts: [
								...b.mounts,
								...Array.from({ length: 98 }, (_, i) => ({
									volume: `${APP}_v${i}`,
									at: `/v${i}`,
								})),
							],
						}
					: b,
			),
			"1",
		);
		for (let i = 0; i < 98; i += 1) fill(`${APP}_v${i}`, "x");
		await t.backup(item);
		expect(t.items.get(item).state).toBe("incomplete");
		expect(t.items.get(item).missingGone?.join()).toContain(
			"2 more volumes or folders",
		);
	});

	test("a run that fails for a dump keeps what changed for the next one", async () => {
		const image = { image: "postgres:16", envKeys: ["POSTGRES_PASSWORD"] };
		const name = `${APP}-101010000001`;
		const next = `${APP}-121212000002`;
		fill(anon("12"), "data 1");
		fill(anon("34"), "data 2");
		otherLines = standaloneLine(
			name,
			[{ volume: anon("12"), at: "/data" }],
			image,
		);
		t.remote.standaloneContainers = () =>
			parseStandalone(otherLines).map((c) => ({
				id: c.id,
				name: c.name,
				image: c.image ?? "",
				running: c.running,
			}));
		const { item } = await added("container", name);
		await t.backup(item);
		otherLines = standaloneLine(
			next,
			[{ volume: anon("34"), at: "/data" }],
			image,
		);
		const execStream = t.remote.execStream;
		t.remote.execStream = async () => ({ code: 1 }) as never;
		await t.backup(item);
		expect(lastRun(item)).toMatchObject({ result: "failed" });
		t.remote.execStream = execStream;
		await t.backup(item);
		expect(lastRun(item)).toMatchObject({ result: "succeeded" });
		expect(lastRun(item)?.error).toContain("followed to the new volume");
	});

	test("a page opened before a container was followed can still be saved", async () => {
		const name = `${APP}-101010000001`;
		const next = `${APP}-121212000002`;
		fill(anon("12"), "data 1");
		fill(anon("34"), "data 2");
		otherLines = standaloneLine(name, [{ volume: anon("12"), at: "/data" }]);
		const { item } = await added("container", name);
		const page = stored(item);
		otherLines = standaloneLine(next, [{ volume: anon("34"), at: "/data" }]);
		await t.backup(item);
		await t.items.setConfig(item, {
			kind: "server-container",
			...page,
			stopDuringBackup: true,
		} as never);
		expect(stored(item).container).toBe(next);
	});

	test("a database Coolify renamed is shown once", async () => {
		const service = (n: string) => `${APP}-${n}`;
		const lines = (deploy: string) =>
			inspectLines(
				[
					{
						service: service(deploy),
						image: "postgres:16",
						mounts: [{ volume: DB, at: "/var/lib/db" }],
					},
				],
				"1",
			).replace('["PATH"]', '["PATH","POSTGRES_PASSWORD"]');
		seed();
		composeLines = lines("101010000001");
		const { item } = await added();
		composeLines = lines("121212000002");
		const config = (await t.items.getConfig(item)) as unknown as {
			dumps: { service: string; running: boolean }[];
		};
		expect(config.dumps).toEqual([
			expect.objectContaining({
				service: service("101010000001"),
				running: true,
			}),
		]);
		// and saved under the name of now, it keeps the stored one
		await t.items.setConfig(item, {
			kind: "server-project",
			...stored(item),
			dumps: [
				{ service: service("121212000002"), engine: "postgres", enabled: true },
			],
		} as never);
		expect(stored(item).dumps?.map((d) => d.service)).toEqual([
			service("101010000001"),
		]);
	});

	test("what neod changed adds up until the owner saves", async () => {
		const { server, item } = await app();
		composeLines = withLogs();
		await t.servers.rescan(server);
		put("/srv/extra/e.txt", "extra");
		composeLines = inspectLines(
			boxes(UPLOADS, CACHE, WORK).map((b) =>
				b.service === "app"
					? {
							...b,
							mounts: [...b.mounts, { bind: "/srv/extra", at: "/extra" }],
						}
					: b,
			),
			"1",
		);
		await t.servers.rescan(server);
		const config = (await t.items.getConfig(item)) as unknown as {
			changes: { lines: string[] };
		};
		expect(config.changes.lines.join(" ")).toContain(`volume ${APP}_logs`);
		expect(config.changes.lines.join(" ")).toContain("/srv/extra");
	});
});

describe("a dump restored as a file", () => {
	test("is checked for room first", async () => {
		const name = `${APP}-101010000001`;
		fill(anon("12"), "data 1");
		otherLines = standaloneLine(name, [{ volume: anon("12"), at: "/data" }], {
			image: "postgres:16",
			envKeys: ["POSTGRES_PASSWORD"],
		});
		t.remote.standaloneContainers = () =>
			parseStandalone(otherLines).map((c) => ({
				id: c.id,
				name: c.name,
				image: c.image ?? "",
				running: c.running,
			}));
		const { item } = await added("container", name);
		await t.backup(item);
		t.rig.jobDeps.statfs = () => ({
			capacityBytes: 2 ** 40,
			availableBytes: 0,
		});
		const { jobId } = await t.items.restore({
			itemId: item,
			pointId: (await t.items.points(item)).at(-1)?.pointId as string,
			what: { kind: "dump", service: name, engine: "postgres" } as never,
			where: "copy",
		});
		await t.rig.done(jobId);
		expect(t.rig.h.jobs.get(jobId)?.state).toBe("failed");
		expect(t.rig.h.jobs.get(jobId)?.message).toContain("no room for the dump");
		expect(readdirSync(t.restoredRoot)).toEqual([]);
	});
});
