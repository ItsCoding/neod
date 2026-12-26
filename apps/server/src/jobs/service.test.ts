import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createHost,
	type JobRunner,
	type JobSnapshot,
	type JobSpec,
} from "@neo/host";
import type { BoxId, JobView } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import {
	readProgress,
	readStatus,
	writeProgress,
	writeStatus,
} from "./files.js";
import { createDiskExportJob } from "./kinds/disk-export.js";
import { createIsoDownloadJob } from "./kinds/iso-download.js";
import { isoUploadJob } from "./kinds/iso-upload.js";
import { createMachineCreateJob } from "./kinds/machine-create.js";
import { createVmBackupJob } from "./kinds/vm-backup.js";
import { createVmRestoreJob } from "./kinds/vm-restore.js";
import {
	defineJob,
	type JobImpl,
	JobService,
	newJobId,
	RESTART_MESSAGE,
} from "./service.js";

let root: string;
const T0 = 1_800_000_000_000;
let now = T0;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neo-jobs-svc-"));
	now = T0;
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

const host = createHost({ NEO_HOST: "mock" });

class FakeRunner implements JobRunner {
	started: JobSpec[] = [];
	cancelled: string[] = [];
	attachResult = new Map<string, JobSnapshot | null>();
	failStart: Error | null = null;
	async start(spec: JobSpec) {
		if (this.failStart) throw this.failStart;
		this.started.push(spec);
	}
	async attach(id: string) {
		return this.attachResult.get(id) ?? null;
	}
	async cancel(id: string) {
		this.cancelled.push(id);
	}
}

const Params = z.object({
	name: z.string().min(1).max(40),
	fail: z.boolean().optional(),
});
type Params = z.infer<typeof Params>;

function gate() {
	let open = () => {};
	const promise = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { promise, open };
}

const ticks = () => new Promise((done) => setImmediate(done));

function makeImpl(
	run: JobImpl<Params>["run"],
	kind: JobImpl<Params>["kind"] = "iso.download",
): JobImpl<Params> {
	return defineJob<Params>({
		kind,
		params: Params,
		steps: () => ["Fetch", "Verify"],
		target: (p) => p.name,
		run,
	});
}

function makeService(
	opts: {
		mode?: "in-process" | "runner";
		runner?: JobRunner;
		db?: ReturnType<typeof openDb>;
		onError?: (error: unknown) => void;
	} = {},
) {
	const db = opts.db ?? openDb(":memory:");
	if (!opts.db) runMigrations(db);
	const service = new JobService({
		db,
		root,
		clock: () => now++,
		mode: opts.mode ?? "in-process",
		runner: opts.runner,
		host,
		entry: ["/usr/bin/node", "/opt/neo/dist/jobs/entry.js"],
		pollMs: 10_000,
		onError: opts.onError,
	});
	return { db, service };
}

describe("JobService start guards", () => {
	test("a guard that gives a reason refuses the start with CONFLICT, writes no row, and can be taken away again", async () => {
		const { service, db } = makeService();
		service.register(makeImpl(async () => ({})) as JobImpl<unknown>);
		let reason: string | null = "busy: a hardware check is running";
		const remove = service.addStartGuard((kind) =>
			kind === "iso.download" ? reason : null,
		);
		await expect(
			service.start("iso.download", { name: "a.iso" }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: "busy: a hardware check is running",
		});
		expect(service.list()).toEqual([]);
		expect(db.$client.prepare("select count(*) as n from job").get()).toEqual({
			n: 0,
		});
		// the guard sees the kind: another kind is not held
		service.register(
			makeImpl(async () => ({}), "image.pull") as JobImpl<unknown>,
		);
		await service.start("image.pull", { name: "x" });
		// no reason, no refusal
		reason = null;
		await service.start("iso.download", { name: "a.iso" });
		reason = "busy: again";
		remove();
		await service.start("iso.download", { name: "b.iso" });
	});

	test("a guard sees the other boxes a job works on, and activeOn lists the active jobs of a box", async () => {
		const { service } = makeService();
		const release = gate();
		const OnBox = Params.extend({ box: z.string().optional() });
		service.register(
			defineJob<z.infer<typeof OnBox>>({
				kind: "machine.create",
				params: OnBox,
				steps: () => ["Make"],
				target: (p) => p.name,
				boxes: (p) => (p.box ? [p.box as BoxId, "local"] : []),
				run: async () => {
					await release.promise;
					return {};
				},
			}) as JobImpl<unknown>,
		);
		const seen: (readonly BoxId[])[] = [];
		service.addStartGuard((_kind, boxes) => {
			seen.push(boxes);
			return null;
		});
		const two = "box-0a1b2c3d" as BoxId;
		const view = await service.start("machine.create", {
			name: "vm",
			box: two,
		});
		await service.start("machine.create", { name: "here" });
		expect(seen).toEqual([[two], []]);
		expect(service.activeOn(two).map((job) => job.id)).toEqual([view.id]);
		expect(service.activeOn("box-99999999" as BoxId)).toEqual([]);
		release.open();
		await ticks();
		await ticks();
		expect(service.activeOn(two)).toEqual([]);
	});
});

describe("JobService: a kind whose boxes() fails", () => {
	test("is counted as on every box by activeOn, and is not started", async () => {
		const { service } = makeService();
		const release = gate();
		let broken = false;
		service.register(
			defineJob<{ name: string }>({
				kind: "machine.create",
				params: Params,
				steps: () => ["Make"],
				target: (p) => p.name,
				boxes: () => {
					if (broken) throw new Error("cannot tell");
					return [];
				},
				run: async () => {
					await release.promise;
					return {};
				},
			}) as JobImpl<unknown>,
		);
		const view = await service.start("machine.create", { name: "vm" });
		broken = true;
		// the running job cannot say where it works: it counts for any box (a check on box 2 waits for it)
		expect(service.activeOn("box-0a1b2c3d" as BoxId).map((j) => j.id)).toEqual([
			view.id,
		]);
		// and a new one is refused, with the guards unable to see where it would work
		await expect(
			service.start("machine.create", { name: "other" }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		release.open();
		await ticks();
		await ticks();
	});
});

describe("JobService in-process", () => {
	test("progress events arrive in order and end succeeded with the result", async () => {
		const { service } = makeService();
		const release = gate();
		service.register(
			makeImpl(async (ctx) => {
				ctx.step(0, "running");
				ctx.progress(10, "Fetching");
				ctx.progress(60, "Fetching more");
				ctx.step(0, "done");
				ctx.step(1, "running");
				await release.promise;
				return { name: ctx.params.name, bytes: 42 };
			}) as JobImpl<unknown>,
		);
		const started = await service.start("iso.download", { name: "a.iso" });
		const seen: JobView[] = [];
		service.watch(started.id, (view) => seen.push(view));
		release.open();
		await ticks();
		await ticks();

		expect(seen.map((v) => [v.state, v.progress])).toEqual([
			["running", 60],
			["succeeded", 100],
		]);
		const final = service.get(started.id) as JobView;
		expect(final.state).toBe("succeeded");
		expect(final.progress).toBe(100);
		expect(final.result).toEqual({ name: "a.iso", bytes: 42 });
		expect(final.target).toBe("a.iso");
		expect(final.steps.map((s) => s.state)).toEqual(["done", "running"]);
		expect(seen.at(-1)?.state).toBe("succeeded");
		// Every event is a snapshot that never goes backwards in time.
		const times = seen.map((v) => v.updatedAt);
		expect(times).toEqual([...times].sort((a, b) => a - b));
		// The job directory has the final word too.
		expect(readStatus(root, started.id)?.state).toBe("succeeded");
		expect(readProgress(root, started.id)?.progress).toBe(60);
	});

	test("progress changes are seen one by one", async () => {
		const { service } = makeService();
		const first = gate();
		const second = gate();
		service.register(
			makeImpl(async (ctx) => {
				ctx.progress(10, "one");
				await first.promise;
				ctx.progress(55.4, "two");
				await second.promise;
				ctx.progress(null, "three");
			}) as JobImpl<unknown>,
		);
		const started = await service.start("iso.download", { name: "a.iso" });
		const seen: Array<[number | null, string]> = [];
		service.watch(started.id, (v) => seen.push([v.progress, v.message]));
		await ticks();
		first.open();
		await ticks();
		second.open();
		await ticks();
		await ticks();
		// The current view at watch time, each update in order (55.4 is stored as 55), then the final state.
		expect(seen).toEqual([
			[10, "one"],
			[55, "two"],
			[null, "three"],
			[100, "three"],
		]);
	});

	test("a failing impl ends failed with its message and no stack", async () => {
		const { service } = makeService();
		service.register(
			makeImpl(async () => {
				throw new Error("disk is full, token=abcd1234efgh");
			}) as JobImpl<unknown>,
		);
		const started = await service.start("iso.download", { name: "a.iso" });
		await ticks();
		const view = service.get(started.id) as JobView;
		expect(view.state).toBe("failed");
		expect(view.message).toBe("disk is full, token=[redacted]");
		expect(JSON.stringify(view)).not.toMatch(/\n\s+at /);
		expect(view.result).toBeNull();
	});

	test("an overlong failure message is cut", async () => {
		const { service } = makeService();
		service.register(
			makeImpl(async () => {
				throw new Error("x".repeat(5000));
			}) as JobImpl<unknown>,
		);
		const started = await service.start("iso.download", { name: "a.iso" });
		await ticks();
		expect(service.get(started.id)?.message.length).toBe(500);
	});

	test("invalid params are INVALID and create no row", async () => {
		const { service } = makeService();
		service.register(makeImpl(async () => {}) as JobImpl<unknown>);
		await expect(
			service.start("iso.download", { name: "" }),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			service.start("iso.download", { name: "a".repeat(41) }),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(service.start("iso.download", null)).rejects.toMatchObject({
			code: "INVALID",
		});
		expect(service.list()).toEqual([]);
	});

	test("an unknown kind is INVALID", async () => {
		const { service } = makeService();
		await expect(service.start("disk.export", {})).rejects.toMatchObject({
			code: "INVALID",
		});
	});

	test("watch yields the current view first", async () => {
		const { service } = makeService();
		const hold = gate();
		service.register(makeImpl(async () => hold.promise) as JobImpl<unknown>);
		const started = await service.start("iso.download", { name: "a.iso" });
		const seen: JobView[] = [];
		const stop = service.watch(started.id, (v) => seen.push(v));
		expect(seen).toHaveLength(1);
		expect(seen[0]?.id).toBe(started.id);
		expect(seen[0]?.state).toBe("running");
		stop();
		hold.open();
		await ticks();
		expect(seen).toHaveLength(1);
		expect(() => service.watch("zzzzzzzzzz99", () => {})).toThrowError(
			expect.objectContaining({ code: "NOT_FOUND" }),
		);
	});

	test("cancel aborts the signal and ends cancelled; a late result changes nothing", async () => {
		const { service } = makeService();
		const hold = gate();
		let aborted = false;
		service.register(
			makeImpl(async (ctx) => {
				ctx.signal.addEventListener("abort", () => {
					aborted = true;
				});
				await hold.promise;
				return { late: true };
			}) as JobImpl<unknown>,
		);
		const started = await service.start("iso.download", { name: "a.iso" });
		await service.cancel(started.id);
		expect(aborted).toBe(true);
		expect(service.get(started.id)?.state).toBe("cancelled");
		hold.open();
		await ticks();
		const view = service.get(started.id) as JobView;
		expect(view.state).toBe("cancelled");
		expect(view.result).toBeNull();
		await expect(service.cancel(started.id)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		await expect(service.cancel("zzzzzzzzzz99")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});

	test("cancel leaves no step showing running: the one that was running failed", async () => {
		const { service } = makeService();
		const hold = gate();
		service.register(
			makeImpl(async (ctx) => {
				ctx.step(0, "done");
				ctx.step(1, "running");
				await hold.promise;
			}) as JobImpl<unknown>,
		);
		const started = await service.start("iso.download", { name: "a.iso" });
		await ticks();
		expect(service.get(started.id)?.steps.map((s) => s.state)).toEqual([
			"done",
			"running",
		]);
		await service.cancel(started.id);
		const view = service.get(started.id) as JobView;
		expect(view.state).toBe("cancelled");
		expect(view.steps.map((s) => s.state)).toEqual(["done", "failed"]);
		hold.open();
	});

	test("cancel of a job in the runner: the steps the unit wrote last count, a running one failed", async () => {
		const runner = new FakeRunner();
		runner.cancel = async (id: string) => {
			// the unit saw the stop, got further than the server's last poll, and wrote its steps before it went
			writeProgress(root, id, {
				progress: null,
				message: "",
				steps: [
					{ label: "Fetch", state: "done" },
					{ label: "Verify", state: "running" },
				],
			});
		};
		const { service } = makeService({ mode: "runner", runner });
		service.register(makeImpl(async () => {}) as JobImpl<unknown>);
		const started = await service.start("iso.download", { name: "a.iso" });
		expect(service.get(started.id)?.steps.map((s) => s.state)).toEqual([
			"pending",
			"pending",
		]);
		await service.cancel(started.id);
		const view = service.get(started.id) as JobView;
		expect(view.state).toBe("cancelled");
		expect(view.steps.map((s) => s.state)).toEqual(["done", "failed"]);
	});

	test("cancel without a progress file falls back to the steps the row has", async () => {
		const runner = new FakeRunner();
		const { service } = makeService({ mode: "runner", runner });
		service.register(makeImpl(async () => {}) as JobImpl<unknown>);
		const started = await service.start("iso.download", { name: "a.iso" });
		runner.attachResult.set(started.id, {
			id: started.id,
			state: "running",
			progress: null,
			message: "",
		});
		writeProgress(root, started.id, {
			progress: null,
			message: "",
			steps: [
				{ label: "Fetch", state: "done" },
				{ label: "Verify", state: "running" },
			],
		});
		await service.poll();
		expect(service.get(started.id)?.steps.map((s) => s.state)).toEqual([
			"done",
			"running",
		]);
		rmSync(join(root, started.id, "progress"));
		await service.cancel(started.id);
		expect(service.get(started.id)?.steps.map((s) => s.state)).toEqual([
			"done",
			"failed",
		]);
	});

	test.each(["failed", "interrupted"] as const)(
		"a job of the runner that ends %s shows the steps the unit wrote last, not those of the last poll",
		async (state) => {
			const runner = new FakeRunner();
			const { service } = makeService({ mode: "runner", runner });
			service.register(makeImpl(async () => {}) as JobImpl<unknown>);
			const started = await service.start("iso.download", { name: "a.iso" });
			writeProgress(root, started.id, {
				progress: null,
				message: "",
				steps: [
					{ label: "Fetch", state: "done" },
					{ label: "Verify", state: "running" },
				],
			});
			if (state === "failed")
				writeStatus(root, started.id, {
					state,
					message: "it broke",
					result: null,
				});
			runner.attachResult.set(started.id, {
				id: started.id,
				state,
				progress: null,
				message: "",
			});

			await service.poll();

			const view = service.get(started.id) as JobView;
			expect(view.state).toBe(state);
			expect(view.steps.map((s) => s.state)).toEqual(["done", "running"]);
		},
	);

	test("list filters by active and kind, newest first", async () => {
		const { service } = makeService();
		const hold = gate();
		service.register(makeImpl(async () => hold.promise) as JobImpl<unknown>);
		service.register(
			makeImpl(async () => {}, "iso.upload") as JobImpl<unknown>,
		);
		const a = await service.start("iso.download", { name: "a.iso" });
		const b = await service.start("iso.upload", { name: "b.iso" });
		await ticks();
		expect(service.list().map((j) => j.id)).toEqual([b.id, a.id]);
		expect(service.list({ active: true }).map((j) => j.id)).toEqual([a.id]);
		expect(service.list({ kind: "iso.upload" }).map((j) => j.id)).toEqual([
			b.id,
		]);
		hold.open();
	});

	test("ids are 12 characters of [a-z0-9] and do not repeat", () => {
		const ids = new Set(Array.from({ length: 500 }, newJobId));
		expect(ids.size).toBe(500);
		for (const id of ids) expect(id).toMatch(/^[a-z0-9]{12}$/);
	});

	test("job files are private", async () => {
		const { service } = makeService();
		service.register(
			makeImpl(async (ctx) => {
				ctx.log("hello");
			}) as JobImpl<unknown>,
		);
		const started = await service.start("iso.download", { name: "a.iso" });
		await ticks();
		expect(statSync(join(root, started.id)).mode & 0o777).toBe(0o700);
		for (const file of ["params.json", "progress", "status", "log"]) {
			const path = join(root, started.id, file);
			if (file === "progress") continue;
			expect(statSync(path).mode & 0o777, file).toBe(0o600);
		}
		expect(readFileSync(join(root, started.id, "log"), "utf8")).toBe("hello\n");
	});

	test("ctx.log redacts what it writes", async () => {
		const { service } = makeService();
		service.register(
			makeImpl(async (ctx) => {
				ctx.log("login with password=hunter2hunter2");
			}) as JobImpl<unknown>,
		);
		const started = await service.start("iso.download", { name: "a.iso" });
		await ticks();
		expect(readFileSync(join(root, started.id, "log"), "utf8")).toBe(
			"login with password=[redacted]\n",
		);
	});

	test("startup marks a job an earlier process left running as interrupted", async () => {
		const first = makeService();
		const hold = gate();
		first.service.register(
			makeImpl(async () => hold.promise) as JobImpl<unknown>,
		);
		const started = await first.service.start("iso.download", {
			name: "a.iso",
		});
		// The process "dies": a new service over the same database.
		const second = makeService({ db: first.db });
		await second.service.startup();
		const view = second.service.get(started.id) as JobView;
		expect(view.state).toBe("interrupted");
		expect(view.message).toBe(RESTART_MESSAGE);
		hold.open();
		await ticks();
		// The old process finishing late changes nothing: the final state is sticky.
		expect(second.service.get(started.id)?.state).toBe("interrupted");
	});

	test("stop marks running jobs interrupted and aborts them", async () => {
		const { service } = makeService();
		let aborted = false;
		service.register(
			makeImpl(async (ctx) => {
				await new Promise<void>((resolve) =>
					ctx.signal.addEventListener("abort", () => {
						aborted = true;
						resolve();
					}),
				);
			}) as JobImpl<unknown>,
		);
		const started = await service.start("iso.download", { name: "a.iso" });
		await service.stop();
		expect(aborted).toBe(true);
		expect(service.get(started.id)?.state).toBe("interrupted");
	});
});

describe("JobService with a runner", () => {
	test("ended() of a runner's job waits until its row is final, and the row then says how it ended", async () => {
		const runner = new FakeRunner();
		const { service } = makeService({ mode: "runner", runner });
		service.register(makeImpl(async () => {}) as JobImpl<unknown>);
		const started = await service.start("iso.download", { name: "a.iso" });
		let ended = false;
		const waiting = service.ended(started.id).then(() => {
			ended = true;
		});
		await ticks();
		expect(ended).toBe(false);
		writeStatus(root, started.id, {
			state: "succeeded",
			message: "done",
			result: null,
		});
		runner.attachResult.set(started.id, {
			id: started.id,
			state: "succeeded",
			progress: 100,
			message: "done",
		});
		await service.poll();
		await waiting;
		expect(service.get(started.id)?.state).toBe("succeeded");
	});

	test("ended() of a job that is final already, or that does not exist, returns at once", async () => {
		const runner = new FakeRunner();
		runner.failStart = new Error("no such program");
		const { service } = makeService({ mode: "runner", runner });
		service.register(makeImpl(async () => {}) as JobImpl<unknown>);
		await expect(
			service.start("iso.download", { name: "a.iso" }),
		).rejects.toThrow();
		const [row] = service.list();
		await service.ended((row as JobView).id);
		await service.ended("00000000-0000-4000-8000-000000000000");
	});

	test("start hands the runner the entry argv and a bare environment", async () => {
		const runner = new FakeRunner();
		const { service } = makeService({ mode: "runner", runner });
		service.register(makeImpl(async () => {}) as JobImpl<unknown>);
		const started = await service.start("iso.download", { name: "a.iso" });
		expect(started.state).toBe("running");
		expect(runner.started).toEqual([
			{
				id: started.id,
				argv: [
					"/usr/bin/node",
					"/opt/neo/dist/jobs/entry.js",
					"iso.download",
					started.id,
				],
				env: { NEO_HOST: "real", NEO_JOBS_DIR: root },
			},
		]);
		expect(
			JSON.parse(readFileSync(join(root, started.id, "params.json"), "utf8")),
		).toEqual({
			name: "a.iso",
		});
	});

	test("the VM driver's switches in neo.env reach the job process (M-9)", async () => {
		vi.stubEnv("NEO_TPM_LIVE_SNAPSHOTS", "1");
		try {
			const runner = new FakeRunner();
			const { service } = makeService({ mode: "runner", runner });
			service.register(makeImpl(async () => {}) as JobImpl<unknown>);
			await service.start("iso.download", { name: "a.iso" });
			expect(runner.started[0]?.env).toEqual({
				NEO_HOST: "real",
				NEO_JOBS_DIR: root,
				NEO_TPM_LIVE_SNAPSHOTS: "1",
			});
		} finally {
			vi.unstubAllEnvs();
		}
	});

	test("a kind that reads untrusted files is started offline, the others are not", async () => {
		const runner = new FakeRunner();
		const { service } = makeService({ mode: "runner", runner });
		service.register(makeImpl(async () => {}) as JobImpl<unknown>);
		service.register({
			...makeImpl(async () => {}, "machine.create"),
			offline: true,
		} as JobImpl<unknown>);
		await service.start("iso.download", { name: "a.iso" });
		await service.start("machine.create", { name: "a.iso" });
		expect(runner.started.map((s) => s.offline)).toEqual([undefined, true]);
	});

	test("whether a stop may signal the job's children is asked of its kind", async () => {
		const runner = new FakeRunner();
		const { service } = makeService({ mode: "runner", runner });
		service.register({
			...makeImpl(async () => {}, "machine.create"),
			signalMainOnly: (p: { name: string }) => p.name === "a",
		} as JobImpl<unknown>);
		await service.start("machine.create", { name: "a" });
		await service.start("machine.create", { name: "b" });
		expect(runner.started.map((s) => s.signalMainOnly)).toEqual([
			true,
			undefined,
		]);
	});

	// a cancel or a shutdown of such a job merges a machine's disks on its way out: polkit and libvirt must still be there
	test("a job that signals its own process only is stopped before what a merge needs at a shutdown", async () => {
		const runner = new FakeRunner();
		const { service } = makeService({ mode: "runner", runner });
		service.register({
			...makeImpl(async () => {}, "machine.create"),
			signalMainOnly: (p: { name: string }) => p.name === "a",
		} as JobImpl<unknown>);
		await service.start("machine.create", { name: "a" });
		await service.start("machine.create", { name: "b" });
		expect(runner.started[0]?.after).toEqual([
			"polkit.service",
			"libvirtd.service",
			"libvirt-guests.service",
		]);
		expect(runner.started[1]).not.toHaveProperty("after");
	});

	// such a job's own order goes by where it runs: a backup of a machine on another box holds up nothing here
	test("a job that signals its own process only and says what it needs is ordered by that alone", async () => {
		const runner = new FakeRunner();
		const { service } = makeService({ mode: "runner", runner });
		service.register({
			...makeImpl(async () => {}, "machine.create"),
			signalMainOnly: () => true,
			stopAfter: () => [],
		} as JobImpl<unknown>);
		await service.start("machine.create", { name: "a" });
		expect(runner.started[0]).toMatchObject({ signalMainOnly: true });
		expect(runner.started[0]?.after ?? []).toEqual([]);
	});

	// a stopped restore puts the machine back through libvirt and neod's helper: both have to be there at a shutdown
	test("a restore is stopped before what its undo needs at a shutdown, and its programs are told to stop too", async () => {
		const runner = new FakeRunner();
		const { service } = makeService({ mode: "runner", runner });
		service.register(createVmRestoreJob() as JobImpl<unknown>);
		await service.start("vm.restore", {
			backupId: "abcdefabcdef",
			dir: "/mnt/neo/nas/neo-backups/vms/web/abcdefabcdef",
			mode: "new",
			name: "web",
			uuid: "00000000-0000-4000-8000-000000000001",
		});
		expect(runner.started[0]?.after).toEqual([
			"polkit.service",
			"libvirtd.service",
			"libvirt-guests.service",
			"neo-helper.service",
		]);
		expect(runner.started[0]).not.toHaveProperty("signalMainOnly");
	});

	// an undo on another box goes through that box's libvirt: this server's guests are not held up while it waits for the box
	test.each([
		["vm.restore", createVmRestoreJob],
		["machine.create", createMachineCreateJob],
		["disk.export", createDiskExportJob],
		["vm.backup", createVmBackupJob],
		["iso.download", createIsoDownloadJob],
		["iso.upload", () => isoUploadJob],
	])(
		"%s is stopped before what its undo needs, on this server only",
		(_kind, create) => {
			const job = create() as JobImpl<unknown>;
			expect(job.stopAfter?.({})).toEqual([
				"polkit.service",
				"libvirtd.service",
				"libvirt-guests.service",
				"neo-helper.service",
			]);
			expect(job.stopAfter?.({ box: "box-00000b02" })).toEqual([]);
		},
	);

	test("a stop timeout and the step delay are handed to the runner", async () => {
		vi.stubEnv("NEO_JOB_STEP_DELAY_MS", "15000");
		try {
			const runner = new FakeRunner();
			const { service } = makeService({ mode: "runner", runner });
			service.register({
				...makeImpl(async () => {}, "machine.create"),
				stopTimeoutSec: 600,
			} as JobImpl<unknown>);
			await service.start("machine.create", { name: "a" });
			expect(runner.started[0]?.stopTimeoutSec).toBe(600);
			expect(runner.started[0]?.env?.NEO_JOB_STEP_DELAY_MS).toBe("15000");
		} finally {
			vi.unstubAllEnvs();
		}
	});

	test("the directories a job writes outside the state directory are handed to the runner", async () => {
		const runner = new FakeRunner();
		const { service } = makeService({ mode: "runner", runner });
		service.register({
			...makeImpl(async () => {}, "machine.create"),
			readWritePaths: () => ["/srv/nas"],
		} as JobImpl<unknown>);
		service.register(makeImpl(async () => {}) as JobImpl<unknown>);
		await service.start("machine.create", { name: "a" });
		await service.start("iso.download", { name: "b.iso" });
		expect(runner.started[0]?.readWritePaths).toEqual(["/srv/nas"]);
		expect(runner.started[1]).not.toHaveProperty("readWritePaths");
	});

	test("a hostile step delay is not handed on", async () => {
		vi.stubEnv("NEO_JOB_STEP_DELAY_MS", "1; rm -rf /");
		try {
			const runner = new FakeRunner();
			const { service } = makeService({ mode: "runner", runner });
			service.register(makeImpl(async () => {}) as JobImpl<unknown>);
			await service.start("iso.download", { name: "a.iso" });
			expect(runner.started[0]?.env).not.toHaveProperty(
				"NEO_JOB_STEP_DELAY_MS",
			);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	test("the poll does not settle a job whose unit is still being stopped: the row turns cancelled when the stop is over", async () => {
		const runner = new FakeRunner();
		const stopping = gate();
		runner.cancel = async (id: string) => {
			// like SystemdRunner: the status is claimed first, the unit is still undoing while systemctl waits
			writeStatus(root, id, {
				state: "failed",
				message: "cancelled",
				result: null,
			});
			await stopping.promise;
		};
		const { service } = makeService({ mode: "runner", runner });
		service.register(makeImpl(async () => {}) as JobImpl<unknown>);
		const started = await service.start("iso.download", { name: "a.iso" });
		const cancelling = service.cancel(started.id);
		await ticks();
		await service.poll();
		expect(service.get(started.id)?.state).toBe("running");
		stopping.open();
		await cancelling;
		expect(service.get(started.id)?.state).toBe("cancelled");
	});

	test("the poll leaves a job alone while its unit is being started: a unit that is not there yet is not an interrupted job", async () => {
		const runner = new FakeRunner();
		const starting = gate();
		runner.start = async (spec: JobSpec) => {
			// like SystemdRunner: systemd-run takes a moment, and `systemctl show` finds no unit until it is through
			await starting.promise;
			runner.started.push(spec);
			runner.attachResult.set(spec.id, {
				id: spec.id,
				state: "running",
				progress: null,
				message: "",
			});
		};
		const { service } = makeService({ mode: "runner", runner });
		service.register(makeImpl(async () => {}) as JobImpl<unknown>);
		const pending = service.start("iso.download", { name: "a.iso" });
		await ticks();
		await service.poll();
		// a restart of neod now would leave the job without its unit
		expect(service.cutByRestart()).toMatchObject([{ kind: "iso.download" }]);
		starting.open();
		const started = await pending;
		expect(started.state).toBe("running");
		expect(service.cutByRestart()).toEqual([]);
		await service.poll();
		expect(service.get(started.id)?.state).toBe("running");
	});

	test("activeParams lists the parameters of the active jobs of one kind only", async () => {
		const runner = new FakeRunner();
		const { service } = makeService({ mode: "runner", runner });
		service.register(makeImpl(async () => {}) as JobImpl<unknown>);
		service.register(
			makeImpl(async () => {}, "machine.create") as JobImpl<unknown>,
		);
		await service.start("iso.download", { name: "a.iso" });
		const mine = await service.start("machine.create", { name: "box" });
		expect(service.activeParams("machine.create")).toEqual([
			{ id: mine.id, params: { name: "box" } },
		]);
	});

	test("ended() waits for a job of this process to return, also after a cancel flipped its row", async () => {
		const { service } = makeService();
		const undoing = gate();
		service.register(
			makeImpl(async (ctx) => {
				await new Promise<void>((resolve) =>
					ctx.signal.addEventListener("abort", () => resolve()),
				);
				await undoing.promise;
				throw new Error("cancelled");
			}),
		);
		const started = await service.start("iso.download", { name: "a.iso" });
		await service.cancel(started.id);
		expect(service.get(started.id)?.state).toBe("cancelled");
		let ended = false;
		const waiting = service.ended(started.id).then(() => {
			ended = true;
		});
		await ticks();
		expect(ended).toBe(false);
		undoing.open();
		await waiting;
		expect(ended).toBe(true);
	});

	test("a runner that cannot start fails the job and the call", async () => {
		const runner = new FakeRunner();
		runner.failStart = new Error("no such program");
		const { service } = makeService({ mode: "runner", runner });
		service.register(makeImpl(async () => {}) as JobImpl<unknown>);
		await expect(
			service.start("iso.download", { name: "a.iso" }),
		).rejects.toThrow("no such program");
		const [row] = service.list();
		expect(row?.state).toBe("failed");
		expect(row?.message).toBe("no such program");
	});

	test("startup records a job the runner reports succeeded as succeeded", async () => {
		const runner = new FakeRunner();
		const first = makeService({ mode: "runner", runner });
		first.service.register(makeImpl(async () => {}) as JobImpl<unknown>);
		const started = await first.service.start("iso.download", {
			name: "a.iso",
		});
		// neo restarts while the job finishes.
		writeStatus(root, started.id, {
			state: "succeeded",
			message: "all done",
			result: { bytes: 7 },
		});
		runner.attachResult.set(started.id, {
			id: started.id,
			state: "succeeded",
			progress: 100,
			message: "all done",
		});
		const second = makeService({ mode: "runner", runner, db: first.db });
		await second.service.startup();
		const view = second.service.get(started.id) as JobView;
		expect(view.state).toBe("succeeded");
		expect(view.progress).toBe(100);
		expect(view.message).toBe("all done");
		expect(view.result).toEqual({ bytes: 7 });
		await second.service.stop();
	});

	test("startup records a failed job as failed, never as interrupted, and keeps cancelled", async () => {
		const runner = new FakeRunner();
		const first = makeService({ mode: "runner", runner });
		first.service.register(makeImpl(async () => {}) as JobImpl<unknown>);
		const failed = await first.service.start("iso.download", { name: "a.iso" });
		const cancelled = await first.service.start("iso.download", {
			name: "b.iso",
		});
		writeStatus(root, failed.id, {
			state: "failed",
			message: "boom",
			result: null,
		});
		writeStatus(root, cancelled.id, {
			state: "failed",
			message: "cancelled",
			result: null,
		});
		const second = makeService({ mode: "runner", runner, db: first.db });
		await second.service.startup();
		expect(second.service.get(failed.id)).toMatchObject({
			state: "failed",
			message: "boom",
		});
		expect(second.service.get(cancelled.id)?.state).toBe("cancelled");
		await second.service.stop();
	});

	// a neo that restarts during a cancel finds the status written while the unit still undoes (merges a machine's disks)
	test("a cancelled job stays running as long as the runner says its unit works", async () => {
		const runner = new FakeRunner();
		const first = makeService({ mode: "runner", runner });
		first.service.register(makeImpl(async () => {}) as JobImpl<unknown>);
		const job = await first.service.start("iso.download", { name: "a.iso" });
		writeStatus(root, job.id, {
			state: "failed",
			message: "cancelled",
			result: null,
		});
		const says = (state: JobSnapshot["state"]) =>
			runner.attachResult.set(job.id, {
				id: job.id,
				state,
				progress: null,
				message: "",
			});
		says("running");
		const second = makeService({ mode: "runner", runner, db: first.db });
		await second.service.startup();
		expect(second.service.get(job.id)?.state).toBe("running");
		says("failed");
		await second.service.poll();
		expect(second.service.get(job.id)?.state).toBe("cancelled");
		await second.service.stop();
	});

	test("startup marks an unknown job interrupted", async () => {
		const runner = new FakeRunner();
		const first = makeService({ mode: "runner", runner });
		first.service.register(makeImpl(async () => {}) as JobImpl<unknown>);
		const lost = await first.service.start("iso.download", { name: "a.iso" });
		const gone = await first.service.start("iso.download", { name: "b.iso" });
		runner.attachResult.set(gone.id, {
			id: gone.id,
			state: "interrupted",
			progress: null,
			message: "process ended",
		});
		const second = makeService({ mode: "runner", runner, db: first.db });
		await second.service.startup();
		for (const id of [lost.id, gone.id]) {
			expect(second.service.get(id)).toMatchObject({
				state: "interrupted",
				message: RESTART_MESSAGE,
			});
		}
		await second.service.stop();
	});

	test("a status written between the first read and the runner's answer settles the job as finished", async () => {
		const first = makeService({ mode: "runner", runner: new FakeRunner() });
		first.service.register(makeImpl(async () => {}) as JobImpl<unknown>);
		const started = await first.service.start("iso.download", {
			name: "a.iso",
		});
		// The job ends after the service read its files and before the unit state is read: the runner says
		// "interrupted", but the status file is there by then.
		const racing = new FakeRunner();
		racing.attach = async (id: string) => {
			writeStatus(root, id, {
				state: "succeeded",
				message: "all done",
				result: { bytes: 9 },
			});
			return { id, state: "interrupted", progress: null, message: "gone" };
		};
		const second = makeService({
			mode: "runner",
			runner: racing,
			db: first.db,
		});
		await second.service.startup();
		expect(second.service.get(started.id)).toMatchObject({
			state: "succeeded",
			result: { bytes: 9 },
		});
		await second.service.stop();
	});

	test("one job whose runner state cannot be read does not stop the server from starting", async () => {
		const first = makeService({ mode: "runner", runner: new FakeRunner() });
		first.service.register(makeImpl(async () => {}) as JobImpl<unknown>);
		const stuck = await first.service.start("iso.download", { name: "a.iso" });
		const fine = await first.service.start("iso.download", { name: "b.iso" });
		const broken = new FakeRunner();
		broken.attach = async (id: string) => {
			if (id === stuck.id) throw new Error("systemctl is not answering");
			return { id, state: "running", progress: 5, message: "working" };
		};
		const errors: unknown[] = [];
		const second = makeService({
			mode: "runner",
			runner: broken,
			db: first.db,
			onError: (e) => errors.push(e),
		});
		await second.service.startup();
		expect(errors).toHaveLength(1);
		expect(second.service.get(stuck.id)?.state).toBe("running");
		expect(second.service.get(fine.id)?.state).toBe("running");
		await second.service.stop();
	});

	test("startup keeps a job the runner still sees running, and a poll follows its files", async () => {
		const runner = new FakeRunner();
		const first = makeService({ mode: "runner", runner });
		first.service.register(makeImpl(async () => {}) as JobImpl<unknown>);
		const started = await first.service.start("iso.download", {
			name: "a.iso",
		});
		runner.attachResult.set(started.id, {
			id: started.id,
			state: "running",
			progress: null,
			message: "",
		});
		const second = makeService({ mode: "runner", runner, db: first.db });
		await second.service.startup();
		expect(second.service.get(started.id)?.state).toBe("running");

		const seen: JobView[] = [];
		second.service.watch(started.id, (v) => seen.push(v));
		writeProgress(root, started.id, {
			progress: 40,
			message: "Fetching",
			steps: [
				{ label: "Fetch", state: "running" },
				{ label: "Verify", state: "pending" },
			],
		});
		await second.service.poll();
		expect(second.service.get(started.id)).toMatchObject({
			state: "running",
			progress: 40,
			message: "Fetching",
		});
		const before = seen.length;
		await second.service.poll();
		expect(seen.length).toBe(before);

		// The process vanishes without a status.
		runner.attachResult.set(started.id, {
			id: started.id,
			state: "interrupted",
			progress: 40,
			message: "The job process ended without a result",
		});
		await second.service.poll();
		expect(second.service.get(started.id)).toMatchObject({
			state: "interrupted",
			message: "The job process ended without a result",
		});
		await second.service.stop();
	});

	test("cancel goes through the runner", async () => {
		const runner = new FakeRunner();
		const { service } = makeService({ mode: "runner", runner });
		service.register(makeImpl(async () => {}) as JobImpl<unknown>);
		const started = await service.start("iso.download", { name: "a.iso" });
		await service.cancel(started.id);
		expect(runner.cancelled).toEqual([started.id]);
		expect(service.get(started.id)?.state).toBe("cancelled");
	});

	test("the runner mode needs a runner", () => {
		expect(() => makeService({ mode: "runner" })).toThrow(/JobRunner/);
	});
});

describe("JobService with an inProcess kind while the service uses a runner", () => {
	const inProcessImpl = (
		run: JobImpl<Params>["run"],
		kind: JobImpl<Params>["kind"] = "machine.create",
	) => ({ ...makeImpl(run, kind), inProcess: true }) as JobImpl<unknown>;

	test("it runs inside this process and never reaches the runner; the other kinds still do", async () => {
		const runner = new FakeRunner();
		const { service } = makeService({ mode: "runner", runner });
		let ranHere = false;
		service.register(
			inProcessImpl(async (ctx) => {
				ranHere = true;
				ctx.log("hello");
				return { done: true };
			}),
		);
		service.register(makeImpl(async () => {}) as JobImpl<unknown>);
		const here = await service.start("machine.create", { name: "x" });
		await service.ended(here.id);
		const there = await service.start("iso.download", { name: "a.iso" });
		expect(ranHere).toBe(true);
		expect(service.get(here.id)).toMatchObject({
			state: "succeeded",
			result: { done: true },
		});
		expect(runner.started.map((s) => s.id)).toEqual([there.id]);
		expect(service.logLines(here.id, 0, 10, true).lines).toEqual(["hello"]);
	});

	test("the poll and a cancel treat it as an in-process job", async () => {
		const runner = new FakeRunner();
		const { service } = makeService({ mode: "runner", runner });
		let aborted = false;
		service.register(
			inProcessImpl(async (ctx) => {
				await new Promise<void>((resolve) =>
					ctx.signal.addEventListener("abort", () => {
						aborted = true;
						resolve();
					}),
				);
			}),
		);
		const started = await service.start("machine.create", { name: "x" });
		await service.poll();
		expect(service.get(started.id)?.state).toBe("running");
		await service.cancel(started.id);
		expect(aborted).toBe(true);
		expect(runner.cancelled).toEqual([]);
		expect(service.get(started.id)?.state).toBe("cancelled");
	});

	test("a restart marks a running one interrupted, and stop does the same", async () => {
		const runner = new FakeRunner();
		const first = makeService({ mode: "runner", runner });
		const hold = gate();
		first.service.register(inProcessImpl(async () => hold.promise));
		const started = await first.service.start("machine.create", {
			name: "x",
		});
		// The process "dies": a new service over the same database. A runner job would be asked about; this one is just gone.
		const second = makeService({ db: first.db, mode: "runner", runner });
		await second.service.startup();
		expect(second.service.get(started.id)).toMatchObject({
			state: "interrupted",
			message: RESTART_MESSAGE,
		});
		hold.open();
		await ticks();

		const third = makeService({ mode: "runner", runner });
		third.service.register(inProcessImpl(async () => new Promise(() => {})));
		const running = await third.service.start("machine.create", { name: "y" });
		await third.service.stop();
		expect(third.service.get(running.id)?.state).toBe("interrupted");
	});
});

describe("JobService.onSettled", () => {
	test("is called once per job that ends, with its state and parameters, and stops when asked", async () => {
		const { service } = makeService();
		service.register(
			makeImpl(async (ctx) => {
				if (ctx.params.fail) throw new Error("boom");
			}) as JobImpl<unknown>,
		);
		const seen: Array<[string, string, unknown]> = [];
		const stop = service.onSettled((view, params) =>
			seen.push([view.id, view.state, params]),
		);
		const ok = await service.start("iso.download", { name: "a" });
		await service.ended(ok.id);
		const bad = await service.start("iso.download", { name: "b", fail: true });
		await service.ended(bad.id);
		expect(seen).toEqual([
			[ok.id, "succeeded", { name: "a" }],
			[bad.id, "failed", { name: "b", fail: true }],
		]);
		stop();
		const later = await service.start("iso.download", { name: "c" });
		await service.ended(later.id);
		expect(seen).toHaveLength(2);
	});

	test("a cancel is reported once, and a throwing listener does not break the job", async () => {
		const errors: unknown[] = [];
		const { service } = makeService({ onError: (e) => errors.push(e) });
		const hold = gate();
		service.register(makeImpl(() => hold.promise) as JobImpl<unknown>);
		const states: string[] = [];
		service.onSettled(() => {
			throw new Error("listener bug");
		});
		service.onSettled((view) => states.push(view.state));
		const started = await service.start("iso.download", { name: "a" });
		await service.cancel(started.id);
		hold.open();
		await service.ended(started.id);
		expect(states).toEqual(["cancelled"]);
		expect(errors).toHaveLength(1);
	});
});

// I-5: the key of a box (a credentials file nobody read, the folders of an ssh key a killed process could not shred) does not outlive the job.
describe("the key of a box does not outlive a job", () => {
	const keyFiles = (id: string) => {
		const dir = join(root, id);
		mkdirSync(join(dir, "neo-box-AbC123"), { recursive: true });
		writeFileSync(join(dir, "neo-box-AbC123", "id"), "PRIVATE KEY");
		writeFileSync(join(dir, "boxes.json"), "[]");
		writeFileSync(join(dir, "note.txt"), "stays");
		return dir;
	};

	test("a job that ends (the runner reports its status) has them removed, and nothing else", async () => {
		const runner = new FakeRunner();
		const { service } = makeService({ mode: "runner", runner });
		service.register(makeImpl(async () => {}) as JobImpl<unknown>);
		const started = await service.start("iso.download", { name: "a.iso" });
		const dir = keyFiles(started.id);
		writeStatus(root, started.id, {
			state: "failed",
			message: "boom",
			result: null,
		});
		await service.poll();
		expect(service.get(started.id)?.state).toBe("failed");
		expect(existsSync(join(dir, "neo-box-AbC123"))).toBe(false);
		expect(existsSync(join(dir, "boxes.json"))).toBe(false);
		expect(readFileSync(join(dir, "note.txt"), "utf8")).toBe("stays");
	});

	test("at the start a job that is over (the server died before it ran) is swept, a job that is running is not", async () => {
		const runner = new FakeRunner();
		const first = makeService({ mode: "runner", runner });
		first.service.register(makeImpl(async () => {}) as JobImpl<unknown>);
		const gone = await first.service.start("iso.download", { name: "a.iso" });
		const live = await first.service.start("iso.download", { name: "b.iso" });
		const goneDir = keyFiles(gone.id);
		const liveDir = keyFiles(live.id);
		// the unit of `live` is still there; `gone` has no unit and no status
		runner.attachResult.set(live.id, {
			id: live.id,
			state: "running",
			progress: null,
			message: "",
		});
		const second = makeService({ mode: "runner", runner, db: first.db });
		await second.service.startup();
		expect(second.service.get(gone.id)?.state).toBe("interrupted");
		expect(second.service.get(live.id)?.state).toBe("running");
		expect(existsSync(join(goneDir, "neo-box-AbC123"))).toBe(false);
		expect(existsSync(join(goneDir, "boxes.json"))).toBe(false);
		expect(existsSync(join(liveDir, "neo-box-AbC123"))).toBe(true);
		expect(existsSync(join(liveDir, "boxes.json"))).toBe(true);
		await second.service.stop();
	});

	// Not part of startup(): the server's start-up (startup.ts) calls this once, after the rows are settled.
	test("the start-up walk sweeps a folder of a job that is over, leaves a running job alone, and leaves a folder with no row that was written to a moment ago", async () => {
		const runner = new FakeRunner();
		const { service } = makeService({ mode: "runner", runner });
		service.register(makeImpl(async () => {}) as JobImpl<unknown>);
		const over = await service.start("iso.download", { name: "a.iso" });
		writeStatus(root, over.id, { state: "failed", message: "x", result: null });
		await service.poll();
		const live = await service.start("iso.download", { name: "b.iso" });
		// a process that was killed left its key behind in the folder of the finished job
		const overDir = keyFiles(over.id);
		const liveDir = keyFiles(live.id);
		// a folder the database does not know (it was restored while that job ran): one written a moment ago, one an hour old
		const busy = "b".repeat(12);
		const forgotten = "d".repeat(12);
		const busyDir = keyFiles(busy);
		const forgottenDir = keyFiles(forgotten);
		const old = new Date(Date.now() - 3_600_000);
		for (const name of readdirSync(forgottenDir))
			utimesSync(join(forgottenDir, name), old, old);
		utimesSync(forgottenDir, old, old);
		service.sweepFinishedJobSecrets();
		expect(existsSync(join(overDir, "neo-box-AbC123"))).toBe(false);
		expect(existsSync(join(liveDir, "neo-box-AbC123"))).toBe(true);
		expect(existsSync(join(busyDir, "neo-box-AbC123"))).toBe(true);
		expect(existsSync(join(forgottenDir, "neo-box-AbC123"))).toBe(false);
	});

	test("an error of the walk goes to onError and does not throw", () => {
		const errors: unknown[] = [];
		const { service } = makeService({ onError: (e) => errors.push(e) });
		rmSync(root, { recursive: true, force: true });
		expect(() => service.sweepFinishedJobSecrets()).not.toThrow();
		expect(errors).toHaveLength(1);
		mkdirSync(root, { recursive: true });
	});
});
