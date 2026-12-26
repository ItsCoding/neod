import {
	type ContainerRecord,
	type ContainerStats,
	createMockActivity,
	createMockDocker,
	createMockHardware,
	createMockMetrics,
	createMockVm,
	type DomainStats,
	type RawHardware,
	type RawHardwareFacts,
	type RawSystemFacts,
	type ScopeSnapshot,
} from "@neo/host";
import {
	BOX_PROCS_MAX,
	type BoxContainer,
	type BoxContainerStats,
	type BoxDomainStats,
	type BoxHardwareFacts,
	type BoxHostSample,
	type BoxRawHardware,
	type BoxScopes,
	type BoxSystemFacts,
	type HostSample,
	NeoError,
	POWER_UNREADABLE_MESSAGE,
} from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import type { ActivityOpsDeps } from "./activity-ops.js";
import type { AgentHelper } from "./ops.js";
import { startTestBox, type TestBox } from "./test-rig.js";

// The schemas of a reading say the same as the types of the host drivers: a field added to one fails the type check here.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
export const sameTypes: [
	Same<BoxScopes, ScopeSnapshot>,
	Same<BoxRawHardware, RawHardware>,
	Same<BoxHardwareFacts, RawHardwareFacts>,
	Same<BoxSystemFacts, RawSystemFacts>,
	Same<BoxContainerStats, ContainerStats>,
	Same<BoxDomainStats, DomainStats>,
	Same<BoxHostSample, HostSample>,
	Same<
		Omit<BoxContainer, "networkMode">,
		Pick<
			ContainerRecord,
			"id" | "name" | "stack" | "project" | "service" | "state"
		>
	>,
] = [true, true, true, true, true, true, true, true];

const boxes: TestBox[] = [];
afterEach(async () => {
	for (const box of boxes.splice(0)) await box.stop();
});

const RAPL = {
	domains: [{ name: "package-0", energyUj: 1000, rangeUj: 1_000_000 }],
};

/** A box whose neo-helper answers `power.read` with `answer`, and counts what it is asked. */
function helperSaying(answer: () => unknown) {
	const asked: string[] = [];
	const helper: AgentHelper = {
		async call(op) {
			asked.push(op);
			return answer();
		},
	};
	return { helper, asked };
}

function mockDeps(more: Partial<ActivityOpsDeps> = {}): ActivityOpsDeps {
	const docker = createMockDocker({ seed: "box-2" });
	const vm = createMockVm();
	let clock = 0;
	return {
		activity: createMockActivity({ docker, vm }),
		metrics: createMockMetrics(),
		hardware: createMockHardware(),
		docker,
		vm,
		helper: helperSaying(() => RAPL).helper,
		threads: () => 8,
		uptime: () => 3600,
		now: Date.now,
		monotonic: () => (clock += 1000),
		...more,
	};
}

async function boxWith(deps: ActivityOpsDeps | undefined): Promise<TestBox> {
	const box = await startTestBox({ activity: deps });
	boxes.push(box);
	return box;
}

const read = (box: TestBox, facts = false) =>
	box.connection.request("activity.read", { facts });

describe("activity.read", () => {
	test("one answer holds every part", async () => {
		const box = await boxWith(mockDeps());
		const reading = await read(box, true);
		expect(reading.threads).toBe(8);
		expect(reading.uptimeSeconds).toBe(3600);
		expect(reading.host?.memory.total).toBeGreaterThan(0);
		expect(reading.scopes?.scopes.length).toBeGreaterThan(0);
		expect(reading.hardware?.threads.length).toBeGreaterThan(0);
		expect(reading.power).toEqual(RAPL);
		expect(reading.powerIssue).toBeNull();
		expect(reading.containers?.length).toBeGreaterThan(0);
		expect(reading.stats?.length).toBeGreaterThan(0);
		expect(reading.machines?.length).toBeGreaterThan(0);
		expect(reading.domains?.length).toBeGreaterThan(0);
		expect(reading.facts?.mounts.length).toBeGreaterThan(0);
		expect(reading.hardwareFacts?.threadCount).toBeGreaterThan(0);
		expect(reading.dockerOff).toBe(false);
		expect(reading.vmOff).toBe(false);
	});

	test("the facts are read only when asked for", async () => {
		const box = await boxWith(mockDeps());
		const reading = await read(box, false);
		expect(reading.facts).toBeUndefined();
		expect(reading.hardwareFacts).toBeUndefined();
	});

	test("arguments it does not know are refused", async () => {
		const box = await boxWith(mockDeps());
		await expect(
			box.connection.request("activity.read", {
				facts: true,
				path: "/etc/shadow",
			} as never),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("a part that fails is null and the rest arrives", async () => {
		const deps = mockDeps();
		const box = await boxWith({
			...deps,
			docker: {
				containers: async () => {
					throw new Error("daemon gone");
				},
				stats: async () => {
					throw new Error("daemon gone");
				},
			},
			hardware: {
				read: async () => {
					throw new Error("no sysfs");
				},
				facts: deps.hardware.facts,
			},
		});
		const reading = await read(box);
		expect(reading.containers).toBeNull();
		expect(reading.stats).toBeNull();
		expect(reading.hardware).toBeNull();
		expect(reading.dockerOff).toBe(false);
		expect(reading.machines?.length).toBeGreaterThan(0);
		expect(reading.scopes).not.toBeNull();
	});

	test("a part that hangs is left out, and is not started again while it hangs", async () => {
		let asked = 0;
		const deps = mockDeps();
		const box = await boxWith({
			...deps,
			partTimeoutMs: 50,
			docker: {
				containers: () => {
					asked += 1;
					return new Promise(() => {});
				},
				stats: deps.docker?.stats ?? (async () => []),
			},
		});
		expect((await read(box)).containers).toBeNull();
		const second = await read(box);
		expect(second.containers).toBeNull();
		expect(second.scopes).not.toBeNull();
		expect(asked).toBe(1);
	});

	test("a box without Docker and libvirt says so", async () => {
		const box = await boxWith(mockDeps({ docker: undefined, vm: undefined }));
		const reading = await read(box);
		expect(reading).toMatchObject({
			dockerOff: true,
			containers: null,
			stats: null,
			vmOff: true,
			machines: null,
			domains: null,
		});
	});

	test("Docker that was left out of the box is off, not broken", async () => {
		const box = await boxWith(mockDeps({ dockerThere: async () => false }));
		const reading = await read(box);
		expect(reading.dockerOff).toBe(true);
		expect(reading.containers).toBeNull();
	});

	test.each([
		["old", new NeoError("INVALID", "Unknown operation")],
		["unreadable", new NeoError("INTERNAL", POWER_UNREADABLE_MESSAGE)],
		[
			"no-helper",
			new NeoError("UNAVAILABLE", "neo-helper is not running (no socket)"),
		],
		["failed", new Error("/run/neo/helper.sock: refused")],
	] as const)(
		"power that cannot be read says why: %s",
		async (issue, error) => {
			const { helper } = helperSaying(() => {
				throw error;
			});
			const box = await boxWith(mockDeps({ helper }));
			const reading = await read(box);
			expect(reading.power).toBeNull();
			expect(reading.powerIssue).toBe(issue);
			// never the error's own words
			expect(JSON.stringify(reading)).not.toContain("helper.sock");
			expect(reading.scopes).not.toBeNull();
		},
	);

	test("an old helper is not asked again for five minutes; a call that failed once is", async () => {
		let now = 1_000_000;
		let error: Error = new NeoError("INVALID", "Unknown operation");
		const { helper, asked } = helperSaying(() => {
			throw error;
		});
		const box = await boxWith(mockDeps({ helper, now: () => now }));
		await read(box);
		now += 30_000;
		expect((await read(box)).powerIssue).toBe("old");
		expect(asked).toEqual(["power.read"]);
		now += 5 * 60_000;
		error = new Error("once");
		expect((await read(box)).powerIssue).toBe("failed");
		now += 5000;
		await read(box);
		expect(asked).toHaveLength(3);
	});

	test("a box with no power counters is not asked again every round", async () => {
		const { helper, asked } = helperSaying(() => ({ domains: [] }));
		const box = await boxWith(mockDeps({ helper }));
		expect((await read(box)).power).toEqual({ domains: [] });
		expect((await read(box)).power).toEqual({ domains: [] });
		expect(asked).toHaveLength(1);
	});

	test("an answer with 200 containers and 64 threads is far below the line limit", async () => {
		const deps = mockDeps();
		const containers = Array.from({ length: 200 }, (_, i) => ({
			id: i.toString(16).padStart(64, "0"),
			name: `a-rather-long-stack-name-service-number-${i}`,
			stack: "a-rather-long-stack-name",
			project: "a-rather-long-stack-name",
			service: `service-number-${i}`,
			state: "running" as const,
		}));
		const one = await deps.hardware.read();
		const box = await boxWith({
			...deps,
			docker: {
				containers: async () => containers as never,
				stats: async () =>
					containers.map((c) => ({
						id: c.id.slice(0, 12),
						cpuPercent: 1.234567,
						memoryBytes: 123456789,
						memoryLimitBytes: 1234567890,
						netRxBytes: 1,
						netTxBytes: 2,
						blockReadBytes: 3,
						blockWriteBytes: 4,
						at: Date.now(),
					})),
			},
			hardware: {
				facts: deps.hardware.facts,
				read: async () => ({
					...one,
					threads: Array.from({ length: 64 }, (_, id) => ({
						id,
						core: id >> 1,
						busy: 123456,
						total: 1234567,
						mhz: 3200.5,
						deepIdleUs: 98765432,
					})),
				}),
			},
		});
		const reading = await read(box, true);
		expect(reading.containers).toHaveLength(200);
		expect(reading.hardware?.threads).toHaveLength(64);
		expect(Buffer.byteLength(JSON.stringify(reading))).toBeLessThan(200_000);
	});

	test("a box with more than fits, and with odd names, still answers", async () => {
		const deps = mockDeps();
		const scopes = Array.from({ length: 3000 }, (_, i) => ({
			path: `system.slice/${"x".repeat(250)}-${i}.service`,
			cpuUsec: 1,
			memoryBytes: 1,
			memoryLimitBytes: null,
			ioReadBytes: 1,
			ioWriteBytes: 1,
			pids: 1,
		}));
		const facts = await deps.activity.facts();
		const box = await boxWith({
			...deps,
			activity: {
				...deps.activity,
				scopes: async () => ({
					available: true,
					reason: null,
					at: 1,
					cpuCount: 4,
					memTotalBytes: 1,
					scopes,
				}),
				facts: async () => ({
					...facts,
					failedUnits: {
						known: true,
						units: [
							{ unit: "bad\u001b[31m.service", description: "d".repeat(999) },
						],
					},
				}),
			},
			docker: {
				containers: async () =>
					[
						{
							id: "abcdef123456",
							name: "n".repeat(500),
							stack: "",
							project: null,
							service: null,
							state: "running",
							labels: { secret: "no" },
						},
					] as never,
				stats: async () => [],
			},
		});
		const reading = await read(box, true);
		expect(reading.scopes?.scopes.length).toBeLessThanOrEqual(800);
		expect(reading.containers?.[0]?.name).toHaveLength(200);
		expect(reading.containers?.[0]?.stack).toBeNull();
		expect(reading.facts?.failedUnits.units[0]?.unit).toBe("bad?[31m.service");
		expect(reading.facts?.failedUnits.units[0]?.description).toHaveLength(200);
		expect(Buffer.byteLength(JSON.stringify(reading))).toBeLessThan(900_000);
		expect(JSON.stringify(reading)).not.toContain('"secret"');
	});

	// The panel counts rates by the box's monotonic clock, and moves every time of a reading onto it.
	test("a wall clock that is set while the box reads changes no time of the reading", async () => {
		const deps = mockDeps();
		let monotonic = 10_000;
		const scopes = await deps.activity.scopes();
		const hardware = await deps.hardware.read();
		const box = await boxWith({
			...deps,
			now: () => 1_000_000,
			monotonic: () => monotonic,
			activity: {
				...deps.activity,
				scopes: async () => {
					// the real clock counts in fractions, and a time of a reading is whole milliseconds
					monotonic += 50.4;
					// an hour ahead: the clock was set just now
					return { ...scopes, at: 4_600_000 };
				},
			},
			hardware: {
				facts: deps.hardware.facts,
				read: async () => ({ ...hardware, at: 7 }),
			},
		});
		const reading = await read(box);
		expect(reading.monotonicMs).toBe(10_000);
		expect(reading.scopes?.at).toBe(1_000_050);
		expect(reading.hardware?.at).toBe(1_000_050);
		for (const part of [...(reading.stats ?? []), ...(reading.domains ?? [])])
			expect(part.at).toBe(1_000_050);
		expect(reading.stats?.length).toBeGreaterThan(0);
		expect(reading.domains?.length).toBeGreaterThan(0);
	});

	// The panel counts a rate from the times of two readings, so each part keeps the moment its driver read it, as this
	// server's parts do: libvirt's numbers are from the start of the call, Docker's from its end.
	test("a part is dated where in its call the driver read it, however long the call took", async () => {
		const deps = mockDeps();
		const { docker, vm } = deps as Required<Pick<typeof deps, "docker" | "vm">>;
		let passed = 0;
		let dockerRead = 0;
		const box = await boxWith({
			...deps,
			now: () => 1_000_000 + passed,
			monotonic: () => 10_000 + passed,
			vm: {
				...vm,
				stats: async () => {
					const started = 1_000_000 + passed;
					await Promise.resolve();
					passed += 3000;
					return (await vm.stats()).map((s) => ({ ...s, at: started }));
				},
			},
			docker: {
				...docker,
				stats: async () => {
					await Promise.resolve();
					passed += 2000;
					dockerRead = 1_000_000 + passed;
					return (await docker.stats()).map((s) => ({ ...s, at: dockerRead }));
				},
			},
		});
		const reading = await read(box);
		expect(reading.domains?.length).toBeGreaterThan(0);
		for (const domain of reading.domains ?? [])
			expect(domain.at).toBe(1_000_000);
		expect(reading.stats?.length).toBeGreaterThan(0);
		for (const stat of reading.stats ?? []) expect(stat.at).toBe(dockerRead);
		expect(dockerRead).toBeGreaterThan(1_000_000);
	});

	// The line holds 1 MiB and a longer one drops the connection, so also an honest box's largest answer is cut.
	test("an answer of long texts in every list is cut to what the line holds", async () => {
		const deps = mockDeps();
		const scopes = await deps.activity.scopes();
		const facts = await deps.activity.facts();
		// three bytes a character: within every limit of length, and more bytes than the line holds
		const long = "\u20ac".repeat(300);
		const box = await boxWith({
			...deps,
			activity: {
				...deps.activity,
				scopes: async () => ({
					...scopes,
					scopes: Array.from({ length: 800 }, (_, i) => ({
						path: `${i}${long}`.slice(0, 300),
						cpuUsec: 1,
						memoryBytes: 1,
						memoryLimitBytes: null,
						ioReadBytes: 1,
						ioWriteBytes: 1,
						pids: 1,
					})),
				}),
				facts: async () => facts,
			},
			docker: {
				containers: async () =>
					Array.from({ length: 300 }, (_, i) => ({
						id: i.toString(16).padStart(64, "0"),
						name: long,
						stack: long,
						project: long,
						service: long,
						state: "running" as const,
					})) as never,
				stats: async () => [],
			},
		});
		const reading = await read(box, true);
		expect(Buffer.byteLength(JSON.stringify(reading))).toBeLessThan(900_000);
		expect(reading.scopes?.scopes.length).toBeGreaterThan(0);
		expect(reading.containers?.length).toBeGreaterThan(0);
	});

	test("a box without these sources says the values are not available", async () => {
		const box = await boxWith(undefined);
		await expect(read(box)).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});
});

/** A process as the helper gives it. */
const counters = (pid: number, name = `p${pid}`) => ({
	pid,
	startTime: pid,
	ppid: 1,
	name,
	ticks: pid,
	rssBytes: 1000,
	kernel: false,
	faults: 0,
	childFaults: 0,
	ended: false,
	io: { readBytes: 1, writeBytes: 1 },
});
const sample = (processes: ReturnType<typeof counters>[]) => ({
	sampledAt: 1,
	monotonicMs: 1,
	cpuCount: 4,
	memTotalBytes: 1,
	totalProcesses: processes.length,
	truncated: false,
	processes,
	details: [],
});

describe("the processes of a box", () => {
	test("are what its own helper gives, asked for the ones to describe", async () => {
		const asked: [string, unknown][] = [];
		const helper: AgentHelper = {
			async call(op, args) {
				asked.push([op, args]);
				return op === "proc.sample"
					? sample([counters(10)])
					: { found: [{ inode: 5, pid: 10, startTime: 10 }], truncated: false };
			},
		};
		const box = await boxWith(mockDeps({ helper }));
		await expect(
			box.connection.request("activity.procs", { describe: [10] }),
		).resolves.toEqual(sample([counters(10)]));
		await expect(
			box.connection.request("activity.sockets", { inodes: [5] }),
		).resolves.toEqual({
			found: [{ inode: 5, pid: 10, startTime: 10 }],
			truncated: false,
		});
		expect(asked).toEqual([
			["proc.sample", { describe: [10] }],
			["proc.sockets", { inodes: [5] }],
		]);
	});

	test("are cut to the line, keeping the ones that used the most, and say so", async () => {
		const many = Array.from({ length: 12_000 }, (_, i) => counters(i + 1));
		const { helper } = helperSaying(() => sample(many));
		const box = await boxWith(mockDeps({ helper }));
		const got = await box.connection.request("activity.procs", {
			describe: [],
		});
		expect(got.truncated).toBe(true);
		expect(got.totalProcesses).toBe(12_000);
		expect(got.processes.length).toBeGreaterThan(1000);
		expect(got.processes.at(-1)?.pid).toBe(12_000);
		expect(Buffer.byteLength(JSON.stringify(got))).toBeLessThan(900_000);
	});

	test("are no more than a server has, also when more would fit the line", async () => {
		const some = Array.from({ length: 5000 }, (_, i) => counters(i + 1));
		const { helper } = helperSaying(() => sample(some));
		const box = await boxWith(mockDeps({ helper }));
		const got = await box.connection.request("activity.procs", {
			describe: [],
		});
		expect(got.processes).toHaveLength(BOX_PROCS_MAX);
		expect(got).toMatchObject({ truncated: true, totalProcesses: 5000 });
	});

	test("odd characters in a name do not cost the whole list", async () => {
		const { helper } = helperSaying(() => sample([counters(3, "a\u001bb")]));
		const box = await boxWith(mockDeps({ helper }));
		const got = await box.connection.request("activity.procs", {
			describe: [],
		});
		expect(got.processes[0]?.name).toBe("a?b");
	});

	test("an older helper is told apart; what else goes wrong is not repeated", async () => {
		let error: Error = new NeoError("INVALID", "Unknown operation");
		const { helper } = helperSaying(() => {
			throw error;
		});
		const box = await boxWith(mockDeps({ helper }));
		const ask = () =>
			box.connection.request("activity.procs", { describe: [] });
		await expect(ask()).rejects.toMatchObject({ code: "INVALID" });
		error = new Error("/proc/812/cmdline: postgres --password=hunter2");
		const failed = await ask().catch((e: Error) => e);
		expect((failed as Error).message).not.toMatch(/hunter2|cmdline/);
	});

	test("the sockets of the box's network, with no NAS among them, cut when there are too many", async () => {
		const asked: (readonly string[])[] = [];
		const deps = mockDeps();
		const box = await boxWith({
			...deps,
			activity: {
				...deps.activity,
				tcpSockets: async (nas) => {
					asked.push(nas);
					return {
						sockets: Array.from({ length: 5000 }, (_, inode) => ({
							inode,
							sent: 1,
							received: 2,
							nas: false,
						})),
						truncated: false,
					};
				},
			},
		});
		const got = await box.connection.request("activity.tcp", {});
		expect(got.sockets).toHaveLength(4096);
		expect(got.truncated).toBe(true);
		expect(asked).toEqual([[]]);
	});

	test("a list that is still being read is not started again", async () => {
		let calls = 0;
		const helper: AgentHelper = {
			call() {
				calls += 1;
				return new Promise(() => {});
			},
		};
		const box = await boxWith(mockDeps({ helper }));
		const ask = () =>
			box.connection.request("activity.procs", { describe: [] });
		void ask().catch(() => {});
		await expect(ask()).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(calls).toBe(1);
	});
});
