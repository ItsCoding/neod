import { availableParallelism } from "node:os";
import type {
	ActivityDriver,
	ContainerRecord,
	ContainerStats,
	DomainStats,
	ScopeCounters,
	ScopeSnapshot,
} from "@neo/host";
import type { HostSample, Machine } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { ActivityCollector } from "./collector.js";

const ID = "a531ce4ad551aef6dc112d44990c6a9b5ad53e0a08c7306f1318f28ca8b58171";
const ID2 = "b631ce4ad551aef6dc112d44990c6a9b5ad53e0a08c7306f1318f28ca8b58172";
const CPUS = 4;

const scope = (
	path: string,
	patch: Partial<ScopeCounters> = {},
): ScopeCounters => ({
	path,
	cpuUsec: 0,
	memoryBytes: 1000,
	memoryLimitBytes: null,
	ioReadBytes: 0,
	ioWriteBytes: 0,
	pids: 3,
	...patch,
});

const record = (
	id: string,
	name: string,
	patch: Partial<ContainerRecord> = {},
) =>
	({
		id,
		name,
		stack: null,
		project: null,
		service: null,
		image: "x",
		state: "running",
		health: null,
		exitCode: null,
		startedAt: null,
		restartCount: 0,
		ports: [],
		networks: [],
		labels: {},
		...patch,
	}) as ContainerRecord;

const machine = (name: string, id: string, state = "running") =>
	({ id, name, state, memoryMiB: 1024 }) as unknown as Machine;

const domain = (
	uuid: string,
	patch: Partial<DomainStats> = {},
): DomainStats => ({
	name: "web",
	uuid,
	state: 1,
	at: 0,
	cpuTimeNs: 0,
	vcpus: 2,
	balloonCurrentKiB: null,
	balloonAvailableKiB: null,
	balloonUnusedKiB: null,
	blockRdBytes: 0,
	blockWrBytes: 0,
	netRxBytes: 0,
	netTxBytes: 0,
	...patch,
});

const host = (patch: Partial<HostSample> = {}): HostSample => ({
	timestamp: 1,
	cpuPercent: 40,
	load1: 1,
	load5: 1,
	load15: 1,
	memory: { total: 8000, used: 4000, cache: 100 },
	disk: { total: 100, used: 10, readBps: 7, writeBps: 8 },
	network: [
		{ iface: "a", rxBps: 1, txBps: 2 },
		{ iface: "b", rxBps: 3, txBps: 4 },
	],
	...patch,
});

/** A world the test moves forward: scopes, docker and libvirt answers, the clock. */
function world() {
	const state = {
		now: 1_000_000,
		available: true,
		scopes: [] as ScopeCounters[],
		containers: [] as ContainerRecord[],
		stats: [] as ContainerStats[],
		machines: [] as Machine[],
		domains: [] as DomainStats[],
		dockerFails: false,
		statsFail: false,
		vmFails: false,
		scopesFail: false,
	};
	const activity: ActivityDriver = {
		async scopes(): Promise<ScopeSnapshot> {
			if (state.scopesFail) throw new Error("EACCES");
			return {
				available: state.available,
				reason: state.available ? null : "no cgroup v2",
				at: state.now,
				cpuCount: CPUS,
				memTotalBytes: 8000,
				scopes: state.available ? state.scopes : [],
			};
		},
		async facts() {
			throw new Error("not used");
		},
		async tcpSockets() {
			throw new Error("not used");
		},
		async nfsTables() {
			throw new Error("not used");
		},
		async diskCounters() {
			throw new Error("not used");
		},
	};
	const collector = new ActivityCollector({
		activity,
		docker: {
			async containers() {
				if (state.dockerFails) throw new Error("boom");
				return state.containers;
			},
			async stats() {
				if (state.statsFail) throw new Error("boom");
				return state.stats;
			},
		},
		vm: {
			async list() {
				if (state.vmFails) throw new Error("boom");
				return state.machines;
			},
			async stats() {
				return state.domains;
			},
		},
		clock: () => state.now,
	});
	return { state, collector };
}

const vmPath = "machine.slice/machine-qemu\\x2d1\\x2dweb.scope";
const cPath = `system.slice/docker-${ID}.scope`;

describe("rows", () => {
	test("a first round has the host only; the second has rates for every owner", async () => {
		const { state, collector } = world();
		state.scopes = [
			scope(cPath),
			scope(vmPath),
			scope("system.slice/neo.service"),
		];
		state.containers = [record(ID, "web-1", { stack: "web", service: "web" })];
		state.machines = [machine("web", "uuid-1")];
		const first = await collector.collect(host());
		expect(first.rows.map((r) => r.kind)).toEqual(["host"]);

		state.now += 10_000;
		state.scopes = [
			scope(cPath, {
				cpuUsec: 4_000_000,
				ioReadBytes: 5000,
				ioWriteBytes: 1000,
			}),
			scope(vmPath, { cpuUsec: 8_000_000, memoryBytes: 2_000_000 }),
			scope("system.slice/neo.service", { cpuUsec: 400_000 }),
		];
		const second = await collector.collect(host());
		const by = (kind: string, key: string) =>
			second.rows.find((r) => r.kind === kind && r.key === key);
		// 4 CPU-seconds of 10 s on 4 CPUs = 10 % of the host
		expect(by("container", "web-1")).toMatchObject({
			cpuPct: 10,
			memBytes: 1000,
			ioReadBps: 500,
			ioWriteBps: 100,
			stack: "web",
			service: "web",
			state: "running",
			name: "web-1",
		});
		expect(by("stack", "web")).toMatchObject({ cpuPct: 10, ioReadBps: 500 });
		expect(by("vm", "uuid-1")).toMatchObject({
			cpuPct: 20,
			memBytes: 2_000_000,
			name: "web",
			totalBytes: 1024 * 1024 * 1024,
		});
		expect(by("unit", "neo.service")).toMatchObject({ cpuPct: 1 });
		expect(by("host", "host")).toMatchObject({
			cpuPct: 40,
			memBytes: 4000,
			ioReadBps: 7,
			netRxBps: 4,
			netTxBps: 6,
			totalBytes: 8000,
		});
		expect(second.hostCpuCount).toBe(CPUS);
		expect(second.sources.cgroups.ok).toBe(true);
	});

	test("a stack row adds up its containers; a container outside any stack has none", async () => {
		const { state, collector } = world();
		const p2 = `system.slice/docker-${ID2}.scope`;
		state.containers = [
			record(ID, "a-1", { stack: "s" }),
			record(ID2, "b-1", { stack: "s", project: "ignored" }),
			record(`c${ID.slice(1)}`, "c-1"),
		];
		state.scopes = [scope(cPath), scope(p2)];
		await collector.collect(null);
		state.now += 10_000;
		state.scopes = [
			scope(cPath, { cpuUsec: 4_000_000, memoryBytes: 10 }),
			scope(p2, { cpuUsec: 4_000_000, memoryBytes: 20 }),
		];
		const { rows } = await collector.collect(null);
		expect(rows.filter((r) => r.kind === "stack")).toEqual([
			expect.objectContaining({ key: "s", cpuPct: 20, memBytes: 30, pids: 6 }),
		]);
		expect(rows.some((r) => r.key === "c-1")).toBe(false);
	});

	test("a compose project that is not a neod stack counts as a stack by its project name", async () => {
		const { state, collector } = world();
		state.containers = [record(ID, "x-1", { project: "other" })];
		state.scopes = [scope(cPath)];
		await collector.collect(null);
		state.now += 10_000;
		state.scopes = [scope(cPath, { cpuUsec: 1_000_000 })];
		const { rows } = await collector.collect(null);
		expect(rows.find((r) => r.kind === "stack")?.key).toBe("other");
	});

	test("a counter that went backwards (a recreated scope) is a rate of 0, never negative, and the next round recovers", async () => {
		const { state, collector } = world();
		state.containers = [record(ID, "web-1")];
		state.scopes = [scope(cPath, { cpuUsec: 9_000_000, ioReadBytes: 900 })];
		await collector.collect(null);
		state.now += 10_000;
		state.scopes = [scope(cPath, { cpuUsec: 1000, ioReadBytes: 10 })];
		const back = await collector.collect(null);
		expect(back.rows.find((r) => r.key === "web-1")).toMatchObject({
			cpuPct: 0,
			ioReadBps: 0,
		});
		state.now += 10_000;
		state.scopes = [scope(cPath, { cpuUsec: 4_001_000, ioReadBytes: 5010 })];
		const next = await collector.collect(null);
		expect(next.rows.find((r) => r.key === "web-1")).toMatchObject({
			cpuPct: 10,
			ioReadBps: 500,
		});
	});

	test("CPU never exceeds 100 percent of the host", async () => {
		const { state, collector } = world();
		state.containers = [record(ID, "web-1")];
		state.scopes = [scope(cPath)];
		await collector.collect(null);
		state.now += 1000;
		state.scopes = [scope(cPath, { cpuUsec: 99_000_000 })];
		const { rows } = await collector.collect(null);
		expect(rows.find((r) => r.key === "web-1")?.cpuPct).toBe(100);
	});

	test("container network rates come from Docker's counters", async () => {
		const { state, collector } = world();
		state.containers = [record(ID, "web-1")];
		state.scopes = [scope(cPath)];
		const stat = (rx: number, tx: number, at: number): ContainerStats => ({
			id: ID,
			cpuPercent: 0,
			memoryBytes: 0,
			memoryLimitBytes: 0,
			netRxBytes: rx,
			netTxBytes: tx,
			at,
		});
		state.stats = [stat(1000, 100, state.now)];
		await collector.collect(null);
		state.now += 10_000;
		state.scopes = [scope(cPath, { cpuUsec: 1 })];
		state.stats = [stat(6000, 600, state.now)];
		const { rows } = await collector.collect(null);
		expect(rows.find((r) => r.key === "web-1")).toMatchObject({
			netRxBps: 500,
			netTxBps: 50,
		});
	});

	test("VM disk and network rates come from libvirt, CPU and memory from the cgroup", async () => {
		const { state, collector } = world();
		state.machines = [machine("web", "uuid-1")];
		state.scopes = [scope(vmPath)];
		state.domains = [domain("uuid-1", { at: state.now })];
		await collector.collect(null);
		state.now += 10_000;
		state.scopes = [scope(vmPath, { cpuUsec: 4_000_000, memoryBytes: 777 })];
		state.domains = [
			domain("uuid-1", {
				at: state.now,
				blockRdBytes: 10_000,
				blockWrBytes: 2000,
				netRxBytes: 50_000,
				netTxBytes: 1000,
			}),
		];
		const { rows } = await collector.collect(null);
		expect(rows.find((r) => r.kind === "vm")).toMatchObject({
			cpuPct: 10,
			memBytes: 777,
			ioReadBps: 1000,
			ioWriteBps: 200,
			netRxBps: 5000,
			netTxBps: 100,
		});
	});

	test("a stopped machine has no row", async () => {
		const { state, collector } = world();
		state.machines = [machine("web", "uuid-1", "stopped")];
		state.scopes = [scope(vmPath)];
		await collector.collect(null);
		state.now += 10_000;
		state.scopes = [scope(vmPath, { cpuUsec: 1_000_000 })];
		const { rows } = await collector.collect(null);
		expect(rows.some((r) => r.kind === "vm")).toBe(false);
	});
});

// A second box says how many machines and scopes it has: each machine's scope is not searched for among all of them.
describe("many machines and many scopes of machines", () => {
	test("cost one pass over the scopes, not one per machine", async () => {
		const { state, collector } = world();
		state.machines = Array.from({ length: 2000 }, (_, i) =>
			machine(`vm-${i}`, `id-${i}`),
		);
		state.scopes = Array.from({ length: 8000 }, (_, i) =>
			scope(`machine.slice/machine-qemu\\x2d1\\x2dother\\x2d${i}.scope`),
		);
		const from = performance.now();
		await collector.collect(null);
		// searched one by one this is 16 million names taken apart
		expect(performance.now() - from).toBeLessThan(2000);
	});
});

describe("missing sources", () => {
	test("without cgroup v2 the sources say why, Docker's and libvirt's own figures stand in, and no unit rows exist", async () => {
		const { state, collector } = world();
		state.available = false;
		state.containers = [record(ID, "web-1")];
		state.stats = [
			{
				id: ID,
				cpuPercent: 200,
				memoryBytes: 5000,
				memoryLimitBytes: 9000,
				at: state.now,
			},
		];
		state.machines = [machine("web", "uuid-1")];
		state.domains = [
			domain("uuid-1", {
				at: state.now,
				cpuTimeNs: 0,
				balloonAvailableKiB: 10,
				balloonUnusedKiB: 4,
			}),
		];
		await collector.collect(null);
		state.now += 10_000;
		state.stats = [{ ...state.stats[0], at: state.now } as ContainerStats];
		state.domains = [
			domain("uuid-1", {
				at: state.now,
				cpuTimeNs: 20_000_000_000,
				balloonAvailableKiB: 10,
				balloonUnusedKiB: 4,
			}),
		];
		const snap = await collector.collect(null);
		expect(snap.sources.cgroups).toEqual({ ok: false, reason: "no cgroup v2" });
		expect(snap.rows.find((r) => r.key === "web-1")).toMatchObject({
			cpuPct: 50,
			memBytes: 5000,
			totalBytes: 9000,
		});
		// 20 CPU-seconds... of 10 s on 4 CPUs would be 50 percent, libvirt's ns are the VM's own CPU time
		expect(snap.rows.find((r) => r.kind === "vm")).toMatchObject({
			cpuPct: 50,
			memBytes: 6 * 1024,
		});
		expect(snap.rows.some((r) => r.kind === "unit")).toBe(false);
	});

	test("a failing cgroup read is a source with a reason and no throw", async () => {
		const { state, collector } = world();
		state.scopesFail = true;
		const snap = await collector.collect(host());
		expect(snap.sources.cgroups.ok).toBe(false);
		expect(snap.sources.cgroups.reason).toMatch(/could not be read/);
		expect(snap.rows.map((r) => r.kind)).toEqual(["host"]);
	});

	test("when the cgroup read fails the containers still show, with Docker's figures and the machine's own CPU count", async () => {
		const { state, collector } = world();
		state.scopesFail = true;
		state.containers = [record(ID, "web-1")];
		state.stats = [
			{
				id: ID,
				cpuPercent: 200,
				memoryBytes: 5000,
				memoryLimitBytes: 9000,
				at: state.now,
			},
		];
		await collector.collect(null);
		state.now += 10_000;
		const snap = await collector.collect(null);
		expect(snap.sources.cgroups.ok).toBe(false);
		const row = snap.rows.find((r) => r.key === "web-1");
		expect(row).toMatchObject({ memBytes: 5000, totalBytes: 9000 });
		expect(row?.cpuPct).toBeCloseTo(
			Math.min(100, 200 / availableParallelism()),
		);
	});

	test("a running container with no cgroup scope while cgroups work shows with Docker's figures", async () => {
		const { state, collector } = world();
		state.containers = [record(ID, "web-1"), record(ID2, "db-1")];
		state.scopes = [scope(cPath, { cpuUsec: 0, memoryBytes: 700 })];
		state.stats = [
			{
				id: ID,
				cpuPercent: 40,
				memoryBytes: 1,
				memoryLimitBytes: 0,
				at: state.now,
			},
			{
				id: ID2,
				cpuPercent: 200,
				memoryBytes: 5000,
				memoryLimitBytes: 9000,
				at: state.now,
			},
		];
		await collector.collect(null);
		state.now += 10_000;
		state.scopes = [scope(cPath, { cpuUsec: 10_000_000, memoryBytes: 700 })];
		const snap = await collector.collect(null);
		expect(snap.sources.cgroups.ok).toBe(true);
		// with a scope: the cgroup's numbers; without one: Docker's (a percent of one core, over the 4 CPUs)
		expect(snap.rows.find((r) => r.key === "web-1")).toMatchObject({
			memBytes: 700,
		});
		expect(snap.rows.find((r) => r.key === "db-1")).toMatchObject({
			cpuPct: 50,
			memBytes: 5000,
			totalBytes: 9000,
		});
	});

	test("without Docker or machines the sources say they are off", async () => {
		const collector = new ActivityCollector({
			activity: {
				async tcpSockets() {
					throw new Error("not used");
				},
				async nfsTables() {
					throw new Error("not used");
				},
				async diskCounters() {
					throw new Error("not used");
				},
				async scopes() {
					return {
						available: true,
						reason: null,
						at: 5,
						cpuCount: 2,
						memTotalBytes: 1,
						scopes: [],
					};
				},
				async facts() {
					throw new Error("n/a");
				},
			},
		});
		const snap = await collector.collect(null);
		expect(snap.sources.docker).toEqual({
			ok: false,
			reason: "Docker is switched off in this neod.",
		});
		expect(snap.sources.libvirt.ok).toBe(false);
		expect(snap.rows).toEqual([]);
	});

	test("when Docker stops answering, the container and stack rows of the round before are kept and the source is marked", async () => {
		const { state, collector } = world();
		state.containers = [record(ID, "web-1", { stack: "web" })];
		state.scopes = [scope(cPath)];
		await collector.collect(null);
		state.now += 10_000;
		state.scopes = [scope(cPath, { cpuUsec: 4_000_000 })];
		const good = await collector.collect(null);
		expect(good.rows.filter((r) => r.kind === "container")).toHaveLength(1);
		state.now += 10_000;
		state.dockerFails = true;
		const stale = await collector.collect(null);
		expect(stale.sources.docker).toEqual({
			ok: false,
			reason: "Docker did not answer.",
		});
		expect(stale.rows.find((r) => r.key === "web-1")?.cpuPct).toBe(10);
		expect(stale.rows.find((r) => r.kind === "stack")?.key).toBe("web");
	});

	test("when only Docker's stats fail the source stays ok with a note and the rows still carry cgroup numbers", async () => {
		const { state, collector } = world();
		state.containers = [record(ID, "web-1")];
		state.scopes = [scope(cPath)];
		await collector.collect(null);
		state.now += 10_000;
		state.statsFail = true;
		state.scopes = [scope(cPath, { cpuUsec: 4_000_000 })];
		const snap = await collector.collect(null);
		expect(snap.sources.docker.ok).toBe(true);
		expect(snap.sources.docker.reason).toMatch(/network numbers/);
		expect(snap.rows.find((r) => r.key === "web-1")).toMatchObject({
			cpuPct: 10,
			netRxBps: 0,
		});
	});

	test("a container scope Docker does not know is not shown", async () => {
		const { state, collector } = world();
		state.scopes = [scope(cPath)];
		await collector.collect(null);
		state.now += 10_000;
		state.scopes = [scope(cPath, { cpuUsec: 4_000_000 })];
		const snap = await collector.collect(null);
		expect(snap.rows).toEqual([]);
	});
});
