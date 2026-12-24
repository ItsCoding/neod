import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { parseProjects, parseStandalone } from "@neo/host";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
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

// The owner's fault: an app deployed again has new unnamed volumes (and, for a container Compose did not start, a new name), and
// the item still names the old ones. The server here answers with recorded inspect lines, read by the real parser.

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

	test("a gone entry that nothing replaces stays, and the backup is not called complete", async () => {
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
		expect(lastRun(item)?.error).toContain("not on the server any more");
		expect(Object.keys(switches(item))).toHaveLength(4);
		expect(t.items.get(item)).toMatchObject({ state: "incomplete" });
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
			`Not on the server any more, so not copied: volume ${DB}`,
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
		const all = (copy?.result as { restoredToAll: string[] } | undefined)
			?.restoredToAll as string[];
		// nothing says which volume of now the old ones were: they land in a folder here, not beside a volume nothing uses
		expect(all.filter((p) => p.startsWith(t.restoredRoot))).toHaveLength(3);
		expect(all).toContain(`${mountpointOf(DB)}.neo-restored-${s}`);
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
