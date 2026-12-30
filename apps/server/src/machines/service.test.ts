import { randomUUID } from "node:crypto";
import { createMockVm, type VmDriver, type VmEvent } from "@neo/host";
import type { MachinesEvent } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { permissiveGuard } from "./guard.js";
import { MachineService } from "./service.js";

let services: MachineService[] = [];

function setup(
	options: {
		silentEvents?: boolean;
		pollMs?: number;
		startBlocked?: () => string | null;
		goingDown?: (box: string) => string | null;
	} = {},
) {
	const mock = createMockVm({ clock: Date.now });
	let emit: (event: VmEvent) => void = () => {};
	// With `silentEvents` the driver changes state without telling anybody, as libvirt does for some operations.
	const driver: VmDriver = options.silentEvents
		? {
				...mock,
				watch: (listener) => {
					emit = listener;
					return () => {};
				},
			}
		: {
				...mock,
				watch: (listener) => {
					emit = listener;
					return mock.watch(listener);
				},
			};
	const db = openDb(":memory:");
	runMigrations(db);
	const logs: string[] = [];
	const errors: unknown[] = [];
	const service = new MachineService({
		driver,
		db,
		clock: Date.now,
		guard: permissiveGuard,
		pollMs: options.pollMs,
		startBlocked: options.startBlocked,
		goingDown: options.goingDown,
		onError: (e) => errors.push(e),
		onLog: (name, level, message) => logs.push(`${level} ${name}: ${message}`),
	});
	services.push(service);
	const events: MachinesEvent[] = [];
	service.events.on("change", (e) => events.push(e));
	return {
		service,
		mock,
		driver,
		emit: (e: VmEvent) => emit(e),
		events,
		logs,
		errors,
	};
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date("2026-10-25T18:42:00Z"));
});
afterEach(async () => {
	for (const service of services) await service.stop();
	services = [];
	vi.useRealTimers();
});

const settle = () => vi.advanceTimersByTimeAsync(150);

describe("MachineService", () => {
	test("start loads the seed", async () => {
		const { service } = setup();
		await service.start();
		expect(service.list().map((m) => [m.name, m.state])).toEqual([
			["dev-debian-01", "running"],
			["haos", "stopped"],
			["win11-desktop", "running"],
		]);
		expect(service.list().every((m) => m.busy === null)).toBe(true);
	});

	test("no address is asked of a box that is away or being updated", async () => {
		const { service, driver, errors } = setup();
		const list = driver.list.bind(driver);
		// the machines of a box that does not answer stay listed, marked offline, and the box refuses every question
		vi.spyOn(driver, "list").mockImplementation(async () =>
			(await list()).map((m) =>
				m.name === "win11-desktop" ? { ...m, offline: true } : m,
			),
		);
		const addresses = vi.spyOn(driver, "addresses");
		await service.start();
		await settle();
		expect(addresses.mock.calls.map(([name]) => name)).toEqual([
			"dev-debian-01",
		]);
		expect(errors).toEqual([]);
	});

	test("a domain event re-reads that machine and emits upsert", async () => {
		const { service, mock, events } = setup();
		await service.start();
		events.length = 0;
		await mock.power("haos", "start");
		await settle();
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({
			kind: "upsert",
			machine: { name: "haos", state: "running" },
		});
		expect(service.list().find((m) => m.name === "haos")?.state).toBe(
			"running",
		);
	});

	test("a burst of events for one machine is read once", async () => {
		const { service, mock, driver, emit } = setup();
		await service.start();
		const get = vi.spyOn(driver, "get");
		await mock.power("haos", "start");
		emit({
			type: "domain",
			name: "haos",
			event: "lifecycle",
			detail: "x",
			at: 1,
		});
		emit({
			type: "domain",
			name: "haos",
			event: "lifecycle",
			detail: "y",
			at: 2,
		});
		await settle();
		expect(get.mock.calls.filter(([n]) => n === "haos")).toHaveLength(1);
	});

	test("a machine that vanished is removed", async () => {
		const { service, mock, events } = setup();
		await service.start();
		events.length = 0;
		await mock.deleteMachine("haos", { deleteDisks: false });
		await settle();
		expect(events).toContainEqual({ kind: "remove", name: "haos" });
		expect(service.list().some((m) => m.name === "haos")).toBe(false);
	});

	test("resync emits a snapshot", async () => {
		const { service, events, emit } = setup();
		await service.start();
		events.length = 0;
		emit({ type: "resync" });
		await settle();
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({ kind: "snapshot" });
		expect(events[0]?.kind === "snapshot" && events[0].machines).toHaveLength(
			3,
		);
	});

	test("a driver notice reaches the log hook and changes nothing about the machine", async () => {
		const { service, events, emit, logs } = setup();
		await service.start();
		events.length = 0;
		emit({
			type: "notice",
			name: "haos",
			code: "cdrom.reinsert-failed",
			message: "Could not put win.iso back into drive sda after the snapshot",
		});
		await settle();
		expect(logs).toEqual([
			"warn haos: Could not put win.iso back into drive sda after the snapshot",
		]);
		expect(events).toEqual([]);
	});

	test("poll emits only changes", async () => {
		const { service, mock, events } = setup({
			silentEvents: true,
			pollMs: 1000,
		});
		await service.start();
		events.length = 0;
		await vi.advanceTimersByTimeAsync(1000);
		expect(events).toEqual([]);
		await mock.power("haos", "start");
		await vi.advanceTimersByTimeAsync(1000);
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({
			kind: "upsert",
			machine: { name: "haos", state: "running" },
		});
	});

	test("start survives a driver that cannot list yet and the poll recovers", async () => {
		const { service, driver, errors, events } = setup({ pollMs: 1000 });
		const list = vi
			.spyOn(driver, "list")
			.mockRejectedValueOnce(new Error("libvirt is down"));
		await service.start();
		expect(errors).toHaveLength(1);
		expect(service.list()).toEqual([]);
		// an empty list because libvirt was unreachable is not "no machines": whoever cleans up on absence must wait
		expect(service.loaded).toBe(false);
		await vi.advanceTimersByTimeAsync(1000);
		expect(list).toHaveBeenCalledTimes(2);
		expect(service.loaded).toBe(true);
		expect(service.list()).toHaveLength(3);
		expect(events.filter((e) => e.kind === "upsert")).toHaveLength(3);
	});

	test("power start on a running machine is CONFLICT and the driver is not called", async () => {
		const { service, driver } = setup();
		await service.start();
		const power = vi.spyOn(driver, "power");
		await expect(
			service.power("dev-debian-01", "start", randomUUID()),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: "dev-debian-01 is already running",
		});
		await expect(
			service.power("haos", "shutdown", randomUUID()),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: "haos is not running",
		});
		expect(power).not.toHaveBeenCalled();
	});

	test("a machine does not start while the box says it may not (a hardware check holds its memory), but can stop", async () => {
		let blocked: string | null =
			"busy: a hardware check is running on this server";
		const { service, driver } = setup({ startBlocked: () => blocked });
		await service.start();
		const power = vi.spyOn(driver, "power");
		await expect(
			service.power("haos", "start", randomUUID()),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: "busy: a hardware check is running on this server",
		});
		expect(power).not.toHaveBeenCalled();
		// a machine that runs may still be stopped
		await service.power("win11-desktop", "shutdown", randomUUID());
		expect(power).toHaveBeenCalledTimes(1);
		blocked = null;
		await service.power("haos", "start", randomUUID());
		expect(power).toHaveBeenCalledTimes(2);
	});

	test("nothing starts on a computer that is going down, but what the restart itself starts again", async () => {
		const why = "box-2 is about to be restarted or switched off";
		let down: string | null = "box-2";
		const { service, driver } = setup({
			goingDown: (box) => (box === down ? why : null),
		});
		await service.start();
		const box = vi.spyOn(service, "boxOf").mockReturnValue("box-2");
		const power = vi.spyOn(driver, "power");
		const refused = { code: "CONFLICT", message: why };
		await expect(
			service.power("haos", "start", randomUUID()),
		).rejects.toMatchObject(refused);
		const back = vi.fn(async () => {});
		await expect(
			service.run("haos", "revert", randomUUID(), back),
		).rejects.toMatchObject(refused);
		expect(back).not.toHaveBeenCalled();
		expect(power).not.toHaveBeenCalled();
		// it is being shut down, after all
		await service.power("win11-desktop", "shutdown", randomUUID());
		await service.power("haos", "start", randomUUID(), { byRestart: true });
		expect(power).toHaveBeenCalledTimes(2);
		down = null;
		box.mockRestore();
	});

	test("says which machine of a computer is worked on", async () => {
		const { service } = setup();
		await service.start();
		const boxOf = vi
			.spyOn(service, "boxOf")
			.mockImplementation((name) => (name === "haos" ? "box-2" : "local"));
		let done = () => {};
		const work = service.run(
			"haos",
			"snapshot",
			randomUUID(),
			() => new Promise<void>((over) => (done = over)),
		);
		await vi.waitFor(() => expect(service.busyWith("box-2")).toBe("haos"));
		expect(service.busyWith("box-3")).toBeNull();
		// for this server it counts wherever it is: neod does it
		expect(service.busyWith()).toBe("haos");
		done();
		await work;
		await vi.waitFor(() => expect(service.busyWith("box-2")).toBeNull());
		boxOf.mockRestore();
	});

	test("power of an unknown machine is NOT_FOUND", async () => {
		const { service } = setup();
		await service.start();
		await expect(
			service.power("nope", "start", randomUUID()),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});

	test("a retried power with the same opId after a dropped connection starts the machine once", async () => {
		const { service, driver } = setup();
		await service.start();
		const power = vi.spyOn(driver, "power");
		const opId = randomUUID();
		await service.power("haos", "start", opId);
		// The browser never saw the answer and sends the same call again.
		await service.power("haos", "start", opId);
		expect(power).toHaveBeenCalledTimes(1);
		expect(service.list().find((m) => m.name === "haos")?.state).toBe(
			"running",
		);
	});

	test("busy shows while an operation runs and is gone after, with the machine re-read", async () => {
		const { service, events } = setup();
		await service.start();
		events.length = 0;
		let release = () => {};
		const hold = new Promise<void>((resolve) => {
			release = resolve;
		});
		const run = service.run("haos", "snapshot", randomUUID(), () => hold);
		await vi.advanceTimersByTimeAsync(1);
		expect(service.list().find((m) => m.name === "haos")?.busy).toMatchObject({
			op: "snapshot",
		});
		expect(events.at(-1)).toMatchObject({
			kind: "upsert",
			machine: { busy: { op: "snapshot" } },
		});
		release();
		await run;
		await vi.advanceTimersByTimeAsync(1);
		expect(service.list().find((m) => m.name === "haos")?.busy).toBeNull();
		expect(events.at(-1)).toMatchObject({
			kind: "upsert",
			machine: { name: "haos", busy: null },
		});
	});

	test("run re-reads the machine after an op that raises no event", async () => {
		const { service, driver } = setup({ silentEvents: true });
		await service.start();
		const get = vi.spyOn(driver, "get");
		await service.run("haos", "snapshot", randomUUID(), async () => {});
		expect(get).toHaveBeenCalledWith("haos");
	});

	test("hold makes power CONFLICT until released", async () => {
		const { service, driver } = setup();
		await service.start();
		const power = vi.spyOn(driver, "power");
		const release = await service.hold("haos", "export");
		expect(service.list().find((m) => m.name === "haos")?.busy).toMatchObject({
			op: "export",
		});
		await expect(
			service.power("haos", "start", randomUUID()),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: "haos is busy: export",
		});
		await expect(service.hold("haos", "export")).rejects.toMatchObject({
			code: "CONFLICT",
		});
		release();
		release();
		await service.power("haos", "start", randomUUID());
		expect(power).toHaveBeenCalledTimes(1);
	});

	test("reserveName blocks the name until released", async () => {
		const { service } = setup();
		const release = service.reserveName("new-box");
		const second = service.reserveName("new-box");
		expect(service.isReserved("new-box")).toBe(true);
		release();
		expect(service.isReserved("new-box")).toBe(true);
		second();
		expect(service.isReserved("new-box")).toBe(false);
		expect(service.isReserved("other")).toBe(false);
	});

	test("a name that is being created shows as busy: create, and nothing but the create itself may use it (M-6)", async () => {
		const { service, mock } = setup();
		await service.start();
		const release = service.reserveName("haos");
		expect(service.list().find((m) => m.name === "haos")?.busy).toMatchObject({
			op: "create",
		});
		await expect(
			service.power("haos", "start", randomUUID()),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: "haos is being created",
		});
		const unreserved = vi.spyOn(mock, "power");
		expect(unreserved).not.toHaveBeenCalled();
		release();
		expect(service.list().find((m) => m.name === "haos")?.busy).toBeNull();
	});

	test("many open watchers are no leak warning (M-17)", () => {
		const { service } = setup();
		expect(service.events.getMaxListeners()).toBe(0);
	});

	test("a read that started before a change is followed by a second read (M-5)", async () => {
		const { service, driver } = setup({ silentEvents: true });
		await service.start();
		const realGet = driver.get.bind(driver);
		let calls = 0;
		let release = () => {};
		const first = new Promise<void>((resolve) => {
			release = resolve;
		});
		vi.spyOn(driver, "get").mockImplementation(async (name) => {
			calls++;
			if (calls === 1) await first;
			return realGet(name);
		});
		const a = service.refresh("haos");
		// the change happens while the first read is still waiting
		const b = service.refresh("haos");
		release();
		await Promise.all([a, b]);
		expect(calls).toBe(2);
	});

	test("a domain the API cannot show does not break the list (M-7)", async () => {
		const { service, driver } = setup();
		const list = await driver.list();
		const odd = { ...(list[0] as (typeof list)[number]), name: "-legacy" };
		vi.spyOn(driver, "list").mockResolvedValue([...list, odd]);
		await service.start();
		expect(service.list().map((m) => m.name)).not.toContain("-legacy");
		expect(service.list().length).toBe(list.length);
	});

	test("a shutdown keeps the machine busy until it stops", async () => {
		const { service, driver } = setup({ silentEvents: true });
		await service.start();
		// The guest takes its time: the driver accepts the request, the state stays running.
		vi.spyOn(driver, "power").mockResolvedValue();
		await service.power("dev-debian-01", "shutdown", randomUUID());
		expect(
			service.list().find((m) => m.name === "dev-debian-01")?.busy,
		).toMatchObject({
			op: "shutdown",
		});
		await vi.advanceTimersByTimeAsync(60_000);
		expect(
			service.list().find((m) => m.name === "dev-debian-01")?.busy,
		).toMatchObject({
			op: "shutdown",
		});
	});

	test("a shutdown that never happens is given up after two minutes and logged", async () => {
		const { service, driver, logs, events } = setup({ silentEvents: true });
		await service.start();
		vi.spyOn(driver, "power").mockResolvedValue();
		await service.power("dev-debian-01", "shutdown", randomUUID());
		events.length = 0;
		await vi.advanceTimersByTimeAsync(120_001);
		expect(logs).toEqual([
			"warn dev-debian-01: did not shut down within 2 minutes",
		]);
		expect(
			service.list().find((m) => m.name === "dev-debian-01")?.busy,
		).toBeNull();
		expect(events.at(-1)).toMatchObject({
			kind: "upsert",
			machine: { busy: null },
		});
	});

	test("a shutdown that completes clears busy at once", async () => {
		const { service, events } = setup();
		await service.start();
		events.length = 0;
		await service.power("dev-debian-01", "shutdown", randomUUID());
		await settle();
		const machine = service.list().find((m) => m.name === "dev-debian-01");
		expect(machine).toMatchObject({ state: "stopped", busy: null });
	});

	test("get returns the detail with busy, and NOT_FOUND for an unknown name", async () => {
		const { service } = setup();
		await service.start();
		expect(await service.get("haos")).toMatchObject({
			name: "haos",
			busy: null,
			disks: expect.any(Array),
		});
		await expect(service.get("nope")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});

	test("capacity combines the host, the machines and the pools", async () => {
		const { service } = setup();
		await service.start();
		const capacity = await service.capacity();
		expect(capacity).toMatchObject({
			assignedVcpus: 12,
			assignedMemoryMiB: 24576,
		});
	});

	test("stop ends the watch and the poll", async () => {
		const { service, driver } = setup({ pollMs: 1000 });
		await service.start();
		await service.stop();
		const list = vi.spyOn(driver, "list");
		await vi.advanceTimersByTimeAsync(5000);
		expect(list).not.toHaveBeenCalled();
	});
});

describe("short work of neod's own beside the owner's (`aside`)", () => {
	const started = async () => {
		const r = setup();
		await r.service.start();
		let end: () => void = () => {};
		const order: string[] = [];
		const work = r.service.aside("haos", async () => {
			order.push("aside");
			await new Promise<void>((done) => {
				end = done;
			});
			order.push("aside done");
		});
		await settle();
		return { ...r, order, work, end: () => end() };
	};

	test("nobody sees the machine as busy", async () => {
		const r = await started();
		expect(r.service.list().find((m) => m.name === "haos")?.busy).toBeNull();
		expect(() => r.service.assertNotBusy("haos")).not.toThrow();
		r.end();
		await r.work;
	});

	test("a start and a job are not refused: they go on right after it", async () => {
		const r = await started();
		const held = r.service.hold("haos", "backup").then((release) => {
			r.order.push("held");
			return release;
		});
		await settle();
		expect(r.order).toEqual(["aside"]);
		r.end();
		(await held)();
		expect(r.order).toEqual(["aside", "aside done", "held"]);

		const again = await started();
		const start = again.service.power("haos", "start", randomUUID());
		await settle();
		expect((await again.mock.get("haos"))?.state).toBe("stopped");
		again.end();
		await start;
		expect((await again.mock.get("haos"))?.state).toBe("running");
	});

	test("it does not begin while something has the machine", async () => {
		const r = setup();
		await r.service.start();
		const fn = vi.fn(async () => {});
		const release = await r.service.hold("haos", "backup");
		await expect(r.service.aside("haos", fn)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		release();
		let end: () => void = () => {};
		const op = r.service.run("haos", "hardware", randomUUID(), async () => {
			await new Promise<void>((done) => {
				end = done;
			});
		});
		// also in the moment before the operation runs
		await expect(r.service.aside("haos", fn)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		await settle();
		end();
		await op;
		expect(fn).not.toHaveBeenCalled();
	});

	test("one that fails leaves nothing behind", async () => {
		const r = setup();
		await r.service.start();
		await expect(
			r.service.aside("haos", async () => {
				throw new Error("no");
			}),
		).rejects.toThrow("no");
		await r.service.power("haos", "start", randomUUID());
		expect((await r.mock.get("haos"))?.state).toBe("running");
	});
});
