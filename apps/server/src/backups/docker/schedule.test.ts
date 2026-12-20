import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { z } from "zod";
import { CHECK_SUBSET } from "../../jobs/kinds/backup-maintain.js";
import { defineJob, type JobImpl } from "../../jobs/service.js";
import { inlineInput } from "../../stacks/test-support.js";
import { wireBackupItems } from "../items/wiring.js";
import { BackupScheduler } from "../scheduler.js";
import {
	APP_COMPOSE,
	type DockerBackupRig,
	dockerBackupRig,
} from "./test-support.js";

let rig: DockerBackupRig;
beforeEach(async () => {
	rig = await dockerBackupRig();
});
afterEach(async () => {
	await rig.close();
});

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// the harness clock is 2027-01-15 08:00 UTC; the next 02:30 is 18.5 hours away
const nextOwnTime = (rig: DockerBackupRig) =>
	rig.h.now.value - 8 * HOUR + DAY + 2.5 * HOUR;

async function scheduled() {
	await rig.setUp();
	await rig.deploy("app", APP_COMPOSE);
	await rig.service.update({
		enabled: true,
		schedule: { enabled: true, at: "02:30", days: [] },
	});
	const row = rig.h.service.store.byName("app");
	if (!row) throw new Error("no stack");
	return { kind: rig.service.subjectKind(), row };
}

describe("the schedule", () => {
	test("a schedule that is off asks for nothing", async () => {
		await rig.setUp();
		await rig.deploy("app", APP_COMPOSE);
		expect(await rig.service.subjectKind().due(rig.h.now.value + DAY)).toEqual(
			[],
		);
	});

	test("a schedule saved after its time waits for the next one", async () => {
		const { kind } = await scheduled();
		expect(await kind.due(rig.h.now.value)).toEqual([]);
		rig.h.now.value = nextOwnTime(rig) - 60_000;
		expect(await kind.due(rig.h.now.value)).toEqual([]);
	});

	test("every deployed stack is due at the one time, and a stack that ran is not due again", async () => {
		const { kind, row } = await scheduled();
		await rig.deploy("second", APP_COMPOSE.replace("data", "more"));
		rig.h.now.value = nextOwnTime(rig) + 60_000;
		const due = await kind.due(rig.h.now.value);
		expect(due.map((s) => s.kind)).toEqual(["stack", "stack"]);
		expect(due).toContainEqual({ kind: "stack", stackId: row.id });
		const jobId = await kind.start({ kind: "stack", stackId: row.id });
		await rig.done(jobId);
		const again = await kind.due(rig.h.now.value);
		expect(again).not.toContainEqual({ kind: "stack", stackId: row.id });
		expect(rig.service.runs({ stack: "app", limit: 5 })[0]).toMatchObject({
			result: "succeeded",
		});
		expect(readFileSync(join(rig.h.dirs.jobs, jobId, "log"), "utf8")).toContain(
			"scheduled backup of app",
		);
	});

	test("a stack that was never deployed is not backed up by the schedule", async () => {
		const { kind } = await scheduled();
		await rig.h.service.create(inlineInput("idle"));
		rig.h.now.value = nextOwnTime(rig) + 60_000;
		const due = await kind.due(rig.h.now.value);
		const idle = rig.h.service.store.byName("idle");
		expect(due).not.toContainEqual({ kind: "stack", stackId: idle?.id });
	});

	test("a backup that could not start is a failed run and the missed time is not retried", async () => {
		const { kind, row } = await scheduled();
		rig.h.now.value = nextOwnTime(rig) + 60_000;
		rig.helper.setMountState("nas", "stalled");
		await expect(
			kind.start({ kind: "stack", stackId: row.id }),
		).rejects.toBeDefined();
		kind.failed?.(
			{ kind: "stack", stackId: row.id },
			new Error("The NAS share nas is not answering"),
		);
		expect(await kind.due(rig.h.now.value)).not.toContainEqual({
			kind: "stack",
			stackId: row.id,
		});
		expect(rig.service.runs({ stack: "app", limit: 5 })[0]).toMatchObject({
			result: "failed",
			error: "The NAS share nas is not answering",
		});
	});

	test("the first weekly upkeep comes a week after the repository is made, not after the first backup", async () => {
		const { kind, row } = await scheduled();
		const madeAt = rig.h.now.value;
		const maintains = () =>
			rig.h.jobs.list({}).filter((j) => j.kind === "backup.maintain");
		rig.h.now.value = nextOwnTime(rig) + 60_000;
		const jobId = await kind.start({ kind: "stack", stackId: row.id });
		await rig.done(jobId);
		// the next quiet tick, the night after the first backup: no upkeep
		expect(await kind.due(rig.h.now.value + HOUR)).toEqual([]);
		expect(maintains()).toHaveLength(0);
		// a week after the repository was made the upkeep starts once the night's backup is done
		rig.h.now.value = madeAt + 7 * DAY;
		rig.h.now.value = nextOwnTime(rig) + 60_000;
		const nightly = await kind.start({ kind: "stack", stackId: row.id });
		await rig.done(nightly);
		await kind.due(rig.h.now.value);
		expect(maintains()).toHaveLength(1);
	});

	test("the weekly upkeep follows the last due stack, once, with a prune", async () => {
		const { kind, row } = await scheduled();
		// the upkeep waits a week after the repository was made (N6)
		rig.h.now.value += 7 * DAY;
		rig.h.now.value = nextOwnTime(rig) + 60_000;
		const jobId = await kind.start({ kind: "stack", stackId: row.id });
		await rig.done(jobId);
		expect(rig.restic.calledWith("prune")).toHaveLength(0);
		expect(await kind.due(rig.h.now.value)).toEqual([]);
		const [maintain] = rig.h.jobs
			.list({})
			.filter((j) => j.kind === "backup.maintain");
		expect(maintain).toBeDefined();
		await rig.done(maintain?.id ?? "");
		expect(rig.restic.calledWith("prune")).toHaveLength(1);
		expect(rig.restic.calledWith("check")[0]?.args).toContain(
			`--read-data-subset=${CHECK_SUBSET}`,
		);
		// not again within the week
		await kind.due(rig.h.now.value + HOUR);
		expect(
			rig.h.jobs.list({}).filter((j) => j.kind === "backup.maintain"),
		).toHaveLength(1);
	});
});

describe("2c's scheduler", () => {
	test("two due stacks run one after the other, and a VM would wait behind them", async () => {
		const { kind } = await scheduled();
		await rig.deploy("second", APP_COMPOSE.replace("data", "more"));
		const scheduler = new BackupScheduler({
			clock: () => rig.h.now.value,
			jobs: rig.h.jobs,
		});
		scheduler.registerSubjectKind("stack", kind);
		rig.h.now.value = nextOwnTime(rig) + 60_000;
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		rig.restic.onBackup = () => held;
		const active = () =>
			rig.h.jobs
				.list({ active: true })
				.filter((j) => j.kind === "volume.backup");
		await scheduler.tick();
		expect(active()).toHaveLength(1);
		await scheduler.tick();
		expect(active()).toHaveLength(1);
		expect(scheduler.busy()).toBe(true);
		const first = active()[0];
		rig.restic.onBackup = null;
		release();
		await rig.done(first?.id ?? "");
		await scheduler.tick();
		const second = active()[0];
		expect(second?.target).not.toBe(first?.target);
		await rig.done(second?.id ?? "");
		await scheduler.tick();
		expect(
			rig.h.jobs.list({}).filter((j) => j.kind === "volume.backup"),
		).toHaveLength(2);
		expect(rig.service.runs({ limit: 10 }).map((r) => r.result)).toEqual([
			"succeeded",
			"succeeded",
		]);
	});
});

describe("check and attention", () => {
	test("verify checks a slice of the data and does not prune", async () => {
		await rig.setUp();
		const { jobId } = await rig.service.verify();
		await rig.done(jobId);
		expect(rig.h.jobs.get(jobId)?.state).toBe("succeeded");
		expect(rig.restic.calledWith("prune")).toHaveLength(0);
		expect(rig.restic.calledWith("check")[0]?.args).toEqual(
			expect.arrayContaining(["check", "--read-data-subset=5%"]),
		);
		// read-only: a check never writes into the repository
		expect(
			rig.restic
				.calledWith("check")[0]
				?.spec.mounts.find((m) => m.target === "/repo")?.readOnly,
		).toBe(true);
	});

	test("a check that finds a problem is a failed run and a Home item", async () => {
		await rig.setUp();
		rig.restic.fail.check = "pack 1234 does not match its id";
		const { jobId } = await rig.service.verify();
		await rig.done(jobId);
		expect(rig.h.jobs.get(jobId)?.state).toBe("failed");
		const items = rig.service.attention();
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({
			id: "docker-backup-maintain-failed",
			level: "warn",
		});
		expect(items[0]?.detail).toMatch(/does not match its id/);
	});

	// A failed or overdue backup of a stack is the items layer's item (one source, no doubles); the Docker service keeps only the
	// weekly check.
	const itemsOf = () =>
		wireBackupItems({
			db: rig.h.db,
			clock: () => rig.h.now.value,
			zone: () => "UTC",
			jobs: rig.h.jobs,
			dockerBackups: rig.service,
			stacks: rig.h.service.store,
			restoredRoot: join(rig.h.dirs.base, "restored"),
		});
	const stackItem = (items: ReturnType<typeof itemsOf>) =>
		items
			.attention()
			.filter((i) => i.id.includes("app") || i.id.includes("stack-"));

	test("a failed backup is an item of the items layer that goes when the next one works", async () => {
		await scheduled();
		const items = itemsOf();
		rig.h.now.value += 30_000;
		rig.restic.fail.backup = "no space left on device";
		const first = await rig.service.runNow("app");
		await rig.done(first.jobId);
		expect(rig.service.attention()).toEqual([]);
		const failed = items
			.attention()
			.find((i) => i.id.startsWith("backup-failed:stack-"));
		expect(failed).toMatchObject({
			level: "error",
			title: "The backup of app failed",
			href: expect.stringMatching(/^\/backups\/item\/stack-/),
		});
		expect(failed?.detail).toMatch(/no space left/);
		delete rig.restic.fail.backup;
		rig.h.now.value += 30_000;
		const second = await rig.service.runNow("app");
		await rig.done(second.jobId);
		expect(
			items.attention().filter((i) => i.id.startsWith("backup-failed:")),
		).toEqual([]);
	});

	test("a backup that is more than two hours late is an item of the items layer, and not before", async () => {
		await scheduled();
		const items = itemsOf();
		// one good backup first, so that it is the lateness that counts and not "never"
		const done = await rig.service.runNow("app");
		await rig.done(done.jobId);
		rig.h.now.value = nextOwnTime(rig) + HOUR;
		expect(stackItem(items).map((i) => i.id)).toEqual([]);
		rig.h.now.value = nextOwnTime(rig) + 2 * HOUR + 60_000;
		expect(rig.service.attention()).toEqual([]);
		expect(stackItem(items).map((i) => i.id.split(":")[0])).toEqual([
			"backup-overdue",
		]);
	});

	test("without a schedule there is nothing to be late for", async () => {
		await rig.setUp();
		await rig.deploy("app", APP_COMPOSE);
		rig.h.now.value += 5 * DAY;
		expect(rig.service.attention()).toEqual([]);
	});

	test("the volume list shows the last result of the stack's backup", async () => {
		await rig.setUp();
		await rig.deploy("app", APP_COMPOSE);
		const volume = { name: "app_data", stack: "app" as never, nfs: false };
		expect(rig.service.volumeInfo(volume)).toEqual({
			enabled: true,
			lastAt: null,
			lastResult: null,
		});
		const { jobId } = await rig.service.runNow("app");
		await rig.done(jobId);
		expect(rig.service.volumeInfo(volume)).toMatchObject({
			enabled: true,
			lastResult: "succeeded",
		});
		expect(rig.service.volumeInfo({ ...volume, nfs: true })).toBeNull();
		expect(rig.service.volumeInfo({ ...volume, stack: null })).toBeNull();
	});
});

// A job of the new item kinds that stays active until it is released: only its kind and its place in the job list count here.
const HELD_KINDS = ["neo.backup", "neo.restore", "server.backup"] as const;
function holdJob(kind: (typeof HELD_KINDS)[number]) {
	let release = () => {};
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	rig.h.jobs.register(
		defineJob({
			kind,
			params: z.object({}),
			steps: () => ["hold"],
			target: () => "item-1",
			run: async () => {
				await held;
			},
		}) as JobImpl<unknown>,
	);
	return {
		start: async () => (await rig.h.jobs.start(kind, {})).id,
		release,
	};
}

describe("a backup of neod or of a server holds the repository like the others (final review I2)", () => {
	test.each(HELD_KINDS)(
		"the weekly upkeep does not start beside a running %s, and starts after it",
		async (kind) => {
			const { kind: scheduleKind, row } = await scheduled();
			// the upkeep waits a week after the repository was made (N6)
			rig.h.now.value += 7 * DAY;
			rig.h.now.value = nextOwnTime(rig) + 60_000;
			const stackJob = await scheduleKind.start({
				kind: "stack",
				stackId: row.id,
			});
			await rig.done(stackJob);
			const maintains = () =>
				rig.h.jobs.list({}).filter((j) => j.kind === "backup.maintain");
			const held = holdJob(kind);
			const id = await held.start();
			expect(await scheduleKind.due(rig.h.now.value)).toEqual([]);
			expect(maintains()).toHaveLength(0);
			held.release();
			await rig.done(id);
			await scheduleKind.due(rig.h.now.value);
			expect(maintains()).toHaveLength(1);
		},
	);

	test.each(HELD_KINDS)(
		"the share cannot be edited or unmounted while a %s runs",
		async (kind) => {
			await rig.setUp();
			rig.storage.registerUser(rig.service.inUse);
			expect(await rig.storage.inUse("nas")).toEqual([]);
			const held = holdJob(kind);
			const id = await held.start();
			await expect(rig.storage.inUse("nas")).resolves.toEqual(
				expect.arrayContaining([expect.stringMatching(/Docker backup/)]),
			);
			held.release();
			await rig.done(id);
			expect(await rig.storage.inUse("nas")).toEqual([]);
		},
	);

	test.each(HELD_KINDS)(
		"a repository-wide operation is refused while a %s runs",
		async (kind) => {
			await rig.setUp();
			const held = holdJob(kind);
			const id = await held.start();
			await expect(rig.service.verify()).rejects.toMatchObject({
				code: "CONFLICT",
			});
			held.release();
			await rig.done(id);
		},
	);
});

describe("the backup share", () => {
	test("is in use while a Docker job runs on it and not for another share", async () => {
		await rig.setUp();
		await rig.deploy("app", APP_COMPOSE);
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		rig.restic.onBackup = () => held;
		expect(await rig.service.inUse("nas")).toEqual([]);
		const { jobId } = await rig.service.runNow("app");
		expect((await rig.service.inUse("nas")).join()).toMatch(/is running/);
		expect(await rig.service.inUse("elsewhere")).toEqual([]);
		release();
		await rig.done(jobId);
		expect(await rig.service.inUse("nas")).toEqual([]);
	});

	test("is in use shortly before a scheduled backup", async () => {
		await scheduled();
		rig.h.now.value = nextOwnTime(rig) - 5 * 60_000;
		expect((await rig.service.inUse("nas")).join()).toMatch(
			/within 10 minutes/,
		);
		rig.h.now.value = nextOwnTime(rig) - 30 * 60_000;
		expect(await rig.service.inUse("nas")).toEqual([]);
	});

	test("cannot be unmounted by the storage service while a backup runs", async () => {
		await rig.setUp();
		await rig.deploy("app", APP_COMPOSE);
		rig.storage.registerUser(rig.service.inUse);
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		rig.restic.onBackup = () => held;
		const { jobId } = await rig.service.runNow("app");
		await expect(rig.storage.inUse("nas")).resolves.toEqual(
			expect.arrayContaining([expect.stringMatching(/Docker backup/)]),
		);
		release();
		await rig.done(jobId);
	});
});
