import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { type BrowseRig, browseRig } from "./test-support.js";

let rig: BrowseRig;
beforeEach(async () => {
	rig = await browseRig();
});
afterEach(async () => {
	await rig.close();
});

const SESSION = "session-1";
const hidden = (dir: string) =>
	readdirSync(dir).filter((n) => n.startsWith(".neo-before-restore-"));

async function read(stream: AsyncIterable<Buffer>): Promise<Buffer> {
	const out: Buffer[] = [];
	for await (const chunk of stream) out.push(chunk);
	return Buffer.concat(out);
}

describe("a stack's bind mounts in Browse and Download (B8)", () => {
	test("the keys are listed below /data/_bind, the bind mount's own files below its key", async () => {
		const { item, pointId, key } = await rig.bindBackup({
			"a.txt": "A",
			"photos/b.txt": "BB",
		});
		const data = await rig.browse.browse({
			id: item.id,
			pointId,
			path: "/data",
		});
		expect(data.entries.map((e) => e.name)).toContain("_bind");
		const keys = await rig.browse.browse({
			id: item.id,
			pointId,
			path: "/data/_bind",
		});
		expect(keys.entries.map((e) => e.name)).toEqual([key]);
		const inner = await rig.browse.browse({
			id: item.id,
			pointId,
			path: `/data/_bind/${key}`,
		});
		expect(inner.entries.map((e) => [e.name, e.type])).toEqual([
			["photos", "dir"],
			["a.txt", "file"],
		]);
	});

	test("a file of a bind mount downloads as itself; the folder that holds the keys does not", async () => {
		const { item, pointId, key } = await rig.bindBackup({ "a.txt": "hello" });
		const link = await rig.browse.downloadLink(SESSION, {
			id: item.id,
			pointId,
			paths: [`/data/_bind/${key}/a.txt`],
		});
		const opened = await rig.browse.openDownload(
			SESSION,
			link.url.split("/").at(-1) as string,
		);
		expect(opened.name).toBe("a.txt");
		expect((await read(opened.body)).toString()).toBe("hello");
		await expect(
			rig.browse.downloadLink(SESSION, {
				id: item.id,
				pointId,
				paths: ["/data/_bind"],
			}),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("a bind mount of one file is a file in the listing and downloads as itself", async () => {
		const { item, pointId, key } = await rig.bindBackup(
			{ "app.toml": "x = 1\n" },
			{ single: true },
		);
		const keys = await rig.browse.browse({
			id: item.id,
			pointId,
			path: "/data/_bind",
		});
		expect(keys.entries.map((e) => [e.name, e.type])).toEqual([[key, "file"]]);
		const link = await rig.browse.downloadLink(SESSION, {
			id: item.id,
			pointId,
			paths: [`/data/_bind/${key}`],
		});
		const opened = await rig.browse.openDownload(
			SESSION,
			link.url.split("/").at(-1) as string,
		);
		expect((await read(opened.body)).toString()).toBe("x = 1\n");
	});
});

describe("restoring picked files of a bind mount (B8)", () => {
	const restore = async (
		itemId: string,
		pointId: string,
		paths: string[],
		where: "copy" | "in-place",
		confirm?: string,
	) => {
		const started = await rig.items.restore({
			itemId,
			pointId,
			what: { kind: "paths", paths },
			where,
			...(confirm !== undefined ? { confirm } : {}),
		});
		await rig.rig.done(started.jobId);
		return rig.rig.h.jobs.get(started.jobId);
	};

	test("as a copy: only the picked file, in neod's restore area, the folder untouched", async () => {
		const { item, pointId, key, source } = await rig.bindBackup({
			"a.txt": "A",
			"photos/b.txt": "BB",
		});
		writeFileSync(join(source, "a.txt"), "edited later");
		const job = await restore(
			item.id,
			pointId,
			[`/data/_bind/${key}/photos/b.txt`],
			"copy",
		);
		expect(job?.state).toBe("succeeded");
		const to =
			(job?.result as { restoredTo: string } | undefined)?.restoredTo ?? "";
		expect(to.startsWith(rig.restoredRoot)).toBe(true);
		expect(
			readFileSync(join(to, "data", "_bind", key, "photos", "b.txt"), "utf8"),
		).toBe("BB");
		expect(readFileSync(join(source, "a.txt"), "utf8")).toBe("edited later");
		expect(hidden(source)).toEqual([]);
	});

	test("in place: the replaced file is kept in a hidden folder of the bind mount itself", async () => {
		const { item, pointId, key, source } = await rig.bindBackup({
			"a.txt": "old A",
			"keep.txt": "old keep",
		});
		writeFileSync(join(source, "a.txt"), "new A");
		writeFileSync(join(source, "keep.txt"), "new keep");
		const job = await restore(
			item.id,
			pointId,
			[`/data/_bind/${key}/a.txt`],
			"in-place",
			"app",
		);
		expect(job?.state).toBe("succeeded");
		expect(readFileSync(join(source, "a.txt"), "utf8")).toBe("old A");
		expect(readFileSync(join(source, "keep.txt"), "utf8")).toBe("new keep");
		const [aside] = hidden(source);
		expect(readFileSync(join(source, aside as string, "a.txt"), "utf8")).toBe(
			"new A",
		);
		expect(job?.result).toMatchObject({
			keptAside: aside,
			restoredTo: `the bind mount ${source}`,
		});
		// the files were mounted over the bind mount itself, never over anything else
		const [call] = rig.rig.restic.calledWith("restore").slice(-1);
		expect(
			call?.spec.mounts
				.filter((m) => m.target.startsWith("/restore"))
				.map((m) => [m.source, m.target]),
		).toEqual([[source, `/restore/data/_bind/${key}`]]);
	});

	test("in place needs the item's name, a whole bind mount is a restore of its own, and one file is copy-only", async () => {
		const { item, pointId, key } = await rig.bindBackup({ "a.txt": "A" });
		await expect(
			restore(item.id, pointId, [`/data/_bind/${key}/a.txt`], "in-place", "x"),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			restore(item.id, pointId, [`/data/_bind/${key}`], "in-place", "app"),
		).rejects.toThrow(/whole volume or folder/);
		expect(rig.rig.restic.calledWith("restore")).toHaveLength(0);
	});

	test("a bind mount the backup does not hold, and a path next to the keys, are refused", async () => {
		const { item, pointId } = await rig.bindBackup({ "a.txt": "A" });
		await expect(
			restore(item.id, pointId, ["/data/_bind/other-0a1b2c3d/a.txt"], "copy"),
		).rejects.toThrow(/not part of that backup/);
		await expect(
			restore(item.id, pointId, ["/data/_bind"], "copy"),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("the job checks again: a request for a bind mount that is not switched on is never written", async () => {
		const { item, pointId, key, source } = await rig.bindBackup({
			"a.txt": "A",
		});
		const row = rig.rig.h.service.store.byName("app") as { id: string };
		const snap = rig.rig.restic.repo?.snapshots.at(-1);
		rig.rig.service.setBindMounts(row.id, []);
		const job = await rig.rig.h.jobs.start("files.restore", {
			itemId: item.id,
			runId: "r1",
			repoDir: join(rig.rig.shareDir, "neo-backups", "docker"),
			image: "restic@sha256:0",
			snapshotId: snap?.id as string,
			kind: "stack",
			target: "in-place",
			paths: [`/data/_bind/${key}/a.txt`],
			roots: [
				{
					snapshotRoot: `/data/_bind/${key}`,
					rels: ["a.txt"],
					bindSource: source,
				},
			],
			denied: [],
			stack: { name: "app", id: row.id, stop: false },
			stamp: "20261215-1200",
			destDir: null,
		});
		await rig.rig.h.jobs.ended(job.id);
		expect(rig.rig.h.jobs.get(job.id)?.state).toBe("failed");
		expect(rig.rig.h.jobs.get(job.id)?.message).toMatch(
			/not a bind mount of this stack/,
		);
		expect(pointId).toBeTruthy();
		expect(hidden(source)).toEqual([]);
	});
});

describe("what changed in a bind mount (B8)", () => {
	test("the live bind mount is compared with the newest backup", async () => {
		const { item, pointId, source, key } = await rig.bindBackup({
			"a.txt": "one",
		});
		mkdirSync(dirname(join(source, "n.txt")), { recursive: true });
		writeFileSync(join(source, "a.txt"), "two");
		writeFileSync(join(source, "n.txt"), "new");
		const changes = await rig.browse.changes({ id: item.id, pointId });
		expect(changes.isNewest).toBe(true);
		expect(changes.sinceNewest).toMatchObject({ new: 1, modified: 1 });
		expect(changes.sinceNewest?.entries.map((e) => e.path).sort()).toEqual([
			`/data/_bind/${key}/a.txt`,
			`/data/_bind/${key}/n.txt`,
		]);
		expect(changes.notes.join(" ")).not.toMatch(/volume/);
	});
});

describe("a bind mount that is neod's own place is not shown, downloaded or restored (RB3 I1)", () => {
	// a backup made while the folder was an ordinary one; neo.env now puts one of neo's folders there
	const place = (source: string) => {
		const before = process.env.NEO_NOTES_DIR;
		process.env.NEO_NOTES_DIR = source;
		return () => {
			if (before === undefined) delete process.env.NEO_NOTES_DIR;
			else process.env.NEO_NOTES_DIR = before;
		};
	};

	test("Browse, download and a restore of picked files (copy and in place) are refused", async () => {
		const { item, pointId, key, source } = await rig.bindBackup({
			"secret.txt": "S",
		});
		const undo = place(source);
		try {
			await expect(
				rig.browse.browse({
					id: item.id,
					pointId,
					path: `/data/_bind/${key}`,
				}),
			).rejects.toMatchObject({
				code: "INVALID",
				message: expect.stringMatching(/never reads/),
			});
			await expect(
				rig.browse.downloadLink("s", {
					id: item.id,
					pointId,
					paths: [`/data/_bind/${key}/secret.txt`],
				}),
			).rejects.toMatchObject({ code: "INVALID" });
			for (const where of ["copy", "in-place"] as const)
				await expect(
					rig.items.restore({
						itemId: item.id,
						pointId,
						what: { kind: "paths", paths: [`/data/_bind/${key}/secret.txt`] },
						where,
						...(where === "in-place" ? { confirm: "app" } : {}),
					}),
				).rejects.toMatchObject({ code: "INVALID" });
			expect(rig.rig.restic.calledWith("restore")).toHaveLength(0);
		} finally {
			undo();
		}
		// the same bind mount is shown again once nothing of neo's lies there
		const again = await rig.browse.browse({
			id: item.id,
			pointId,
			path: `/data/_bind/${key}`,
		});
		expect(again.entries.map((e) => e.name)).toEqual(["secret.txt"]);
	});
});
