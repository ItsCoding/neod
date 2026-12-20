import type { RunScriptOptions, RunScriptResult } from "@neo/host";
import { type Machine, NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import {
	answerWith,
	BASE_ANSWER,
	HELD_BACK_SIMULATE,
	SECURITY_SIMULATE,
} from "./test-answers.js";
import { createVmCollector, type VmCollectorDeps } from "./vm-collect.js";
import { VM_COLLECT_SCRIPT } from "./vm-parse.js";
import { createVmStore } from "./vm-store.js";

const ID1 = "11111111-1111-4111-8111-111111111111";
const ID2 = "22222222-2222-4222-8222-222222222222";
const ID3 = "33333333-3333-4333-8333-333333333333";

const machine = (
	over: Partial<Machine> & { id: string; name: string },
): Machine =>
	({
		title: null,
		managed: true,
		preset: null,
		os: { family: "linux", label: "Debian" },
		state: "running",
		pausedReason: null,
		busy: null,
		vcpus: 2,
		memoryMiB: 2048,
		maxMemoryMiB: 2048,
		diskCapacityBytes: 1,
		diskAllocationBytes: 1,
		ip: "192.168.1.50",
		ipSource: "lease",
		autostart: false,
		firmware: "uefi",
		tpm: false,
		startedAt: 1,
		stoppedAt: null,
		cpuPercent: null,
		memoryUsedMiB: null,
		...over,
	}) as Machine;

type Script = (options: RunScriptOptions) => Promise<RunScriptResult>;

/** A terminal driver whose machines answer with `answer(target)`, line by line like the real one. */
function fakeTerminal(answer: (target: string) => string | Error) {
	const calls: RunScriptOptions[] = [];
	const run: Script = async (options) => {
		calls.push(options);
		const out = answer(options.target ?? "host");
		if (out instanceof Error) throw out;
		for (const line of out.split("\n")) options.onLine?.(line);
		return { code: 0, stdout: "", stderr: "" };
	};
	return { terminal: { runScript: run }, calls };
}

function setup(
	machines: Machine[],
	answer: (target: string) => string | Error,
	over: Partial<VmCollectorDeps> = {},
) {
	const db = openDb(":memory:");
	runMigrations(db);
	const store = createVmStore(db);
	const { terminal, calls } = fakeTerminal(answer);
	let now = 1_000_000;
	const enrolled = new Set(machines.map((m) => m.id));
	const collector = createVmCollector({
		store,
		terminal,
		machines: () => machines,
		isEnrolled: (id) => enrolled.has(id),
		clock: () => now,
		...over,
	});
	return {
		db,
		store,
		collector,
		calls,
		enrolled,
		advance: (ms: number) => {
			now += ms;
		},
	};
}

const dbs: Array<{ $client: { close(): void } }> = [];
afterEach(() => {
	for (const db of dbs.splice(0)) db.$client.close();
	vi.useRealTimers();
});
const track = <T extends { db: { $client: { close(): void } } }>(s: T): T => {
	dbs.push(s.db);
	return s;
};

describe("coverage", () => {
	test.each([
		[
			"not enrolled",
			{ id: ID1, name: "a" },
			{ unenrol: true },
			"not enrolled",
			"enrol",
		],
		[
			"stopped",
			{ id: ID1, name: "a", state: "stopped" as const },
			{},
			"stopped",
			"start",
		],
		["no address", { id: ID1, name: "a", ip: null }, {}, "no address", null],
		[
			"a Windows guest",
			{
				id: ID1,
				name: "a",
				os: { family: "windows" as const, label: "Windows 11" },
			},
			{},
			"Windows guest",
			null,
		],
	])(
		"%s is not covered, without a connection",
		async (_n, m, opts, reason, action) => {
			const s = track(setup([machine(m)], () => BASE_ANSWER));
			if ((opts as { unenrol?: boolean }).unenrol) s.enrolled.delete(ID1);
			const view = await s.collector.collect(ID1);
			expect(view).toMatchObject({
				coverage: "not-covered",
				reason,
				updates: [],
			});
			expect(s.collector.coverage(machine(m)).action).toBe(action);
			expect(s.calls).toHaveLength(0);
		},
	);

	test("I-A3: `enrolled` is about the machine, not about its state: stopped, or without an address, it stays enrolled; Windows and unenrolled never are", () => {
		const s = track(
			setup([machine({ id: ID1, name: "a" })], () => BASE_ANSWER),
		);
		const m = (over: Partial<Machine>) =>
			machine({ id: ID1, name: "a", ...over });
		expect(s.collector.enrolled(m({}))).toBe(true);
		expect(s.collector.enrolled(m({ state: "stopped" }))).toBe(true);
		expect(s.collector.enrolled(m({ ip: null }))).toBe(true);
		expect(
			s.collector.enrolled(
				m({ os: { family: "windows" as const, label: "Windows 11" } }),
			),
		).toBe(false);
		s.enrolled.delete(ID1);
		expect(s.collector.enrolled(m({}))).toBe(false);
	});

	test("a guest that is not Debian-based is not covered, after one look", async () => {
		const alpine = BASE_ANSWER.replace("ID=debian", "ID=alpine");
		const s = track(setup([machine({ id: ID1, name: "a" })], () => alpine));
		const view = await s.collector.collect(ID1);
		expect(view).toMatchObject({
			coverage: "not-covered",
			reason: "not a Debian-based guest",
			updates: [],
		});
		expect(s.store.dpkgStatus(ID1)).toBeNull();
	});

	test("an unknown machine is NOT_FOUND", async () => {
		const s = track(setup([], () => BASE_ANSWER));
		await expect(s.collector.collect(ID1)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});
});

describe("collect", () => {
	test("runs the fixed script as the machine's terminal target, with a 60 s limit", async () => {
		const s = track(
			setup([machine({ id: ID1, name: "web-vm" })], () => BASE_ANSWER),
		);
		await s.collector.collect(ID1);
		expect(s.calls).toHaveLength(1);
		expect(s.calls[0]).toMatchObject({
			target: "web-vm",
			script: VM_COLLECT_SCRIPT,
			timeoutMs: 60_000,
		});
		expect(s.calls[0]?.args).toBeUndefined();
		expect(s.calls[0]?.stdin).toBeUndefined();
	});

	test("an answer with security updates is stored and shown", async () => {
		const s = track(
			setup([machine({ id: ID1, name: "a" })], () =>
				answerWith({
					lists: "newest=1000\nnow=4600\n",
					simulate: SECURITY_SIMULATE,
					reboot: "yes\n",
				}),
			),
		);
		const view = await s.collector.collect(ID1);
		expect(view).toMatchObject({
			coverage: "ok",
			reason: null,
			collectedAt: 1_000_000,
			listsAgeMs: 3_600_000,
			rebootRequired: true,
		});
		expect(view.updates.map((u) => u.name)).toEqual([
			"libssl3t64",
			"openssh-server",
		]);
		expect(s.store.get(ID1)?.osRelease?.ID).toBe("debian");
		expect(s.store.dpkgStatus(ID1)?.toString()).toMatch(/^Package: adduser/);
	});

	test("held back packages do not count as updates", async () => {
		const s = track(
			setup([machine({ id: ID1, name: "a" })], () =>
				answerWith({ simulate: HELD_BACK_SIMULATE }),
			),
		);
		expect((await s.collector.collect(ID1)).updates.map((u) => u.name)).toEqual(
			["base-files"],
		);
	});

	test("a VM that is covered but never collected is never shown as up to date", () => {
		const s = track(
			setup([machine({ id: ID1, name: "a" })], () => BASE_ANSWER),
		);
		const view = s.collector.view(machine({ id: ID1, name: "a" }));
		expect(view.coverage).toBe("failed");
		expect(view.reason).toBe("not checked yet");
		expect(view.collectedAt).toBeNull();
	});

	test("an answer without the end marker fails and says so, and keeps the earlier data", async () => {
		let good = true;
		const s = track(
			setup([machine({ id: ID1, name: "dev" })], () =>
				good
					? answerWith({ simulate: SECURITY_SIMULATE })
					: BASE_ANSWER.replace(/== end ==\n$/, ""),
			),
		);
		await s.collector.collect(ID1);
		good = false;
		s.advance(60_000);
		const view = await s.collector.collect(ID1);
		expect(view).toMatchObject({
			coverage: "failed",
			reason: "incomplete answer from dev",
			collectedAt: 1_060_000,
			dataAt: 1_000_000,
		});
		expect(view.updates.map((u) => u.name)).toEqual([
			"libssl3t64",
			"openssh-server",
		]);
		expect(s.store.dpkgStatus(ID1)).not.toBeNull();
	});

	test("an unreachable VM fails with the reason of the driver and keeps its data", async () => {
		let up = true;
		const s = track(
			setup([machine({ id: ID1, name: "dev" })], () =>
				up
					? answerWith({ simulate: SECURITY_SIMULATE })
					: new NeoError("UNAVAILABLE", "ssh timeout"),
			),
		);
		await s.collector.collect(ID1);
		up = false;
		const view = await s.collector.collect(ID1);
		expect(view).toMatchObject({
			coverage: "failed",
			reason: "couldn't reach dev: ssh timeout",
		});
		expect(view.updates).toHaveLength(2);
	});

	test("a failure of the very first collection shows as failed with no data", async () => {
		const s = track(
			setup([machine({ id: ID1, name: "dev" })], () => new Error("boom")),
		);
		const view = await s.collector.collect(ID1);
		expect(view).toMatchObject({ coverage: "failed", updates: [] });
		expect(view.reason).toBe("couldn't reach dev: boom");
	});

	test("an answer past its cap is cut off and fails the collection", async () => {
		const huge = `${"x".repeat(1000)}\n`.repeat(9_000);
		const s = track(
			setup([machine({ id: ID1, name: "dev" })], () =>
				answerWith({ simulate: huge }),
			),
		);
		const view = await s.collector.collect(ID1);
		expect(view.coverage).toBe("failed");
		expect(view.reason).toMatch(
			/answer from dev: the simulate section is larger/,
		);
	});

	test("a script that exits with an error fails the collection", async () => {
		const s = track(
			setup([machine({ id: ID1, name: "dev" })], () => BASE_ANSWER),
		);
		const failing = createVmCollector({
			store: s.store,
			terminal: {
				runScript: async () => ({ code: 3, stdout: "", stderr: "" }),
			},
			machines: () => [machine({ id: ID1, name: "dev" })],
			isEnrolled: () => true,
			clock: () => 5,
		});
		const view = await failing.collect(ID1);
		expect(view.reason).toBe("the check failed in dev (exit 3)");
	});
});

describe("concurrency", () => {
	function gated(machines: Machine[]) {
		const db = openDb(":memory:");
		runMigrations(db);
		dbs.push(db);
		let running = 0;
		let peak = 0;
		const started: string[] = [];
		const releases: Array<() => void> = [];
		const terminal = {
			runScript: async (
				options: RunScriptOptions,
			): Promise<RunScriptResult> => {
				running += 1;
				peak = Math.max(peak, running);
				started.push(options.target ?? "");
				await new Promise<void>((resolve) => releases.push(resolve));
				running -= 1;
				for (const line of BASE_ANSWER.split("\n")) options.onLine?.(line);
				return { code: 0, stdout: "", stderr: "" };
			},
		};
		const collector = createVmCollector({
			store: createVmStore(db),
			terminal,
			machines: () => machines,
			isEnrolled: () => true,
			clock: () => 1,
		});
		const release = async () => {
			await vi.waitFor(() => expect(releases.length).toBeGreaterThan(0));
			releases.shift()?.();
		};
		return { collector, started, release, peak: () => peak };
	}

	test("at most two collections run at once", async () => {
		const ms = [
			machine({ id: ID1, name: "a" }),
			machine({ id: ID2, name: "b" }),
			machine({ id: ID3, name: "c" }),
		];
		const g = gated(ms);
		const all = g.collector.collectAll();
		await vi.waitFor(() => expect(g.started).toHaveLength(2));
		await new Promise((r) => setTimeout(r, 20));
		expect(g.started).toHaveLength(2);
		await g.release();
		await vi.waitFor(() => expect(g.started).toHaveLength(3));
		await g.release();
		await g.release();
		await all;
		expect(g.peak()).toBe(2);
	});

	test("one VM is never collected twice at once: a second call joins the first", async () => {
		const g = gated([machine({ id: ID1, name: "a" })]);
		const first = g.collector.collect(ID1);
		const second = g.collector.collect(ID1);
		await vi.waitFor(() => expect(g.started).toHaveLength(1));
		await g.release();
		await Promise.all([first, second]);
		expect(g.started).toEqual(["a"]);
	});
});

describe("the timer", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	test("every 6 h it collects running, covered VMs and nothing else", async () => {
		const ms = [
			machine({ id: ID1, name: "covered" }),
			machine({ id: ID2, name: "stopped", state: "stopped" }),
			machine({ id: ID3, name: "unenrolled" }),
		];
		const s = track(
			setup(ms, () => BASE_ANSWER, {
				isEnrolled: (id) => id !== ID3,
			}),
		);
		s.collector.start();
		await vi.advanceTimersByTimeAsync(89_000);
		expect(s.calls).toHaveLength(0);
		await vi.advanceTimersByTimeAsync(2_000);
		expect(s.calls.map((c) => c.target)).toEqual(["covered"]);
		await vi.advanceTimersByTimeAsync(6 * 3_600_000);
		expect(s.calls.map((c) => c.target)).toEqual(["covered", "covered"]);
		s.collector.stop();
		await vi.advanceTimersByTimeAsync(7 * 3_600_000);
		expect(s.calls).toHaveLength(2);
	});
});
