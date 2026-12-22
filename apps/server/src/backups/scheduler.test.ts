import {
	existsSync,
	mkdirSync,
	readdirSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { BackupSchedule, BackupSubject } from "@neo/shared";
import { NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { scheduleGate } from "../hwcheck/wire.js";
import { isFinal } from "../jobs/store.js";
import type { NotifyEvent } from "../notify/service.js";
import { attachItemsNotify } from "./items/notify.js";
import { wireBackupItems } from "./items/wiring.js";
import { BackupScheduler, dueSoonUser } from "./scheduler.js";
import { finished, makeRig, type Rig, T0 } from "./test-rig.js";

const WIN = "win11-desktop";
const WIN_UUID = "6f1d1c52-0f0b-4c35-8f0e-4d7d2f6a0a02";
const HAOS = "haos";
const HAOS_UUID = "6f1d1c52-0f0b-4c35-8f0e-4d7d2f6a0a03";
const DAY = 86_400_000;
const target = { mount: "nas" as const, folder: "neo-backups/vms" };
const plan = (over: Partial<BackupSchedule> = {}): BackupSchedule => ({
	enabled: true,
	at: "03:30",
	days: [],
	target,
	encryptFirmware: false,
	excludeDisks: [],
	...over,
});
const retention = { daily: 7, weekly: 4, monthly: 6 };

let rig: Rig;
let scheduler: BackupScheduler;
beforeEach(async () => {
	rig = await makeRig();
	scheduler = new BackupScheduler({
		clock: () => rig.now.value,
		jobs: rig.jobs,
	});
	scheduler.registerSubjectKind("machine", rig.backups.machineKind());
});
afterEach(() => {
	scheduler.stop();
	rig.dispose();
});

/** Saves a schedule as of `savedAt`, then moves the clock to `now`. */
async function schedule(
	name: string,
	over: Partial<BackupSchedule>,
	savedAt: number,
	now: number,
	policy = retention,
) {
	rig.now.value = savedAt;
	await rig.backups.setSchedule(name, plan(over), policy);
	rig.now.value = now;
}
const runningJobs = () => rig.jobs.list({ active: true, kind: "vm.backup" });
const rows = (uuid: string) => rig.backups.list(uuid);

describe("due times", () => {
	test("a missed run happens once when the host is back, not once per missed day", async () => {
		await schedule(WIN, {}, T0 - 5 * DAY, T0 + 2 * DAY);
		await scheduler.tick();
		await finished(rig.jobs, runningJobs()[0]?.id as string);
		await scheduler.tick();
		await scheduler.tick();
		expect(rows(WIN_UUID)).toHaveLength(1);
		expect(rows(WIN_UUID)[0]).toMatchObject({
			kind: "scheduled",
			state: "succeeded",
		});
	});

	test("a backup that comes due during a hardware check waits for it, however long it takes, and runs when it is over (not skipped)", async () => {
		let checkRuns = true;
		const held = new BackupScheduler({
			clock: () => rig.now.value,
			jobs: rig.jobs,
			gate: scheduleGate(
				() => true,
				() => checkRuns,
			),
		});
		held.registerSubjectKind("machine", rig.backups.machineKind());
		await schedule(WIN, {}, T0 - 5 * DAY, T0 + 2 * DAY);
		// a full disk test of a big disk: ten hours, far more than the two hours a busy subject waits before it is skipped
		for (let hour = 0; hour < 10; hour += 1) {
			await held.tick();
			rig.now.value += 3_600_000;
		}
		expect(runningJobs()).toHaveLength(0);
		expect(rows(WIN_UUID)).toHaveLength(0);
		checkRuns = false;
		await held.tick();
		await finished(rig.jobs, runningJobs()[0]?.id as string);
		await held.tick();
		expect(rows(WIN_UUID)).toHaveLength(1);
		expect(rows(WIN_UUID)[0]).toMatchObject({
			kind: "scheduled",
			state: "succeeded",
		});
		held.stop();
	});

	test("the catch-up gate holds the scheduler: nothing starts before it opens, then the missed run happens once", async () => {
		let open = false;
		const gated = new BackupScheduler({
			clock: () => rig.now.value,
			jobs: rig.jobs,
			gate: () => open,
		});
		gated.registerSubjectKind("machine", rig.backups.machineKind());
		await schedule(WIN, {}, T0 - 5 * DAY, T0 + 2 * DAY);
		await gated.tick();
		expect(runningJobs()).toHaveLength(0);
		expect(rows(WIN_UUID)).toHaveLength(0);
		open = true;
		await gated.tick();
		await finished(rig.jobs, runningJobs()[0]?.id as string);
		await gated.tick();
		expect(rows(WIN_UUID)).toHaveLength(1);
		gated.stop();
	});

	test("a schedule saved after its time of the day waits for the next one", async () => {
		// 03:30 daily; saved at 10:00 on 5 Nov, so 03:30 of the 5th has passed: nothing runs until the 6th.
		await schedule(WIN, {}, T0 + 6.5 * 3_600_000, T0 + 7 * 3_600_000);
		await scheduler.tick();
		expect(runningJobs()).toHaveLength(0);
		expect(rows(WIN_UUID)).toHaveLength(0);
		rig.now.value = T0 + DAY + 60_000;
		await scheduler.tick();
		expect(runningJobs().length + rows(WIN_UUID).length).toBeGreaterThan(0);
	});

	test("a disabled schedule never runs and days of the week are respected", async () => {
		await schedule(WIN, { enabled: false }, T0 - 5 * DAY, T0 + DAY);
		await scheduler.tick();
		expect(rows(WIN_UUID)).toHaveLength(0);
		// 5 Nov 2026 is a Thursday: a Monday-only plan saved on Tuesday 3 Nov runs on Monday 9 Nov, not before.
		await schedule(HAOS, { days: ["mon"] }, T0 - 2 * DAY, T0 + DAY);
		await scheduler.tick();
		expect(rows(HAOS_UUID)).toHaveLength(0);
		rig.now.value = T0 + 4 * DAY + 3_600_000;
		await scheduler.tick();
		expect(rows(HAOS_UUID)).toHaveLength(1);
	});

	test("the scheduled job carries the schedule's excludeDisks", async () => {
		const extra = await rig.vm.addDisk(HAOS, 2 ** 30, "virtio");
		let release: () => void = () => {};
		rig.gate.wait = new Promise((r) => {
			release = r;
		});
		await schedule(HAOS, { excludeDisks: [extra] }, T0 - 2 * DAY, T0 + DAY);
		await scheduler.tick();
		const params = rig.jobs.activeParams("vm.backup")[0]?.params as {
			excludeDisks: string[];
		};
		expect(params.excludeDisks).toEqual([extra]);
		release();
	});
});

describe("one backup at a time", () => {
	test("two due machines run one after the other", async () => {
		await schedule(WIN, {}, T0 - 2 * DAY, T0 + DAY);
		await schedule(HAOS, {}, T0 - 2 * DAY, T0 + DAY);
		rig.now.value = T0 + DAY;
		let release: () => void = () => {};
		rig.gate.wait = new Promise((r) => {
			release = r;
		});
		await scheduler.tick();
		await scheduler.tick();
		expect(runningJobs()).toHaveLength(1);
		release();
		await finished(rig.jobs, runningJobs()[0]?.id as string);
		rig.gate.wait = null;
		await scheduler.tick();
		const second = runningJobs()[0];
		expect(second).toBeDefined();
		await finished(rig.jobs, second?.id as string);
		expect(rows(WIN_UUID)).toHaveLength(1);
		expect(rows(HAOS_UUID)).toHaveLength(1);
	});

	test("a second registered subject kind shares the queue", async () => {
		const started: string[] = [];
		scheduler.registerSubjectKind("stack", {
			due: async () => [{ kind: "stack", stackId: "web" }] as BackupSubject[],
			start: async (s) => {
				started.push(s.kind === "stack" ? s.stackId : "?");
				return rig.jobs.list({ kind: "vm.backup" })[0]?.id ?? "x";
			},
		});
		expect(() =>
			scheduler.registerSubjectKind("stack", {
				due: async () => [],
				start: async () => "x",
			}),
		).toThrow(/twice/);
		await schedule(WIN, {}, T0 - 2 * DAY, T0 + DAY);
		let release: () => void = () => {};
		rig.gate.wait = new Promise((r) => {
			release = r;
		});
		await scheduler.tick();
		await scheduler.tick();
		expect(started).toEqual([]);
		release();
		await finished(rig.jobs, runningJobs()[0]?.id as string);
		await scheduler.tick();
		expect(started).toEqual(["web"]);
	});
});

describe("the order of the kinds", () => {
	test("machines, stacks, neod, host folders, servers: whatever the order of registration, one at a time", async () => {
		const own = new BackupScheduler({
			clock: () => rig.now.value,
			jobs: rig.jobs,
		});
		const started: string[] = [];
		const stub = (kind: string, subject: BackupSubject) => ({
			due: async () => (started.includes(kind) ? [] : [subject]),
			start: async () => {
				started.push(kind);
				return `job-${kind}`;
			},
		});
		// registered in reverse
		own.registerSubjectKind("server-project", {
			...stub("server-project", {
				kind: "server-project",
				itemId: "p",
			} as never),
		});
		own.registerSubjectKind(
			"host-folders",
			stub("host-folders", { kind: "host-folders", itemId: "f" } as never),
		);
		own.registerSubjectKind(
			"neo",
			stub("neo", { kind: "neo", itemId: "neo" } as never),
		);
		own.registerSubjectKind(
			"stack",
			stub("stack", { kind: "stack", stackId: "web" } as never),
		);
		try {
			// each tick starts at most one: the job the stub names never exists, so it counts as over at once
			for (let i = 0; i < 5; i++) await own.tick();
			expect(started.slice(0, 4)).toEqual([
				"stack",
				"neo",
				"host-folders",
				"server-project",
			]);
		} finally {
			own.stop();
		}
	});
});

describe("a busy machine and failures", () => {
	test("a machine busy with another job waits, then the backup fails with busy after two hours", async () => {
		await schedule(WIN, {}, T0 - 2 * DAY, T0 + DAY);
		const release = await rig.machines.hold(WIN, "export");
		await scheduler.tick();
		expect(rows(WIN_UUID)).toHaveLength(0);
		rig.now.value += 3 * 3_600_000;
		await scheduler.tick();
		const [row] = rows(WIN_UUID);
		expect(row).toMatchObject({ state: "failed", kind: "scheduled" });
		expect(row?.message).toMatch(/busy for two hours/);
		release();
		// The failed time counts as the run for that time: no retry every 30 seconds.
		await scheduler.tick();
		expect(rows(WIN_UUID)).toHaveLength(1);
	});

	test("a failed or overdue backup is an attention item of the items layer, and the engine does not tell it twice", async () => {
		const items = wireBackupItems({
			db: rig.db,
			clock: () => rig.now.value,
			zone: () => "UTC",
			jobs: rig.jobs,
			backups: rig.backups,
			restoredRoot: join(rig.base, "restored"),
		});
		const mine = () => items.attention().filter((i) => i.id.includes(WIN_UUID));
		await schedule(WIN, {}, T0 - 2 * DAY, T0 + DAY);
		expect(rig.backups.attention().map((i) => i.id)).toEqual([]);
		// a machine that was never backed up is "never": one grouped warning
		expect(
			items.attention().find((i) => i.id === "backups-never:machine"),
		).toMatchObject({ level: "warn" });
		// one good backup, then its time passes
		rig.now.value = T0;
		const first = await rig.backups.run({ name: WIN }, "scheduled");
		await finished(rig.jobs, first.jobId);
		rig.now.value = T0 + DAY + 3 * 3_600_000;
		expect(mine().map((i) => i.id)).toEqual([`backup-overdue:vm-${WIN_UUID}`]);
		expect(rig.backups.attention().map((i) => i.id)).toEqual([]);
		rig.vm.downloadVolume = async () => {
			throw new NeoError("UNAVAILABLE", "share lost");
		};
		await scheduler.tick();
		await finished(
			rig.jobs,
			rig.jobs.list({ kind: "vm.backup" })[0]?.id as string,
		);
		const [item] = mine();
		expect(item).toMatchObject({
			id: `backup-failed:vm-${WIN_UUID}`,
			level: "error",
			href: `/backups/item/vm-${WIN_UUID}`,
		});
		expect(item?.detail).toMatch(/share lost/);
		expect(rig.backups.attention().map((i) => i.id)).toEqual([]);
	});
});

// A VM backup that does not fit the repository route is refused before anything is copied (owner decision 2026-12-21). On a
// schedule that refusal must become one failed entry with the message and one notification, and must not start again before the
// next planned time.
describe("a scheduled VM backup that does not fit the repository route", () => {
	beforeEach(async () => {
		scheduler.stop();
		rig.dispose();
		rig = await makeRig({ restic: true });
		scheduler = new BackupScheduler({
			clock: () => rig.now.value,
			jobs: rig.jobs,
		});
		scheduler.registerSubjectKind("machine", rig.backups.machineKind());
	});

	test("is one failed entry with the message and one notification, and is not tried again before the next planned time", async () => {
		const items = wireBackupItems({
			db: rig.db,
			clock: () => rig.now.value,
			zone: () => "UTC",
			jobs: rig.jobs,
			backups: rig.backups,
			restoredRoot: join(rig.base, "restored"),
		});
		const reconciled: NotifyEvent[][] = [];
		const watcher = attachItemsNotify({
			items,
			notify: { reconcile: async (events) => void reconciled.push(events) },
			startMs: 1e9,
			tickMs: 1e9,
			settleMs: 1,
		});
		try {
			rig.world.stagingFree = 1;
			await schedule(WIN, {}, T0 - 2 * DAY, T0 + DAY);
			await scheduler.tick();
			expect(runningJobs()).toHaveLength(0);
			const [row, ...others] = rows(WIN_UUID);
			expect(others).toEqual([]);
			expect(row).toMatchObject({ state: "failed", kind: "scheduled" });
			expect(row?.message).toMatch(/needs about [\d.]+ GiB free.*GiB are free/);
			await watcher.look();
			const told = () =>
				(reconciled.at(-1) ?? []).filter(
					(e) => e.kind === "backup.failed" && e.key.includes(WIN_UUID),
				);
			expect(told()).toHaveLength(1);
			expect(told()[0]?.body).toMatch(/needs about [\d.]+ GiB free/);
			// the failed time counts as the run for that time: no retry every 30 seconds, nor an hour later
			rig.now.value += 30_000;
			await scheduler.tick();
			rig.now.value += 3_600_000;
			await scheduler.tick();
			expect(rows(WIN_UUID)).toHaveLength(1);
			expect(runningJobs()).toHaveLength(0);
			await watcher.look();
			expect(told()).toHaveLength(1);
			// the next planned time tries again
			rig.now.value = T0 + 2 * DAY + 60_000;
			await scheduler.tick();
			expect(rows(WIN_UUID)).toHaveLength(2);
		} finally {
			watcher.detach();
		}
	});
});

describe("the share stays mounted before a backup is due", () => {
	test("within ten minutes of a planned time the share is in use", async () => {
		await schedule(WIN, {}, T0 - 2 * DAY, T0 + 20 * 3_600_000);
		const user = dueSoonUser({
			clock: () => rig.now.value,
			store: rig.backups.store,
			zone: () => "UTC",
		});
		expect(await user("nas")).toEqual([]);
		rig.now.value = T0 + DAY - 5 * 60_000;
		expect(await user("nas")).toEqual([
			"a scheduled backup is due on it within 10 minutes",
		]);
		expect(await user("other" as never)).toEqual([]);
	});
});

describe("retention prunes after a successful backup", () => {
	const dayDirs = () => {
		const machine = join(
			rig.base,
			"mnt",
			"nas",
			"neo-backups/vms/win11-desktop-6f1d1c52",
		);
		return readdirSync(machine).sort();
	};

	async function backupOn(day: number) {
		rig.now.value = T0 + day * DAY;
		const started = await rig.backups.run({ name: WIN, target });
		await finished(rig.jobs, started.jobId);
		// The prune job follows the backup: wait for its own job, not just for a moment without an active job (that moment
		// also falls between the end of the backup and the start of its prune, when the next backup could begin).
		const backups = () =>
			rig.jobs
				.list({ kind: "vm.backup" })
				.filter((j) => j.state === "succeeded");
		await vi.waitFor(() => {
			const prunes = rig.jobs.list({ kind: "vm.backup.prune" });
			expect(prunes).toHaveLength(backups().length);
			expect(prunes.every((j) => isFinal(j.state))).toBe(true);
		});
	}

	test("keeps the policy's days, leaves unknown folders alone and removes only what it owns", async () => {
		rig.now.value = T0;
		await rig.backups.setSchedule(WIN, plan({ enabled: false }), {
			daily: 2,
			weekly: 0,
			monthly: 0,
		});
		await backupOn(0);
		const machine = join(
			rig.base,
			"mnt",
			"nas",
			"neo-backups/vms/win11-desktop-6f1d1c52",
		);
		mkdirSync(join(machine, "notes"));
		writeFileSync(join(machine, "readme.txt"), "x");
		for (const day of [1, 2, 3]) await backupOn(day);
		await vi.waitFor(() =>
			expect(dayDirs().filter((n) => /^\d{8}-\d{6}$/.test(n))).toHaveLength(2),
		);
		expect(dayDirs()).toEqual([
			"20261107-033000",
			"20261108-033000",
			"notes",
			"readme.txt",
		]);
		expect(rows(WIN_UUID).filter((r) => r.state === "succeeded")).toHaveLength(
			2,
		);
	});

	test("the last good backup is never removed, whatever the policy", async () => {
		await rig.backups.setSchedule(WIN, plan({ enabled: false }), {
			daily: 0,
			weekly: 0,
			monthly: 0,
		});
		await backupOn(0);
		await backupOn(1);
		await vi.waitFor(() =>
			expect(dayDirs().filter((n) => /^\d/.test(n))).toHaveLength(1),
		);
		expect(dayDirs()).toEqual(["20261106-033000"]);
		expect(rows(WIN_UUID).filter((r) => r.state === "succeeded")).toHaveLength(
			1,
		);
	});

	// File times are real (the share's clock), whatever the rig's clock says.
	const machineDir = () =>
		join(rig.base, "mnt", "nas", "neo-backups/vms/win11-desktop-6f1d1c52");
	const touch = (name: string, at: number) => {
		mkdirSync(join(machineDir(), name));
		utimesSync(join(machineDir(), name), new Date(at), new Date(at));
	};

	test("old partial folders go, a young one stays, and failed rows are not retention's business", async () => {
		await backupOn(0);
		touch(".partial-oldoldoldold", Date.now() - 3 * DAY);
		touch(".partial-newnewnewnew", Date.now());
		await backupOn(0.5);
		await vi.waitFor(() =>
			expect(existsSync(join(machineDir(), ".partial-oldoldoldold"))).toBe(
				false,
			),
		);
		expect(existsSync(join(machineDir(), ".partial-newnewnewnew"))).toBe(true);
	});

	test("a fresh partial folder survives a prune whose clock is days ahead of the file times (a clock mismatch is not age)", async () => {
		await backupOn(0);
		touch(".partial-freshfresh01", Date.now());
		// The rig's clock jumps three days; the share's file times do not.
		await backupOn(3);
		expect(existsSync(join(machineDir(), ".partial-freshfresh01"))).toBe(true);
	});

	test("a partial folder from the future and one named by a running job stay, however old it looks", async () => {
		await backupOn(0);
		touch(".partial-futurefutur", Date.now() + 3 * DAY);
		touch(".partial-oldoldoldold", Date.now() - 3 * DAY);
		const real = rig.backups.store.running.bind(rig.backups.store);
		rig.backups.store.running = () => [
			...real(),
			{ jobId: "oldoldoldold" } as never,
		];
		await backupOn(1);
		expect(existsSync(join(machineDir(), ".partial-futurefutur"))).toBe(true);
		expect(existsSync(join(machineDir(), ".partial-oldoldoldold"))).toBe(true);
	});

	test("the retention does not leave its clock probe behind", async () => {
		await backupOn(0);
		touch(".partial-oldoldoldold", Date.now() - 3 * DAY);
		await backupOn(1);
		await vi.waitFor(() =>
			expect(existsSync(join(machineDir(), ".partial-oldoldoldold"))).toBe(
				false,
			),
		);
		expect(
			readdirSync(machineDir()).some((n) => n.startsWith(".neo-clock")),
		).toBe(false);
	});
});
