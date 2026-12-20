import type { JobView } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { waitForJob } from "./wait.js";

type Listener = (view: JobView) => void;

function fakeJobs(initial: JobView["state"]) {
	const listeners = new Set<Listener>();
	let state = initial;
	const view = (): JobView => ({ id: "job000000001", state }) as JobView;
	return {
		jobs: {
			watch(_id: string, listener: Listener) {
				listeners.add(listener);
				listener(view());
				return () => {
					listeners.delete(listener);
				};
			},
		},
		set(next: JobView["state"]) {
			state = next;
			for (const l of [...listeners]) l(view());
		},
		count: () => listeners.size,
	};
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("waitForJob", () => {
	test("resolves succeeded when the job succeeds", async () => {
		const f = fakeJobs("running");
		const p = waitForJob(f.jobs, "job000000001", { timeoutMs: 1000 });
		f.set("succeeded");
		expect(await p).toBe("succeeded");
		expect(f.count()).toBe(0);
	});

	test("resolves failed for a failed or interrupted job", async () => {
		for (const state of ["failed", "interrupted"] as const) {
			const f = fakeJobs("running");
			const p = waitForJob(f.jobs, "job000000001", { timeoutMs: 1000 });
			f.set(state);
			expect(await p).toBe("failed");
		}
	});

	test("resolves cancelled for a cancelled job", async () => {
		const f = fakeJobs("running");
		const p = waitForJob(f.jobs, "job000000001", { timeoutMs: 1000 });
		f.set("cancelled");
		expect(await p).toBe("cancelled");
	});

	test("resolves timeout and stops watching", async () => {
		const f = fakeJobs("running");
		const p = waitForJob(f.jobs, "job000000001", { timeoutMs: 1000 });
		await vi.advanceTimersByTimeAsync(1000);
		expect(await p).toBe("timeout");
		expect(f.count()).toBe(0);
	});

	test("an abort through the signal resolves cancelled and stops watching", async () => {
		const f = fakeJobs("running");
		const c = new AbortController();
		const p = waitForJob(f.jobs, "job000000001", {
			timeoutMs: 1000,
			signal: c.signal,
		});
		c.abort();
		expect(await p).toBe("cancelled");
		expect(f.count()).toBe(0);
	});

	test("an already aborted signal resolves cancelled at once", async () => {
		const f = fakeJobs("running");
		const c = new AbortController();
		c.abort();
		expect(
			await waitForJob(f.jobs, "job000000001", {
				timeoutMs: 1000,
				signal: c.signal,
			}),
		).toBe("cancelled");
		expect(f.count()).toBe(0);
	});

	test("a job that is already final resolves at once", async () => {
		const f = fakeJobs("succeeded");
		expect(await waitForJob(f.jobs, "job000000001", { timeoutMs: 1000 })).toBe(
			"succeeded",
		);
		expect(f.count()).toBe(0);
	});
});
