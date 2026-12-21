import { describe, expect, it, vi } from "vitest";
import { runMigrations } from "../../db/migrate.js";
import { openDb } from "../../db/open.js";
import { JobStore } from "../../jobs/store.js";
import type { ICloudAccount } from "../icloud/account.js";
import { icloudCopyOf } from "./jobs.js";

// The job unit has no memory of the server's jobs; it asks the jobs table, which both share.

const account = (lastRunAt: number | null) =>
	({
		state: () => ({ lastRun: lastRunAt === null ? null : { at: lastRunAt } }),
	}) as unknown as ICloudAccount;

function store() {
	const db = openDb(":memory:");
	runMigrations(db);
	const jobs = new JobStore(db);
	const add = (
		id: string,
		kind: string,
		state?: "running" | "succeeded" | "failed" | "cancelled",
	) => {
		jobs.insert({
			id,
			kind,
			target: null,
			steps: [],
			params: {},
			runner: "in-process",
			now: 1,
		});
		if (state) jobs.update(id, { state }, 2);
	};
	return { jobs, add };
}

describe("whether iCloud is being copied, as a job unit sees it", () => {
	it("is not while no iCloud job is going, and says when the last run ended", () => {
		const { jobs, add } = store();
		add("a", "icloud.sync", "succeeded");
		add("b", "takeout.import", "running");
		expect(icloudCopyOf(account(77), jobs)).toEqual({
			running: false,
			lastRunAt: 77,
			unfinished: false,
		});
	});

	it("is while a sync is queued or running", () => {
		const { jobs, add } = store();
		add("a", "icloud.sync");
		expect(icloudCopyOf(account(null), jobs).running).toBe(true);
	});

	it("is while a test run is going", () => {
		const { jobs, add } = store();
		add("a", "icloud.test", "running");
		expect(icloudCopyOf(account(null), jobs).running).toBe(true);
	});

	it("is while the iCloud folders are being moved", () => {
		const { jobs, add } = store();
		add("a", "icloud.move", "running");
		expect(icloudCopyOf(account(null), jobs).running).toBe(true);
	});

	it("is not known without the jobs table (the caller then only has the last run)", () => {
		expect(icloudCopyOf(account(5))).toEqual({
			running: false,
			lastRunAt: 5,
			unfinished: false,
		});
	});

	// m-5: a photo run that stops leaves the library file of the run before; a report or repair from it would call photos that are
	// in iCloud "only in Google"
	it("is unfinished when the newest photo run that is over did not succeed", () => {
		for (const state of ["failed", "cancelled"] as const) {
			const { jobs, add } = store();
			add("a", "icloud.sync", "succeeded");
			add("b", "icloud.sync", state);
			expect(icloudCopyOf(account(1), jobs).unfinished).toBe(true);
		}
	});

	it("is finished again once a later photo run succeeded, and a run that is still going does not count", () => {
		const { jobs, add } = store();
		add("a", "icloud.sync", "failed");
		add("b", "icloud.sync", "succeeded");
		expect(icloudCopyOf(account(1), jobs).unfinished).toBe(false);
		add("c", "icloud.sync", "running");
		expect(icloudCopyOf(account(1), jobs).unfinished).toBe(false);
	});

	// m-8: the page's poll read every photo run there ever was
	it("reads the newest finished photo run, not the history of the kind", () => {
		const { jobs, add } = store();
		for (let n = 0; n < 150; n += 1)
			add(`s${String(n).padStart(3, "0")}`, "icloud.sync", "succeeded");
		add("z", "icloud.sync", "failed");
		const list = vi.spyOn(jobs, "list");
		expect(icloudCopyOf(account(1), jobs).unfinished).toBe(true);
		// only the active ones are listed (a few rows), never the whole kind
		expect(list.mock.calls.every(([filter]) => filter?.active === true)).toBe(
			true,
		);
		expect(jobs.newestFinal("icloud.sync")?.id).toBe("z");
		expect(jobs.newestFinal("icloud.test")).toBeNull();
	});

	it("is not unfinished before there was any photo run, or for a test run", () => {
		const { jobs, add } = store();
		expect(icloudCopyOf(account(null), jobs).unfinished).toBe(false);
		add("a", "icloud.test", "failed");
		expect(icloudCopyOf(account(null), jobs).unfinished).toBe(false);
	});
});
