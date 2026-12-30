import {
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { type BackupItemView, type BackupSchedule, bindKey } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { inlineInput, opId, waitFor } from "../../stacks/test-support.js";
import { APP_COMPOSE } from "../docker/test-support.js";
import { finished, makeRig, type Rig, T0 } from "../test-rig.js";
import { countStates } from "./state.js";
import { type ItemsRig, itemsRig } from "./test-support.js";
import { wireBackupItems } from "./wiring.js";

const WIN = "win11-desktop";
const WIN_UUID = "6f1d1c52-0f0b-4c35-8f0e-4d7d2f6a0a02";
const HAOS = "haos";
const HAOS_UUID = "6f1d1c52-0f0b-4c35-8f0e-4d7d2f6a0a03";
const DEBIAN_UUID = "6f1d1c52-0f0b-4c35-8f0e-4d7d2f6a0a01";
const DAY = 86_400_000;
const HOUR = 3_600_000;
const retention = { daily: 7, weekly: 4, monthly: 6 };
const plan = (over: Partial<BackupSchedule> = {}): BackupSchedule => ({
	enabled: true,
	at: "03:30",
	days: [],
	target: { mount: "nas", folder: "neo-backups/vms" },
	encryptFirmware: false,
	excludeDisks: [],
	...over,
});

describe("machines as items", () => {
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

	const byId = (id: string) =>
		items.list().find((i) => i.id === id) as BackupItemView;
	const win = () => byId(`vm-${WIN_UUID}`);
	const haos = () => byId(`vm-${HAOS_UUID}`);

	async function schedule(
		name: string,
		over: Partial<BackupSchedule>,
		savedAt: number,
	) {
		const now = rig.now.value;
		rig.now.value = savedAt;
		await rig.backups.setSchedule(name, plan(over), retention);
		rig.now.value = now;
	}

	async function backupAt(name: string, at: number) {
		rig.now.value = at;
		const started = await rig.backups.run({ name }, "scheduled");
		await finished(rig.jobs, started.jobId);
	}

	test("a choice is refused while the clean-up removes the backup, and no time is named where no clean-up gets", async () => {
		await schedule("win11-desktop", {}, rig.now.value);
		await backupAt("win11-desktop", rig.now.value);
		const itemId = `vm-${WIN_UUID}`;
		const only = () => items.runs({ itemId, limit: 10 })[0];
		const runId = only()?.id as string;
		const set = () =>
			items.setNote({ id: itemId, runId, note: "x", keep: "7d" });
		set();
		expect(only()?.keptUntil).toBeDefined();
		// the machine backs up to another share now: the clean-up does not reach the old folder
		rig.db.$client.exec("update vm_backup set mount = 'old-share'");
		expect(only()).toMatchObject({ keep: "7d" });
		expect(only()?.keptUntil).toBeUndefined();
		expect(only()?.stays).toBe(true);
		rig.backups.isBeingRemoved = () => true;
		expect(set).toThrow("removing this backup");
	});

	test("a choice is refused while neod is being restored: it would be lost", async () => {
		await schedule("win11-desktop", {}, rig.now.value);
		await backupAt("win11-desktop", rig.now.value);
		const itemId = `vm-${WIN_UUID}`;
		const runId = items.runs({ itemId, limit: 10 })[0]?.id as string;
		let target = "in-place";
		const list = rig.jobs.list.bind(rig.jobs);
		rig.jobs.list = (filter) =>
			filter?.kind === "neo.restore" ? ([{}] as never) : list(filter);
		rig.jobs.activeParams = (kind) =>
			kind === "neo.restore" ? [{ id: "j", params: { target } }] : [];
		const set = () =>
			items.setNote({ id: itemId, runId, note: "x", keep: "forever" });
		expect(set).toThrow("being restored");
		// a restore as a copy replaces nothing: the choice is taken
		target = "copy";
		expect(set).not.toThrow();
	});

	test("lists every machine and neod, in the order of the lists, with derived ids and groups", () => {
		const list = items.list();
		expect(list.map((i) => i.id)).toEqual([
			`vm-${DEBIAN_UUID}`,
			`vm-${HAOS_UUID}`,
			`vm-${WIN_UUID}`,
			"neo",
		]);
		expect(list.map((i) => i.kind)).toEqual([
			"machine",
			"machine",
			"machine",
			"neo",
		]);
		expect(list.map((i) => i.group)).toEqual([
			"machines",
			"machines",
			"machines",
			"neo",
		]);
		expect(win()).toMatchObject({
			name: WIN,
			state: "never",
			running: false,
			enabled: false,
			schedule: { mode: "defaults", at: "03:30", days: [] },
			nextRunAt: null,
			newest: null,
			links: { app: `/machines/${WIN}` },
		});
		expect(win().strip).toHaveLength(28);
		expect(win().strip.every((c) => c === "none")).toBe(true);
	});

	test("the counts are the list: sidebar dots, counts and the strip come from one function", async () => {
		await schedule(WIN, {}, T0 - 2 * DAY);
		await backupAt(WIN, T0);
		rig.now.value = T0 + DAY + 3 * HOUR; // overdue
		const list = items.list();
		const summary = await items.summary();
		expect(summary.counts).toEqual(countStates(list.map((i) => i.state)));
		expect(summary.counts).toEqual({
			protected: 0,
			incomplete: 0,
			overdue: 1,
			failed: 0,
			never: 3, // the other two machines and neo
			off: 0,
			signin: 0,
		});
		expect(summary.running).toBe(0);
		expect(summary.lastSuccess).toMatchObject({
			itemId: `vm-${WIN_UUID}`,
			name: WIN,
			at: T0,
		});
		expect(summary.repository.state).toBe("no-share");
	});

	test("each state: never, protected, overdue after the 2 h grace, failed, off", async () => {
		await schedule(WIN, {}, T0 - 2 * DAY);
		expect(win().state).toBe("never");
		await backupAt(WIN, T0);
		rig.now.value = T0 + HOUR;
		expect(win()).toMatchObject({ state: "protected", enabled: true });
		// planned T0 + 1 day at 03:30: one hour late is inside the grace, two hours and a minute is not
		rig.now.value = T0 + DAY + HOUR;
		expect(win().state).toBe("protected");
		rig.now.value = T0 + DAY + 2 * HOUR + 60_000;
		expect(win().state).toBe("overdue");
		// the next one fails
		rig.vm.downloadVolume = async () => {
			throw new Error("share lost");
		};
		const failing = await rig.backups.run({ name: WIN }, "scheduled");
		await finished(rig.jobs, failing.jobId);
		expect(win().state).toBe("failed");
		// switched off, backups exist: off
		await items.setEnabled(`vm-${WIN_UUID}`, false);
		expect(win()).toMatchObject({ state: "off", enabled: false });
	});

	test("a running backup shows beside the state and in the strip", async () => {
		await schedule(WIN, {}, T0 - 2 * DAY);
		await backupAt(WIN, T0);
		rig.now.value = T0 + DAY + 4 * HOUR;
		let release: () => void = () => {};
		rig.gate.wait = new Promise<void>((resolve) => {
			release = resolve;
		});
		const started = await rig.backups.run({ name: WIN }, "scheduled");
		expect(win()).toMatchObject({ running: true, state: "protected" });
		expect(win().strip.at(-1)).toBe("running");
		expect(items.runs({ itemId: `vm-${WIN_UUID}` })[0]).toMatchObject({
			result: "running",
			finishedAt: null,
		});
		release();
		await finished(rig.jobs, started.jobId);
		expect(win().running).toBe(false);
	});

	test("a weekly item next to a daily one", async () => {
		await schedule(WIN, {}, T0 - 2 * DAY);
		await schedule(HAOS, { days: ["thu"] }, T0 - 2 * DAY);
		// T0 is a Thursday, 03:30
		await backupAt(WIN, T0);
		await backupAt(HAOS, T0 + 1000);
		rig.now.value = T0 + DAY + 3 * HOUR;
		expect(win().state).toBe("overdue");
		expect(haos().state).toBe("protected");
		expect(haos().schedule).toMatchObject({ mode: "own", days: ["thu"] });
		expect(haos().nextRunAt).toBe(T0 + 7 * DAY);
		rig.now.value = T0 + 7 * DAY + 3 * HOUR;
		expect(haos().state).toBe("overdue");
	});

	test("the strip marks done, failed, skipped and none for the last 28 days", async () => {
		await schedule(WIN, {}, T0 - 5 * DAY);
		await backupAt(WIN, T0 - 3 * DAY);
		rig.vm.downloadVolume = async () => {
			throw new Error("share lost");
		};
		rig.now.value = T0 - 2 * DAY;
		await finished(
			rig.jobs,
			(await rig.backups.run({ name: WIN }, "scheduled")).jobId,
		);
		rig.now.value = T0 + 5 * HOUR;
		const strip = win().strip;
		// today is the last cell: the planned 03:30 passed with nothing since the failed one two days back
		expect(strip.at(-1)).toBe("skipped");
		expect(strip.at(-2)).toBe("skipped"); // yesterday
		expect(strip.at(-3)).toBe("failed"); // 2 days ago
		expect(strip.at(-4)).toBe("done"); // 3 days ago
		// before the schedule was saved: not planned, nothing ran
		expect(strip.at(-8)).toBe("none");
		expect(strip.slice(0, 20).every((c) => c === "none")).toBe(true);
	});

	test("the sheet's schedule: own, then back to the defaults, which then follow the group", async () => {
		const id = `vm-${WIN_UUID}`;
		await items.setEnabled(id, true);
		expect(win().enabled).toBe(true);
		await items.setSchedule(id, {
			mode: "own",
			at: "05:00",
			days: ["mon", "fri"],
			retention: { daily: 3, weekly: 2, monthly: 1 },
		});
		expect(win().schedule).toEqual({
			mode: "own",
			at: "05:00",
			days: ["mon", "fri"],
			retention: { daily: 3, weekly: 2, monthly: 1 },
		});
		await items.setSchedule(id, null);
		expect(win()).toMatchObject({
			enabled: true,
			schedule: { mode: "defaults", at: "03:30", days: [] },
		});
		// the group's defaults change: the machine follows, and its backups are still on
		items.setDefaults("machines", {
			at: "01:15",
			days: ["sun"],
			retention: { daily: 5, weekly: 5, monthly: 5 },
		});
		expect(win()).toMatchObject({
			enabled: true,
			schedule: {
				mode: "defaults",
				at: "01:15",
				days: ["sun"],
				retention: { daily: 5, weekly: 5, monthly: 5 },
			},
		});
		// the VM scheduler sees the followed numbers too
		expect(
			rig.backups.store.enabledSchedules().find((s) => s.uuid === WIN_UUID)
				?.schedule,
		).toMatchObject({ at: "01:15", days: ["sun"] });
		// saving a schedule of its own (the Machines page) ends the following
		await rig.backups.setSchedule(WIN, plan({ at: "06:00" }), retention);
		expect(win().schedule).toMatchObject({ mode: "own", at: "06:00" });
	});

	test("runs and points of a machine in the common shapes", async () => {
		await schedule(WIN, {}, T0 - 2 * DAY);
		await backupAt(WIN, T0);
		const [run] = items.runs({ itemId: `vm-${WIN_UUID}` });
		expect(run).toMatchObject({
			itemId: `vm-${WIN_UUID}`,
			kind: "backup",
			trigger: "scheduled",
			result: "succeeded",
			startedAt: T0,
			error: null,
			pruned: false,
		});
		expect(run?.bytes).toBeGreaterThanOrEqual(0);
		const points = await items.points(`vm-${WIN_UUID}`);
		expect(points).toHaveLength(1);
		expect(points[0]).toMatchObject({
			at: T0,
			snapshotId: null,
			folder: expect.stringContaining("nas/"),
		});
		expect(points[0]?.pointId).toBe(run?.id);
	});

	test("the runs of all items, newest first, paged by `before`, filtered by result", async () => {
		await schedule(WIN, {}, T0 - 2 * DAY);
		await schedule(HAOS, {}, T0 - 2 * DAY);
		await backupAt(WIN, T0);
		await backupAt(HAOS, T0 + 1000);
		rig.vm.downloadVolume = async () => {
			throw new Error("share lost");
		};
		rig.now.value = T0 + 2000;
		await finished(
			rig.jobs,
			(await rig.backups.run({ name: WIN }, "manual")).jobId,
		);
		const all = items.runs({});
		expect(all.map((r) => r.result)).toEqual([
			"failed",
			"succeeded",
			"succeeded",
		]);
		expect(items.runs({ results: ["failed"] })).toHaveLength(1);
		expect(items.runs({ itemId: `vm-${HAOS_UUID}` })).toHaveLength(1);
		expect(items.runs({ before: T0 + 1000 })).toHaveLength(1);
		expect(items.runs({ limit: 2 })).toHaveLength(2);
		expect(items.runs({ kinds: ["restore"] })).toEqual([]);
		expect((await items.summary()).lastFailure).toMatchObject({
			itemId: `vm-${WIN_UUID}`,
			error: expect.stringMatching(/share lost/),
		});
	});

	test("a machine is restored whole, as a new machine or over itself with its name typed", async () => {
		await schedule(WIN, {}, T0 - 2 * DAY);
		await backupAt(WIN, T0);
		const [point] = await items.points(`vm-${WIN_UUID}`);
		const req = {
			itemId: `vm-${WIN_UUID}`,
			pointId: point?.pointId ?? "",
			what: { kind: "whole" },
		} as const;
		// not a copy or in place: those are for folders and stacks
		await expect(
			items.restore({ ...req, where: "copy" }),
		).rejects.toMatchObject({ code: "INVALID" });
		// over the machine without the name: refused by the items layer, before the engine
		for (const confirm of [undefined, "win11", "Win11-desktop"])
			await expect(
				items.restore({
					...req,
					where: { vm: "over", keepOld: true, firmware: "restore" },
					...(confirm ? { confirm } : {}),
				}),
			).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			items.restore({
				...req,
				what: { kind: "volume", name: "x" },
				where: { vm: "new", name: "copy-of-win", start: false },
			}),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(rig.jobs.list({ kind: "vm.restore" })).toEqual([]);
		// a new machine
		const { jobId } = await items.restore({
			...req,
			where: {
				vm: "new",
				name: "restored-win",
				start: false,
				ownIdentity: true,
			},
		});
		// what the page says of the first machine reaches the job
		expect(
			rig.jobs.activeParams("vm.restore").map((j) => j.params),
		).toContainEqual(expect.objectContaining({ ownIdentity: true }));
		await finished(rig.jobs, jobId);
		expect(rig.jobs.get(jobId)?.state).toBe("succeeded");
	});

	test("deleting a point and verifying go to the machine's backup", async () => {
		await schedule(WIN, {}, T0 - 2 * DAY);
		await backupAt(WIN, T0);
		const [point] = await items.points(`vm-${WIN_UUID}`);
		const { jobId } = await items.verify(`vm-${WIN_UUID}`, point?.pointId);
		await finished(rig.jobs, jobId);
		expect(
			(await items.points(`vm-${WIN_UUID}`))[0]?.verifiedAt,
		).not.toBeNull();
		// a point of another machine is not this machine's to delete
		await schedule(HAOS, {}, T0 - 2 * DAY);
		await backupAt(HAOS, T0 + 1000);
		const [other] = await items.points(`vm-${HAOS_UUID}`);
		await expect(
			items.deletePoint(`vm-${WIN_UUID}`, other?.pointId ?? ""),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await items.deletePoint(`vm-${WIN_UUID}`, point?.pointId ?? "");
		expect(await items.points(`vm-${WIN_UUID}`)).toEqual([]);
	});

	test("a machine item's configuration is the firmware and disk choices, and refuses another kind's", async () => {
		const id = `vm-${WIN_UUID}`;
		expect(await items.getConfig(id)).toMatchObject({
			kind: "machine",
			encryptFirmware: false,
			excludeDisks: [],
		});
		await expect(
			items.setConfig(id, {
				kind: "host-folders",
				paths: ["/etc"],
				excludes: [],
			}),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(items.setConfig(id, { kind: "neo" })).rejects.toMatchObject({
			code: "INVALID",
		});
	});

	describe("the share and folder of a machine (plain folder backups)", () => {
		const id = `vm-${WIN_UUID}`;
		const own = { mount: "nas", folder: "neo-backups/own" };
		const cfg = (target?: { mount: string; folder: string } | null) => ({
			kind: "machine" as const,
			encryptFirmware: false,
			excludeDisks: [],
			...(target === undefined ? {} : { target }),
		});

		test("the item shows the target its schedule row stores, else the defaults', else none", async () => {
			expect(win().target ?? null).toBeNull();
			expect(await items.getConfig(id)).toMatchObject({ target: null });
			rig.backups.setDefaults({
				...rig.backups.defaults(),
				target: { mount: "nas", folder: "neo-backups/defaults" },
			});
			expect(win().target).toEqual({
				mount: "nas",
				folder: "neo-backups/defaults",
			});
			await schedule(WIN, { target: own }, T0);
			expect(win().target).toEqual(own);
			expect(await items.getConfig(id)).toMatchObject({ target: own });
			// the defaults changing later does not move a machine that has a row: what the UI shows is what the engine uses
			rig.backups.setDefaults({
				...rig.backups.defaults(),
				target: { mount: "nas", folder: "neo-backups/else" },
			});
			expect(win().target).toEqual(own);
			expect(rig.backups.settingsOf(WIN).schedule.target).toEqual(own);
		});

		test("setting it updates the machine's schedule row and keeps what else the row says (also following the defaults)", async () => {
			await schedule(WIN, { enabled: true }, T0 - DAY);
			await items.setSchedule(id, null); // follows the defaults
			expect(rig.backups.store.follows(WIN_UUID)).toBe(true);
			await items.setConfig(id, cfg(own));
			expect(rig.backups.settingsOf(WIN).schedule).toMatchObject({
				enabled: true,
				target: own,
			});
			expect(win().target).toEqual(own);
			expect(win().schedule.mode).toBe("defaults");
			// a config without a target leaves it alone
			await items.setConfig(id, cfg());
			expect(win().target).toEqual(own);
		});

		test("a machine never turned on that only gets a share and folder keeps following the defaults", async () => {
			expect(win().schedule.mode).toBe("defaults");
			await items.setConfig(id, cfg(own));
			expect(win().target).toEqual(own);
			expect(win().schedule.mode).toBe("defaults");
			expect(rig.backups.store.settings(WIN_UUID)).toMatchObject({
				custom: false,
				follows: true,
			});
			expect(rig.backups.settingsOf(WIN).schedule.enabled).toBe(false);
			// the defaults' time moving later moves this machine as well
			rig.backups.setDefaults({ ...rig.backups.defaults(), at: "04:45" });
			expect(rig.backups.settingsOf(WIN).schedule.at).toBe("04:45");
		});

		test("a share that does not exist is refused when it is chosen, not when something else of the machine is saved", async () => {
			rig.backups.store.saveSchedule(
				WIN_UUID,
				plan({ enabled: true, target: { mount: "gone", folder: "x/y" } }),
				retention,
				T0,
			);
			await expect(
				items.setConfig(id, cfg({ mount: "gone2", folder: "x/y" })),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
			// the share that went away still stands in the row; the firmware switch, turning backups off and fixing the target all work
			await items.setConfig(id, {
				...cfg(),
				encryptFirmware: false,
				excludeDisks: [],
			});
			await items.setEnabled(id, false);
			expect(win().target).toEqual({ mount: "gone", folder: "x/y" });
			await items.setConfig(id, cfg(own));
			expect(win().target).toEqual(own);
		});
	});

	test("events: a finished run and a changed state are told once", async () => {
		await schedule(WIN, {}, T0 - 2 * DAY);
		const seen: { type: string; itemId: string; state: string }[] = [];
		items.onEvent((e) =>
			seen.push({ type: e.type, itemId: e.itemId, state: e.state }),
		);
		items.poll(); // the first look only takes note
		expect(seen).toEqual([]);
		rig.now.value = T0;
		const started = await rig.backups.run({ name: WIN }, "scheduled");
		items.poll();
		await finished(rig.jobs, started.jobId);
		items.poll();
		items.poll();
		const mine = seen.filter((e) => e.itemId === `vm-${WIN_UUID}`);
		expect(mine).toContainEqual({
			type: "run-finished",
			itemId: `vm-${WIN_UUID}`,
			state: "protected",
		});
		expect(mine.filter((e) => e.type === "run-finished")).toHaveLength(1);
		expect(mine).toContainEqual({
			type: "state-changed",
			itemId: `vm-${WIN_UUID}`,
			state: "protected",
		});
	});

	test("an unknown item is not found, whatever is asked", async () => {
		await expect(items.runNow("vm-nope")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect(() => items.get("fld-nope")).toThrow();
		await expect(items.points("x")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});
});

describe("stacks and the repository as items", () => {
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

	async function backedUpStack() {
		await t.rig.deploy("app", APP_COMPOSE);
		const { id, row } = stackItem();
		const { jobId } = await t.items.runNow(id);
		await t.rig.done(jobId);
		t.rig.h.now.value += 60_000;
		return { id, row };
	}

	test("a stack is an item with its own tag on every snapshot, trigger and run", async () => {
		const { id, row } = await backedUpStack();
		expect(t.items.get(id)).toMatchObject({
			kind: "stack",
			name: "app",
			group: "stacks",
			state: "off", // the Docker schedule is not switched on, but a manual backup exists
			enabled: false,
			links: { app: "/docker/app" },
		});
		const snap = t.rig.restic.repo?.snapshots[0];
		expect(snap?.tags).toContain(`item:stack-${row.id}`);
		expect(snap?.tags).toContain("stack:app");
		const [run] = t.items.runs({ itemId: id });
		expect(run).toMatchObject({
			kind: "backup",
			trigger: "manual",
			result: "succeeded",
			addedBytes: 4096,
		});
		const [point] = await t.items.points(id);
		expect(point).toMatchObject({ snapshotId: snap?.id, pointId: snap?.id });
	});

	// The App Store makes the stack, sets its backup switch and only then deploys it: a stack that is not deployed yet is no item
	// (nothing to back up), but its switch can be set already and is there when the deploy has made it an item.
	test("the backup switch of a stack that is made but not deployed yet can be set, and holds once it is deployed", async () => {
		await t.rig.h.service.create(inlineInput("shop", { compose: APP_COMPOSE }));
		const row = t.rig.h.service.store.byName("shop");
		if (!row) throw new Error("no stack");
		const id = `stack-${row.id}`;
		expect(() => t.items.get(id)).toThrow(/No such backup item/);
		await t.items.setStackEnabled(row.id, true);
		await t.rig.h.service
			.deploy({ name: "shop", opId: opId(), acknowledge: [] } as never)
			.then((r) => t.rig.h.jobs.ended(r.jobId));
		await waitFor(
			() => !t.rig.h.service.busyByName().has("shop"),
			"the stack to be idle",
		);
		expect(t.items.get(id)).toMatchObject({ kind: "stack", enabled: true });
		// the other way round: switched off before the first deploy, off after it, whatever the Docker defaults say
		await t.rig.service.update({
			enabled: true,
			schedule: { enabled: true, at: "02:30", days: [] },
		});
		await t.rig.h.service.create(inlineInput("blog", { compose: APP_COMPOSE }));
		const blog = t.rig.h.service.store.byName("blog");
		if (!blog) throw new Error("no stack");
		await t.items.setStackEnabled(blog.id, false);
		await t.rig.h.service
			.deploy({ name: "blog", opId: opId(), acknowledge: [] } as never)
			.then((r) => t.rig.h.jobs.ended(r.jobId));
		await waitFor(
			() => !t.rig.h.service.busyByName().has("blog"),
			"the stack to be idle",
		);
		expect(t.items.get(`stack-${blog.id}`).enabled).toBe(false);
	});

	test("the switch of a stack that does not exist is refused", async () => {
		await expect(
			t.items.setStackEnabled("no-such-id", true),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test("a stack without a backup and without the schedule is never; the repository's facts reach the summary", async () => {
		await t.rig.deploy("app", APP_COMPOSE);
		const { id } = stackItem();
		expect(t.items.get(id).state).toBe("never");
		const summary = await t.items.summary();
		expect(summary.repository).toMatchObject({
			state: "ready",
			share: "nas",
			folder: "neo-backups/docker",
		});
		expect(summary.counts.never).toBe(2); // the stack and neo
	});

	test("the Docker schedule makes every stack protected; its own schedule beats the default", async () => {
		await t.rig.deploy("app", APP_COMPOSE);
		const { id, row } = stackItem();
		await t.rig.service.update({
			enabled: true,
			schedule: { enabled: true, at: "02:30", days: [] },
		});
		const kind = t.rig.service.subjectKind();
		expect(t.items.get(id)).toMatchObject({
			enabled: true,
			schedule: { mode: "defaults", at: "02:30" },
		});
		// harness clock: 2027-01-15 08:00 UTC. The default time (02:30) has passed since the schedule was saved: not due.
		const day = Date.UTC(2027, 0, 15);
		t.rig.h.now.value = day + 23 * HOUR + 30 * 60_000; // 23:30
		expect(await kind.due(t.rig.h.now.value)).toEqual([]);
		// the stack gets its own time, 23:00 every day: it is due now, the default is not touched
		t.rig.h.now.value = day + 8 * HOUR;
		await t.items.setSchedule(id, {
			mode: "own",
			at: "23:00",
			days: [],
			retention: { daily: 2, weekly: 0, monthly: 0 },
		});
		expect(t.items.get(id).schedule).toMatchObject({
			mode: "own",
			at: "23:00",
			retention: { daily: 2, weekly: 0, monthly: 0 },
		});
		t.rig.h.now.value = day + 22 * HOUR;
		expect(await kind.due(t.rig.h.now.value)).toEqual([]);
		t.rig.h.now.value = day + 23 * HOUR + 30 * 60_000;
		expect(await kind.due(t.rig.h.now.value)).toEqual([
			{ kind: "stack", stackId: row.id },
		]);
		const started = await kind.start({ kind: "stack", stackId: row.id });
		await t.rig.done(started);
		expect(t.rig.h.jobs.get(started)?.state).toBe("succeeded");
		// back to the defaults: the default time again (02:30 of the next day is not here yet)
		await t.items.setSchedule(id, null);
		expect(t.items.get(id).schedule).toMatchObject({
			mode: "defaults",
			at: "02:30",
		});
		t.rig.h.now.value = day + 23 * HOUR + 45 * 60_000;
		expect(await kind.due(t.rig.h.now.value)).toEqual([]);
	});

	test("a stack's own switch: on without the Docker schedule, off with it", async () => {
		await t.rig.deploy("app", APP_COMPOSE);
		const { id, row } = stackItem();
		const kind = t.rig.service.subjectKind();
		const day = Date.UTC(2027, 0, 15);
		// the Docker schedule is off; the stack is switched on with its own time
		await t.items.setEnabled(id, true);
		await t.items.setSchedule(id, {
			mode: "own",
			at: "09:00",
			days: [],
			retention: { daily: 7, weekly: 4, monthly: 6 },
		});
		t.rig.h.now.value = day + 9 * HOUR + 5 * 60_000;
		expect(await kind.due(t.rig.h.now.value)).toEqual([
			{ kind: "stack", stackId: row.id },
		]);
		// and switched off again
		await t.items.setEnabled(id, false);
		expect(await kind.due(t.rig.h.now.value)).toEqual([]);
		expect(t.items.get(id).enabled).toBe(false);
	});

	test("switching a stack on without a repository is refused", async () => {
		await t.close();
		t = await itemsRig({ repository: false });
		await t.rig.deploy("app", APP_COMPOSE);
		await expect(
			t.items.setEnabled(stackItem().id, true),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("restoring a stack in place needs its name; the volume and the project folder go to today's restore", async () => {
		const { id } = await backedUpStack();
		const [point] = await t.items.points(id);
		const req = {
			itemId: id,
			pointId: point?.pointId ?? "",
			what: { kind: "project-dir" },
			where: "in-place",
		} as const;
		for (const confirm of [undefined, "", "App", "app "])
			await expect(
				t.items.restore({
					...req,
					...(confirm !== undefined ? { confirm } : {}),
				}),
			).rejects.toMatchObject({ code: "INVALID" });
		expect(t.rig.restic.calledWith("restore")).toHaveLength(0);
		const { jobId } = await t.items.restore({ ...req, confirm: "app" });
		await t.rig.done(jobId);
		expect(t.rig.h.jobs.get(jobId)?.state).toBe("succeeded");
		const copy = await t.items.restore({
			itemId: id,
			pointId: point?.pointId ?? "",
			what: { kind: "volume", name: "app_data" },
			where: "copy",
		});
		await t.rig.done(copy.jobId);
		expect(t.rig.h.jobs.get(copy.jobId)?.state).toBe("succeeded");
		// a virtual machine's way of restoring is not a stack's
		await expect(
			t.items.restore({
				...req,
				what: { kind: "whole" },
				where: { vm: "new", name: "x", start: false },
			}),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			t.items.restore({
				...req,
				what: { kind: "dump", service: "db" },
				where: "copy",
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test("restoring a whole stack restores the project folder and every volume, one after the other", async () => {
		const { id } = await backedUpStack();
		const [point] = await t.items.points(id);
		const { jobId } = await t.items.restore({
			itemId: id,
			pointId: point?.pointId ?? "",
			what: { kind: "whole" },
			where: "copy",
		});
		await t.rig.done(jobId);
		await waitFor(
			() => t.rig.h.jobs.list({ kind: "volume.restore" }).length === 2,
			"the second restore to start",
		);
		for (const job of t.rig.h.jobs.list({ kind: "volume.restore" }))
			await t.rig.done(job.id);
		expect(
			t.rig.h.jobs
				.list({ kind: "volume.restore" })
				.map((j) => j.state)
				.sort(),
		).toEqual(["succeeded", "succeeded"]);
	});

	test("a whole-stack restore names its chain, which is done only when the last part is", async () => {
		const { id } = await backedUpStack();
		const [point] = await t.items.points(id);
		const started = await t.items.restore({
			itemId: id,
			pointId: point?.pointId ?? "",
			what: { kind: "whole" },
			where: "copy",
		});
		expect(started.chain).toEqual(expect.any(String));
		expect(t.items.restoreChain(started.chain ?? "")).toMatchObject({
			state: "running",
			total: 2,
			jobIds: [started.jobId],
		});
		await t.rig.done(started.jobId);
		await waitFor(
			() => t.rig.h.jobs.list({ kind: "volume.restore" }).length === 2,
			"the second restore to start",
		);
		for (const job of t.rig.h.jobs.list({ kind: "volume.restore" }))
			await t.rig.done(job.id);
		await waitFor(
			() => t.items.restoreChain(started.chain ?? "").state === "succeeded",
			"the chain to end",
		);
		expect(t.items.restoreChain(started.chain ?? "")).toMatchObject({
			total: 2,
			message: null,
		});
		expect(t.items.restoreChain(started.chain ?? "").jobIds).toHaveLength(2);
		// one part restored alone has no chain
		const one = await t.items.restore({
			itemId: id,
			pointId: point?.pointId ?? "",
			what: { kind: "project-dir" },
			where: "copy",
		});
		expect(one.chain).toBeUndefined();
	});

	test("a part of the chain that fails ends the chain as failed, with the words of the failure", async () => {
		const { id } = await backedUpStack();
		const [point] = await t.items.points(id);
		let restores = 0;
		t.rig.restic.onRestore = () => {
			restores += 1;
			if (restores === 2) throw new Error("the second part is damaged");
		};
		const started = await t.items.restore({
			itemId: id,
			pointId: point?.pointId ?? "",
			what: { kind: "whole" },
			where: "copy",
		});
		await t.rig.done(started.jobId);
		await waitFor(
			() => t.items.restoreChain(started.chain ?? "").state === "failed",
			"the chain to fail",
		);
		expect(t.items.restoreChain(started.chain ?? "")).toMatchObject({
			total: 2,
			message: expect.stringMatching(/damaged/),
		});
	});

	test("a chain that is not known is not found", () => {
		expect(() => t.items.restoreChain("nope")).toThrow(/No such restore/);
	});

	test("deleting a stack's point forgets only that stack's snapshot", async () => {
		const { id } = await backedUpStack();
		const stranger = t.rig.restic.seed({
			time: t.rig.h.now.value,
			tags: ["neo", "stack:other"],
			paths: ["/data/x"],
		});
		await expect(t.items.deletePoint(id, stranger.id)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		const [point] = await t.items.points(id);
		await t.items.deletePoint(id, point?.pointId ?? "");
		expect(await t.items.points(id)).toEqual([]);
		expect(t.rig.restic.repo?.snapshots.map((s) => s.id)).toEqual([
			stranger.id,
		]);
	});

	test("a stack's configuration carries the bind mount switches, only for bind mounts it has", async () => {
		await t.rig.deploy("app", APP_COMPOSE);
		const { id } = stackItem();
		const config = await t.items.getConfig(id);
		expect(config).toMatchObject({
			kind: "stack",
			stack: "app",
			projectDir: true,
			bindMounts: [],
		});
		if (config.kind !== "stack") throw new Error("not a stack");
		// a folder the stack does not bind has no switch
		await expect(
			t.items.setConfig(id, {
				...config,
				bindMounts: [{ source: "/srv/media", enabled: true }],
			}),
		).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringMatching(/is not a bind mount of app/),
		});
		await expect(
			t.items.setConfig(id, { ...config, stack: "other" } as never),
		).rejects.toMatchObject({ code: "INVALID" });
		await t.items.setConfig(id, { ...config, stopDuringBackup: true });
		expect(
			(await t.items.getConfig(id)) as { stopDuringBackup: boolean },
		).toMatchObject({ stopDuringBackup: true });
	});

	test("a bind mount of the stack is switched on through the configuration; the item is protected only when the newest backup holds it (B8)", async () => {
		const media = join(t.rig.bindsDir, "media");
		mkdirSync(media, { recursive: true });
		writeFileSync(join(media, "a.txt"), "a");
		await t.rig.deploy(
			"app",
			`services:\n  web:\n    image: busybox:1.36\n    command: sleep 3600\n    volumes:\n      - ${media}:/media\n`,
			["bind_outside_roots"],
		);
		const { id } = stackItem();
		await t.items.setEnabled(id, true);
		const first = await t.items.runNow(id);
		await t.rig.done(first.jobId);
		t.rig.h.now.value += 60_000;
		expect(t.items.get(id).state).toBe("protected");
		const config = await t.items.getConfig(id);
		if (config.kind !== "stack") throw new Error("not a stack");
		expect(config.bindMounts).toEqual([
			{ source: media, enabled: false, problem: null, file: false },
		]);
		await t.items.setConfig(id, {
			...config,
			bindMounts: [{ source: media, enabled: true }],
		});
		// switched on, not in the newest backup yet: its own state (not "overdue", nothing is late) and the names of what is missing
		expect(t.items.get(id)).toMatchObject({
			state: "incomplete",
			missing: [media],
		});
		const second = await t.items.runNow(id);
		await t.rig.done(second.jobId);
		t.rig.h.now.value += 60_000;
		expect(t.items.get(id).state).toBe("protected");
		// the restore points say what they hold
		const points = await t.items.points(id);
		expect(points[0]?.binds).toHaveLength(1);
		expect(points[1]?.binds).toBeUndefined();
		// switching it off again does not make the item less protected
		await t.items.setConfig(id, {
			...config,
			bindMounts: [{ source: media, enabled: false }],
		});
		expect(t.items.get(id).state).toBe("protected");
	});

	test("a stack without bind mounts whose volume was removed does not stay incomplete: the parts come from the live configuration (RB3 I3)", async () => {
		await t.rig.deploy("app", APP_COMPOSE);
		const { id } = stackItem();
		await t.items.setEnabled(id, true);
		// the owner saved the settings once while the volume was there: the stored list names it as switched on
		const config = await t.items.getConfig(id);
		if (config.kind !== "stack") throw new Error("not a stack");
		expect(config.volumes.filter((v) => v.enabled)).toHaveLength(1);
		await t.items.setConfig(id, config);
		const first = await t.items.runNow(id);
		await t.rig.done(first.jobId);
		t.rig.h.now.value += 60_000;
		await waitFor(() => t.items.get(id).state === "protected", "protected");
		// the compose file drops the volume (or it moves to the NAS, or is renamed): later backups do not hold it
		const down = await t.rig.h.service.action({
			name: "app" as never,
			action: "down",
			opId: opId(),
		});
		await t.rig.h.jobs.ended(down.jobId);
		await t.rig.h.host.docker.removeVolume(
			(config.volumes[0] as { name: string }).name,
		);
		t.rig.h.now.value += 60_000;
		const second = await t.items.runNow(id);
		await t.rig.done(second.jobId);
		t.rig.h.now.value += 60_000;
		await waitFor(
			() => t.items.get(id).state === "protected",
			"protected again",
		);
		expect(t.items.get(id).missing).toBeUndefined();
	});

	test("a volume that is switched on but not in the newest backup is named; the state is incomplete, not overdue (RB3 I3)", async () => {
		await t.rig.deploy("app", APP_COMPOSE);
		const { id } = stackItem();
		await t.items.setEnabled(id, true);
		const config = await t.items.getConfig(id);
		if (config.kind !== "stack") throw new Error("not a stack");
		// the owner has the volume off while the first backup is made, then switches it on
		await t.items.setConfig(id, {
			...config,
			volumes: config.volumes.map((v) => ({ ...v, enabled: false })),
		});
		const first = await t.items.runNow(id);
		await t.rig.done(first.jobId);
		t.rig.h.now.value += 60_000;
		expect(t.items.get(id).state).toBe("protected");
		await t.items.setConfig(id, config);
		const view = t.items.get(id);
		expect(view.state).toBe("incomplete");
		expect(view.missing).toEqual([config.volumes[0]?.name]);
	});

	test("a switched-on bind mount whose folder is gone: other settings still save, the switch can be turned off, the run says what is missing (RB3 I2)", async () => {
		const media = join(t.rig.bindsDir, "media");
		mkdirSync(media, { recursive: true });
		writeFileSync(join(media, "a.txt"), "a");
		await t.rig.deploy(
			"app",
			`services:\n  web:\n    image: busybox:1.36\n    command: sleep 3600\n    volumes:\n      - ${media}:/media\n`,
			["bind_outside_roots"],
		);
		const { id } = stackItem();
		await t.items.setEnabled(id, true);
		const first = await t.items.getConfig(id);
		if (first.kind !== "stack") throw new Error("not a stack");
		await t.items.setConfig(id, {
			...first,
			bindMounts: [{ source: media, enabled: true }],
		});
		rmSync(media, { recursive: true, force: true });
		const config = await t.items.getConfig(id);
		if (config.kind !== "stack") throw new Error("not a stack");
		expect(config.bindMounts).toEqual([
			{
				source: media,
				enabled: true,
				problem: "The folder does not exist on this host",
				file: false,
			},
		]);
		// the tab's other settings are saved with the bind mount as it is stored
		await t.items.setConfig(id, { ...config, stopDuringBackup: true });
		expect(
			(await t.items.getConfig(id)) as { stopDuringBackup: boolean },
		).toMatchObject({ stopDuringBackup: true });
		// the run backs up the rest and fails with the words
		const run = await t.items.runNow(id);
		await t.rig.done(run.jobId);
		expect(t.items.get(id).state).toBe("failed");
		expect(t.items.runs({ itemId: id })[0]?.error).toMatch(
			/The bind mount .*media was not backed up: The folder does not exist/,
		);
		// and the switch can be turned off
		await t.items.setConfig(id, {
			...config,
			bindMounts: [{ source: media, enabled: false }],
		});
		const next = await t.items.runNow(id);
		await t.rig.done(next.jobId);
		expect(t.rig.h.jobs.get(next.jobId)?.state).toBe("succeeded");
	});

	test("a whole-stack restore brings the bind mounts back too: in place where the stack still binds the folder, else as a copy (B8)", async () => {
		const media = join(t.rig.bindsDir, "media");
		mkdirSync(media, { recursive: true });
		writeFileSync(join(media, "a.txt"), "old");
		await t.rig.deploy(
			"app",
			`services:\n  web:\n    image: busybox:1.36\n    command: sleep 3600\n    volumes:\n      - ${media}:/media\n`,
			["bind_outside_roots"],
		);
		const { id } = stackItem();
		await t.items.setEnabled(id, true);
		const config = await t.items.getConfig(id);
		if (config.kind !== "stack") throw new Error("not a stack");
		await t.items.setConfig(id, {
			...config,
			bindMounts: [{ source: media, enabled: true }],
		});
		const run = await t.items.runNow(id);
		await t.rig.done(run.jobId);
		const [point] = await t.items.points(id);
		// a second bind mount's backup that the stack does not bind: it comes back as a copy
		const gone = join(t.rig.bindsDir, "gone");
		const goneKey = bindKey(gone);
		const real = t.rig.restic.repo?.snapshots.at(-1);
		const seeded = t.rig.restic.seed({
			time: t.rig.h.now.value + 1000,
			tags: [...(real?.tags ?? []), `bind:${goneKey}`],
			paths: [...(real?.paths ?? []), `/data/_bind/${goneKey}`],
			files: new Map([
				...(real?.files ?? []),
				[`/data/_bind/${goneKey}/z.txt`, Buffer.from("zzz")],
			]),
		});
		const key = bindKey(media);
		writeFileSync(join(media, "a.txt"), "changed");
		const started = await t.items.restore({
			itemId: id,
			pointId: seeded.id,
			what: { kind: "whole" },
			where: "in-place",
			confirm: "app",
		});
		const restores = () => t.rig.h.jobs.list({ kind: "volume.restore" });
		await waitFor(() => restores().length >= 1, "the first restore");
		// each part starts when the one before has ended: waited for by state, not by a number of rounds
		await waitFor(async () => {
			for (const job of restores()) await t.rig.done(job.id);
			return t.items.restoreChain(started.chain ?? "").state !== "running";
		}, "the chain to end");
		expect(t.items.restoreChain(started.chain ?? "")).toMatchObject({
			message: null,
			state: "succeeded",
		});
		const params = restores().map((j) => j as unknown as { params?: unknown });
		expect(params.length).toBeGreaterThanOrEqual(2);
		// the folder that is still bound was restored over (the old content is aside), the other one as a copy
		expect(readFileSync(join(media, "a.txt"), "utf8")).toBe("old");
		expect(
			readdirSync(media).some((n) => n.startsWith(".neo-before-restore-")),
		).toBe(true);
		const copies = readdirSync(t.restoredRoot).filter((n) =>
			n.includes(`app-bind-${goneKey}`),
		);
		expect(copies).toHaveLength(1);
		expect(
			readFileSync(join(t.restoredRoot, copies[0] ?? "", "z.txt"), "utf8"),
		).toBe("zzz");
		expect(point?.binds).toContain(key);
	});

	test("a whole-stack restore in place that would fall back to a bind copy refuses before its first step when the copy does not fit (RB3 I4)", async () => {
		await t.rig.deploy("app", APP_COMPOSE);
		const { id } = stackItem();
		await t.items.setEnabled(id, true);
		const run = await t.items.runNow(id);
		await t.rig.done(run.jobId);
		// a backup that holds a bind mount the stack does not bind: it can only come back as a copy
		const gone = join(t.rig.bindsDir, "gone");
		const goneKey = bindKey(gone);
		const real = t.rig.restic.repo?.snapshots.at(-1);
		const seeded = t.rig.restic.seed({
			time: t.rig.h.now.value + 1000,
			tags: [...(real?.tags ?? []), `bind:${goneKey}`],
			paths: [...(real?.paths ?? []), `/data/_bind/${goneKey}`],
			files: new Map([
				...(real?.files ?? []),
				[`/data/_bind/${goneKey}/big.bin`, Buffer.alloc(4096)],
			]),
		});
		t.rig.jobDeps.statfs = () => ({
			capacityBytes: 2 ** 40,
			availableBytes: 1000,
		});
		const before = t.rig.h.jobs.list({ kind: "volume.restore" }).length;
		await expect(
			t.items.restore({
				itemId: id,
				pointId: seeded.id,
				what: { kind: "whole" },
				where: "in-place",
				confirm: "app",
			}),
		).rejects.toThrow(/Not enough free disk space/);
		// nothing was started: not the volume, not the stop of the stack
		expect(t.rig.h.jobs.list({ kind: "volume.restore" })).toHaveLength(before);
		expect(
			(await t.rig.h.host.docker.containers({ project: "app" })).map(
				(c) => c.state,
			),
		).toEqual(["running"]);
	});

	// the later parts of a chain would find this out only after the earlier ones were written
	test("a whole-stack restore with a volume that is on the NAS now is judged before its first step: not in place, a copy only when it fits", async () => {
		await t.rig.deploy("app", APP_COMPOSE);
		const { id } = stackItem();
		await t.items.setEnabled(id, true);
		const run = await t.items.runNow(id);
		await t.rig.done(run.jobId);
		const [point] = await t.items.points(id);
		const { jobId: down } = await t.rig.h.service.action({
			name: "app" as never,
			action: "down",
			opId: opId(),
		});
		await t.rig.h.jobs.ended(down);
		await waitFor(() => !t.rig.h.service.busyByName().has("app"), "idle");
		await t.rig.h.host.docker.removeVolume("app_data");
		await t.rig.h.host.docker.createVolume({
			name: "app_data",
			driver: "local",
			options: {},
			labels: { "com.docker.compose.project": "app", "dev.neo.nas": "nas" },
		});
		t.rig.jobDeps.statfs = () => ({
			capacityBytes: 2 ** 40,
			availableBytes: 2 ** 30,
		});
		const whole = (where: "copy" | "in-place") =>
			t.items.restore({
				itemId: id,
				pointId: point?.pointId ?? "",
				what: { kind: "whole" },
				where,
				...(where === "in-place" ? { confirm: "app" } : {}),
			});
		const before = t.rig.h.jobs.list({ kind: "volume.restore" }).length;
		await expect(whole("in-place")).rejects.toThrow(
			"The volume app_data is on the NAS now. Restore it as a copy. The other parts can be restored one by one.",
		);
		await expect(whole("copy")).rejects.toThrow(
			/Not enough free disk space: [\d.]+ GB needed, 1\.0 GB free/,
		);
		expect(t.rig.h.jobs.list({ kind: "volume.restore" })).toHaveLength(before);
	});

	test("run everything backs up what is switched on, one after the other", async () => {
		await t.rig.deploy("app", APP_COMPOSE);
		const a = t.folder("a", { "x.txt": "1" });
		const b = t.folder("b", { "y.txt": "2" });
		const fa = await t.items.createFolders({
			name: "A",
			config: { kind: "host-folders", paths: [a], excludes: [] },
		});
		const fb = await t.items.createFolders({
			name: "B",
			config: { kind: "host-folders", paths: [b], excludes: [] },
		});
		await t.items.setEnabled(stackItem().id, true);
		let release: () => void = () => {};
		t.rig.restic.onBackup = () =>
			new Promise<void>((resolve) => {
				release = resolve;
			});
		const answer = await t.items.runAll();
		// the order of the scheduler: stacks, neo (cannot run yet), folders
		expect(answer).toEqual({ started: 1, queued: 2 });
		await waitFor(
			() => t.rig.restic.calledWith("backup").length === 1,
			"the first backup",
		);
		expect(
			t.items
				.list()
				.filter((i) => i.running)
				.map((i) => i.kind),
		).toEqual(["stack"]);
		t.rig.restic.onBackup = null;
		release();
		await waitFor(
			() => t.rig.restic.calledWith("backup").length === 3,
			"the folders to follow",
		);
		await waitFor(
			() => t.items.list().every((i) => !i.running),
			"all to be done",
			20_000,
		);
		expect(t.items.get(fa.id).state).toBe("protected");
		expect(t.items.get(fb.id).state).toBe("protected");
	});

	test("the folder items and neod follow the group's defaults, which the sheet can change", async () => {
		const dir = t.folder("docs", { "a.txt": "x" });
		const view = await t.items.createFolders({
			name: "Docs",
			config: { kind: "host-folders", paths: [dir], excludes: [] },
		});
		expect(t.items.defaultsAll()).toMatchObject({
			machines: { at: "03:30" },
			stacks: { at: "02:30" },
			neo: { at: "02:30", retention: { daily: 7, weekly: 4, monthly: 6 } },
			"folders-servers": { at: "02:30" },
		});
		t.items.setDefaults("folders-servers", {
			at: "04:15",
			days: ["sat"],
			retention: { daily: 1, weekly: 1, monthly: 1 },
		});
		expect(t.items.get(view.id).schedule).toMatchObject({
			mode: "defaults",
			at: "04:15",
			days: ["sat"],
		});
		t.items.setDefaults("stacks", {
			at: "03:00",
			days: [],
			retention: { daily: 9, weekly: 1, monthly: 1 },
		});
		const docker = await t.rig.service.settings();
		expect(docker.schedule).toMatchObject({ at: "03:00" });
		expect(docker.retention.daily).toBe(9);
		// neo's own item exists from the start, on, with the defaults
		expect(t.items.get("neo")).toMatchObject({
			kind: "neo",
			enabled: true,
			state: "never",
			schedule: { mode: "defaults", at: "02:30" },
		});
	});

	test("neod cannot be backed up until its backup is attached, and the scheduler skips it", async () => {
		await expect(t.items.runNow("neo")).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		let started = 0;
		t.items.neo?.attach({
			start: async () => {
				started += 1;
				return { jobId: "j" };
			},
			points: async () => [],
			restore: async () => ({ jobId: "j" }),
			deletePoint: async () => {},
			verify: async () => ({ jobId: "j" }),
		});
		expect((await t.items.runNow("neo")).jobId).toBe("j");
		expect(started).toBe(1);
	});

	test("the storage view: the repository, its space, the retention of every group", async () => {
		const storage = await t.items.storage();
		expect(storage).toMatchObject({
			encrypted: true,
			passwordSet: true,
			repository: { state: "ready", share: "nas" },
			retention: {
				machines: { daily: 7 },
				stacks: { daily: 7 },
				neo: { daily: 7 },
				"folders-servers": { daily: 7 },
			},
		});
		expect(storage.space === null || storage.space.totalBytes >= 0).toBe(true);
	});
});
