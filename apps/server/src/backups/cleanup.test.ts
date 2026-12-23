import { stackItemId } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { APP_COMPOSE } from "./docker/test-support.js";
import { type ItemsRig, itemsRig } from "./items/test-support.js";
import { BackupNotes } from "./notes.js";

// The clean-up through the real jobs: what it forgets in the repository, and what stops it from forgetting anything.

const DAY = 86_400_000;
const ONE_DAY = { daily: 1, weekly: 0, monthly: 0 };

let t: ItemsRig;
let notes: BackupNotes;
let id: string;

beforeEach(async () => {
	t = await itemsRig();
	notes = new BackupNotes(t.rig.h.db);
	const dir = t.folder("docs", { "a.txt": "x" });
	const view = await t.items.createFolders({
		name: "Documents",
		config: { kind: "host-folders", paths: [dir], excludes: [] },
	});
	id = view.id;
	await t.items.setSchedule(id, {
		mode: "own",
		at: "02:00",
		days: [],
		retention: ONE_DAY,
	});
});
afterEach(async () => {
	await t.close();
});

const snapshots = () => (t.rig.restic.repo?.snapshots ?? []).map((s) => s.id);

/** One night later: a scheduled backup of the folder item. Returns its snapshot and its run. */
async function night() {
	t.rig.h.now.value += DAY;
	const driver = t.items.registry.require("host-folders");
	const { jobId } = (await driver.start(id, "scheduled")) as { jobId: string };
	await t.rig.done(jobId);
	t.items.ledger.settle();
	const run = t.items.ledger
		.list({ itemId: id, limit: 50 })
		.find((r) => r.jobId === jobId);
	return {
		jobId,
		runId: run?.id as string,
		snapshot: run?.snapshotId as string,
		error: run?.error ?? null,
	};
}

describe("a folder item's clean-up", () => {
	test("forgets the backup the rule no longer keeps and takes its note along", async () => {
		const first = await night();
		notes.set(first.runId, id, { note: "first", keep: "auto" }, 1);
		const second = await night();
		expect(snapshots()).toEqual([second.snapshot]);
		expect(notes.all().size).toBe(0);
	});

	test("a kept backup stays in the repository night after night and takes no place", async () => {
		const first = await night();
		notes.set(first.runId, id, { note: "before v5", keep: "forever" }, 1);
		await night();
		const third = await night();
		expect(snapshots()).toEqual([first.snapshot, third.snapshot]);
		expect(notes.all().get(first.runId)).toEqual({
			note: "before v5",
			keep: "forever",
		});
	});

	test("a failed backup of your own is not kept for ever, whatever was chosen", async () => {
		const first = await night();
		notes.set(first.runId, id, { note: "v4", keep: "forever" }, 1);
		t.rig.h.db.$client
			.prepare(
				"update backup_run set result = 'failed', trigger = 'manual', snapshot_id = null where id = ?",
			)
			.run(first.runId);
		await night();
		await night();
		expect(snapshots()).not.toContain(first.snapshot);
		expect(notes.all().size).toBe(0);
	});

	test("a failed backup can be named and deleted by hand, and its note goes", async () => {
		const first = await night();
		notes.set(first.runId, id, { note: "v4", keep: "forever" }, 1);
		t.rig.h.db.$client
			.prepare(
				"update backup_run set result = 'failed', snapshot_id = null where id = ?",
			)
			.run(first.runId);
		const points = await t.items.points(id);
		expect(points).toMatchObject([
			{ pointId: first.snapshot, runId: first.runId },
		]);
		await t.items.deletePoint(id, first.snapshot);
		expect(snapshots()).toEqual([]);
		expect(notes.all().size).toBe(0);
	});

	test("switching the keep off removes nothing until the next clean-up", async () => {
		const first = await night();
		notes.set(first.runId, id, { note: null, keep: "forever" }, 1);
		await night();
		notes.set(first.runId, id, { note: null, keep: "auto" }, 2);
		expect(snapshots()).toContain(first.snapshot);
		await night();
		expect(snapshots()).not.toContain(first.snapshot);
	});

	test("nothing is removed while the notes cannot be read, and the run says so", async () => {
		const first = await night();
		t.rig.h.db.$client.exec("drop table backup_note");
		const second = await night();
		expect(snapshots()).toEqual([first.snapshot, second.snapshot]);
		expect(second.error).toMatch(/retention did not finish/);
		expect(t.rig.restic.forgets).toHaveLength(0);
	});

	test("nothing is removed on a list of snapshots that was cut", async () => {
		const first = await night();
		t.rig.restic.cutList = 100;
		const second = await night();
		expect(snapshots()).toEqual([first.snapshot, second.snapshot]);
		expect(second.error).toMatch(/retention did not finish/);
		expect(t.rig.restic.forgets).toHaveLength(0);
	});

	test("a snapshot no row knows stays", async () => {
		const stray = t.rig.restic.seed({
			time: t.rig.h.now.value - 400 * DAY,
			tags: ["neo", `item:${id}`],
			paths: ["/host/x"],
		});
		await night();
		await night();
		expect(snapshots()).toContain(stray.id);
	});

	test("the item's name does not matter: a renamed one is cleaned up as before", async () => {
		const first = await night();
		t.items.store.update(id, { name: "Renamed" }, t.rig.h.now.value);
		const second = await night();
		expect(snapshots()).toEqual([second.snapshot]);
		expect(snapshots()).not.toContain(first.snapshot);
	});

	test("deleting a backup by hand takes its note along, a kept one too", async () => {
		const first = await night();
		notes.set(first.runId, id, { note: "x", keep: "forever" }, 1);
		await t.items.deletePoint(id, first.snapshot);
		expect(snapshots()).toEqual([]);
		expect(notes.all().size).toBe(0);
	});

	test("removing the item removes its notes and no other item's", async () => {
		const first = await night();
		notes.set(first.runId, id, { note: "x", keep: "forever" }, 1);
		notes.set("other-run", "neo", { note: "y", keep: "auto" }, 1);
		await t.items.removeFolders(id, "Documents");
		expect([...notes.all().keys()]).toEqual(["other-run"]);
	});

	test("a choice a newer version made keeps the backup", async () => {
		const first = await night();
		t.rig.h.db.$client
			.prepare(
				"insert into backup_note (run_id, item_id, note, keep, updated_at) values (?, ?, null, '5y', 1)",
			)
			.run(first.runId, id);
		await night();
		expect(snapshots()).toContain(first.snapshot);
	});

	test("without the stamp of the migration, the old rule's choice stays too", async () => {
		t.rig.h.db.$client.exec(
			"delete from setting where key = 'backup.keep-since'",
		);
		expect(notes.since()).toBe(Number.MAX_SAFE_INTEGER);
	});
});

describe("a restore point of a stack", () => {
	test("says which run made it", async () => {
		await t.rig.deploy("app", APP_COMPOSE);
		const stack = t.rig.h.service.store.byName("app") as { id: string };
		const { jobId } = await t.rig.service.runNow("app");
		await t.rig.done(jobId);
		const [point] = await t.items.points(stackItemId(stack.id));
		const [run] = t.items.runs({ itemId: stackItemId(stack.id), limit: 1 });
		expect(point?.runId).toBe(run?.id);
	});
});

describe("the copies made before an update", () => {
	/** A stack with two safety copies and their rows. */
	async function copies() {
		await t.rig.deploy("app", APP_COMPOSE);
		const stack = t.rig.h.service.store.byName("app") as { id: string };
		const make = (days: number) =>
			t.rig.history(
				{
					time: t.rig.h.now.value - days * DAY,
					tags: ["neo", "stack:app", "pre-update"],
					paths: ["/data/app_data"],
				},
				"pre-update",
			);
		const [a, b] = [make(10), make(5)];
		const runOf = (snapshotId: string) =>
			(
				t.rig.h.db.$client
					.prepare("select id from docker_backup_run where snapshot_id = ?")
					.get(snapshotId) as { id: string }
			).id;
		return { item: stackItemId(stack.id), a, b, runOf };
	}

	test("one the owner asked to keep is not removed with the others; its days count", async () => {
		const { item, a, b, runOf } = await copies();
		notes.set(runOf(a.id), item, { note: "v4", keep: "forever" }, 1);
		notes.set(runOf(b.id), item, { note: null, keep: "7d" }, 1);
		expect(await t.rig.service.forgetPreUpdate("app", [])).toBe(0);
		t.rig.h.now.value += 3 * DAY;
		expect(await t.rig.service.forgetPreUpdate("app", [])).toBe(1);
		expect(snapshots()).toEqual([a.id]);
		expect([...notes.all().keys()]).toEqual([runOf(a.id)]);
	});

	test("a failed one is not held back by a choice", async () => {
		const { item, a, b, runOf } = await copies();
		notes.set(runOf(a.id), item, { note: "v4", keep: "forever" }, 1);
		t.rig.h.db.$client
			.prepare("update docker_backup_run set result = 'failed' where id = ?")
			.run(runOf(a.id));
		expect(await t.rig.service.forgetPreUpdate("app", [b.id])).toBe(1);
		expect(snapshots()).toEqual([b.id]);
	});

	test("nothing is removed while the notes cannot be read", async () => {
		const { a, b } = await copies();
		t.rig.h.db.$client.exec("drop table backup_note");
		await expect(t.rig.service.forgetPreUpdate("app", [])).rejects.toThrow();
		expect(snapshots()).toEqual([a.id, b.id]);
	});
});

describe("a stack whose name was used before", () => {
	test("its old backups are still known by their rows", async () => {
		await t.rig.deploy("app", APP_COMPOSE);
		const stack = t.rig.h.service.store.byName("app") as { id: string };
		const old = [3, 4].map((d) =>
			t.rig.history({
				time: t.rig.h.now.value - d * DAY,
				tags: ["neo", "stack:app"],
				paths: ["/data/app_data"],
			}),
		);
		// the rows of the stack that had the name before carry its id, not this one's
		t.rig.h.db.$client.exec("update docker_backup_run set stack_id = 'gone'");
		await t.rig.service.update({ retention: ONE_DAY });
		const jobId = await t.rig.service
			.subjectKind()
			.start({ kind: "stack", stackId: stack.id });
		await t.rig.done(jobId as string);
		for (const s of old) expect(snapshots()).not.toContain(s.id);
		expect(snapshots()).toHaveLength(1);
	});
});
