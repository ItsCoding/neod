import { randomUUID } from "node:crypto";
import { connectionLink, type HelperClient } from "@neo/host";
import { NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { startTestHost, type TestHost } from "../agent/test-rig.js";
import type { Context } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { MachineService } from "../machines/service.js";
import { startExport } from "../machines/start-export.js";
import { appRouter } from "./index.js";

// The callers of the VM driver with a machine on box 2 (a real agent in this process behind a pipe, a mock host behind it): each asks the
// box the machine is on, not box 1.

const GIB = 2 ** 30;

let db: Db;
let host: TestHost;
let machines: MachineService;
let guardCalls: Array<Record<string, unknown>>;
let started: Array<{ kind: string; params: Record<string, unknown> }>;

const fakeJobs = () => ({
	start: vi.fn(async (kind: string, params: Record<string, unknown>) => {
		started.push({ kind, params });
		return { id: `job${String(started.length).padStart(9, "0")}` };
	}),
	watch: vi.fn((_id: string, listener: (view: { state: string }) => void) => {
		listener({ state: "running" });
		return () => {};
	}),
	get: vi.fn(() => ({ state: "running" })),
	ended: vi.fn(async () => {}),
});

beforeEach(async () => {
	db = openDb(":memory:");
	runMigrations(db);
	host = await startTestHost(["box-vm-1"]);
	guardCalls = [];
	started = [];
	machines = new MachineService({
		driver: host.composite,
		db,
		clock: Date.now,
		guard: {
			check: async (need) => {
				guardCalls.push(need as unknown as Record<string, unknown>);
				return () => {};
			},
		},
		pollMs: 3_600_000,
	});
	await machines.start();
});
afterEach(async () => {
	await machines.stop();
	await host.stop();
});

const features = ["machines", "machines.export", "machines.iso-url"];

function ctx(): Context {
	return {
		session: { id: "s1", ownerId: "owner-1" },
		peer: "127.0.0.1",
		ip: "127.0.0.1",
		network: "lan",
		services: {
			machines,
			jobs: fakeJobs(),
			exports: { dir: "/exports", stagingDir: "/staging" },
			uploads: { stagingDir: "/staging" },
		},
		deps: {
			db,
			clock: Date.now,
			config: { features },
			auth: { isActive: () => true },
		},
		csrf: { valid: () => true },
		csrfHeader: "csrf",
	} as unknown as Context;
}
const caller = () => appRouter.createCaller(ctx());

const create = (over: Record<string, unknown> = {}) => ({
	opId: randomUUID(),
	name: "made-on-two",
	preset: "linux" as const,
	source: { kind: "blank" as const },
	vcpus: 2,
	memoryMiB: 2048,
	diskGiB: 20,
	diskBus: "virtio" as const,
	network: { kind: "nat" as const },
	startAfter: false,
	...over,
});

describe("machines on box 2: the router", () => {
	test("the list says where every machine is", async () => {
		const list = await caller().machines.list();
		expect(list.find((m) => m.name === "box-vm-1")?.box).toBe(host.box.id);
		expect(list.find((m) => m.name === "haos")?.box).toBe("local");
	});

	test("capacity is per box: box 2's machines do not count against box 1", async () => {
		const local = await caller().machines.capacity();
		const two = await caller().machines.capacity({ box: host.box.id });
		const mine = (await caller().machines.list()).filter(
			(m) => m.box === "local",
		);
		expect(local.assignedVcpus).toBe(mine.reduce((s, m) => s + m.vcpus, 0));
		expect(two.assignedVcpus).toBe(1 * (await machines.get("box-vm-1")).vcpus);
		expect(two.pool.capacityBytes).toBeGreaterThan(0);
		await expect(
			caller().machines.capacity({ box: "box-0000ffff" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test("a create on box 2 asks box 2's pool and starts a job that carries the box", async () => {
		const { jobId } = await caller().machines.create(
			create({ box: host.box.id }),
		);
		expect(jobId).toMatch(/^job/);
		expect(guardCalls).toEqual([
			{ bytes: 20 * GIB, purpose: "create", box: host.box.id },
		]);
		expect(started[0]?.params).toMatchObject({
			name: "made-on-two",
			box: host.box.id,
		});
	});

	test("a create on box 1 looks as it always did", async () => {
		await caller().machines.create(create());
		expect(guardCalls).toEqual([{ bytes: 20 * GIB, purpose: "create" }]);
		expect(started[0]?.params).not.toHaveProperty("box");
	});

	test("two creates of one name started together, one for each box: exactly one goes through", async () => {
		const results = await Promise.allSettled([
			caller().machines.create(create({ name: "twin" })),
			caller().machines.create(
				create({ name: "twin", opId: randomUUID(), box: host.box.id }),
			),
		]);
		expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
		const refused = results.find((r) => r.status === "rejected");
		expect(refused).toMatchObject({ reason: { code: "CONFLICT" } });
		expect(started).toHaveLength(1);
	});

	test("the same name twice for one box is the same", async () => {
		const results = await Promise.allSettled([
			caller().machines.create(create({ name: "twin", box: host.box.id })),
			caller().machines.create(
				create({ name: "twin", opId: randomUUID(), box: host.box.id }),
			),
		]);
		expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
		expect(started).toHaveLength(1);
	});

	test("a refused create gives its claim on the name back", async () => {
		// the guard refuses: nothing was started, and the name is free again
		machines.guard.check = async () => {
			throw new NeoError("CONFLICT", "No room");
		};
		await expect(
			caller().machines.create(create({ name: "no-room" })),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(machines.isReserved("no-room")).toBe(false);
	});

	test("a disk name is looked for on the box the machine goes to", async () => {
		await host.box.vm.createVolume(
			"neo-vms",
			"made-on-two-disk0.qcow2",
			2 ** 20,
			"qcow2",
		);
		await expect(
			caller().machines.create(create({ box: host.box.id })),
		).rejects.toMatchObject({ code: "CONFLICT" });
		// the same name on box 1 is free: the file is on the other box
		await caller().machines.create(create());
	});

	test("an unknown box is refused before anything is claimed", async () => {
		await expect(
			caller().machines.create(create({ box: "box-0000ffff" })),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(started).toEqual([]);
		expect(guardCalls).toEqual([]);
	});

	test("a box that is away says so", async () => {
		host.box.setAway(true);
		await expect(
			caller().machines.create(create({ box: host.box.id })),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
		expect(started).toEqual([]);
	});

	test("a clone is made on the box of its source, never across", async () => {
		await caller().machines.create(
			create({
				name: "copy-of-box-vm",
				source: { kind: "clone", from: "box-vm-1" },
			}),
		);
		expect(started[0]?.params).toMatchObject({ box: host.box.id });
		await expect(
			caller().machines.create(
				create({
					name: "copy-across",
					box: "local",
					source: { kind: "clone", from: "box-vm-1" },
				}),
			),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	test("an image on a NAS share cannot be used on box 2", async () => {
		await expect(
			caller().machines.create(
				create({
					box: host.box.id,
					source: {
						kind: "iso",
						image: { pool: "neo-nas", volume: "debian.iso" },
					},
				}),
			),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
	});

	test("an install image that box 2's library does not hold is refused with NOT_FOUND before a job starts", async () => {
		await expect(
			caller().machines.create(
				create({
					box: host.box.id,
					source: {
						kind: "iso",
						image: { pool: "neo-iso", volume: "only-on-box-one-0000.iso" },
					},
				}),
			),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(started).toEqual([]);
	});

	test("growing a disk and adding one are asked of box 2's pool", async () => {
		const detail = await caller().machines.get({ name: "box-vm-1" });
		const disk = detail.disks[0];
		if (!disk) throw new Error("no disk");
		await caller().machines.disks.expand({
			name: "box-vm-1",
			target: disk.target,
			newSizeGiB: 2,
			opId: randomUUID(),
		});
		await caller().machines.disks.add({
			name: "box-vm-1",
			sizeGiB: 1,
			bus: "virtio",
			opId: randomUUID(),
		});
		expect(guardCalls.map((c) => [c.purpose, c.box])).toEqual([
			["disk", host.box.id],
			["disk", host.box.id],
		]);
	});

	test("a snapshot of a machine on box 2 is asked of box 2's pool", async () => {
		await caller().machines.snapshots.create({
			name: "box-vm-1",
			snapshot: "before",
			description: "",
			memory: false,
			opId: randomUUID(),
		});
		expect(guardCalls.map((c) => [c.purpose, c.box])).toEqual([
			["snapshot", host.box.id],
		]);
		expect(
			(await caller().machines.snapshots.list({ name: "box-vm-1" })).map(
				(s) => s.name,
			),
		).toEqual(["before"]);
	});

	test("exporting a disk of a machine on box 2 starts a job on that box, the scratch room is asked of box 2's pool", async () => {
		const detail = await caller().machines.get({ name: "box-vm-1" });
		const target = detail.disks[0]?.target ?? "vda";
		const done = await startExport(
			ctx(),
			machines,
			{
				name: "box-vm-1",
				target,
				format: "qcow2",
				destination: "exports",
				opId: randomUUID(),
			} as never,
			() => 2 ** 40,
		);
		expect(done.jobId).toMatch(/^job/);
		const job = started.at(-1);
		expect(job?.kind).toBe("disk.export");
		expect(job?.params).toMatchObject({ name: "box-vm-1", box: host.box.id });
	});
});

describe("the ISO library of a box", () => {
	test("each box lists its own images", async () => {
		await host.box.vm.createVolume(
			"neo-iso",
			"box-two-only.iso",
			2 ** 20,
			"raw",
		);
		const two = await caller().iso.list({ box: host.box.id });
		expect(two.map((i) => i.name)).toContain("box-two-only.iso");
		const one = await caller().iso.list();
		expect(one.map((i) => i.name)).not.toContain("box-two-only.iso");
	});

	test("an image is deleted from the library it is in", async () => {
		await host.box.vm.createVolume(
			"neo-iso",
			"box-two-only.iso",
			2 ** 20,
			"raw",
		);
		await caller().iso.delete({
			name: "box-two-only.iso",
			pool: "neo-iso",
			box: host.box.id,
		});
		expect(
			(await host.box.vm.volumes("neo-iso")).some(
				(v) => v.name === "box-two-only.iso",
			),
		).toBe(false);
		await expect(
			caller().iso.delete({ name: "box-two-only.iso", pool: "neo-iso" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test("a download for box 2 looks for the name in box 2's library", async () => {
		await host.box.vm.createVolume("neo-iso", "taken.iso", 2 ** 20, "raw");
		const fetching = {
			url: "https://203.0.113.9/taken.iso",
			name: "taken.iso",
			allowLan: false,
		};
		await expect(
			caller().iso.download({ ...fetching, box: host.box.id }),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});
});

describe("the QEMU log of a machine is read by the helper of its box", () => {
	test("box 2's machine asks box 2's helper, box 1's machine asks box 1's", async () => {
		const asked: string[] = [];
		const helperOf = (where: string) =>
			({
				call: async (op: string) => {
					asked.push(`${where}:${op}`);
					return { lines: [`log of ${where}`] };
				},
			}) as unknown as HelperClient;
		host.composite.detach(host.box.id);
		host.composite.attach(
			host.box.id,
			host.box.driver,
			connectionLink(host.box.connection, "box-2"),
			helperOf("box2"),
		);
		const base = ctx();
		const withHelper = {
			...base,
			deps: {
				...base.deps,
				config: { features: [...features, "machines.qemu-log"] },
				host: { vm: host.composite, helper: helperOf("box1") },
			},
		} as unknown as Context;
		const asCaller = appRouter.createCaller(withHelper);
		const two = await asCaller.machines.logs({
			name: "box-vm-1",
			source: "qemu",
			lines: 5,
		});
		const one = await asCaller.machines.logs({
			name: "haos",
			source: "qemu",
			lines: 5,
		});
		expect(two.map((l) => l.message)).toEqual(["log of box2"]);
		expect(one.map((l) => l.message)).toEqual(["log of box1"]);
		expect(asked).toEqual(["box2:qemu.log.tail", "box1:qemu.log.tail"]);
	});
});
