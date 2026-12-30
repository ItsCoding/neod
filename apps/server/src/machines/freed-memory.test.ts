import { createCompositeVm, createMockVm, type MockVm } from "@neo/host";
import { NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { FreedMemory, heldElsewhere } from "./freed-memory.js";
import { permissiveGuard } from "./guard.js";
import { MachineService } from "./service.js";

let services: MachineService[] = [];
let sweeps: FreedMemory[] = [];

async function setup() {
	const local = createMockVm({ clock: Date.now });
	const other = createMockVm({ clock: Date.now, seed: "box-2" });
	const driver = createCompositeVm({ local });
	let online = true;
	let changed: () => void = () => {};
	const list = other.list.bind(other);
	vi.spyOn(other, "list").mockImplementation(async () => {
		if (!online) throw new NeoError("UNAVAILABLE", "Box 2 is offline");
		return await list();
	});
	driver.attach("box-2", other, {
		name: "Box 2",
		online: () => online,
		onChange: (callback) => {
			changed = callback;
			return () => {};
		},
	});
	const db = openDb(":memory:");
	runMigrations(db);
	const machines = new MachineService({
		driver,
		db,
		clock: Date.now,
		guard: permissiveGuard,
	});
	services.push(machines);
	await machines.start();
	const lines: string[] = [];
	const record = machines.record.bind(machines);
	machines.record = (name, level, source, message) => {
		lines.push(`${name}: ${message}`);
		record(name, level, source, message);
	};
	const errors: string[] = [];
	const logged: string[] = [];
	const held = new Set<string>();
	const freed = new FreedMemory({
		driver,
		machines,
		holds: (m) => held.has(m.name),
		clock: Date.now,
		log: (line) => logged.push(line),
		onError: (what) => errors.push(what),
	});
	sweeps.push(freed);
	const writes = (mock: MockVm) => vi.spyOn(mock, "returnFreedMemory");
	return {
		local,
		other,
		driver,
		machines,
		freed,
		held,
		errors,
		logged,
		lines,
		asked: { local: writes(local), other: writes(other) },
		setOnline: (now: boolean) => {
			online = now;
			changed();
		},
	};
}

/** What the saved definitions of a box say, by machine. */
const next = async (mock: MockVm): Promise<Record<string, boolean>> =>
	Object.fromEntries(
		await Promise.all(
			(await mock.list()).map(async (m) => [
				m.name,
				(await mock.get(m.name))?.freedMemory?.next === true,
			]),
		),
	);
const names = async (mock: MockVm) => (await mock.list()).map((m) => m.name);

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date("2026-10-25T18:42:00Z"));
});
afterEach(async () => {
	for (const freed of sweeps) freed.stop();
	for (const service of services) await service.stop();
	sweeps = [];
	services = [];
	vi.useRealTimers();
});

describe("the machines that exist", () => {
	test("both boxes: every machine gets it for its next start, nothing is restarted, a second look writes nothing", async () => {
		const r = await setup();
		const states = async () =>
			(await r.driver.list()).map((m) => [m.name, m.box, m.state, m.startedAt]);
		const before = await states();
		await r.freed.sweep();
		for (const mock of [r.local, r.other]) {
			const after = await next(mock);
			expect(Object.keys(after).length).toBeGreaterThan(0);
			expect(after).toEqual(
				Object.fromEntries(Object.keys(after).map((n) => [n, true])),
			);
		}
		expect(await states()).toEqual(before);
		expect(r.errors).toEqual([]);
		const said = () =>
			r.lines.filter((l) => /next full stop and start/.test(l));
		expect(said()).toHaveLength(before.length);
		expect(r.lines.join()).not.toMatch(/Hardware changed/);

		const count = r.asked.local.mock.calls.length;
		await r.freed.sweep();
		expect(r.asked.local.mock.calls).toHaveLength(count);
		expect(said()).toHaveLength(before.length);
	});

	test("a Windows machine gets the setting, and nobody is promised that it does something", async () => {
		const r = await setup();
		await r.freed.sweep();
		const lineOf = (name: string) =>
			r.lines.find((l) => l.startsWith(`${name}:`) && /freed|frees/.test(l));
		const line = lineOf("win11-desktop");
		expect(line).toMatch(/Windows driver does not report freed memory/);
		expect(line).not.toMatch(/goes back/);
		expect(lineOf("dev-debian-01")).toMatch(/if its system reports it/);
	});

	test("the owner's off is not asked about", async () => {
		const r = await setup();
		const [first] = await names(r.local);
		r.local.setFreedMemory(first as string, "off");
		await r.freed.sweep();
		expect(r.asked.local.mock.calls.map(([n]) => n)).not.toContain(first);
		expect(await r.local.dumpXml(first as string)).toContain(
			"freePageReporting='off'",
		);
	});

	test.each(["machines", "holds"] as const)(
		"one that something works on (%s) is left for the next look",
		async (by) => {
			const r = await setup();
			const [first] = (await names(r.local)) as [string];
			let release = () => {};
			if (by === "machines")
				release = await r.machines.hold(first, "backup", "local");
			else r.held.add(first);
			await r.freed.sweep();
			expect((await next(r.local))[first]).toBe(false);
			expect(r.asked.local.mock.calls.map(([n]) => n)).not.toContain(first);
			expect(r.errors).toEqual([]);
			release();
			r.held.clear();
			await r.freed.sweep();
			expect((await next(r.local))[first]).toBe(true);
		},
	);

	test("a machine on the layer of a backup waits too, without a word", async () => {
		const r = await setup();
		const running = (await r.local.list()).find((m) => m.state === "running");
		const name = running?.name as string;
		r.asked.local.mockImplementationOnce(async () => {
			throw new NeoError("CONFLICT", "on a layer");
		});
		await r.freed.sweep();
		expect(r.errors).toEqual([]);
		await r.freed.sweep();
		expect((await next(r.local))[name]).toBe(true);
	});

	test("one that fails stops neither the others nor the caller, and is said once", async () => {
		const r = await setup();
		const all = await names(r.local);
		const [first] = all as [string];
		r.asked.local.mockImplementation(async (name) => {
			if (name === first) throw new Error("libvirt says no");
			return { outcome: "added", reason: null };
		});
		await expect(r.freed.sweep()).resolves.toBeUndefined();
		await r.freed.sweep();
		expect(new Set(r.asked.local.mock.calls.map(([n]) => n))).toEqual(
			new Set(all),
		);
		expect(r.errors.filter((e) => e.includes(first))).toHaveLength(1);
	});

	describe("one neod does not change", () => {
		const WHY = "its definition has parts that neod did not write";
		const refusing = async () => {
			const r = await setup();
			const [first] = (await names(r.local)) as [string];
			r.asked.local.mockImplementation(async () => ({
				outcome: "left",
				reason: WHY,
			}));
			return {
				...r,
				first,
				asked: () =>
					r.asked.local.mock.calls.filter(([n]) => n === first).length,
				said: () =>
					r.lines.filter((l) => l.startsWith(`${first}:`) && l.includes(WHY)),
			};
		};

		test("is said once in its log and in neod's, and its detail gives the reason", async () => {
			const r = await refusing();
			await r.freed.sweep();
			await r.freed.sweep();
			expect(r.said()).toHaveLength(1);
			expect(r.logged.filter((l) => l.includes(r.first))).toHaveLength(1);
			expect(r.logged.find((l) => l.includes(r.first))).toContain(WHY);
			expect((await r.machines.get(r.first)).freedMemory).toMatchObject({
				next: false,
				why: WHY,
			});
		});

		test("is not said again after neod was restarted, and the reason is still there", async () => {
			const r = await refusing();
			await r.freed.sweep();
			const later = new FreedMemory({
				driver: r.driver,
				machines: r.machines,
				holds: () => false,
				clock: Date.now,
				log: (line) => r.logged.push(line),
				onError: () => {},
			});
			await later.sweep();
			expect(r.said()).toHaveLength(1);
			expect((await r.machines.get(r.first)).freedMemory?.why).toBe(WHY);
		});

		test("another reason is said too, and none is left once it has the setting", async () => {
			const r = await refusing();
			await r.freed.sweep();
			r.local.setFreedMemory(r.first, "off");
			await r.freed.sweep();
			await r.freed.sweep();
			expect(
				r.lines.filter((l) => l.startsWith(`${r.first}:`)).slice(-1)[0],
			).toMatch(/switched off/);
			expect(r.lines.filter((l) => /switched off/.test(l))).toHaveLength(1);
			expect((await r.machines.get(r.first)).freedMemory?.why).toMatch(
				/switched off/,
			);
			r.local.setFreedMemory(r.first, "on");
			await r.freed.sweep();
			expect((await r.machines.get(r.first)).freedMemory).toEqual({
				now: expect.any(Boolean),
				next: true,
			});
		});

		test("is asked again when its definition is another, and once a day: its host may be another", async () => {
			const r = await refusing();
			await r.freed.sweep();
			await r.freed.sweep();
			expect(r.asked()).toBe(1);
			await r.local.updateHardware(r.first, { keymap: "fr" });
			await r.local.power(r.first, "forceOff").catch(() => {});
			await r.freed.sweep();
			expect(r.asked()).toBe(2);
			vi.setSystemTime(Date.now() + 24 * 3600_000);
			await r.freed.sweep();
			expect(r.asked()).toBe(3);
			expect(r.said()).toHaveLength(1);
		});
	});

	test("a name that both boxes have is left alone, with the reason", async () => {
		const r = await setup();
		const [name] = (await names(r.other)) as [string];
		const twin = (await r.other.list()).find((m) => m.name === name);
		const id = crypto.randomUUID();
		const list = r.local.list.bind(r.local);
		vi.spyOn(r.local, "list").mockImplementation(async () => [
			...(await list()),
			{ ...(twin as NonNullable<typeof twin>), id },
		]);
		await r.freed.sweep();
		await r.freed.sweep();
		expect(r.asked.other.mock.calls.map(([n]) => n)).not.toContain(name);
		expect(r.logged.filter((l) => /another computer/.test(l))).toHaveLength(2);
	});

	test("a list that fails is said again when it worked in between", async () => {
		const r = await setup();
		const fail = () =>
			vi.spyOn(r.driver, "list").mockRejectedValueOnce(new Error("no libvirt"));
		fail();
		await r.freed.sweep();
		fail();
		await r.freed.sweep();
		expect(r.errors).toHaveLength(1);
		await r.freed.sweep();
		fail();
		await r.freed.sweep();
		expect(r.errors).toHaveLength(2);
	});

	test("a box that is away is done when it is back", async () => {
		const r = await setup();
		r.setOnline(false);
		await vi.advanceTimersByTimeAsync(10);
		await r.freed.sweep();
		expect(r.asked.other).not.toHaveBeenCalled();
		expect(Object.values(await next(r.local))).not.toContain(false);
		r.setOnline(true);
		await vi.advanceTimersByTimeAsync(10);
		await r.freed.sweep();
		expect(Object.values(await next(r.other))).not.toContain(false);
	});

	test("an older snapshot brings its definition back, and the next look adds it again", async () => {
		const r = await setup();
		const stopped = (await r.local.list()).find((m) => m.state === "stopped");
		const name = stopped?.name as string;
		await r.local.createSnapshot(name, {
			snapshot: "before",
			description: "",
			memory: false,
		});
		await r.freed.sweep();
		await r.local.revertSnapshot(name, "before");
		expect((await next(r.local))[name]).toBe(false);
		await r.freed.sweep();
		expect((await next(r.local))[name]).toBe(true);
	});
});

describe("what holds a machine without the machine service knowing", () => {
	const machine = { id: "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a61", name: "web" };
	const holds = (
		o: {
			move?: string;
			acting?: boolean;
			firmware?: boolean;
			disk?: boolean;
			job?: { kind: string; target: string | null };
		} = {},
	) =>
		heldElsewhere({
			originals: {
				get: () => (o.move ? { state: o.move } : null),
				isActing: () => o.acting === true,
			} as never,
			jobs: { list: () => (o.job ? [o.job] : []) } as never,
			backups: { hasOpenFirmware: () => o.firmware === true },
			diskMoves: { unsettled: () => o.disk === true },
		})(machine);

	test("nothing, or a move that is over", () => {
		expect(holds()).toBe(false);
		expect(holds({ move: "kept" })).toBe(false);
		expect(holds({ job: { kind: "vm.backup", target: "web-2" } })).toBe(false);
	});

	test.each([
		["a move that is not over", { move: "moving" }],
		["a party that acts on its move", { acting: true }],
		["a restore whose UEFI state is not settled", { firmware: true }],
		["a disk move that was cut off", { disk: true }],
		["a job of it", { job: { kind: "vm.backup", target: "web" } }],
		[
			"a job of one of its disks",
			{ job: { kind: "machine.disk-move", target: "web vda" } },
		],
		[
			"the automatic updates",
			{ job: { kind: "autoupdate.run", target: null } },
		],
	])("%s", (_what, o) => {
		expect(holds(o)).toBe(true);
	});
});

describe("when it looks", () => {
	test("a while after the start, then again and again until it is stopped", async () => {
		const r = await setup();
		const sweep = vi.spyOn(r.freed, "sweep").mockResolvedValue();
		r.freed.start();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(sweep).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(sweep).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(15 * 60_000);
		expect(sweep).toHaveBeenCalledTimes(2);
		r.freed.stop();
		await vi.advanceTimersByTimeAsync(60 * 60_000);
		expect(sweep).toHaveBeenCalledTimes(2);
	});
});
