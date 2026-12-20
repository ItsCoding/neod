import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { backupRun } from "../../db/schema.js";
import { APP_COMPOSE } from "../docker/test-support.js";
import { type ItemsRig, itemsRig } from "./test-support.js";

// A run is called "pruned" when its snapshot is not in the repository any more. That is only known from a list of snapshots that
// was read after the run ended; a list that could not be read, or was read before the run, says nothing.

const KEEP_ALL = { daily: 60, weekly: 0, monthly: 0 };

let t: ItemsRig;
beforeEach(async () => {
	t = await itemsRig();
});
afterEach(async () => {
	await t.close();
});

async function folderItem() {
	const dir = t.folder("docs", { "a.txt": "A" });
	const view = await t.items.createFolders({
		name: "Documents",
		config: { kind: "host-folders", paths: [dir], excludes: [] },
	});
	// a backup on each of the next days: the policy keeps them all, so a snapshot is only gone when a test removes it
	await t.items.setSchedule(view.id, {
		mode: "own",
		at: "04:00",
		days: [],
		retention: KEEP_ALL,
	});
	return view;
}

async function backup(id: string) {
	const { jobId } = await t.items.runNow(id);
	await t.rig.done(jobId);
	t.rig.h.now.value += 86_400_000;
}

const prunedOf = (id: string) =>
	t.items
		.runs({ itemId: id, kinds: ["backup"] })
		.map((r) => r.pruned)
		.reverse();
/** What the database says (the kinds with runs of their own remember it). */
const stored = (id: string) =>
	t.rig.h.db
		.select()
		.from(backupRun)
		.where(eq(backupRun.itemId, id))
		.all()
		.sort((a, b) => a.startedAt - b.startedAt)
		.map((r) => r.pruned);
const forgetSnapshotOf = (id: string, which: number) => {
	const mine = (t.rig.restic.repo?.snapshots ?? [])
		.filter((s) => s.tags.includes(`item:${id}`))
		.sort((a, b) => a.time - b.time);
	const gone = mine[which];
	if (!gone || !t.rig.restic.repo) throw new Error("no such snapshot");
	t.rig.restic.repo.snapshots = t.rig.restic.repo.snapshots.filter(
		(s) => s.id !== gone.id,
	);
};

describe("a folder item (its runs remember the mark)", () => {
	test("a mark that an earlier wrong reading left is taken back when a good list holds the snapshot", async () => {
		const item = await folderItem();
		await backup(item.id);
		await backup(item.id);
		t.rig.h.db.update(backupRun).set({ pruned: true }).run();
		expect(stored(item.id)).toEqual([true, true]);
		await t.items.points(item.id);
		expect(stored(item.id)).toEqual([false, false]);
		expect(prunedOf(item.id)).toEqual([false, false]);
	});

	test("a snapshot that really is gone marks its run, and only that one", async () => {
		const item = await folderItem();
		await backup(item.id);
		await backup(item.id);
		await backup(item.id);
		forgetSnapshotOf(item.id, 0);
		await t.items.points(item.id);
		expect(stored(item.id)).toEqual([true, false, false]);
		expect(prunedOf(item.id)).toEqual([true, false, false]);
	});

	test("a run that ended after the last look is not marked, there or in the page's list", async () => {
		const item = await folderItem();
		await backup(item.id);
		await t.items.points(item.id);
		await backup(item.id);
		// the list of the last look does not hold the new snapshot: that says nothing about it
		expect(prunedOf(item.id)).toEqual([false, false]);
		expect(stored(item.id)).toEqual([false, false]);
		await t.items.points(item.id);
		expect(prunedOf(item.id)).toEqual([false, false]);
		expect(stored(item.id)).toEqual([false, false]);
	});

	test("a list that cannot be read marks nothing and leaves what was known; a good one afterwards does", async () => {
		const item = await folderItem();
		await backup(item.id);
		await backup(item.id);
		await t.items.points(item.id);
		forgetSnapshotOf(item.id, 0);
		t.rig.restic.cutList = 300;
		await expect(t.items.points(item.id)).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		expect(prunedOf(item.id)).toEqual([false, false]);
		expect(stored(item.id)).toEqual([false, false]);
		t.rig.restic.cutList = undefined;
		await t.items.points(item.id);
		expect(prunedOf(item.id)).toEqual([true, false]);
		expect(stored(item.id)).toEqual([true, false]);
	});

	test("a wrong mark is not shown once a good list was read, even before anything is stored", async () => {
		const item = await folderItem();
		await backup(item.id);
		t.rig.h.db.update(backupRun).set({ pruned: true }).run();
		// nobody has looked yet: the stored mark is all there is
		expect(prunedOf(item.id)).toEqual([true]);
		await t.items.points(item.id);
		expect(prunedOf(item.id)).toEqual([false]);
	});
});

describe("a stack (its marks come from the last look only)", () => {
	async function stackItem() {
		await t.rig.deploy("app", APP_COMPOSE);
		await t.rig.service.update({ retention: KEEP_ALL });
		const stackRuns = async () => {
			const { jobId } = await t.rig.service.runNow("app");
			await t.rig.done(jobId);
			t.rig.h.now.value += 86_400_000;
		};
		await stackRuns();
		const view = t.items.list().find((i) => i.kind === "stack");
		if (!view) throw new Error("no stack item");
		return { id: view.id, again: stackRuns };
	}

	test("the backup that ended after the last look is not pruned; with a list read after it, it is not either", async () => {
		const { id, again } = await stackItem();
		await t.items.points(id);
		await again();
		expect(prunedOf(id)).toEqual([false, false]);
		await t.items.points(id);
		expect(prunedOf(id)).toEqual([false, false]);
	});

	test("a snapshot that is gone is shown pruned after a good list, and an unreadable one changes nothing", async () => {
		const { id, again } = await stackItem();
		await again();
		await t.items.points(id);
		const [first] = (t.rig.restic.repo?.snapshots ?? []).sort(
			(a, b) => a.time - b.time,
		);
		if (!t.rig.restic.repo || !first) throw new Error("no snapshot");
		t.rig.restic.repo.snapshots = t.rig.restic.repo.snapshots.filter(
			(s) => s.id !== first.id,
		);
		t.rig.restic.cutList = 300;
		await expect(t.items.points(id)).rejects.toBeDefined();
		expect(prunedOf(id)).toEqual([false, false]);
		t.rig.restic.cutList = undefined;
		await t.items.points(id);
		expect(prunedOf(id)).toEqual([true, false]);
	});
});
