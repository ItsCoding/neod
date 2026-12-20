import type { JobKind, JobView } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { createVulnQueue, type VulnRequest } from "./queue.js";

function fakeJobs() {
	const active = new Map<string, JobKind>();
	const started: Array<{ kind: JobKind; params: unknown }> = [];
	const listeners = new Set<(view: JobView, params: unknown) => void>();
	let n = 0;
	let failNext = false;
	let delay: Promise<void> | null = null;
	return {
		started,
		active,
		jobs: {
			async start(kind: JobKind, params: unknown) {
				if (delay) await delay;
				if (failNext) {
					failNext = false;
					throw new Error("could not start");
				}
				const id = `job${++n}`;
				active.set(id, kind);
				started.push({ kind, params });
				return { id, kind } as JobView;
			},
			list(filter?: { active?: boolean }) {
				return filter?.active
					? [...active].map(([id, kind]) => ({ id, kind }) as JobView)
					: [];
			},
			onSettled(l: (view: JobView, params: unknown) => void) {
				listeners.add(l);
				return () => listeners.delete(l);
			},
		},
		finish(id: string, kind?: JobKind) {
			const k = kind ?? (active.get(id) as JobKind);
			active.delete(id);
			for (const l of listeners)
				l({ id, kind: k, state: "succeeded" } as JobView, {});
		},
		failNextStart: () => {
			failNext = true;
		},
		slowStart(p: Promise<void>) {
			delay = p;
		},
	};
}

const scan = (key: string): VulnRequest => ({
	kind: "vuln.scan",
	params: { targets: "all" },
	key,
});

describe("the scanner queue", () => {
	test("starts at once when nothing runs", async () => {
		const f = fakeJobs();
		const q = createVulnQueue({ jobs: f.jobs, onError: () => {} });
		expect(await q.submit(scan("a"))).toEqual({ jobId: "job1", queued: false });
		expect(f.started).toHaveLength(1);
		expect(q.busy()).toBe(true);
	});

	test("one job at a time: the second waits and starts when the first ends", async () => {
		const f = fakeJobs();
		const q = createVulnQueue({ jobs: f.jobs, onError: () => {} });
		await q.submit({ kind: "vuln.db.update", params: {}, key: "db" });
		const second = await q.submit(scan("a"));
		const third = await q.submit({
			kind: "vuln.image.check",
			params: { ref: "x", digest: "y" },
			key: "c",
		});
		expect(second).toEqual({ jobId: null, queued: true });
		expect(third.queued).toBe(true);
		expect(f.started.map((s) => s.kind)).toEqual(["vuln.db.update"]);
		expect(q.pending()).toBe(2);

		f.finish("job1");
		await new Promise((r) => setImmediate(r));
		expect(f.started.map((s) => s.kind)).toEqual([
			"vuln.db.update",
			"vuln.scan",
		]);
		expect(q.pending()).toBe(1);

		f.finish("job2");
		await new Promise((r) => setImmediate(r));
		expect(f.started.map((s) => s.kind)).toEqual([
			"vuln.db.update",
			"vuln.scan",
			"vuln.image.check",
		]);
		expect(q.pending()).toBe(0);
		// never two at once
		expect(f.active.size).toBe(1);
	});

	test("the same request twice while waiting is one", async () => {
		const f = fakeJobs();
		const q = createVulnQueue({ jobs: f.jobs, onError: () => {} });
		await q.submit(scan("a"));
		await q.submit(scan("b"));
		await q.submit(scan("b"));
		expect(q.pending()).toBe(1);
	});

	test("requests that arrive together start one job, not two", async () => {
		const f = fakeJobs();
		let open: () => void = () => {};
		f.slowStart(new Promise<void>((r) => (open = r)));
		const q = createVulnQueue({ jobs: f.jobs, onError: () => {} });
		const both = Promise.all([q.submit(scan("a")), q.submit(scan("b"))]);
		open();
		const [a, b] = await both;
		expect([a.queued, b.queued].sort()).toEqual([false, true]);
		expect(f.started).toHaveLength(1);
	});

	test("an end of a job of another kind does not start anything", async () => {
		const f = fakeJobs();
		const q = createVulnQueue({ jobs: f.jobs, onError: () => {} });
		await q.submit(scan("a"));
		await q.submit(scan("b"));
		f.finish("elsewhere", "image.update");
		await new Promise((r) => setImmediate(r));
		expect(f.started).toHaveLength(1);
	});

	test("a start that fails is reported and does not stop the ones behind it", async () => {
		const errors: string[] = [];
		const f = fakeJobs();
		const q = createVulnQueue({
			jobs: f.jobs,
			onError: (what) => errors.push(what),
		});
		await q.submit(scan("a"));
		await q.submit(scan("b"));
		await q.submit({ kind: "vuln.db.update", params: {}, key: "c" });
		f.failNextStart();
		f.finish("job1");
		await new Promise((r) => setImmediate(r));
		await new Promise((r) => setImmediate(r));
		expect(errors).toEqual(["a queued vuln.scan"]);
		expect(f.started.map((s) => s.kind)).toEqual([
			"vuln.scan",
			"vuln.db.update",
		]);
	});

	test("stop drops the waiting requests and stops listening", async () => {
		const f = fakeJobs();
		const q = createVulnQueue({ jobs: f.jobs, onError: () => {} });
		await q.submit(scan("a"));
		await q.submit(scan("b"));
		q.stop();
		expect(q.pending()).toBe(0);
		f.finish("job1");
		await new Promise((r) => setImmediate(r));
		expect(f.started).toHaveLength(1);
	});
});
