import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectionLink, type HelperClient, type MockVm } from "@neo/host";
import { NeoError } from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { startTestHost, type TestHost } from "../agent/test-rig.js";
import type { Context } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { boxLeftover, setting } from "../db/schema.js";
import { cutSources, RestartGate } from "../host-settings/gate.js";
import { VIRTIO_WIN_ISO } from "../machines/presets.js";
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

/** The uploads and downloads that are running. */
let adding: Array<{ id: string; kind: string; params: unknown }> = [];
const fakeJobs = () => ({
	start: vi.fn(async (kind: string, params: Record<string, unknown>) => {
		started.push({ kind, params });
		return { id: `job${String(started.length).padStart(9, "0")}` };
	}),
	watch: vi.fn((_id: string, listener: (view: { state: string }) => void) => {
		listener({ state: "running" });
		return () => {};
	}),
	get: vi.fn(() => ({ state: "running", steps: [] })),
	list: vi.fn(() => []),
	activeParams: vi.fn((kind: string): { id: string; params: unknown }[] =>
		adding.filter((job) => job.kind === kind),
	),
	ended: vi.fn(async () => {}),
});

beforeEach(async () => {
	adding = [];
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
			boxes: { list: () => [{ id: host.box.id, name: "box-2" }] },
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

	test("a NAS share belongs to this server: no other box has its images", async () => {
		await expect(
			caller().machines.create(
				create({
					box: host.box.id,
					source: {
						kind: "iso",
						image: { pool: "neo-nas", volume: "debian.iso" },
						from: host.box.id,
					},
				}),
			),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(started).toEqual([]);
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

describe("a create with an image that lies on another box", () => {
	const NAME = "installer-on-one.iso";
	const image = { pool: "neo-iso" as const, volume: NAME };
	const put = (vm: typeof host.box.vm, bytes = 2 ** 20) =>
		vm.createVolume("neo-iso", NAME, bytes, "raw");
	const local = () => host.composite.on("local");
	const fromOne = (over: Record<string, unknown> = {}) =>
		create({
			box: host.box.id,
			source: { kind: "iso", image, from: "local" },
			...over,
		});
	const settled = (state: string, copy: string) =>
		({
			...fakeJobs(),
			get: () => ({ state, steps: [{ label: "Copy", state: copy }] }),
		}) as unknown as ReturnType<typeof fakeJobs>;

	test("the job is told what to copy, and the room for the copy is asked of the target", async () => {
		await put(local() as never);

		await caller().machines.create(fromOne());

		expect(started[0]?.params).toMatchObject({
			box: host.box.id,
			source: { kind: "iso", image, from: "local" },
			copies: [{ image, from: "local", bytes: 2 ** 20, there: false }],
		});
		expect(started[0]?.params.boxName).toBeTypeOf("string");
		// the disk and the image lie in two pools, so each is asked of its own
		expect(guardCalls).toEqual([
			{ bytes: 20 * GIB, purpose: "create", box: host.box.id },
			{ bytes: 2 ** 20, purpose: "image", box: host.box.id },
		]);
	});

	test("an image of the box itself is a create as before", async () => {
		await put(host.box.vm);

		await caller().machines.create(
			create({
				box: host.box.id,
				source: { kind: "iso", image, from: host.box.id },
			}),
		);

		expect(started[0]?.params).toMatchObject({
			source: { kind: "iso", image },
		});
		expect(started[0]?.params).not.toHaveProperty("copies");
		expect(started[0]?.params.source).not.toHaveProperty("from");
	});

	test("the other direction: an image of box 2 for a machine on this server", async () => {
		await put(host.box.vm);

		await caller().machines.create(
			create({ source: { kind: "iso", image, from: host.box.id } }),
		);

		expect(started[0]?.params).toMatchObject({
			copies: [{ image, from: host.box.id, there: false }],
		});
		expect(started[0]?.params).not.toHaveProperty("box");
	});

	test("an image of the NAS goes to box 2 as a copy", async () => {
		const share = mkdtempSync(join(tmpdir(), "neo-nas-"));
		writeFileSync(join(share, NAME), Buffer.alloc(1024, 1));
		await (local() as unknown as MockVm).setNasPools([
			{ pool: "neo-nas", path: share },
		]);

		await caller().machines.create(
			create({
				box: host.box.id,
				source: { kind: "iso", image: { pool: "neo-nas", volume: NAME } },
			}),
		);

		expect(started[0]?.params).toMatchObject({
			copies: [{ from: "local", bytes: 1024, there: false }],
		});
		rmSync(share, { recursive: true, force: true });
	});

	test("a disk image is imported from where it lies: nothing is copied into box 2's library", async () => {
		await local().createVolume("neo-iso", "disk.qcow2", GIB, "qcow2");

		await caller().machines.create(
			create({
				box: host.box.id,
				source: {
					kind: "import",
					image: { pool: "neo-iso", volume: "disk.qcow2" },
					from: "local",
				},
			}),
		);

		expect(started[0]?.params).toMatchObject({ source: { from: "local" } });
		expect(started[0]?.params).not.toHaveProperty("copies");
	});

	test("an image the box has under that name and size is compared by the job; another size is refused", async () => {
		await put(local() as never);
		await put(host.box.vm);
		await caller().machines.create(fromOne());
		expect(started[0]?.params).toMatchObject({
			copies: [{ there: true }],
		});
		expect(guardCalls.map((c) => c.purpose)).toEqual(["create"]);
		expect(guardCalls[0]?.bytes).toBe(20 * GIB);

		await host.box.vm.deleteVolume("neo-iso", NAME);
		await put(host.box.vm, 2 * 2 ** 20);
		await expect(
			caller().machines.create(fromOne({ name: "second" })),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("another image named"),
		});
		expect(started).toHaveLength(1);
	});

	test("an image the target does not have is refused with where it is", async () => {
		await put(local() as never);

		await expect(
			caller().machines.create(
				create({ box: host.box.id, source: { kind: "iso", image } }),
			),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
			message: expect.stringContaining("is on this server"),
		});
		expect(started).toEqual([]);
	});

	test("a box that the image lies on and that is away is said before a job starts", async () => {
		await put(host.box.vm);
		host.box.setAway(true);

		await expect(
			caller().machines.create(
				create({ source: { kind: "iso", image, from: host.box.id } }),
			),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
		expect(started).toEqual([]);
		expect(machines.isReserved("made-on-two")).toBe(false);
	});

	test("while the copy runs a second create, a delete and a download of that name are refused", async () => {
		await put(local() as never);
		await caller().machines.create(fromOne());

		await expect(
			caller().machines.create(fromOne({ name: "second" })),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("being copied"),
		});
		await expect(
			caller().iso.delete({ name: NAME, pool: "neo-iso" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			caller().iso.download({
				url: `https://203.0.113.9/${NAME}`,
				name: NAME,
				allowLan: false,
				box: host.box.id,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(started).toHaveLength(1);
	});

	test("while the image is on its way, neod does not restart for a change of zone or name", async () => {
		await put(local() as never);
		const restart = new RestartGate();
		for (const source of cutSources({
			// as on a server, where the job has a unit of its own
			jobs: { cutByRestart: () => [] },
			machines,
		}))
			restart.add(source);
		expect(restart.running()).toBeNull();

		await caller().machines.create(fromOne());

		expect(started[0]?.params).toMatchObject({ copies: [{ image }] });
		expect(restart.running()).toContain("(made-on-two)");
	});

	test("a copy that did not finish is not used until it is deleted", async () => {
		await put(local() as never);
		await caller().machines.create(fromOne());
		// the job died half way: a file of the whole size lies on box 2
		await put(host.box.vm);
		const after = appRouter.createCaller({
			...ctx(),
			services: { ...ctx().services, jobs: settled("failed", "failed") },
		} as unknown as Context);

		await expect(
			after.machines.create(
				create({
					name: "second",
					box: host.box.id,
					source: { kind: "iso", image },
				}),
			),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("did not finish"),
		});

		await after.iso.delete({ name: NAME, pool: "neo-iso", box: host.box.id });
		await after.machines.create(fromOne({ name: "third" }));
		expect(started.at(-1)?.params).toMatchObject({
			copies: [{ there: false }],
		});
	});

	test("windows 11 takes the virtio drivers along when the box lacks them", async () => {
		await put(local() as never);
		// both mock libraries come with the drivers; box 2 is the one without them here
		await host.box.vm.deleteVolume("neo-iso", VIRTIO_WIN_ISO);

		await caller().machines.create(
			fromOne({ preset: "windows11", memoryMiB: 4096, diskGiB: 64 }),
		);

		expect(started[0]?.params).toMatchObject({
			copies: [{ image }, { image: { volume: VIRTIO_WIN_ISO } }],
		});
		expect(started[0]?.params).not.toHaveProperty("drivers");
	});

	const windows = (over: Record<string, unknown> = {}) =>
		create({
			box: host.box.id,
			preset: "windows11",
			memoryMiB: 4096,
			diskGiB: 64,
			...over,
		});
	const noDriversOn = async (vm: typeof host.box.vm) => {
		// a machine of this server's mock has the drivers in its CD drive
		for (const machine of await vm.list())
			for (const cd of (await vm.get(machine.name))?.cdroms ?? [])
				if (cd.image?.volume === VIRTIO_WIN_ISO)
					await vm.setCdrom(machine.name, cd.target, null);
		await vm.deleteVolume("neo-iso", VIRTIO_WIN_ISO);
	};
	const leftDrivers = () =>
		db
			.insert(boxLeftover)
			.values({
				boxId: host.box.id,
				kind: "volume",
				pool: "neo-iso",
				name: VIRTIO_WIN_ISO,
				jobId: "job000000001",
				createdAt: 1,
			})
			.run();

	test("a second Windows create while the drivers are on their way is refused", async () => {
		await noDriversOn(host.box.vm);
		await caller().machines.create(windows({ name: "first" }));

		await expect(
			caller().machines.create(windows({ name: "second" })),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: `${VIRTIO_WIN_ISO} is being copied to box-2 by another job. Try again when it is there`,
		});
		expect(started).toHaveLength(1);
	});

	test("drivers a job left half on the machine's box are not attached", async () => {
		leftDrivers();

		await expect(caller().machines.create(windows())).rejects.toMatchObject({
			code: "CONFLICT",
			message: `The copy of ${VIRTIO_WIN_ISO} on box-2 did not finish. Delete it in the disk image library, then try again`,
		});
		expect(started).toEqual([]);
	});

	test("half drivers on the other box are not copied", async () => {
		leftDrivers();
		await noDriversOn(local() as never);

		await expect(
			caller().machines.create(windows({ box: "local" })),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: `The copy of ${VIRTIO_WIN_ISO} on box-2 did not finish. Delete it in the disk image library, then try again`,
		});
		expect(started).toEqual([]);
	});

	test("with no drivers on any box the job is told to attach none", async () => {
		await noDriversOn(local() as never);
		await noDriversOn(host.box.vm);

		await caller().machines.create(windows());

		expect(started[0]?.params).toMatchObject({ drivers: false });
		expect(started[0]?.params).not.toHaveProperty("copies");
	});

	test.each([
		["iso.upload", "local", "this server"],
		["iso.download", "box-2", "box-2"],
	])(
		"a copy asked for while an %s adds the image on %s is refused",
		async (kind, where, said) => {
			await put(local() as never);
			if (where === "box-2") await put(host.box.vm);
			adding = [
				{
					id: "job000000009",
					kind,
					params: {
						name: NAME,
						...(where === "box-2" ? { box: host.box.id } : {}),
					},
				},
			];

			await expect(caller().machines.create(fromOne())).rejects.toMatchObject({
				code: "CONFLICT",
				message: `${NAME} is still being added to ${said}. Try again when it is there`,
			});
			expect(started).toEqual([]);
			const box = where === "box-2" ? host.box.id : undefined;
			const listed = await caller().iso.list({ ...(box ? { box } : {}) });
			expect(listed.find((i) => i.name === NAME)).toMatchObject({
				copying: true,
			});
			await expect(
				caller().iso.delete({
					name: NAME,
					pool: "neo-iso",
					...(box ? { box } : {}),
				}),
			).rejects.toMatchObject({ code: "CONFLICT" });
		},
	);

	test("an image that is being added is not put into a CD drive", async () => {
		await put(local() as never);
		adding = [
			{ id: "job000000009", kind: "iso.upload", params: { name: NAME } },
		];

		await expect(
			caller().machines.cdrom.set({
				name: "haos",
				opId: randomUUID(),
				image,
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: `${NAME} is still being added to this server. Try again when it is there`,
		});
	});

	test("the copy is written down before the job starts, and forgotten when it cannot start", async () => {
		await put(local() as never);
		const jobs = fakeJobs();
		let noted: unknown;
		jobs.start.mockImplementationOnce(async () => {
			noted = db
				.select()
				.from(setting)
				.where(eq(setting.key, "box.image.copies"))
				.get()?.value;
			throw new NeoError("CONFLICT", "A backup runs");
		});
		const failing = appRouter.createCaller({
			...ctx(),
			services: { ...ctx().services, jobs },
		} as unknown as Context);

		await expect(failing.machines.create(fromOne())).rejects.toMatchObject({
			code: "CONFLICT",
		});

		expect(noted).toMatchObject([{ target: { box: host.box.id, name: NAME } }]);
		expect(
			db.select().from(setting).where(eq(setting.key, "box.image.copies")).get()
				?.value,
		).toEqual([]);
	});

	test("an image an import reads from another box is not deleted while the job runs", async () => {
		await local().createVolume("neo-iso", "disk.qcow2", GIB, "qcow2");
		await caller().machines.create(
			create({
				box: host.box.id,
				source: {
					kind: "import",
					image: { pool: "neo-iso", volume: "disk.qcow2" },
					from: "local",
				},
			}),
		);

		await expect(
			caller().iso.delete({ name: "disk.qcow2", pool: "neo-iso" }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message:
				"disk.qcow2 is being read for a new machine. Wait until that job has finished",
		});
	});

	test("an image that is only compared is held on both ends and never counts as unfinished", async () => {
		await put(local() as never);
		await put(host.box.vm);
		await caller().machines.create(fromOne());

		await expect(
			caller().iso.delete({ name: NAME, pool: "neo-iso" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			caller().iso.delete({ name: NAME, pool: "neo-iso", box: host.box.id }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		const after = appRouter.createCaller({
			...ctx(),
			services: { ...ctx().services, jobs: settled("failed", "failed") },
		} as unknown as Context);
		const listed = await after.iso.list({ box: host.box.id });
		expect(listed.find((i) => i.name === NAME)).not.toHaveProperty(
			"incomplete",
		);
	});
});

describe("an image that an upload or a download adds to this server", () => {
	const NAME = "added.iso";
	const image = { pool: "neo-iso" as const, volume: NAME };
	const put = () =>
		host.composite.on("local").createVolume("neo-iso", NAME, 2 ** 20, "raw");

	/** A caller whose jobs all stand in `view`, with a staged upload of the image. */
	const callerWith = (
		view?: { state: string; message: string },
		start?: () => Promise<never>,
	) => {
		const jobs = fakeJobs();
		if (start) jobs.start.mockImplementation(start);
		if (view) jobs.get.mockReturnValue({ steps: [], ...view } as never);
		const base = ctx();
		return appRouter.createCaller({
			...base,
			services: {
				...base.services,
				jobs,
				uploads: {
					stagingDir: "/staging",
					finish: async () => ({
						name: NAME,
						file: `/staging/${"a".repeat(32)}.part`,
						sizeBytes: 2 ** 20,
					}),
					room: () => null,
					releaseSpace: () => {},
					reopen: async () => {},
				},
			},
		} as unknown as Context);
	};
	type Caller = ReturnType<typeof callerWith>;
	const ways = {
		upload: (c: Caller) => c.iso.upload.finish({ uploadId: "a".repeat(32) }),
		download: (c: Caller) =>
			c.iso.download({
				url: `https://203.0.113.9/${NAME}`,
				name: NAME,
				allowLan: false,
			}),
	};
	const listed = async (c: Caller) =>
		(await c.iso.list()).find((i) => i.name === NAME);
	const broken = {
		code: "CONFLICT",
		message: expect.stringContaining("did not finish"),
	};

	test.each(["upload", "download"] as const)(
		"what a broken-off %s leaves is listed as unfinished and used by nothing",
		async (way) => {
			await ways[way](callerWith());
			await put();
			const after = callerWith({ state: "interrupted", message: "" });

			expect(await listed(after)).toMatchObject({ incomplete: true });
			await expect(
				after.machines.create(create({ source: { kind: "iso", image } })),
			).rejects.toMatchObject(broken);
			await expect(
				after.machines.cdrom.set({
					name: "haos",
					opId: randomUUID(),
					image,
				}),
			).rejects.toMatchObject(broken);
			await expect(
				after.machines.create(
					create({
						box: host.box.id,
						source: { kind: "iso", image, from: "local" },
					}),
				),
			).rejects.toMatchObject(broken);
		},
	);

	test.each(["upload", "download"] as const)(
		"after a finished %s the image is whole",
		async (way) => {
			await ways[way](callerWith());
			await put();
			const after = callerWith({ state: "succeeded", message: "" });

			expect(await listed(after)).not.toHaveProperty("incomplete");
			await after.machines.create(create({ source: { kind: "iso", image } }));
		},
	);

	test.each(["upload", "download"] as const)(
		"a %s that cannot start leaves no note",
		async (way) => {
			await expect(
				ways[way](
					callerWith(undefined, async () => {
						throw new NeoError("CONFLICT", "busy");
					}),
				),
			).rejects.toMatchObject({ message: "busy" });
			await put();

			expect(
				await listed(callerWith({ state: "interrupted", message: "" })),
			).not.toHaveProperty("incomplete");
		},
	);

	test("an image there is no note of is whole", async () => {
		await put();

		expect(
			await listed(callerWith({ state: "interrupted", message: "" })),
		).not.toHaveProperty("incomplete");
	});
});

describe("the disk image library of a box", () => {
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

	test("asked for every box, the library says on which box each image is", async () => {
		await host.box.vm.createVolume(
			"neo-iso",
			"box-two-only.iso",
			2 ** 20,
			"raw",
		);
		await host.composite
			.on("local")
			.createVolume("neo-iso", "box-one-only.iso", 2 ** 20, "raw");

		const all = await caller().iso.list({ boxes: true });

		expect(all.find((i) => i.name === "box-two-only.iso")?.box).toBe(
			host.box.id,
		);
		expect(all.find((i) => i.name === "box-one-only.iso")).not.toHaveProperty(
			"box",
		);
	});

	test("a box that is away is left out of the list, not an error", async () => {
		host.box.setAway(true);

		const all = await caller().iso.list({ boxes: true });

		expect(all.every((i) => i.box === undefined)).toBe(true);
	});

	test.each([
		["a failure nobody knows", new NeoError("INTERNAL", "virsh failed")],
		["an error that is not neod's", new TypeError("broken")],
	])(
		"%s on box 2 does not take the list of this server away",
		async (_what, error) => {
			await host.composite
				.on("local")
				.createVolume("neo-iso", "still-here.iso", 2 ** 20, "raw");
			vi.spyOn(host.box.vm, "volumes").mockRejectedValue(error);
			const warn = vi.fn();
			const context = ctx();
			const logged = appRouter.createCaller({
				...context,
				services: { ...context.services, warn },
			} as unknown as Context);

			const all = await logged.iso.list({ boxes: true });

			expect(all.map((i) => i.name)).toContain("still-here.iso");
			expect(all.every((i) => i.box === undefined)).toBe(true);
			expect(warn).toHaveBeenCalledWith(expect.stringContaining(host.box.id));
			// asked for by itself, that box says that it failed: the page names it
			await expect(logged.iso.list({ box: host.box.id })).rejects.toThrow();
		},
	);

	test("an image that a job is copying says so", async () => {
		await host.composite
			.on("local")
			.createVolume("neo-iso", "travels.iso", 2 ** 20, "raw");
		await caller().machines.create(
			create({
				box: host.box.id,
				source: {
					kind: "iso",
					image: { pool: "neo-iso", volume: "travels.iso" },
					from: "local",
				},
			}),
		);
		// the job makes the file on box 2
		await host.box.vm.createVolume("neo-iso", "travels.iso", 2 ** 20, "raw");

		const all = await caller().iso.list({ boxes: true });

		expect(
			all.find((i) => i.name === "travels.iso" && i.box === host.box.id),
		).toMatchObject({ copying: true });
		expect(
			all.find((i) => i.name === "travels.iso" && i.box === undefined),
		).not.toHaveProperty("copying");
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
