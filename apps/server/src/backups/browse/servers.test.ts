import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { type ServersRig, serversRig } from "../servers/test-support.js";
import { attachBrowse } from "./index.js";
import type { BrowseService } from "./service.js";

// Server items in Browse, downloads, "what changed" and the restore of picked files (B8 part 2).

let t: ServersRig;
let browse: BrowseService;
beforeEach(async () => {
	t = await serversRig();
	t.rig.h.host.docker.runOnceStream = t.rig.restic.runOnceStream;
	const attached = attachBrowse({
		items: t.items,
		restic: t.rig.service,
		docker: t.rig.h.host.docker,
		jobs: t.rig.h.jobs,
		db: t.rig.h.db,
		clock: () => t.rig.h.now.value,
		zone: () => t.rig.zone.value,
		stacks: t.rig.h.service.store,
		projectDirOf: (row) => t.rig.h.service.layoutOf(row).projectDir,
		restoredRoot: t.restoredRoot,
	});
	if (!attached) throw new Error("browse was not attached");
	browse = attached.service;
});
afterEach(async () => {
	await t.close();
});

const SESSION = "session-1";
const remoteFile = (path: string) => join(t.remote.root, path);
const put = (path: string, text: string) => {
	mkdirSync(dirname(remoteFile(path)), { recursive: true });
	writeFileSync(remoteFile(path), text);
};

async function read(stream: AsyncIterable<Buffer>): Promise<Buffer> {
	const out: Buffer[] = [];
	for await (const chunk of stream) out.push(chunk);
	return Buffer.concat(out);
}

/** A folders item over /data/coolify with these files on the server, backed up once. */
async function backedUp(
	files: Record<string, string> = { "/data/coolify/note.txt": "note" },
) {
	for (const [path, text] of Object.entries(files)) put(path, text);
	const made = await t.addServer({
		folders: { paths: ["/data/coolify"], excludes: [] },
	});
	const item = made.items[0] as string;
	await t.backup(item);
	return { server: made.id, item, ...(await newest(item)) };
}
async function newest(item: string) {
	const point = (await t.items.points(item))[0];
	if (!point?.snapshotId) throw new Error("no point");
	return { pointId: point.pointId, snapshotId: point.snapshotId };
}
const snapshotOf = (id: string) => {
	const snap = t.rig.restic.repo?.snapshots.find((s) => s.id === id);
	if (!snap) throw new Error("no snapshot");
	return snap;
};

describe("browsing the backups of a server", () => {
	test("the tree below /mirror, named as on the server, folders first; the manifest is never listed", async () => {
		const { item, pointId } = await backedUp({
			"/data/coolify/zeta.txt": "z",
			"/data/coolify/sub/inner.txt": "inner",
		});
		const top = await browse.browse({ id: item, pointId, path: "/" });
		expect(top.entries.map((e) => e.path)).toEqual(["/dumps", "/mirror"]);
		const dumps = await browse.browse({ id: item, pointId, path: "/dumps" });
		expect(dumps.entries.map((e) => e.name)).toEqual([]);
		const mirror = await browse.browse({ id: item, pointId, path: "/mirror" });
		expect(mirror.entries.map((e) => e.path)).toEqual(["/mirror/data"]);
		const dir = await browse.browse({
			id: item,
			pointId,
			path: "/mirror/data/coolify",
		});
		expect(dir.entries.map((e) => [e.name, e.type])).toEqual([
			["sub", "dir"],
			["zeta.txt", "file"],
		]);
	});

	test("only what the backup's own manifest holds: a path outside its roots is refused, in listings and downloads", async () => {
		const { item, pointId, snapshotId } = await backedUp();
		// a snapshot that holds more than its manifest says (forged, or from a bug) is not a way to read it
		const snap = snapshotOf(snapshotId);
		snap.files?.set("/mirror/etc/shadow", Buffer.from("secret"));
		snap.files?.set("/neo-self/state/neo.db", Buffer.from("db"));
		for (const path of ["/mirror/etc", "/neo-self", "/neo-self/state"])
			await expect(
				browse.browse({ id: item, pointId, path }),
			).rejects.toMatchObject({ code: "INVALID" });
		for (const path of [
			"/mirror/etc/shadow",
			"/neo-self/state/neo.db",
			"/dumps/.neo-server.json",
			"/mirror",
		])
			await expect(
				browse.downloadLink(SESSION, { id: item, pointId, paths: [path] }),
			).rejects.toMatchObject({ code: "INVALID" });
	});

	test("a link shows its real target: the prefix rsync adds to make it inert is taken off", async () => {
		const { item, pointId, snapshotId } = await backedUp();
		snapshotOf(snapshotId).links = new Map([
			["/mirror/data/coolify/etc-link", "/rsyncd-munged//etc/passwd"],
			["/mirror/data/coolify/rel", "/rsyncd-munged/../x"],
		]);
		const dir = await browse.browse({
			id: item,
			pointId,
			path: "/mirror/data/coolify",
		});
		const links = dir.entries.filter((e) => e.type === "symlink");
		expect(links.map((e) => [e.name, e.target])).toEqual([
			["etc-link", "/etc/passwd"],
			["rel", "../x"],
		]);
	});

	test("a link is never downloaded: refused on its own, left out of a folder's zip", async () => {
		const { item, pointId, snapshotId } = await backedUp({
			"/data/coolify/keep.txt": "KEEP",
		});
		snapshotOf(snapshotId).links = new Map([
			["/mirror/data/coolify/ln", "/rsyncd-munged//etc/passwd"],
		]);
		await expect(
			browse.downloadLink(SESSION, {
				id: item,
				pointId,
				paths: ["/mirror/data/coolify/ln"],
			}),
		).rejects.toMatchObject({ code: "INVALID" });
		const link = await browse.downloadLink(SESSION, {
			id: item,
			pointId,
			paths: ["/mirror/data/coolify"],
		});
		const opened = await browse.openDownload(
			SESSION,
			link.url.split("/").at(-1) as string,
		);
		expect(opened.name).toBe("coolify.zip");
		const bytes = await read(opened.body);
		expect(bytes.subarray(0, 2).toString()).toBe("PK");
		// no entry of the zip is the link, and no restic archive of the folder was asked for (it would carry the link)
		expect(bytes.toString("latin1")).not.toContain("ln");
		expect(bytes.toString("latin1")).toContain("keep.txt");
		expect(t.rig.restic.streams.at(-1)?.args).not.toContain("zip");
	});

	test("one file downloads as itself, bytes as backed up", async () => {
		const { item, pointId } = await backedUp({
			"/data/coolify/note.txt": "hello server",
		});
		const link = await browse.downloadLink(SESSION, {
			id: item,
			pointId,
			paths: ["/mirror/data/coolify/note.txt"],
		});
		const opened = await browse.openDownload(
			SESSION,
			link.url.split("/").at(-1) as string,
		);
		expect(opened.name).toBe("note.txt");
		expect((await read(opened.body)).toString()).toBe("hello server");
	});

	test("a database dump of a project downloads like a file", async () => {
		const made = await t.addServer({
			projects: [
				{
					project: "authentik",
					volumes: [],
					bindMounts: [],
					projectDir: { path: "/opt/authentik", enabled: true },
					stopDuringBackup: false,
					commands: {},
					dumps: [],
				},
			] as never,
		});
		const item = made.items[0] as string;
		await t.backup(item);
		const { pointId, snapshotId } = await newest(item);
		snapshotOf(snapshotId).files?.set("/dumps/db.sql.gz", Buffer.from("DUMP"));
		const link = await browse.downloadLink(SESSION, {
			id: item,
			pointId,
			paths: ["/dumps/db.sql.gz"],
		});
		const opened = await browse.openDownload(
			SESSION,
			link.url.split("/").at(-1) as string,
		);
		expect((await read(opened.body)).toString()).toBe("DUMP");
	});

	test("a removed server's backups can still be browsed and downloaded", async () => {
		const { server, item, pointId } = await backedUp({
			"/data/coolify/note.txt": "still here",
		});
		t.servers.remove(server, "example-server");
		const dir = await browse.browse({
			id: item,
			pointId,
			path: "/mirror/data/coolify",
		});
		expect(dir.entries.map((e) => e.name)).toContain("note.txt");
		const link = await browse.downloadLink(SESSION, {
			id: item,
			pointId,
			paths: ["/mirror/data/coolify/note.txt"],
		});
		const opened = await browse.openDownload(
			SESSION,
			link.url.split("/").at(-1) as string,
		);
		expect((await read(opened.body)).toString()).toBe("still here");
	});
});

describe("what changed in a server's backups", () => {
	test("two backups are compared without a warning; the manifest and what is not leaving are not listed", async () => {
		const { item, pointId: first } = await backedUp({
			"/data/coolify/a.txt": "one",
		});
		put("/data/coolify/a.txt", "two");
		put("/data/coolify/b.txt", "new");
		// another day: the retention keeps one backup a day
		t.rig.h.now.value += 2 * 86_400_000;
		await t.backup(item);
		const view = await browse.changes({ id: item, pointId: first });
		expect(view.notes.join(" ")).not.toMatch(/could not be compared/);
		expect(view.betweenPoints?.entries).toEqual(
			expect.arrayContaining([
				{ status: "modified", path: "/mirror/data/coolify/a.txt" },
				{ status: "new", path: "/mirror/data/coolify/b.txt" },
			]),
		);
		expect(
			view.betweenPoints?.entries.some((e) => e.path.includes(".neo-server")),
		).toBe(false);
		// the live server is not compared (the mirror is only a copy taken while a backup runs)
		expect(view.sinceNewest).toBeNull();
		expect(view.notes.join(" ")).toMatch(/server/i);
	});

	test("picked paths narrow it, and a path that may not leave is refused", async () => {
		const { item, pointId } = await backedUp();
		await expect(
			browse.changes({ id: item, pointId, paths: ["/dumps/.neo-server.json"] }),
		).rejects.toMatchObject({ code: "INVALID" });
	});
});

describe("restoring picked files to a server", () => {
	test("one file as a copy next to the original, through the server restore job", async () => {
		const { item, pointId } = await backedUp({
			"/data/coolify/note.txt": "from the backup",
		});
		put("/data/coolify/note.txt", "changed since");
		const { jobId } = await t.items.restore({
			itemId: item,
			pointId,
			what: { kind: "paths", paths: ["/mirror/data/coolify/note.txt"] },
			where: "copy",
		});
		await t.rig.done(jobId);
		expect(t.rig.h.jobs.get(jobId)?.state).toBe("succeeded");
		const pushes = t.remote.transfers.filter((x) => x.kind === "push");
		expect(pushes).toHaveLength(1);
		expect(pushes[0]?.paths[0]).toMatch(
			/^\/data\/coolify\/note\.txt\.neo-restored-/,
		);
		expect(
			readFileSync(remoteFile(pushes[0]?.paths[0] as string), "utf8"),
		).toBe("from the backup");
		expect(readFileSync(remoteFile("/data/coolify/note.txt"), "utf8")).toBe(
			"changed since",
		);
	});

	test("in place needs the item's name typed, here and not only in the sheet", async () => {
		const { item, pointId } = await backedUp();
		await expect(
			t.items.restore({
				itemId: item,
				pointId,
				what: { kind: "paths", paths: ["/mirror/data/coolify/note.txt"] },
				where: "in-place",
			}),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("a picked name with a backslash is matched as it is, not as an escape", async () => {
		const { item, pointId } = await backedUp({
			"/data/coolify/a\\b.txt": "backslash",
		});
		const { jobId } = await t.items.restore({
			itemId: item,
			pointId,
			what: { kind: "paths", paths: ["/mirror/data/coolify/a\\b.txt"] },
			where: "copy",
		});
		await t.rig.done(jobId);
		expect(t.rig.h.jobs.get(jobId)?.state).toBe("succeeded");
		const [push] = t.remote.transfers.filter((x) => x.kind === "push");
		expect(push?.paths[0]).toMatch(
			/^\/data\/coolify\/a\\b\.txt\.neo-restored-/,
		);
	});

	test("in place: the typed name is checked, the picked file goes back and what was there is kept beside it", async () => {
		const { item, pointId } = await backedUp({
			"/data/coolify/note.txt": "from the backup",
		});
		put("/data/coolify/note.txt", "changed since");
		const { jobId } = await t.items.restore({
			itemId: item,
			pointId,
			what: { kind: "paths", paths: ["/mirror/data/coolify/note.txt"] },
			where: "in-place",
			confirm: t.items.get(item).name,
		});
		await t.rig.done(jobId);
		expect(t.rig.h.jobs.get(jobId)?.state).toBe("succeeded");
		expect(readFileSync(remoteFile("/data/coolify/note.txt"), "utf8")).toBe(
			"from the backup",
		);
		const moved = t.remote.moves.map((m) => m.to);
		expect(moved).toHaveLength(1);
		expect(moved[0]).toMatch(
			/^\/data\/coolify\/note\.txt\.neo-before-restore-/,
		);
		expect(readFileSync(remoteFile(moved[0] as string), "utf8")).toBe(
			"changed since",
		);
	});

	test("a path that is not in the copy of the server is refused", async () => {
		const { item, pointId } = await backedUp();
		await expect(
			t.items.restore({
				itemId: item,
				pointId,
				what: { kind: "paths", paths: ["/dumps/.neo-server.json"] },
				where: "copy",
			}),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("a removed server cannot be restored to, and says so", async () => {
		const { server, item, pointId } = await backedUp();
		t.servers.remove(server, "example-server");
		await expect(
			t.items.restore({
				itemId: item,
				pointId,
				what: { kind: "paths", paths: ["/mirror/data/coolify/note.txt"] },
				where: "copy",
			}),
		).rejects.toThrow(/removed/);
	});
});
