import type { ProcCounters, ProcSampleResult } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { type Credit, settleEnded } from "./ended.js";

const MB = 1_000_000;

interface Spec {
	ppid?: number;
	start?: number;
	read?: number;
	write?: number;
	faults?: number;
	childFaults?: number;
	ticks?: number;
	ended?: boolean;
	noIo?: boolean;
}

const p = (pid: number, s: Spec = {}): ProcCounters => ({
	pid,
	startTime: s.start ?? pid * 10,
	ppid: s.ppid ?? 0,
	name: `p${pid}`,
	ticks: s.ticks ?? 0,
	rssBytes: 0,
	kernel: false,
	faults: s.faults ?? 0,
	childFaults: s.childFaults ?? 0,
	ended: s.ended ?? false,
	io: s.noIo
		? null
		: { readBytes: (s.read ?? 0) * MB, writeBytes: (s.write ?? 0) * MB },
});

const look = (
	processes: ProcCounters[],
	truncated = false,
): ProcSampleResult => ({
	sampledAt: 0,
	monotonicMs: 0,
	cpuCount: 4,
	memTotalBytes: 0,
	totalProcesses: processes.length,
	truncated,
	processes,
	details: [],
});

/** The looks in order; what each pair says: `pid: [read MB, write MB, ofChildren]`. */
function run(...looks: ProcSampleResult[]) {
	let pending: Credit[] = [];
	const out: Record<number, [number, number, boolean]>[] = [];
	for (let i = 1; i < looks.length; i++) {
		const settled = settleEnded(
			looks[i - 1] as ProcSampleResult,
			looks[i] as ProcSampleResult,
			pending,
		);
		pending = settled.pending;
		out.push(
			Object.fromEntries(
				settled.changes.map((c) => [
					c.pid,
					[c.readBytes / MB, c.writeBytes / MB, c.ofChildren],
				]),
			),
		);
	}
	return { out, pending };
}

/** A parent (10) and its child (11), as most cases start. */
const family = () =>
	look([
		p(10, { read: 100, faults: 40 }),
		p(11, { ppid: 10, read: 500, faults: 50 }),
	]);

describe("settleEnded: the eight cases of design 3.1.1", () => {
	it.each([
		{
			name: "1 child seen at 500, ended at 502, parent waits",
			looks: [
				family(),
				// its own 2 MB and the child's whole 502 MB
				look([p(10, { read: 100 + 502 + 2, childFaults: 55 })]),
			],
			want: [{ 10: [4, 0, true] }],
		},
		{
			name: "2 child that lived shorter than one look",
			looks: [
				look([p(10, { read: 100 })]),
				look([p(10, { read: 130, childFaults: 55 })]),
			],
			want: [{ 10: [30, 0, true] }],
		},
		{
			name: "3 parent ended too, after it reaped the child",
			looks: [
				look([
					p(5, { read: 7 }),
					p(10, { ppid: 5, read: 100, faults: 20 }),
					p(11, { ppid: 10, read: 500, faults: 30 }),
				]),
				look([p(5, { read: 7 + 600, childFaults: 50 })]),
			],
			want: [{ 5: [0, 0, true] }],
		},
		{
			name: "4 parent ended first, the child was handed to PID 1",
			looks: [
				look([
					p(1),
					p(5, { ppid: 1 }),
					p(10, { ppid: 5, read: 100, faults: 20 }),
					p(11, { ppid: 10, read: 500, faults: 30 }),
				]),
				look([
					p(1, { read: 500, childFaults: 30 }),
					p(5, { ppid: 1, read: 100, childFaults: 20 }),
				]),
			],
			want: [{ 1: [0, 0, true], 5: [0, 0, true] }],
		},
		{
			name: "5 parent ignores SIGCHLD: nothing is subtracted, the parent marked",
			looks: [family(), look([p(10, { read: 103 })])],
			want: [{ 10: [3, 0, true] }],
		},
		{
			name: "6 pid used again within one look: two identities",
			looks: [
				family(),
				look([
					p(10, { read: 100 + 500, childFaults: 55 }),
					p(11, { ppid: 10, start: 999, read: 7 }),
				]),
			],
			want: [{ 10: [0, 0, true], 11: [7, 0, false] }],
		},
		{
			name: "7 zombie for several looks, then reaped",
			looks: [
				family(),
				family(),
				family(),
				look([p(10, { read: 600, childFaults: 55 })]),
			],
			want: [
				{ 10: [0, 0, false], 11: [0, 0, false] },
				{ 10: [0, 0, false], 11: [0, 0, false] },
				{ 10: [0, 0, true] },
			],
		},
		{
			name: "8 no helper answer for a while: compared with the last good look",
			looks: [
				look([p(10, { read: 100, write: 1 })]),
				look([p(10, { read: 9000, write: 41 })]),
			],
			want: [{ 10: [8900, 40, false] }],
		},
	])("$name", ({ looks, want }) => {
		expect(run(...looks).out).toEqual(want);
	});
});

describe("settleEnded: more cases", () => {
	const two = () =>
		look([
			p(10, { read: 100 }),
			p(11, { ppid: 10, read: 500, faults: 50 }),
			p(12, { ppid: 10, write: 300, faults: 60 }),
		]);

	it("two children of one parent are both taken", () => {
		const after = look([p(10, { read: 601, write: 302, childFaults: 110 })]);
		expect(run(two(), after).out[0]).toEqual({ 10: [1, 2, true] });
	});

	it("earlier credits use up the faults: the second child waits", () => {
		const after = look([p(10, { read: 601, write: 302, childFaults: 109 })]);
		const { out, pending } = run(two(), after);
		expect(out[0]).toEqual({ 10: [1, 302, true] });
		expect(pending.map((c) => c.pid)).toEqual([12]);
	});

	it("takes a credit one look late (the parent was read before it reaped)", () => {
		const { out } = run(
			family(),
			look([p(10, { read: 100 })]),
			look([p(10, { read: 601, childFaults: 50 })]),
		);
		expect(out).toEqual([{ 10: [0, 0, true] }, { 10: [1, 0, true] }]);
	});

	it("drops a credit after the second look", () => {
		const { out, pending } = run(
			family(),
			look([p(10, { read: 100 })]),
			look([p(10, { read: 100 })]),
			look([p(10, { read: 601, childFaults: 50 })]),
		);
		expect(out[2]).toEqual({ 10: [501, 0, true] });
		expect(pending).toEqual([]);
	});

	it("the grandparent must not take the child of a parent it reaped", () => {
		const { out, pending } = run(
			look([
				p(1),
				p(5, { ppid: 1 }),
				p(10, { ppid: 5, read: 100, faults: 40 }),
				p(11, { ppid: 10, read: 30, faults: 20 }),
			]),
			// 5 reaped 10 only; 11 was handed to PID 1 and has not been reaped yet
			look([p(1), p(5, { ppid: 1, read: 140, childFaults: 40 })]),
		);
		expect(out[0]?.[5]).toEqual([40, 0, true]);
		expect(pending.map((c) => c.pid)).toEqual([11]);
	});

	it("never takes a change below 0", () => {
		const after = look([p(10, { read: 110, childFaults: 50 })]);
		expect(run(family(), after).out[0]).toEqual({ 10: [0, 0, true] });
	});

	it("marks the parent of a credit nobody took: it may have reaped between the reads of stat and io", () => {
		const before = look([
			p(1),
			p(10, { ppid: 1, read: 100 }),
			p(11, { ppid: 10, read: 500, faults: 50 }),
		]);
		// `io` already holds the child, `stat` was read before
		const after = look([p(1), p(10, { ppid: 1, read: 601 })]);
		expect(run(before, after).out[0]).toEqual({
			1: [0, 0, false],
			10: [501, 0, true],
		});
	});

	it("marks the nearest living ancestor when the parent ended too", () => {
		const before = look([
			p(1),
			p(5, { ppid: 1 }),
			p(10, { ppid: 5, faults: 20 }),
			p(11, { ppid: 10, faults: 30 }),
		]);
		expect(run(before, look([p(1), p(5, { ppid: 1 })])).out[0]).toEqual({
			1: [0, 0, false],
			5: [0, 0, true],
		});
	});

	it("an ancestor with no reaped child takes nothing, even a credit without faults", () => {
		const before = look([p(10), p(11, { ppid: 10, read: 5 })]);
		expect(run(before, look([p(10, { read: 8 })])).out[0]).toEqual({
			10: [8, 0, true],
		});
	});

	it("a child read and then reaped before the parent was read (ended: true)", () => {
		const { out } = run(
			family(),
			look([
				p(10, { read: 100 + 501, childFaults: 50 }),
				p(11, { ppid: 10, read: 501, faults: 50, ended: true }),
			]),
			look([p(10, { read: 100 + 501, childFaults: 50 })]),
		);
		expect(out).toEqual([
			{ 10: [0, 0, true], 11: [1, 0, false] },
			// no second credit for the one already settled
			{ 10: [0, 0, false] },
		]);
	});

	it("an ended ancestor takes nothing", () => {
		const after = look([p(10, { read: 601, childFaults: 50, ended: true })]);
		const { out, pending } = run(family(), after);
		expect(out[0]).toEqual({ 10: [501, 0, true] });
		expect(pending.map((c) => c.pid).sort()).toEqual([10, 11]);
	});

	it("a truncated look never means that a missing process has ended", () => {
		const after = look([p(10, { read: 601, childFaults: 50 })], true);
		const { out, pending } = run(family(), after);
		expect(out[0]).toEqual({ 10: [501, 0, true] });
		expect(pending).toEqual([]);
	});

	it("a truncated look still shows an end it saw: another start time, or ended: true", () => {
		const reused = look(
			[p(10, { read: 100 }), p(11, { start: 999, ppid: 10 })],
			true,
		);
		expect(run(family(), reused).pending.map((c) => c.pid)).toEqual([11]);
		const said = look([p(11, { ppid: 10, ended: true })], true);
		expect(run(family(), said).pending.map((c) => c.pid)).toEqual([11]);
	});

	it("without a complete look before, a process it did not have is a baseline", () => {
		const after = look([p(10, { read: 5, ticks: 9, childFaults: 3 })]);
		for (const before of [null, look([], true)]) {
			const { changes } = settleEnded(before, after, []);
			expect(changes).toEqual([
				{
					pid: 10,
					startTime: 100,
					readBytes: 0,
					writeBytes: 0,
					ofChildren: false,
					ticks: 0,
					isNew: false,
					unknownBytes: true,
				},
			]);
		}
	});

	it("a new process counts from 0, its reaped children marked", () => {
		const after = look([p(10, { read: 5, ticks: 9, childFaults: 3 })]);
		expect(settleEnded(look([]), after, []).changes).toEqual([
			{
				pid: 10,
				startTime: 100,
				readBytes: 5 * MB,
				writeBytes: 0,
				ofChildren: true,
				ticks: 9,
				isNew: true,
				unknownBytes: false,
			},
		]);
	});

	it("unreadable io counts as no change, never as a whole total", () => {
		const before = look([p(10, { noIo: true, ticks: 4 })]);
		const after = look([p(10, { read: 900, ticks: 6 })]);
		expect(settleEnded(before, after, []).changes[0]).toMatchObject({
			readBytes: 0,
			writeBytes: 0,
			ticks: 2,
			isNew: false,
			unknownBytes: true,
		});
	});
});

// What a box says about its processes' parents is its own choice: the walk up them is bounded.
describe("settleEnded: a tree of any shape", () => {
	/** 1 is the parent of 2, 2 of 3, and so on; each read 1 MB and has one fault. */
	const chain = (n: number) =>
		Array.from({ length: n }, (_, i) =>
			p(i + 1, { ppid: i, read: 1, faults: 1 }),
		);

	it("looks no further up than 64 ancestors", () => {
		// only process 1 is left: 2 to 65 are within its reach, 66 is one step further
		// its own 100 MB hold what it was handed: 64 children of 1 MB come off, not 65
		const after = look([p(1, { read: 101, faults: 1, childFaults: 1000 })]);
		expect(run(look(chain(66)), after).out[0]?.[1]).toEqual([36, 0, true]);
	});

	it("a chain of thousands is settled at once", () => {
		const after = look([p(1, { read: 1, faults: 1, childFaults: 100_000 })]);
		const from = performance.now();
		run(look(chain(7000)), after);
		expect(performance.now() - from).toBeLessThan(1000);
	});
});
