import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import {
	type BoxActivityReading,
	type BoxId,
	BoxProcSample,
	type BoxView,
	type ProcCounters,
	type ProcDetails,
} from "@neo/shared";
import { describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import type { Timers } from "../metrics/service.js";
import { BoxActivity } from "./boxes.js";

// What a box sends is its own choice, up to what the line holds. No choice may make a round of the panel slow or make its
// memory grow: here the real sampler, recorder, process list and collectors run over answers built to hurt.

const BOX = "box-00000b02" as BoxId;
const T0 = 1_800_000_000_000;
const ROUNDS = 50;
/** Under 200 ms where it was written; the margin is for a slow shared machine. What is guarded against takes seconds. */
const ROUND_MAX_MS = 1000;

setFlagsFromString("--expose_gc");
const collect = runInNewContext("gc") as () => void;

function manualTimers() {
	const pending: { id: number; callback: () => void }[] = [];
	let nextId = 1;
	const timers: Timers = {
		setTimeout(callback) {
			const id = nextId++;
			pending.push({ id, callback });
			return id;
		},
		clearTimeout(handle) {
			const index = pending.findIndex((entry) => entry.id === handle);
			if (index >= 0) pending.splice(index, 1);
		},
	};
	const fire = async () => {
		for (const entry of pending.splice(0)) entry.callback();
		for (let i = 0; i < 20; i++)
			await new Promise((resolve) => setImmediate(resolve));
	};
	return { timers, fire };
}

const view = (id: BoxId): BoxView => ({
	id,
	name: id === "local" ? "neo-host" : "second-box",
	color: "teal",
	address: "192.168.1.20",
	link: "online",
	since: T0,
	reason: null,
	release: "1.0.0-aaaaaaa",
	memoryBytes: null,
	memoryFreeBytes: null,
	diskBytes: null,
	diskFreeBytes: null,
	threads: 4,
	terminalEnabled: true,
	canWake: false,
});

/** One process; its counters go on with the round. */
const proc = (
	pid: number,
	round: number,
	more: Partial<ProcCounters> = {},
): ProcCounters => ({
	pid,
	startTime: pid,
	ppid: 1,
	name: "w",
	ticks: round * 3,
	rssBytes: 4096,
	kernel: false,
	faults: round,
	childFaults: round,
	ended: false,
	io: { readBytes: round * 100_000, writeBytes: round * 100_000 },
	...more,
});

const many = <T>(n: number, of: (i: number) => T): T[] =>
	Array.from({ length: n }, (_, i) => of(i));

const hex = (n: number) => n.toString(16).padStart(12, "0");

interface Shape {
	processes(round: number): ProcCounters[];
	scope?(pid: number): ProcDetails["scope"];
	reading?(round: number): Partial<BoxActivityReading>;
	/** Between two rounds; default 10 s. A list on screen looks every 3 s, so a minute holds more looks. */
	step?: number;
}

/** Every other round the processes of `tree` are there, and in between they have ended. */
const living =
	(tree: (round: number) => ProcCounters[]) =>
	(round: number): ProcCounters[] =>
		round % 2 === 0
			? tree(round)
			: tree(round).map((p) => ({ ...p, ended: true }));

const chain = (round: number) =>
	many(7000, (i) => proc(i + 1, round, { ppid: i }));

const SHAPES: Record<string, Shape> = {
	"a chain of 7000, ended in the next look": { processes: living(chain) },
	"a chain of 7000, gone in the next look": {
		processes: (round) =>
			round % 2 === 0 ? chain(round) : [proc(9999, round)],
	},
	"one parent of all the others": {
		processes: living((round) =>
			many(7000, (i) => proc(i + 1, round, { ppid: i === 0 ? 0 : 1 })),
		),
	},
	"parents that go round in a circle": {
		processes: living((round) =>
			many(7000, (i) => proc(i + 1, round, { ppid: ((i + 1) % 7000) + 1 })),
		),
	},
	"the same pid twice, over and over": {
		processes: living((round) =>
			many(7000, (i) => proc((i % 50) + 1, round, { ppid: i % 50 })),
		),
	},
	"pids that are new in every round": {
		processes: (round) =>
			many(7000, (i) => {
				const pid = round * 10_000 + i + 1;
				return proc(pid, round, { ppid: i === 0 ? 0 : pid - 1 });
			}),
	},
	"a container of its own for every process, and new containers all the time": {
		processes: (round) => many(4000, (i) => proc(i + 1, round)),
		scope: (pid) => ({ kind: "container", name: hex(pid) }),
		reading: (round) => ({
			containers: many(300, (i) => ({
				id: `${hex(round * 1000 + i)}${"a".repeat(52)}`,
				name: `c-${round}-${i}`,
				stack: null,
				project: null,
				service: null,
				state: "running" as const,
				networkMode: "bridge",
			})),
		}),
	},
	"pids that are new in every look of a list on screen": {
		step: 3000,
		processes: (round) =>
			many(7000, (i) => proc(round * 10_000 + i + 1, round)),
	},
	"200 machines and 800 scopes of machines": {
		processes: (round) => [proc(1, round)],
		reading: (round) => ({
			machines: many(200, (i) => ({
				id: `00000000-0000-4000-8000-${hex(i)}`,
				name: `vm-${i}`,
				state: "running" as const,
				memoryMiB: 1024,
			})),
			scopes: {
				available: true,
				reason: null,
				at: T0 + round * 10_000,
				cpuCount: 4,
				memTotalBytes: 8_000_000_000,
				scopes: many(800, (i) => ({
					path: `machine.slice/machine-qemu\\x2d1\\x2dother\\x2d${i}.scope`,
					cpuUsec: round * 1000,
					memoryBytes: 1,
					memoryLimitBytes: null,
					ioReadBytes: 0,
					ioWriteBytes: 0,
					pids: 1,
				})),
			},
		}),
	},
};

function run(shape: Shape) {
	const db = openDb(":memory:");
	runMigrations(db);
	let round = 0;
	const step = shape.step ?? 10_000;
	const now = () => T0 + round * step;
	const boxes = {
		list: () => [view("local" as BoxId), view(BOX)],
		connection: () =>
			({
				async request(op: string, args: { describe?: number[] }) {
					if (op === "activity.tcp") return { sockets: [], truncated: false };
					if (op === "activity.sockets") return { found: [], truncated: false };
					if (op === "activity.read")
						return {
							at: now(),
							monotonicMs: 1000 + round * step,
							uptimeSeconds: 100,
							threads: 4,
							host: null,
							scopes: null,
							hardware: null,
							power: null,
							powerIssue: null,
							dockerOff: false,
							containers: [],
							stats: [],
							vmOff: false,
							machines: [],
							domains: [],
							...shape.reading?.(round),
						};
					const processes = shape.processes(round);
					const byPid = new Map(processes.map((p) => [p.pid, p]));
					// as it comes over the line
					return BoxProcSample.parse(
						JSON.parse(
							JSON.stringify({
								sampledAt: now(),
								monotonicMs: 1000 + round * step,
								cpuCount: 4,
								memTotalBytes: 8_000_000_000,
								totalProcesses: processes.length,
								truncated: false,
								processes,
								details: (args.describe ?? []).flatMap((pid) => {
									const p = byPid.get(pid);
									return p
										? [
												{
													pid,
													startTime: p.startTime,
													user: "u",
													command: "w",
													brief: "w",
													scope: shape.scope?.(pid) ?? {
														kind: "unit",
														name: "w.service",
													},
												},
											]
										: [];
								}),
							}),
						),
					);
				},
			}) as never,
		onChange: () => () => {},
	};
	const rounds = manualTimers();
	const looks = manualTimers();
	const errors: unknown[] = [];
	const activity = new BoxActivity({
		db,
		boxes,
		clock: now,
		monotonic: () => round * step,
		timers: rounds.timers,
		processes: {
			timers: looks.timers,
			monotonic: () => round * step,
		},
		onError: (error) => errors.push(error),
	});
	activity.start();
	const stop = activity.processes(BOX).watch("session", "processes", () => {});
	return {
		errors,
		activity,
		/** One round of the box and one look at its processes; how long the panel took over it. */
		async round(): Promise<number> {
			round += 1;
			const from = performance.now();
			await rounds.fire();
			await looks.fire();
			return performance.now() - from;
		},
		end() {
			stop();
			activity.stop();
		},
	};
}

describe("a box that sends what hurts", () => {
	for (const [name, shape] of Object.entries(SHAPES))
		test(`${name}: every round stays short and nothing piles up`, async () => {
			const h = run(shape);
			let early = 0;
			for (let i = 1; i <= ROUNDS; i++) {
				expect(await h.round()).toBeLessThan(ROUND_MAX_MS);
				// by now what is kept for a while has mostly been kept for that while; both are just after a full minute
				if (i === 24) {
					collect();
					early = process.memoryUsage().heapUsed;
				}
			}
			collect();
			const late = process.memoryUsage().heapUsed;
			expect(late - early).toBeLessThan(40 * 1024 * 1024);
			expect(h.errors).toEqual([]);
			h.end();
		}, 120_000);
});
