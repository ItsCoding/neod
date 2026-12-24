import {
	type AutoUpdateKind,
	type JobView,
	VM_AUTO_SUDO_HASH,
	vmSudoersSnippet,
} from "@neo/shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import type { JobContext } from "../jobs/service.js";
import type { InventoryEntry } from "./inventory.js";
import {
	type AutoUpdateDeps,
	AutoUpdateService,
	type Pipeline,
	type PipelineOptions,
	type PipelineResult,
} from "./service.js";
import { AutoUpdateStore } from "./store.js";
import { vmAutoPrecondition } from "./vm-sudo.js";

const opened: Array<{ $client: { close(): void } }> = [];
afterEach(() => {
	for (const db of opened.splice(0)) db.$client.close();
});

// 2026-11-23 04:00 UTC, the zone of the tests: the default schedule (every 7 days at 04:00) is due at once.
const T0 = Date.UTC(2026, 10, 23, 4, 0);

interface Deferred {
	resolve(r: PipelineResult): void;
}

function setup(
	over: {
		entries?: InventoryEntry[];
		legacy?: () => Promise<unknown>;
		vm?: AutoUpdateDeps["vm"];
		gate?: () => boolean;
	} = {},
) {
	const db = openDb(":memory:");
	opened.push(db);
	runMigrations(db);
	const clock = { now: T0 };
	const store = new AutoUpdateStore(db, () => clock.now);
	const audits: string[] = [];
	const errors: string[] = [];
	const entries: InventoryEntry[] = over.entries ?? [
		{ kind: "stack", ref: "s1", name: "web", git: false, waiting: 1 },
	];
	const inventory = { fail: false, unknownKinds: [] as AutoUpdateKind[] };
	const started: { itemId: string; runId: string }[] = [];
	const logs: string[] = [];
	const executing: Promise<unknown>[] = [];
	let jobNumber = 0;
	let service!: AutoUpdateService;
	const ctx = (): JobContext<unknown> =>
		({
			id: "job000000001",
			params: {},
			host: {},
			signal: new AbortController().signal,
			progress: () => {},
			step: () => {},
			log: (l: string) => logs.push(l),
		}) as unknown as JobContext<unknown>;
	// the state of the jobs that were started (a job that is not known is gone: null)
	const jobStates = new Map<
		string,
		"running" | "succeeded" | "failed" | "cancelled"
	>();
	const jobs = {
		start: async (_kind: string, params: { itemId: string; runId: string }) => {
			started.push(params);
			jobNumber += 1;
			const id = `job${String(jobNumber).padStart(9, "0")}`;
			jobStates.set(id, "running");
			executing.push(
				service
					.execute(params.itemId, params.runId, ctx())
					.catch(() => {})
					.finally(() => jobStates.set(id, "succeeded")),
			);
			return { id } as JobView;
		},
		get: (id: string) => {
			const state = jobStates.get(id);
			return state ? { state } : null;
		},
	};
	service = new AutoUpdateService({
		store,
		jobs,
		clock: () => clock.now,
		zone: () => "UTC",
		inventory: async () => {
			if (inventory.fail) throw new Error("docker is down");
			return entries;
		},
		unknownKinds: () => inventory.unknownKinds,
		audit: (actor, action, target) =>
			audits.push(`${actor ?? "-"} ${action} ${target}`),
		onError: (what) => errors.push(what),
		tickMs: 60_000,
		...(over.legacy ? { legacy: over.legacy } : {}),
		...(over.vm ? { vm: over.vm } : {}),
		...(over.gate ? { gate: over.gate } : {}),
	});
	const deferreds: Deferred[] = [];
	const pipeline = vi.fn<Pipeline>(async () => ({
		outcome: "updated",
		summary: "done",
	}));
	const deferred: Pipeline = (c) =>
		new Promise<PipelineResult>((resolve) => {
			deferreds.push({ resolve });
			void c;
		});
	return {
		db,
		store,
		service,
		clock,
		audits,
		errors,
		entries,
		inventory,
		started,
		jobStates,
		logs,
		pipeline,
		deferred,
		deferreds,
		settle: () => Promise.all(executing),
		register(p: Pipeline = pipeline, o?: PipelineOptions) {
			service.registerPipeline("stack", p, o);
		},
		async itemId(name = "web") {
			const view = await service.items();
			return view.items.find((i) => i.name === name)?.id as string;
		},
		async auto(name = "web", overrides = {}) {
			const id = await this.itemId(name);
			await service.setItem(
				{ itemId: id, overrides: { mode: "auto", ...overrides } },
				"user",
			);
			return id;
		},
	};
}

describe("tick", () => {
	test("an item in notify mode is never run", async () => {
		const t = setup();
		t.register();
		await t.itemId();
		await t.service.tick();
		await t.settle();
		expect(t.started).toEqual([]);
		expect(t.pipeline).not.toHaveBeenCalled();
	});

	test("an auto item runs once in its slot; a second tick in the same slot does not run it again", async () => {
		const t = setup();
		t.register();
		const id = await t.auto();
		await t.service.tick();
		await t.settle();
		expect(t.started).toHaveLength(1);
		expect(t.pipeline).toHaveBeenCalledTimes(1);
		expect(t.store.run(t.started[0]?.runId as string)).toMatchObject({
			itemId: id,
			outcome: "updated",
			summary: "done",
		});
		t.clock.now += 60_000;
		await t.service.tick();
		await t.settle();
		expect(t.started).toHaveLength(1);
		expect(t.store.item(id)?.nextDue).toBe(T0 + 7 * 86_400_000);
	});

	test("the catch-up gate holds the tick: nothing runs before it opens, then the missed slot runs once", async () => {
		let open = false;
		const t = setup({ gate: () => open });
		t.register();
		await t.auto();
		await t.service.tick();
		await t.settle();
		expect(t.started).toEqual([]);
		open = true;
		await t.service.tick();
		await t.settle();
		await t.service.tick();
		await t.settle();
		expect(t.started).toHaveLength(1);
	});

	test("two due items: the older slot first, the second only after the first run is over", async () => {
		const t = setup({
			entries: [
				{ kind: "stack", ref: "a", name: "alpha", git: false, waiting: 1 },
				{ kind: "stack", ref: "b", name: "beta", git: false, waiting: 1 },
			],
		});
		t.register(t.deferred);
		await t.auto("alpha", { schedule: { everyDays: 1, at: "03:30" } });
		await t.auto("beta", { schedule: { everyDays: 1, at: "03:00" } });
		await t.service.tick();
		expect(t.started).toHaveLength(1);
		expect(t.store.item(t.started[0]?.itemId as string)?.name).toBe("beta");
		await t.service.tick();
		expect(t.started).toHaveLength(1);
		t.deferreds[0]?.resolve({ outcome: "updated", summary: "ok" });
		await t.settle();
		await t.service.tick();
		expect(t.started).toHaveLength(2);
		expect(t.store.item(t.started[1]?.itemId as string)?.name).toBe("alpha");
		t.deferreds[1]?.resolve({ outcome: "nothing", summary: "" });
		await t.settle();
	});

	test("a held item is not run, and releasing it makes it run; both writes are audited", async () => {
		const t = setup();
		t.register();
		const id = await t.auto();
		t.store.hold(id, "rolled back");
		await t.service.tick();
		await t.settle();
		expect(t.started).toEqual([]);
		t.service.releaseHold(id, "user");
		await t.service.tick();
		await t.settle();
		expect(t.started).toHaveLength(1);
		expect(t.audits).toEqual([
			"user autoupdate.item auto mode web",
			"user autoupdate.release web",
		]);
	});

	test("blocked skips the item for this tick; it runs on a later tick inside the window", async () => {
		const t = setup();
		let reason: string | null = "The stack is busy";
		t.register(t.pipeline, { blocked: async () => reason });
		await t.auto();
		await t.service.tick();
		await t.settle();
		expect(t.started).toEqual([]);
		reason = null;
		t.clock.now += 60_000;
		await t.service.tick();
		await t.settle();
		expect(t.started).toHaveLength(1);
	});

	test("a slot that closed while the item was blocked is not run late", async () => {
		const t = setup();
		t.register(t.pipeline, { blocked: async () => "busy" });
		await t.auto();
		await t.service.tick();
		t.clock.now += 3 * 3_600_000;
		await t.service.tick();
		await t.settle();
		expect(t.started).toEqual([]);
	});

	test("an item of a kind without a pipeline is never run", async () => {
		const t = setup();
		await t.itemId();
		await t.service.tick();
		expect(t.started).toEqual([]);
	});

	test("a failing inventory leaves the stored items alone", async () => {
		const t = setup();
		t.register();
		const id = await t.auto();
		t.inventory.fail = true;
		await t.service.tick();
		await t.settle();
		expect(t.store.item(id)).not.toBeNull();
		expect(t.started).toHaveLength(1);
		expect(t.errors.length).toBeGreaterThan(0);
	});

	test("a kind whose source cannot be read now keeps its stored items and their settings, and loses them only once the source says they are gone (M-5)", async () => {
		const t = setup({
			entries: [
				{ kind: "stack", ref: "s1", name: "web", git: false, waiting: 1 },
				{ kind: "vm", ref: "m1", name: "web-vm", git: false, waiting: 0 },
			],
		});
		const vmId = await t.itemId("web-vm");
		await t.service.setItem(
			{ itemId: vmId, overrides: { windowMinutes: 90 } },
			"user",
		);
		// libvirt is not read yet: the inventory has no VM, which says nothing about the VMs
		t.entries.splice(1, 1);
		t.inventory.unknownKinds = ["vm"];
		const view = await t.service.items();
		expect(view.items.map((i) => i.name).sort()).toEqual(["web", "web-vm"]);
		expect(t.store.item(vmId)).not.toBeNull();
		await t.service.tick();
		expect(t.store.item(vmId)?.overrides).toMatchObject({ windowMinutes: 90 });
		// the source answers and the VM is gone
		t.inventory.unknownKinds = [];
		expect((await t.service.items()).items.map((i) => i.name)).toEqual(["web"]);
		expect(t.store.item(vmId)).toBeNull();
	});
});

describe("execute", () => {
	test("a pipeline that throws gives failed with its message, and the item is not held", async () => {
		const t = setup();
		t.register(async () => {
			throw new Error("boom");
		});
		const id = await t.auto();
		await t.service.tick();
		await t.settle();
		const run = t.store.run(t.started[0]?.runId as string);
		expect(run).toMatchObject({
			outcome: "failed",
			summary: "boom",
			level: "warn",
		});
		expect(t.store.item(id)?.holdReason).toBeNull();
	});

	test("the summary of a failure is cut to 300 characters", async () => {
		const t = setup();
		t.register(async () => {
			throw new Error("x".repeat(500));
		});
		await t.auto();
		await t.service.tick();
		await t.settle();
		expect(t.store.run(t.started[0]?.runId as string)?.summary.length).toBe(
			300,
		);
	});

	test("a pipeline result with a hold holds the item with that reason", async () => {
		const t = setup();
		t.register(async () => ({
			outcome: "rolled-back",
			summary: "Rolled back",
			level: "warn",
			hold: "Rolled back: unhealthy",
		}));
		const id = await t.auto();
		await t.service.tick();
		await t.settle();
		expect(t.store.item(id)?.holdReason).toBe("Rolled back: unhealthy");
		expect(t.store.run(t.started[0]?.runId as string)?.level).toBe("warn");
	});

	test("the recorder writes the steps, the held parts and the safety reference to the run", async () => {
		const t = setup();
		t.register(async ({ rec }) => {
			await rec.step("Check", async (s) => {
				s.detail("1 image");
			});
			rec.skip("Backup", "Backup is off for this item");
			rec.held({ what: "x", reason: "approval", detail: "needs you" });
			rec.safety({ kind: "vm-backup", backupId: "b1" });
			return { outcome: "held", summary: "held" };
		});
		await t.auto();
		await t.service.tick();
		await t.settle();
		const run = t.store.run(t.started[0]?.runId as string);
		expect(run?.steps.map((s) => [s.name, s.state, s.detail])).toEqual([
			["Check", "done", "1 image"],
			["Backup", "skipped", "Backup is off for this item"],
		]);
		expect(run?.held).toEqual([
			{ what: "x", reason: "approval", detail: "needs you" },
		]);
		expect(run?.safety).toEqual({ kind: "vm-backup", backupId: "b1" });
	});

	test("a step that throws is recorded as failed and the error goes on", async () => {
		const t = setup();
		t.register(async ({ rec }) => {
			await rec.step("Pull", async () => {
				throw new Error("no route");
			});
			return { outcome: "updated", summary: "" };
		});
		await t.auto();
		await t.service.tick();
		await t.settle();
		const run = t.store.run(t.started[0]?.runId as string);
		expect(run?.outcome).toBe("failed");
		expect(run?.steps[0]).toMatchObject({
			name: "Pull",
			state: "failed",
			detail: "no route",
		});
	});

	test("the job log gets a line per step", async () => {
		const t = setup();
		t.register(async ({ rec }) => {
			await rec.step("Check", async () => {});
			return { outcome: "nothing", summary: "" };
		});
		await t.auto();
		await t.service.tick();
		await t.settle();
		expect(t.logs.some((l) => l.includes("Check"))).toBe(true);
	});

	test("a step left running and a result that leaves the run open: the run stays open, the step stays running", async () => {
		const t = setup();
		t.register(
			async ({ rec }) => {
				await rec.step("Install", async () => {});
				rec.leave("Reboot", "Waiting for the host to restart");
				return { outcome: "updated", summary: "Rebooting", leaveOpen: true };
			},
			// the host's settle step says "not yet" while the reboot is under way
			{ settleOpenRun: async () => "wait" },
		);
		await t.auto();
		await t.service.tick();
		await t.settle();
		const run = t.store.run(t.started[0]?.runId as string);
		expect(run?.outcome).toBeNull();
		expect(run?.finishedAt).toBeNull();
		expect(run?.steps.map((s) => [s.name, s.state, s.detail])).toEqual([
			["Install", "done", null],
			["Reboot", "running", "Waiting for the host to restart"],
		]);
		expect(t.store.openRuns()).toHaveLength(1);
		// the item is not run again while its run is open
		await t.service.tick();
		expect(t.started).toHaveLength(1);
	});

	test("a step that was left running is closed as failed when the run ends the normal way", async () => {
		const t = setup();
		t.register(async ({ rec }) => {
			rec.leave("Reboot", "Waiting for the host to restart");
			return { outcome: "failed", summary: "The reboot did not happen" };
		});
		await t.auto();
		await t.service.tick();
		await t.settle();
		const run = t.store.run(t.started[0]?.runId as string);
		expect(run?.outcome).toBe("failed");
		expect(run?.steps[0]).toMatchObject({ name: "Reboot", state: "failed" });
	});
});

describe("attention", () => {
	test("a failed run and a hold show on Home; markSeen clears the run, releaseHold the hold", async () => {
		const t = setup();
		t.register(async () => ({
			outcome: "rolled-back",
			summary: "Rolled back",
			level: "warn",
			hold: "Rolled back: x",
		}));
		const id = await t.auto();
		await t.service.tick();
		await t.settle();
		expect(t.service.attention().map((i) => i.id)).toEqual([
			`autoupdate-run:${id}`,
			`autoupdate-held:${id}`,
		]);
		t.service.markSeen(t.started[0]?.runId as string);
		expect(t.service.attention().map((i) => i.id)).toEqual([
			`autoupdate-held:${id}`,
		]);
		t.service.releaseHold(id, "user");
		expect(t.service.attention()).toEqual([]);
	});
});

describe("start and the legacy migration", () => {
	test("start() runs the legacy migration once, before any tick", async () => {
		let calls = 0;
		const t = setup({
			legacy: async () => {
				calls += 1;
			},
		});
		await t.service.start();
		t.service.stop();
		expect(calls).toBe(1);
	});

	test("a migration that fails is reported, and start() still finishes", async () => {
		const t = setup({
			legacy: async () => {
				throw new Error("the helper is away");
			},
		});
		await t.service.start();
		t.service.stop();
		expect(t.errors).toEqual([
			"the legacy auto-update settings were not moved",
		]);
	});

	test("hasPipeline() says which kinds can run", () => {
		const t = setup();
		expect(t.service.hasPipeline("stack")).toBe(false);
		t.register();
		expect(t.service.hasPipeline("stack")).toBe(true);
	});
});

describe("start", () => {
	test("settles an open run with no job as failed, interrupted", async () => {
		const t = setup();
		t.register();
		const id = await t.auto();
		t.store.startRun(id, "11111111-1111-4111-8111-111111111111", null);
		await t.service.start();
		t.service.stop();
		const run = t.store.run("11111111-1111-4111-8111-111111111111");
		expect(run).toMatchObject({
			outcome: "failed",
			summary: "Interrupted: neod restarted during the run",
		});
	});

	test("a run whose pipeline settles it is finished with that result", async () => {
		const t = setup();
		t.register(t.pipeline, {
			settleOpenRun: async () => ({
				outcome: "updated",
				summary: "Back after the reboot",
			}),
		});
		const id = await t.auto();
		t.store.startRun(id, "22222222-2222-4222-8222-222222222222", null);
		await t.service.start();
		t.service.stop();
		expect(t.store.run("22222222-2222-4222-8222-222222222222")).toMatchObject({
			outcome: "updated",
			summary: "Back after the reboot",
		});
	});
});

describe("the safety reference of a settled run", () => {
	const RUN = "44444444-4444-4444-8444-444444444444";
	const REF = {
		kind: "vm-snapshot" as const,
		name: `neo-au-${RUN}`,
		firmware: true,
		merge: "updated" as const,
	};

	test("stays as the run recorded it unless the settle result names another", async () => {
		const t = setup();
		t.register(t.pipeline, {
			settleOpenRun: async () => ({ outcome: "updated", summary: "kept" }),
		});
		const id = await t.auto();
		t.store.startRun(id, RUN, null);
		t.store.updateRun(RUN, { safety: REF });
		await t.service.start();
		t.service.stop();
		expect(t.store.run(RUN)?.safety).toEqual(REF);
	});

	test("is replaced by the one in the settle result (null: the layer is gone)", async () => {
		const t = setup();
		t.register(t.pipeline, {
			settleOpenRun: async () => ({
				outcome: "updated",
				summary: "merged",
				safety: null,
			}),
		});
		const id = await t.auto();
		t.store.startRun(id, RUN, null);
		t.store.updateRun(RUN, { safety: REF });
		await t.service.start();
		t.service.stop();
		expect(t.store.run(RUN)?.safety).toBeNull();
	});
});

describe("an open run does not block the tick for good (M-A6 / M-H5)", () => {
	const RUN = "33333333-3333-4333-8333-333333333333";

	test("an open run whose job is already over is settled by the next tick, and the other due item runs", async () => {
		const t = setup({
			entries: [
				{ kind: "stack", ref: "a", name: "alpha", git: false, waiting: 1 },
				{ kind: "stack", ref: "b", name: "beta", git: false, waiting: 1 },
			],
		});
		t.register();
		const alpha = await t.auto("alpha");
		await t.auto("beta");
		t.store.startRun(alpha, RUN, "jobGONE00001");
		t.jobStates.set("jobGONE00001", "failed");
		await t.service.tick();
		await t.settle();
		expect(t.store.run(RUN)).toMatchObject({
			outcome: "failed",
			summary: "Interrupted: neod restarted during the run",
		});
		expect(t.started).toHaveLength(1);
		expect(t.store.item(t.started[0]?.itemId as string)?.name).toBe("beta");
	});

	test("a run whose job still runs blocks the tick, and a run that was just launched is not settled", async () => {
		const t = setup();
		t.register();
		const id = await t.auto();
		t.store.startRun(id, RUN, "jobLIVE00001");
		t.jobStates.set("jobLIVE00001", "running");
		await t.service.tick();
		expect(t.store.run(RUN)?.outcome).toBeNull();
		expect(t.started).toHaveLength(0);
	});

	test("the pipeline's settle step is asked at the tick too, with live: true (at the start with live: false)", async () => {
		const t = setup();
		const lives: boolean[] = [];
		t.register(t.pipeline, {
			settleOpenRun: async (_run, ctx) => {
				lives.push(ctx.live);
				return null;
			},
		});
		const id = await t.auto();
		t.store.startRun(id, RUN, "jobGONE00001");
		t.jobStates.set("jobGONE00001", "failed");
		await t.service.start();
		t.service.stop();
		t.store.startRun(
			id,
			"44444444-4444-4444-8444-444444444444",
			"jobGONE00002",
		);
		t.jobStates.set("jobGONE00002", "failed");
		await t.service.tick();
		await t.settle();
		expect(lives).toEqual([false, true]);
	});

	test("a settle step that says `wait` leaves the run open and nothing else starts", async () => {
		const t = setup();
		t.register(t.pipeline, { settleOpenRun: async () => "wait" });
		const id = await t.auto();
		t.store.startRun(id, RUN, "jobGONE00001");
		t.jobStates.set("jobGONE00001", "failed");
		await t.service.tick();
		expect(t.store.run(RUN)?.outcome).toBeNull();
		expect(t.started).toHaveLength(0);
	});
});

describe("a cancelled run whose pipeline still works (I-N1)", () => {
	test("the tick neither settles it nor starts another run; the run is closed once, by the pipeline, with its summary", async () => {
		const t = setup({
			entries: [
				{ kind: "stack", ref: "a", name: "alpha", git: false, waiting: 1 },
				{ kind: "stack", ref: "b", name: "beta", git: false, waiting: 1 },
			],
		});
		const settled: string[] = [];
		t.register(t.deferred, {
			settleOpenRun: async (run) => {
				settled.push(run.id);
				return null;
			},
		});
		await t.auto("alpha");
		await t.auto("beta");
		const finishes = vi.spyOn(t.store, "finishRun");
		await t.service.tick();
		expect(t.started).toHaveLength(1);
		const first = t.started[0] as { itemId: string; runId: string };
		// the owner cancels: the job row flips at once, the pipeline goes on (the stack starts again, the backup ends)
		t.jobStates.set("job000000001", "cancelled");
		t.clock.now += 60_000;
		await t.service.tick();
		t.clock.now += 60_000;
		await t.service.tick();
		expect(settled).toEqual([]);
		expect(finishes).not.toHaveBeenCalled();
		expect(t.store.run(first.runId)?.outcome).toBeNull();
		// one run at a time holds until the old pipeline really ended
		expect(t.started).toHaveLength(1);
		t.deferreds[0]?.resolve({
			outcome: "failed",
			summary: "Cancelled; the stack was started again",
		});
		await t.settle();
		expect(finishes).toHaveBeenCalledTimes(1);
		expect(t.store.run(first.runId)).toMatchObject({
			outcome: "failed",
			summary: "Cancelled; the stack was started again",
		});
		// only now may the next run start
		await t.service.tick();
		expect(t.started).toHaveLength(2);
	});

	test("a cancelled run whose pipeline has ended without closing it (neod restarted) is still settled", async () => {
		const t = setup();
		t.register();
		const id = await t.auto();
		t.store.startRun(id, "55555555-5555-4555-8555-555555555555", "jobCANC0001");
		t.jobStates.set("jobCANC0001", "cancelled");
		await t.service.tick();
		await t.settle();
		expect(t.store.run("55555555-5555-4555-8555-555555555555")?.summary).toBe(
			"Interrupted: neod restarted during the run",
		);
	});
});

describe("setItem and items", () => {
	test("auto on a git stack is INVALID with the clamp reason", async () => {
		const t = setup({
			entries: [
				{ kind: "stack", ref: "g", name: "gitty", git: true, waiting: 0 },
			],
		});
		t.register();
		const id = await t.itemId("gitty");
		await expect(
			t.service.setItem({ itemId: id, overrides: { mode: "auto" } }, "user"),
		).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringContaining("git stack"),
		});
	});

	test("auto on a stack works and is audited", async () => {
		const t = setup();
		t.register();
		const id = await t.itemId();
		const view = await t.service.setItem(
			{ itemId: id, overrides: { mode: "auto", allowRestart: true } },
			"user",
		);
		expect(view.effective.mode).toBe("auto");
		expect(view.overrides).toEqual({ mode: "auto", allowRestart: true });
		expect(t.audits).toEqual([
			"user autoupdate.item auto mode,allowRestart web",
		]);
	});

	test("auto on a kind without a pipeline is INVALID", async () => {
		const t = setup();
		const id = await t.itemId();
		await expect(
			t.service.setItem({ itemId: id, overrides: { mode: "auto" } }, "user"),
		).rejects.toMatchObject({ code: "INVALID", message: "Not available yet" });
	});

	test("the pipeline's autoPrecondition can refuse auto", async () => {
		const t = setup();
		t.register(t.pipeline, {
			autoPrecondition: () => "Check the sudo rule first",
		});
		const id = await t.itemId();
		await expect(
			t.service.setItem({ itemId: id, overrides: { mode: "auto" } }, "user"),
		).rejects.toMatchObject({
			code: "INVALID",
			message: "Check the sudo rule first",
		});
	});

	test("hostScope on a stack is INVALID, and so is backupMounts on a VM", async () => {
		const t = setup({
			entries: [
				{ kind: "stack", ref: "s1", name: "web", git: false, waiting: 0 },
				{ kind: "vm", ref: "m1", name: "debian", git: false, waiting: 0 },
			],
		});
		const stack = await t.itemId("web");
		const vm = await t.itemId("debian");
		await expect(
			t.service.setItem(
				{ itemId: stack, overrides: { hostScope: "all" } },
				"user",
			),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			t.service.setItem(
				{ itemId: vm, overrides: { backupMounts: ["project"] } },
				"user",
			),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("null overrides are dropped (inherit)", async () => {
		const t = setup();
		const id = await t.itemId();
		await t.service.setItem(
			{ itemId: id, overrides: { mode: "off", windowMinutes: null } },
			"user",
		);
		expect(t.store.item(id)?.overrides).toEqual({ mode: "off" });
	});

	test("an unknown item is NOT_FOUND", async () => {
		const t = setup();
		await expect(
			t.service.setItem(
				{
					itemId: "33333333-3333-4333-8333-333333333333",
					overrides: {},
				},
				"user",
			),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test("setDefaults stores the defaults and is audited", async () => {
		const t = setup();
		const next = { ...t.service.defaults(), allowReboot: true };
		t.service.setDefaults(next, "user");
		expect(t.service.defaults().allowReboot).toBe(true);
		expect(t.audits).toEqual(["user autoupdate.defaults defaults"]);
	});

	test("a removed stack's item and runs disappear on the next items()", async () => {
		const t = setup();
		t.register();
		const id = await t.auto();
		await t.service.tick();
		await t.settle();
		const runId = t.started[0]?.runId as string;
		expect(t.store.run(runId)).not.toBeNull();
		t.entries.splice(0, 1);
		const view = await t.service.items();
		expect(view.items.find((i) => i.id === id)).toBeUndefined();
		expect(t.store.item(id)).toBeNull();
		expect(t.store.run(runId)).toBeNull();
	});

	test("items() shows the last run, the hold, the waiting count and why auto is blocked", async () => {
		const t = setup({
			entries: [
				{ kind: "stack", ref: "s1", name: "web", git: false, waiting: 2 },
				{
					kind: "container",
					ref: "plex",
					name: "plex",
					git: false,
					waiting: 1,
				},
			],
		});
		t.register();
		const id = await t.auto();
		await t.service.tick();
		await t.settle();
		t.store.hold(id, "held for a reason");
		const view = await t.service.items();
		const web = view.items.find((i) => i.name === "web");
		expect(web?.waiting).toBe(2);
		expect(web?.hold?.reason).toBe("held for a reason");
		expect(web?.last).toMatchObject({ outcome: "updated", summary: "done" });
		expect(web?.autoBlocked).toBeNull();
		expect(view.items.find((i) => i.name === "plex")?.autoBlocked).toBe(
			"Not in a neod stack: notify only",
		);
	});

	test("runs() and run() give the views, newest first", async () => {
		const t = setup();
		t.register();
		const id = await t.auto();
		await t.service.tick();
		await t.settle();
		const runs = t.service.runs({ limit: 10 });
		expect(runs).toHaveLength(1);
		expect(runs[0]).toMatchObject({
			itemId: id,
			itemName: "web",
			kind: "stack",
		});
		expect(t.service.run(runs[0]?.id as string).steps).toEqual([]);
		expect(() =>
			t.service.run("44444444-4444-4444-8444-444444444444"),
		).toThrow();
	});
});

describe("VM items: passwordless sudo", () => {
	const VM_ENTRY: InventoryEntry = {
		kind: "vm",
		ref: "m1",
		name: "debian",
		git: false,
		waiting: 3,
	};
	const NEEDS_CHECK =
		"Set up passwordless sudo for these commands and press Check first";

	function vmSetup(check?: {
		ok: boolean;
		detail: string;
		missing: string[];
		broad?: boolean;
	}) {
		const result = check ?? { ok: true, detail: "all four", missing: [] };
		const checks: string[] = [];
		const t = setup({
			entries: [VM_ENTRY],
			vm: {
				user: (ref) => (ref === "m1" ? "neo" : null),
				check: async (ref) => {
					checks.push(ref);
					return result;
				},
			},
		});
		t.service.registerPipeline("vm", t.pipeline, {
			autoPrecondition: vmAutoPrecondition,
		});
		return { ...t, checks };
	}

	test("auto on a VM without a check is INVALID", async () => {
		const t = vmSetup();
		const id = await t.itemId("debian");
		await expect(
			t.service.setItem({ itemId: id, overrides: { mode: "auto" } }, "user"),
		).rejects.toMatchObject({ code: "INVALID", message: NEEDS_CHECK });
		expect((await t.service.items()).items[0]?.autoBlocked).toBe(NEEDS_CHECK);
	});

	test("auto works after an ok check of the current command lines", async () => {
		const t = vmSetup();
		const id = await t.itemId("debian");
		const result = await t.service.checkVmSudo(id, "user");
		expect(result.ok).toBe(true);
		const view = await t.service.setItem(
			{ itemId: id, overrides: { mode: "auto" } },
			"user",
		);
		expect(view.effective.mode).toBe("auto");
		expect(view.sudoCheck).toMatchObject({ ok: true, hash: VM_AUTO_SUDO_HASH });
	});

	test("a failed check does not let auto through, and the missing lines are in the answer", async () => {
		const t = vmSetup({
			ok: false,
			detail: "sudo does not accept: x",
			missing: ["x"],
		});
		const id = await t.itemId("debian");
		const result = await t.service.checkVmSudo(id, "user");
		expect(result).toEqual({
			ok: false,
			detail: "sudo does not accept: x",
			missing: ["x"],
		});
		await expect(
			t.service.setItem({ itemId: id, overrides: { mode: "auto" } }, "user"),
		).rejects.toMatchObject({ code: "INVALID", message: NEEDS_CHECK });
	});

	test("a check made for other command lines (an older hash) does not count", async () => {
		const t = vmSetup();
		const id = await t.itemId("debian");
		t.store.setSudoCheck(id, {
			at: 1,
			ok: true,
			hash: "0".repeat(64),
			detail: "old",
		});
		await expect(
			t.service.setItem({ itemId: id, overrides: { mode: "auto" } }, "user"),
		).rejects.toMatchObject({ code: "INVALID", message: NEEDS_CHECK });
	});

	test("the check is audited and stored with the time and the current hash", async () => {
		const t = vmSetup();
		const id = await t.itemId("debian");
		t.clock.now = T0 + 5;
		await t.service.checkVmSudo(id, "user");
		expect(t.audits).toContain("user autoupdate.vm-sudo-check ok debian");
		expect(t.store.item(id)?.sudoCheck).toEqual({
			at: T0 + 5,
			ok: true,
			hash: VM_AUTO_SUDO_HASH,
			detail: "all four",
		});
		expect(t.checks).toEqual(["m1"]);
	});

	test("vmSudo gives the account, the snippet for it and the last check", async () => {
		const t = vmSetup();
		const id = await t.itemId("debian");
		expect((await t.service.vmSudo(id)).check).toBeNull();
		await t.service.checkVmSudo(id, "user");
		const info = await t.service.vmSudo(id);
		expect(info.user).toBe("neo");
		expect(info.snippet).toBe(vmSudoersSnippet("neo"));
		expect(info.check).toMatchObject({ ok: true, detail: "all four" });
	});

	test("an account with wider sudo rights than the four lines passes, and the answer, the stored check and vmSudo say it is broad", async () => {
		const t = vmSetup({
			ok: true,
			detail: "all four",
			missing: [],
			broad: true,
		});
		const id = await t.itemId("debian");
		const result = await t.service.checkVmSudo(id, "user");
		expect(result).toMatchObject({ ok: true, broad: true });
		expect(t.store.item(id)?.sudoCheck).toMatchObject({
			ok: true,
			broad: true,
		});
		expect((await t.service.vmSudo(id)).check).toMatchObject({
			ok: true,
			broad: true,
		});
		// wider rights are a warning, never a refusal
		const view = await t.service.setItem(
			{ itemId: id, overrides: { mode: "auto" } },
			"user",
		);
		expect(view.effective.mode).toBe("auto");
	});

	test("vmSudo shows a check of old command lines as not ok, with the reason", async () => {
		const t = vmSetup();
		const id = await t.itemId("debian");
		t.store.setSudoCheck(id, {
			at: 7,
			ok: true,
			hash: "0".repeat(64),
			detail: "old",
		});
		const info = await t.service.vmSudo(id);
		expect(info.check).toMatchObject({ at: 7, ok: false });
		expect(info.check?.detail).toContain("changed");
	});

	test("an item that is not a VM, or an unknown one, is refused", async () => {
		const t = setup({
			entries: [
				{ kind: "stack", ref: "s1", name: "web", git: false, waiting: 0 },
			],
			vm: {
				user: () => "neo",
				check: async () => ({ ok: true, detail: "", missing: [] }),
			},
		});
		const id = await t.itemId("web");
		await expect(t.service.vmSudo(id)).rejects.toMatchObject({
			code: "INVALID",
		});
		await expect(t.service.checkVmSudo(id, "user")).rejects.toMatchObject({
			code: "INVALID",
		});
		await expect(
			t.service.vmSudo("33333333-3333-4333-8333-333333333333"),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test("a VM that is not enrolled for ssh has no account to put the rules into", async () => {
		const t = setup({
			entries: [VM_ENTRY],
			vm: {
				user: () => null,
				check: async () => ({ ok: true, detail: "", missing: [] }),
			},
		});
		const id = await t.itemId("debian");
		await expect(t.service.vmSudo(id)).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		await expect(t.service.checkVmSudo(id, "user")).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
	});
});

describe("a close while the start still settles", () => {
	// the start no longer waits for a Docker that does not answer, so neod can be told to close before this has ended
	test("leaves no timer behind", async () => {
		vi.useFakeTimers();
		let release = () => {};
		const t = setup({
			legacy: () =>
				new Promise<void>((resolve) => {
					release = resolve;
				}),
		});
		const starting = t.service.start();
		await vi.advanceTimersByTimeAsync(0);
		t.service.stop();
		release();
		await starting;
		expect(vi.getTimerCount()).toBe(0);
		vi.useRealTimers();
	});
});
