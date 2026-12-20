import { afterEach, describe, expect, test, vi } from "vitest";
import type { VulnRequest } from "./queue.js";
import { createVulnSchedule } from "./schedule.js";

const at = (iso: string) => Date.parse(`${iso}Z`);

function setup(opts: {
	now: string;
	lastFull?: string | null;
	dbDownloadedAt?: string | null;
	versionError?: Error;
	gate?: () => boolean;
}) {
	let now = at(opts.now);
	const submitted: VulnRequest[] = [];
	const errors: string[] = [];
	let lastFull = opts.lastFull ? at(opts.lastFull) : null;
	let downloaded = opts.dbDownloadedAt ? at(opts.dbDownloadedAt) : null;
	let versionCalls = 0;
	const schedule = createVulnSchedule({
		clock: () => now,
		zone: "UTC",
		store: { lastFullRunStartedAt: () => lastFull },
		trivy: {
			version: async () => {
				versionCalls += 1;
				if (opts.versionError) throw opts.versionError;
				return {
					version: "0.76.2",
					dbDate: downloaded,
					dbDownloadedAt: downloaded,
				};
			},
		},
		queue: {
			submit: async (r) => {
				submitted.push(r);
				return { jobId: "j", queued: false };
			},
		},
		onError: (what) => errors.push(what),
		tickMs: 1000,
		firstDelayMs: 500,
		...(opts.gate ? { gate: opts.gate } : {}),
	});
	return {
		schedule,
		submitted,
		errors,
		versionCalls: () => versionCalls,
		at: (iso: string) => {
			now = at(iso);
		},
		setLastFull: (iso: string) => {
			lastFull = at(iso);
		},
		setDownloaded: (iso: string) => {
			downloaded = at(iso);
		},
	};
}

const kinds = (s: VulnRequest[]) => s.map((r) => r.kind);

describe("the nightly schedule", () => {
	test("before 02:30 with yesterday's work done, nothing is due", async () => {
		const s = setup({
			now: "2026-11-22T02:29:00",
			lastFull: "2026-11-21T03:00:10",
			dbDownloadedAt: "2026-11-21T02:31:00",
		});
		await s.schedule.tick();
		expect(s.submitted).toEqual([]);
	});

	test("at 02:30 the database is updated, at 03:00 the scan runs, each once", async () => {
		const s = setup({
			now: "2026-11-22T02:30:30",
			lastFull: "2026-11-21T03:00:10",
			dbDownloadedAt: "2026-11-21T02:31:00",
		});
		await s.schedule.tick();
		expect(kinds(s.submitted)).toEqual(["vuln.db.update"]);
		await s.schedule.tick();
		expect(kinds(s.submitted)).toEqual(["vuln.db.update"]);

		s.at("2026-11-22T03:00:30");
		await s.schedule.tick();
		expect(s.submitted.map((r) => [r.kind, r.params])).toEqual([
			["vuln.db.update", {}],
			["vuln.scan", { targets: "all" }],
		]);
		s.at("2026-11-22T03:01:30");
		await s.schedule.tick();
		expect(s.submitted).toHaveLength(2);
	});

	test("a run that failed is not repeated every minute: the slot is spent", async () => {
		const s = setup({
			now: "2026-11-22T03:05:00",
			lastFull: "2026-11-21T03:00:00",
			dbDownloadedAt: "2026-11-22T02:31:00",
		});
		await s.schedule.tick();
		expect(kinds(s.submitted)).toEqual(["vuln.scan"]);
		// the job failed: no run row newer than the slot appears in this fake, and still nothing more is asked
		for (const t of ["03:06", "03:30", "09:00", "20:00"]) {
			s.at(`2026-11-22T${t}:00`);
			await s.schedule.tick();
		}
		expect(kinds(s.submitted)).toEqual(["vuln.scan"]);
		// the next night asks again
		s.at("2026-11-23T03:00:30");
		await s.schedule.tick();
		expect(kinds(s.submitted)).toEqual([
			"vuln.scan",
			"vuln.db.update",
			"vuln.scan",
		]);
	});

	test("a 03:00 missed while neod was down runs once at the next tick, at any hour", async () => {
		const s = setup({
			now: "2026-11-22T14:12:00",
			lastFull: "2026-11-21T03:00:10",
			dbDownloadedAt: "2026-11-21T02:31:00",
		});
		await s.schedule.tick();
		expect(kinds(s.submitted)).toEqual(["vuln.db.update", "vuln.scan"]);
		s.at("2026-11-22T14:13:00");
		await s.schedule.tick();
		expect(s.submitted).toHaveLength(2);
	});

	test("down for days: still one scan and one update, not one per missed night", async () => {
		const s = setup({
			now: "2026-11-22T14:12:00",
			lastFull: "2026-11-18T03:00:10",
			dbDownloadedAt: "2026-11-18T02:31:00",
		});
		await s.schedule.tick();
		await s.schedule.tick();
		expect(kinds(s.submitted)).toEqual(["vuln.db.update", "vuln.scan"]);
	});

	test("a scan that already ran since the planned time is not repeated after a restart", async () => {
		const s = setup({
			now: "2026-11-22T14:12:00",
			lastFull: "2026-11-22T03:00:40",
			dbDownloadedAt: "2026-11-22T02:30:50",
		});
		await s.schedule.tick();
		expect(s.submitted).toEqual([]);
	});

	test("a brand-new install: no database and no scan yet, both are asked, the update first", async () => {
		const s = setup({
			now: "2026-11-22T10:00:00",
			lastFull: null,
			dbDownloadedAt: null,
		});
		await s.schedule.tick();
		expect(kinds(s.submitted)).toEqual(["vuln.db.update", "vuln.scan"]);
	});

	test("the scanner binary is only asked when a slot comes up, not every minute", async () => {
		const s = setup({
			now: "2026-11-22T10:00:00",
			lastFull: "2026-11-22T03:00:10",
			dbDownloadedAt: "2026-11-22T02:31:00",
		});
		for (let i = 0; i < 20; i++) {
			s.at(`2026-11-22T10:${String(i).padStart(2, "0")}:00`);
			await s.schedule.tick();
		}
		expect(s.versionCalls()).toBe(1);
	});

	test("no scanner installed: no update is asked, and nothing is logged as an error", async () => {
		const s = setup({
			now: "2026-11-22T10:00:00",
			lastFull: null,
			dbDownloadedAt: null,
			versionError: new Error("Scanner not installed; run the installer"),
		});
		await s.schedule.tick();
		expect(kinds(s.submitted)).toEqual(["vuln.scan"]);
		expect(s.errors).toEqual([]);
	});

	test("another failure to read the database is reported, and the scan is still asked", async () => {
		const s = setup({
			now: "2026-11-22T10:00:00",
			lastFull: null,
			dbDownloadedAt: null,
			versionError: new Error("disk on fire"),
		});
		await s.schedule.tick();
		expect(s.errors).toEqual(["the vulnerability database check"]);
		expect(kinds(s.submitted)).toEqual(["vuln.scan"]);
	});

	test("a day boundary in another zone is respected", async () => {
		const submitted: VulnRequest[] = [];
		const schedule = createVulnSchedule({
			clock: () => at("2026-11-22T02:10:00"), // 03:10 in Berlin (UTC+1)
			zone: "Europe/Berlin",
			store: { lastFullRunStartedAt: () => at("2026-11-21T02:01:00") },
			trivy: {
				version: async () => ({
					version: "0.76.2",
					dbDate: 1,
					dbDownloadedAt: at("2026-11-22T01:35:00"),
				}),
			},
			queue: {
				submit: async (r) => {
					submitted.push(r);
					return { jobId: "j", queued: false };
				},
			},
			onError: () => {},
		});
		await schedule.tick();
		// 03:00 Berlin is 02:00 UTC: the scan of 02:01 UTC yesterday is older than today's slot
		expect(kinds(submitted)).toEqual(["vuln.scan"]);
	});
});

describe("after an install or an update", () => {
	test("scanTarget asks for a scan of that one target, and repeated asks wait as one", async () => {
		const s = setup({ now: "2026-11-22T10:00:00" });
		await s.schedule.scanTarget("vm", "11111111-1111-4111-8111-111111111111");
		await s.schedule.scanTarget("host", "host");
		expect(s.submitted.map((r) => [r.kind, r.params, r.key])).toEqual([
			[
				"vuln.scan",
				{
					targets: [
						{ kind: "vm", ref: "11111111-1111-4111-8111-111111111111" },
					],
				},
				"scan:vm:11111111-1111-4111-8111-111111111111",
			],
			[
				"vuln.scan",
				{ targets: [{ kind: "host", ref: "host" }] },
				"scan:host:host",
			],
		]);
	});

	test("a queue that throws is reported, not raised", async () => {
		const errors: string[] = [];
		const schedule = createVulnSchedule({
			clock: () => 1,
			zone: "UTC",
			store: { lastFullRunStartedAt: () => null },
			trivy: {
				version: async () => ({
					version: "x",
					dbDate: null,
					dbDownloadedAt: null,
				}),
			},
			queue: {
				submit: async () => {
					throw new Error("queue broke");
				},
			},
			onError: (what) => errors.push(what),
		});
		await schedule.scanTarget("host", "host");
		expect(errors).toEqual(["the scan of host host"]);
		await schedule.tick();
		expect(errors).toContain("the nightly scan");
	});
});

describe("the timer", () => {
	afterEach(() => vi.useRealTimers());

	test("start ticks after the first delay and every interval; stop ends it", async () => {
		vi.useFakeTimers();
		const s = setup({
			now: "2026-11-22T10:00:00",
			lastFull: "2026-11-22T03:00:10",
			dbDownloadedAt: "2026-11-22T02:31:00",
		});
		const tick = vi.spyOn(s.schedule, "tick");
		s.schedule.start();
		s.schedule.start(); // a second start changes nothing
		await vi.advanceTimersByTimeAsync(499);
		expect(tick).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(2);
		expect(tick).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(2000);
		expect(tick.mock.calls.length).toBeGreaterThanOrEqual(3);
		const calls = tick.mock.calls.length;
		s.schedule.stop();
		await vi.advanceTimersByTimeAsync(5000);
		expect(tick.mock.calls.length).toBe(calls);
	});
});

describe("the catch-up gate", () => {
	test("a run missed while neod was down waits for the gate, then happens once", async () => {
		let open = false;
		const s = setup({
			now: "2026-11-22T09:00:00",
			lastFull: "2026-11-20T03:00:10",
			dbDownloadedAt: "2026-11-20T02:31:00",
			gate: () => open,
		});
		await s.schedule.tick();
		expect(s.submitted).toEqual([]);
		expect(s.versionCalls()).toBe(0);
		open = true;
		await s.schedule.tick();
		await s.schedule.tick();
		expect(kinds(s.submitted)).toEqual(["vuln.db.update", "vuln.scan"]);
	});
});
