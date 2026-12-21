import { join } from "node:path";
import type { BackupSchedule } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { waitFor } from "../../stacks/test-support.js";
import { APP_COMPOSE } from "../docker/test-support.js";
import { finished, makeRig, type Rig } from "../test-rig.js";
import { parseStats } from "./space-used.js";
import { type ItemsRig, itemsRig } from "./test-support.js";
import { wireBackupItems } from "./wiring.js";

describe("parseStats", () => {
	test("reads total_size and the count of snapshots from restic's json", () => {
		expect(
			parseStats([
				'{"total_size":12345,"total_file_count":3,"snapshots_count":2}',
			]),
		).toEqual({ bytes: 12345, snapshots: 2 });
		expect(parseStats(['{"total_size":10}'])).toEqual({
			bytes: 10,
			snapshots: null,
		});
	});
	test("refuses what is not a size", () => {
		expect(parseStats([])).toBeNull();
		expect(parseStats(["stats ok"])).toBeNull();
		expect(parseStats(['{"total_size":-1}'])).toBeNull();
		expect(parseStats(['{"total_size":"7"}'])).toBeNull();
		expect(parseStats(["{nope"])).toBeNull();
	});
});

describe("space used per item and per run", () => {
	let t: ItemsRig;
	beforeEach(async () => {
		t = await itemsRig();
	});
	afterEach(async () => {
		await t.close();
	});

	const stackItem = () => {
		const row = t.rig.h.service.store.byName("app");
		if (!row) throw new Error("no stack");
		return { id: `stack-${row.id}`, row };
	};
	const statsCalls = () => t.rig.restic.calledWith("stats");
	const tagsOf = (call: { args: string[] }) =>
		call.args.filter((_, i) => call.args[i - 1] === "--tag");

	async function backUpStack() {
		await t.rig.deploy("app", APP_COMPOSE);
		const { id } = stackItem();
		t.items.poll(); // the first look only takes note of how things are
		const { jobId } = await t.items.runNow(id);
		await t.rig.done(jobId);
		t.rig.h.now.value += 60_000;
		t.items.poll();
		await t.items.space.idle();
		return { id, jobId };
	}

	test("a stack's backup measures its snapshots by the stack tag and the value lands on the item and on the run", async () => {
		const { id } = await backUpStack();
		const calls = statsCalls();
		expect(calls).toHaveLength(1);
		expect(tagsOf(calls[0] as never)).toEqual(["stack:app"]);
		expect(calls[0]?.args).toContain("raw-data");
		// the read-only mount and no lock: a running backup of another item is not disturbed
		expect(calls[0]?.args).toContain("--no-lock");
		const view = t.items.get(id);
		expect(view.repoBytes).toBeGreaterThan(0);
		expect(view.repoBytesAt).toBe(t.rig.h.now.value);
		const [run] = t.items.runs({ itemId: id, kinds: ["backup"] });
		expect(run?.keptBytes).toBe(view.repoBytes);
	});

	test("a folder item is measured by its own tag, and a second backup updates both values", async () => {
		const dir = t.folder("docs", { "a.txt": "x".repeat(5000) });
		const created = await t.items.createFolders({
			name: "Docs",
			config: { kind: "host-folders", paths: [dir], excludes: [] },
		});
		await t.items.setEnabled(created.id, true);
		t.items.poll();
		const first = await t.items.runNow(created.id);
		await t.rig.done(first.jobId);
		t.rig.h.now.value += 60_000;
		t.items.poll();
		await t.items.space.idle();
		expect(tagsOf(statsCalls()[0] as never)).toEqual([`item:${created.id}`]);
		const one = t.items.get(created.id).repoBytes;
		expect(one).toBeGreaterThan(0);
		// more data, another backup: the run's own value is the one right after it
		t.folder("docs", { "b.txt": "y".repeat(9000) });
		const second = await t.items.runNow(created.id);
		await t.rig.done(second.jobId);
		t.rig.h.now.value += 60_000;
		t.items.poll();
		await t.items.space.idle();
		const two = t.items.get(created.id).repoBytes ?? 0;
		expect(two).toBeGreaterThan(one ?? 0);
		const runs = t.items.runs({ itemId: created.id, kinds: ["backup"] });
		expect(runs.map((r) => r.keptBytes)).toEqual([two, one]);
	});

	test("two runs that wait for one measuring: only the newest gets the value, the older one stays empty", async () => {
		const { id: stackId } = await backUpStack();
		const dir = t.folder("docs", { "a.txt": "x".repeat(5000) });
		const created = await t.items.createFolders({
			name: "Docs",
			config: { kind: "host-folders", paths: [dir], excludes: [] },
		});
		await t.items.setEnabled(created.id, true);
		t.items.poll();
		// measuring fails, so both runs end without a value
		t.rig.restic.fail.stats = "not now";
		for (let i = 0; i < 2; i++) {
			const run = await t.items.runNow(created.id);
			await t.rig.done(run.jobId);
			t.rig.h.now.value += 60_000;
			t.items.poll();
			await t.items.space.idle();
		}
		delete t.rig.restic.fail.stats;
		const [newest, older] = t.items.runs({
			itemId: created.id,
			kinds: ["backup"],
		});
		expect(newest?.keptBytes).toBeNull();
		expect(older?.keptBytes).toBeNull();
		// the stack is measured first, so the folder's two requests wait together
		t.items.space.request(stackId);
		t.items.space.request(created.id, {
			run: { id: older?.id ?? "", jobId: null },
		});
		t.items.space.request(created.id, {
			run: { id: newest?.id ?? "", jobId: null },
		});
		await t.items.space.idle();
		const runs = t.items.runs({ itemId: created.id, kinds: ["backup"] });
		expect(runs[0]?.keptBytes).toBeGreaterThan(0);
		expect(runs[1]?.keptBytes).toBeNull();
	});

	test("a measuring that fails is told in the job's log; the backup stays good and the value stays empty", async () => {
		t.rig.restic.fail.stats = "the index is unreadable";
		const { id, jobId } = await backUpStack();
		expect(t.rig.h.jobs.get(jobId)?.state).toBe("succeeded");
		const view = t.items.get(id);
		expect(view.repoBytes).toBeNull();
		expect(view.repoBytesAt).toBeNull();
		const [run] = t.items.runs({ itemId: id, kinds: ["backup"] });
		expect(run).toMatchObject({ result: "succeeded", keptBytes: null });
		const log = t.rig.h.jobs.logLines(jobId, 0, 500, true).lines;
		expect(
			log.some(
				(l) =>
					l.includes("could not be measured") &&
					l.includes("the index is unreadable"),
			),
		).toBe(true);
	});

	test("a failed backup measures nothing", async () => {
		await t.rig.deploy("app", APP_COMPOSE);
		t.items.poll();
		t.rig.restic.fail.backup = "no room";
		const { jobId } = await t.items.runNow(stackItem().id);
		await t.rig.done(jobId);
		t.items.poll();
		await t.items.space.idle();
		expect(statsCalls()).toHaveLength(0);
	});

	test("deleting a backup measures the item again", async () => {
		const { id } = await backUpStack();
		t.rig.restic.seed({
			time: t.rig.h.now.value,
			tags: ["stack:app"],
			paths: ["/x"],
			files: new Map([["/x/big", Buffer.alloc(50_000, 1)]]),
		});
		await t.items.space.idle();
		const before = t.items.get(id).repoBytes ?? 0;
		const [newest] = await t.items.points(id);
		// the seeded snapshot is the newest of the stack's points: delete it
		const seeded = t.rig.restic.repo?.snapshots.at(-1);
		expect(newest).toBeDefined();
		await t.items.deletePoint(id, seeded?.id ?? "");
		await t.items.space.idle();
		expect(statsCalls()).toHaveLength(2);
		expect(t.items.get(id).repoBytes ?? 0).toBeLessThanOrEqual(before);
	});

	test("a measuring that finds no snapshot leaves no value", async () => {
		const { id } = await backUpStack();
		expect(t.items.get(id).repoBytes).not.toBeNull();
		const snaps = t.rig.restic.repo;
		if (snaps) snaps.snapshots = [];
		t.items.space.request(id);
		await t.items.space.idle();
		expect(t.items.get(id).repoBytes).toBeNull();
	});

	test("at start the items that have backups and no value get one, one at a time; the ones that have one are left alone", async () => {
		const { id } = await backUpStack();
		const dir = t.folder("docs", { "a.txt": "x" });
		const created = await t.items.createFolders({
			name: "Docs",
			config: { kind: "host-folders", paths: [dir], excludes: [] },
		});
		await t.items.setEnabled(created.id, true);
		const run = await t.items.runNow(created.id);
		await t.rig.done(run.jobId);
		t.rig.h.now.value += 60_000;
		// the run's own measuring is over; then a value that was never measured (made before the release): drop the folder's
		t.items.poll();
		await t.items.space.idle();
		t.items.space.remove(created.id);
		const had = t.items.get(id).repoBytes;
		t.rig.restic.calls.length = 0;
		t.items.start();
		await waitFor(
			() => t.items.get(created.id).repoBytes !== null,
			"the scan",
			15_000,
		);
		await t.items.space.idle();
		expect(statsCalls().map(tagsOf)).toEqual([[`item:${created.id}`]]);
		expect(t.items.get(id).repoBytes).toBe(had);
	});

	test("at start an item whose backup runs now is skipped", async () => {
		const { id } = await backUpStack();
		const dir = t.folder("docs", { "a.txt": "x" });
		const created = await t.items.createFolders({
			name: "Docs",
			config: { kind: "host-folders", paths: [dir], excludes: [] },
		});
		await t.items.setEnabled(created.id, true);
		const first = await t.items.runNow(created.id);
		await t.rig.done(first.jobId);
		t.rig.h.now.value += 60_000;
		t.items.poll();
		await t.items.space.idle();
		t.items.space.remove(created.id);
		t.items.space.remove(id);
		let release: () => void = () => {};
		let held = false;
		t.rig.restic.onBackup = () =>
			new Promise<void>((resolve) => {
				release = resolve;
				held = true;
			});
		const again = await t.items.runNow(created.id);
		// The run is marked running before restic is reached; release() only works once the backup is held, or the job never ends.
		await waitFor(() => held, "the backup to be held", 15_000);
		expect(t.items.get(created.id).running).toBe(true);
		t.rig.restic.calls.length = 0;
		t.items.start();
		await waitFor(() => t.items.get(id).repoBytes !== null, "the scan", 15_000);
		await t.items.space.idle();
		// the stack was measured; the folder, with a backup running, was not
		expect(statsCalls().map(tagsOf)).toEqual([["stack:app"]]);
		release();
		await t.rig.done(again.jobId);
	});
});

describe("space used of a machine", () => {
	let rig: Rig;
	let items: ReturnType<typeof wireBackupItems>;
	beforeEach(async () => {
		rig = await makeRig();
		items = wireBackupItems({
			db: rig.db,
			clock: () => rig.now.value,
			zone: () => "UTC",
			jobs: rig.jobs,
			backups: rig.backups,
			restoredRoot: join(rig.base, "restored"),
		});
	});
	afterEach(() => {
		items.stop();
		rig.dispose();
	});

	test("its snapshots are found by the machine's tag and a run keeps the value of its own table", async () => {
		const plan: BackupSchedule = {
			enabled: true,
			at: "03:30",
			days: [],
			target: { mount: "nas", folder: "neo-backups/vms" },
			encryptFirmware: false,
			excludeDisks: [],
		};
		await rig.backups.setSchedule("win11-desktop", plan, {
			daily: 7,
			weekly: 4,
			monthly: 6,
		});
		const started = await rig.backups.run({ name: "win11-desktop" }, "manual");
		await finished(rig.jobs, started.jobId);
		const id = "vm-6f1d1c52-0f0b-4c35-8f0e-4d7d2f6a0a02";
		const target = (
			items as unknown as {
				spaceTarget(id: string): {
					tag: string;
					setKept(run: string, bytes: number): void;
				} | null;
			}
		).spaceTarget(id);
		expect(target?.tag).toBe("vm:6f1d1c52-0f0b-4c35-8f0e-4d7d2f6a0a02");
		const [run] = items.runs({ itemId: id, kinds: ["backup"] });
		expect(run?.keptBytes).toBeNull();
		target?.setKept(run?.id ?? "", 7_000);
		expect(items.runs({ itemId: id, kinds: ["backup"] })[0]?.keptBytes).toBe(
			7_000,
		);
	});
});
