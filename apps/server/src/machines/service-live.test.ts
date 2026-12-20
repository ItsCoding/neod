import { randomUUID } from "node:crypto";
import { createMockVm, type DomainStats, type VmEvent } from "@neo/host";
import type { MachinesEvent } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import type { Timers } from "../metrics/service.js";
import { MachineEventLog } from "./event-log.js";
import { permissiveGuard } from "./guard.js";
import { MachineRuntime } from "./runtime.js";
import { MachineService } from "./service.js";
import { VmMetricsService } from "./vm-metrics.js";

const settle = () => vi.advanceTimersByTimeAsync(150);

let services: MachineService[] = [];

function setup(opts: { stats?: () => DomainStats[] } = {}) {
	const mock = createMockVm({ clock: Date.now });
	let emit: (event: VmEvent) => void = () => {};
	const driver = {
		...mock,
		watch: (listener: (event: VmEvent) => void) => {
			emit = listener;
			return mock.watch(listener);
		},
		stats: async () => (opts.stats ? opts.stats() : []),
	};
	const db = openDb(":memory:");
	runMigrations(db);
	const log = new MachineEventLog(db, Date.now);
	const runtime = new MachineRuntime(db);
	const pending: Array<() => void> = [];
	const timers: Timers = {
		setTimeout: (cb) => {
			pending.push(cb);
			return pending.length;
		},
		clearTimeout: () => {},
	};
	const vmMetrics = new VmMetricsService({ driver, clock: Date.now, timers });
	const service = new MachineService({
		driver,
		db,
		clock: Date.now,
		guard: permissiveGuard,
		pollMs: 3_600_000,
		log,
		runtime,
		vmMetrics,
	});
	services.push(service);
	const events: MachinesEvent[] = [];
	service.events.on("change", (e) => events.push(e));
	return {
		service,
		mock,
		driver,
		log,
		runtime,
		vmMetrics,
		events,
		emit: (e: VmEvent) => emit(e),
		sampleNow: async () => {
			pending.shift()?.();
			await Promise.resolve();
			await Promise.resolve();
		},
		start: () => vmMetrics.start(),
	};
}

const idOf = (service: MachineService, name: string): string =>
	service.list().find((m) => m.name === name)?.id ?? "";

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date("2026-10-25T18:42:00Z"));
});
afterEach(async () => {
	for (const service of services) await service.stop();
	services = [];
	vi.useRealTimers();
});

const lifecycle = (name: string, detail: string, at = Date.now()): VmEvent => ({
	type: "domain",
	name,
	event: "lifecycle",
	detail,
	at,
});

describe("MachineService event log and start time", () => {
	test("a start writes a line and the start time; a stop clears it and writes one line only", async () => {
		const s = setup();
		await s.service.start();
		const id = idOf(s.service, "haos");
		const at = Date.now();
		s.emit(lifecycle("haos", "Started Booted", at));
		expect(s.runtime.startedAt(id)).toBe(at);
		expect(s.log.list(id, 10).map((l) => [l.source, l.message])).toEqual([
			["libvirt", "Machine started"],
		]);
		// both events of one stop arrive: one line
		s.emit(
			lifecycle("haos", "Shutdown Finished after host request", at + 1000),
		);
		s.emit(lifecycle("haos", "Stopped Destroyed", at + 1001));
		expect(s.runtime.startedAt(id)).toBeNull();
		expect(s.log.list(id, 10).map((l) => l.message)).toEqual([
			"Machine started",
			"Machine stopped",
		]);
	});

	test("the overlay shows the recorded start time of a running machine", async () => {
		const s = setup();
		await s.service.start();
		const id = idOf(s.service, "dev-debian-01");
		s.runtime.set(id, 12345);
		await s.service.refresh("dev-debian-01");
		expect(
			s.service.list().find((m) => m.name === "dev-debian-01")?.startedAt,
		).toBe(12345);
		// a stopped machine has none, whatever is stored
		s.runtime.set(idOf(s.service, "haos"), 999);
		expect(
			s.service.list().find((m) => m.name === "haos")?.startedAt,
		).toBeNull();
	});

	test("start on startup: stopped machines lose a stale start time, running ones keep it", async () => {
		const s = setup();
		await s.service.start();
		await s.service.stop();
		s.runtime.set(idOf(s.service, "haos"), 1);
		s.runtime.set(idOf(s.service, "dev-debian-01"), 2);
		await s.service.start();
		expect(s.runtime.startedAt(idOf(s.service, "haos"))).toBeNull();
		expect(s.runtime.startedAt(idOf(s.service, "dev-debian-01"))).toBe(2);
	});

	test("stop records stoppedAt: the machine shows it, a start clears it", async () => {
		const s = setup();
		await s.service.start();
		const find = () =>
			s.service.list().find((m) => m.name === "dev-debian-01") ?? null;
		const at = Date.now();
		s.emit(lifecycle("dev-debian-01", "Started Booted", at));
		await s.service.refresh("dev-debian-01");
		expect(find()?.stoppedAt).toBeNull();
		vi.setSystemTime(at + 5_000);
		// the mock driver emits the stop event itself, stamped with its clock
		await s.mock.power("dev-debian-01", "forceOff");
		await s.service.refresh("dev-debian-01");
		expect(find()).toMatchObject({
			state: "stopped",
			stoppedAt: at + 5_000,
			startedAt: null,
		});
		// a second stop line of the same stop does not move it
		s.emit(lifecycle("dev-debian-01", "Stopped Destroyed", at + 6_000));
		expect(find()?.stoppedAt).toBe(at + 5_000);
		await s.mock.power("dev-debian-01", "start");
		s.emit(lifecycle("dev-debian-01", "Started Booted", at + 60_000));
		await s.service.refresh("dev-debian-01");
		expect(find()).toMatchObject({ state: "running", stoppedAt: null });
	});

	test("restart reconciliation fills stoppedAt once", async () => {
		const s = setup();
		await s.service.start();
		await s.service.stop();
		const id = idOf(s.service, "haos");
		// neo saw haos start, then was down while it stopped
		s.runtime.set(id, 1);
		const first = Date.now();
		await s.service.start();
		expect(s.service.list().find((m) => m.name === "haos")?.stoppedAt).toBe(
			first,
		);
		await s.service.stop();
		vi.setSystemTime(first + 3_600_000);
		await s.service.start();
		expect(s.service.list().find((m) => m.name === "haos")?.stoppedAt).toBe(
			first,
		);
	});

	test("a stopped machine without a record keeps the stop time the driver knows", async () => {
		const s = setup();
		await s.service.start();
		const haos = s.service.list().find((m) => m.name === "haos");
		// the mock seeds haos as stopped two days before its clock
		expect(haos?.stoppedAt).toBe(Date.now() - 2 * 86_400_000);
	});

	test("a pause because the host is out of disk space is an error line", async () => {
		const s = setup();
		await s.service.start();
		const id = idOf(s.service, "dev-debian-01");
		const detail = await s.mock.get("dev-debian-01");
		if (!detail) throw new Error("seed machine missing");
		vi.spyOn(s.driver, "get").mockResolvedValueOnce({
			...detail,
			state: "paused",
			pausedReason: "ioerror",
		});
		await s.service.refresh("dev-debian-01");
		expect(s.log.list(id, 10).filter((l) => l.level === "error")).toEqual([
			expect.objectContaining({
				source: "libvirt",
				message: "Paused: the host is out of disk space",
			}),
		]);
		// reading it again does not repeat the line
		vi.spyOn(s.driver, "get").mockResolvedValueOnce({
			...detail,
			state: "paused",
			pausedReason: "ioerror",
		});
		await s.service.refresh("dev-debian-01");
		expect(s.log.list(id, 10).filter((l) => l.level === "error")).toHaveLength(
			1,
		);
	});

	test("neod's own actions are logged, successes and failures", async () => {
		const s = setup();
		await s.service.start();
		await s.service.power("haos", "start", randomUUID());
		await expect(
			s.service.power("haos", "start", randomUUID()),
		).rejects.toMatchObject({ code: "CONFLICT" });
		const lines = s.log
			.list(idOf(s.service, "haos"), 10)
			.filter((l) => l.source === "neo");
		expect(lines.map((l) => [l.level, l.source, l.message])).toEqual([
			["info", "neo", "Start requested"],
			["warn", "neo", "Start requested failed: haos is already running"],
		]);
	});

	test("a deleted machine takes its log with it", async () => {
		const s = setup();
		await s.service.start();
		const id = idOf(s.service, "haos");
		s.log.add(id, "info", "neo", "x");
		await s.mock.deleteMachine("haos", { deleteDisks: false });
		await s.service.refresh("haos");
		expect(s.log.list(id, 10)).toEqual([]);
	});
});

describe("MachineService live numbers", () => {
	test("the guest address and the first agent answer", async () => {
		const s = setup();
		await s.service.start();
		await settle();
		const dev = s.service.list().find((m) => m.name === "dev-debian-01");
		expect(dev?.ip).toBeTruthy();
		expect(dev?.ipSource).toBeTruthy();
		const lines = s.log.list(idOf(s.service, "dev-debian-01"), 10);
		expect(
			lines.filter((l) => l.message === "Guest agent connected").length,
		).toBeLessThanOrEqual(1);
	});

	test("cpu and memory come from the newest point and a new point is sent to the watchers", async () => {
		let n = 0;
		const uuid = (name: string, services: MachineService[]) =>
			idOf(services[0] as MachineService, name);
		void uuid;
		const s = setup({
			stats: () => {
				const id = idOf(services[0] as MachineService, "dev-debian-01");
				return [
					{
						name: "dev-debian-01",
						uuid: id,
						state: 1,
						at: Date.now(),
						cpuTimeNs: n * 4e9,
						vcpus: 4,
						balloonCurrentKiB: 8_388_608,
						balloonAvailableKiB: 8_000_000,
						balloonUnusedKiB: 3_000_000,
						blockRdBytes: 0,
						blockWrBytes: 0,
						netRxBytes: 0,
						netTxBytes: 0,
					},
				];
			},
		});
		await s.service.start();
		s.start();
		await s.sampleNow();
		n = 1;
		vi.setSystemTime(Date.now() + 10_000);
		s.events.length = 0;
		await s.sampleNow();
		await settle();
		const dev = s.service.list().find((m) => m.name === "dev-debian-01");
		// 4 CPU-seconds in 10 s on 4 vCPUs
		expect(dev?.cpuPercent).toBe(10);
		expect(dev?.memoryUsedMiB).toBe(Math.round(5_000_000 / 1024));
		expect(s.events).toContainEqual(
			expect.objectContaining({
				kind: "upsert",
				machine: expect.objectContaining({
					name: "dev-debian-01",
					cpuPercent: 10,
				}),
			}),
		);
		// a stopped machine shows nothing
		expect(
			s.service.list().find((m) => m.name === "haos")?.cpuPercent,
		).toBeNull();
	});
});
