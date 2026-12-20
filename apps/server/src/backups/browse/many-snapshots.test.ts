import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { type BrowseRig, browseRig } from "./test-support.js";

// restic prints the list of snapshots as one line of about 770 characters a snapshot. Once a repository holds a few backups
// of one item, that line is longer than what a reader of single lines keeps (2000 characters): these tests run every reader
// of the list against fifty backups of one item.

let rig: BrowseRig;
beforeEach(async () => {
	rig = await browseRig();
});
afterEach(async () => {
	await rig.close();
});

const MANY = 50;

/** The newest snapshot in the fake repository, and 49 older copies of it. */
function history() {
	const restic = rig.rig.restic;
	const newest = restic.repo?.snapshots.at(-1);
	if (!newest) throw new Error("no snapshot");
	const older = restic.seedHistory(newest, MANY - 1);
	return { newest, older, oldest: older[0] };
}

const notPruned = (itemId: string) =>
	rig.items.runs({ itemId, kinds: ["backup"] }).filter((r) => r.pruned);

describe("fifty backups of one item", () => {
	test("a folder: every backup is listed, browsed, restored and verified, and none is pruned", async () => {
		const { item, dir } = await rig.folderBackup("docs", {
			"a.txt": "A",
			"sub/b.txt": "BB",
		});
		const { oldest } = history();
		const points = await rig.items.points(item.id);
		expect(points).toHaveLength(MANY);
		const point = points.find((p) => p.snapshotId === oldest?.id);
		expect(point).toBeDefined();
		const pointId = point?.pointId as string;

		expect(notPruned(item.id)).toEqual([]);
		const view = rig.items.list().find((i) => i.id === item.id);
		expect(view?.lastBackup).not.toBeNull();

		const listing = await rig.browse.browse({
			id: item.id,
			pointId,
			path: `/host${dir}`,
		});
		expect(listing.entries.map((e) => e.name)).toEqual(["sub", "a.txt"]);

		const files = await rig.items.restore({
			itemId: item.id,
			pointId,
			what: { kind: "paths", paths: [`/host${dir}/sub`] },
			where: "copy",
		});
		await rig.rig.done(files.jobId);
		expect(rig.rig.h.jobs.get(files.jobId)?.state).toBe("succeeded");
		const whole = await rig.items.restore({
			itemId: item.id,
			pointId,
			what: { kind: "whole" },
			where: "copy",
		});
		await rig.rig.done(whole.jobId);
		expect(rig.rig.h.jobs.get(whole.jobId)?.state).toBe("succeeded");

		const verify = await rig.items.verify(item.id, pointId);
		await rig.rig.done(verify.jobId);
		expect(rig.rig.h.jobs.get(verify.jobId)?.state).toBe("succeeded");
		// the history is still all there, and still no run is called pruned
		expect(await rig.items.points(item.id)).toHaveLength(MANY);
		expect(notPruned(item.id)).toEqual([]);
	});

	test("a stack: the restore points, the browse, the restore of files and the verification see all of them", async () => {
		const { item } = await rig.stackBackup({
			"/data/app_data/notes.txt": "kept",
		});
		const { oldest } = history();
		const points = await rig.items.points(item.id);
		expect(points).toHaveLength(MANY);
		const point = points.find((p) => p.snapshotId === oldest?.id);
		const pointId = point?.pointId as string;
		expect(pointId).toBeDefined();
		expect(await rig.rig.service.restorePoints("app")).toHaveLength(MANY);
		expect(notPruned(item.id)).toEqual([]);

		const vol = await rig.browse.browse({
			id: item.id,
			pointId,
			path: "/data/app_data",
		});
		expect(vol.entries.map((e) => e.name)).toContain("notes.txt");

		const restored = await rig.items.restore({
			itemId: item.id,
			pointId,
			what: { kind: "paths", paths: ["/data/app_data/notes.txt"] },
			where: "copy",
		});
		await rig.rig.done(restored.jobId);
		const job = rig.rig.h.jobs.get(restored.jobId);
		expect(job?.state).toBe("succeeded");
		const to = (job?.result as { restoredTo: string } | undefined)
			?.restoredTo as string;
		expect(
			readFileSync(join(to, "data", "app_data", "notes.txt"), "utf8"),
		).toBe("kept");

		const verify = await rig.items.verify(item.id, pointId);
		await rig.rig.done(verify.jobId);
		expect(rig.rig.h.jobs.get(verify.jobId)?.state).toBe("succeeded");
		expect(notPruned(item.id)).toEqual([]);
	});

	test("a list that restic prints cut is no list of backups: nothing is pruned and the page can say so", async () => {
		const { item } = await rig.folderBackup("docs", { "a.txt": "A" });
		history();
		// the output is cut: the old reader took this for "no backups"
		rig.rig.restic.cutList = 1500;
		const kept = rig.items.runs({ itemId: item.id, kinds: ["backup"] });
		await expect(rig.items.points(item.id)).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		expect(rig.items.runs({ itemId: item.id, kinds: ["backup"] })).toEqual(
			kept,
		);
		expect(notPruned(item.id)).toEqual([]);
	});
});
