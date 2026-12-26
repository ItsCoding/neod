import { randomUUID } from "node:crypto";
import { createMockHelper, createMockVm } from "@neo/host";
import {
	type MachinesEvent,
	NeoError,
	type VmStatsLiveEvent,
	type VmStatsPoint,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Context } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { audit } from "../db/schema.js";
import { LookStore } from "../look/store.js";
import { MachineEventLog } from "../machines/event-log.js";
import { permissiveGuard } from "../machines/guard.js";
import { MachineService } from "../machines/service.js";
import { VmMetricsService } from "../machines/vm-metrics.js";
import { appRouter } from "./index.js";

let db: Db;
let service: MachineService;
let active = true;
let csrfOk = true;

beforeEach(async () => {
	db = openDb(":memory:");
	runMigrations(db);
	service = new MachineService({
		driver: createMockVm(),
		db,
		clock: Date.now,
		guard: permissiveGuard,
		pollMs: 3_600_000,
	});
	await service.start();
	active = true;
	csrfOk = true;
});
afterEach(async () => {
	await service.stop();
});

const signedOut = {
	session: null,
	services: { guard: permissiveGuard },
	deps: { auth: { isActive: () => false } },
	csrf: { valid: () => false },
	csrfHeader: undefined,
} as unknown as Context;

/** `NEO_FEATURES` of the test app; a test that needs a feature pushes it and the `afterEach` below empties it. */
const features: string[] = [];

function signedIn(machines: MachineService | undefined = service): Context {
	return {
		session: { id: "s1", ownerId: "owner-1" },
		peer: "127.0.0.1",
		ip: "127.0.0.1",
		network: "lan",
		services: {
			guard: permissiveGuard,
			machines,
			// no job copies or adds an image here
			jobs: { get: () => null, activeParams: () => [] },
		},
		deps: {
			db,
			clock: Date.now,
			config: { features },
			auth: { isActive: () => active },
		},
		csrf: { valid: () => csrfOk },
		csrfHeader: "csrf",
	} as unknown as Context;
}

const code = (error: unknown): string | undefined => {
	if (error instanceof NeoError) return error.code;
	const cause = (error as { cause?: unknown }).cause;
	return cause instanceof NeoError ? cause.code : undefined;
};
const ticks = () => new Promise((done) => setTimeout(done, 5));

describe("machines router", () => {
	test("every read needs a session", async () => {
		const caller = appRouter.createCaller(signedOut);
		for (const call of [
			() => caller.machines.list(),
			() => caller.machines.get({ name: "haos" }),
			() => caller.machines.capacity(),
		])
			await expect(call()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
	});

	test("machines off in features is UNAVAILABLE", async () => {
		const caller = appRouter.createCaller(
			signedIn(null as unknown as undefined),
		);
		const off = {
			code: "SERVICE_UNAVAILABLE",
			message: "Machines are not enabled",
		};
		await expect(caller.machines.list()).rejects.toMatchObject(off);
		await expect(caller.machines.capacity()).rejects.toMatchObject(off);
		await expect(
			caller.machines.power({
				name: "haos",
				action: "start",
				opId: randomUUID(),
			}),
		).rejects.toMatchObject(off);
		const stream = await caller.machines.watch();
		const error = await stream[Symbol.asyncIterator]()
			.next()
			.then(
				() => undefined,
				(e: unknown) => e,
			);
		expect(code(error)).toBe("UNAVAILABLE");
	});

	test("list, get and capacity answer from the service", async () => {
		const caller = appRouter.createCaller(signedIn());
		expect((await caller.machines.list()).map((m) => m.name)).toEqual([
			"dev-debian-01",
			"haos",
			"win11-desktop",
		]);
		expect(await caller.machines.get({ name: "haos" })).toMatchObject({
			name: "haos",
			state: "stopped",
		});
		await expect(caller.machines.get({ name: "nope" })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(caller.machines.get({ name: "-rf" })).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		expect(await caller.machines.capacity()).toMatchObject({
			assignedVcpus: 12,
		});
	});

	const HAOS = async () => {
		const found = service.list().find((m) => m.name === "haos");
		if (!found) throw new Error("no haos");
		return found;
	};

	test("a machine's colour: set by UUID, on every view, sent to who watches, audited, and taken back", async () => {
		const caller = appRouter.createCaller(signedIn());
		const { id, color } = await HAOS();
		expect(color).toBeNull();
		const events: MachinesEvent[] = [];
		service.events.on("change", (event) => events.push(event));
		await expect(
			caller.machines.colour.set({ id, color: "#a1b2c3" }),
		).resolves.toMatchObject({ name: "haos", color: "#a1b2c3" });
		expect(events).toEqual([
			{
				kind: "upsert",
				machine: expect.objectContaining({ id, color: "#a1b2c3" }),
			},
		]);
		expect((await caller.machines.get({ name: "haos" })).color).toBe("#a1b2c3");
		expect((await caller.machines.list()).find((m) => m.id === id)?.color).toBe(
			"#a1b2c3",
		);
		const rows = db.select().from(audit).all();
		expect(rows.at(-1)).toMatchObject({
			actor: "owner-1",
			action: "machine.colour.set",
			target: "haos",
			detail: { id, color: "#a1b2c3" },
		});
		await expect(
			caller.machines.colour.set({ id, color: null }),
		).resolves.toMatchObject({ color: null });
	});

	test("a colour is refused for a machine that is not there and for a value that is none", async () => {
		const caller = appRouter.createCaller(signedIn());
		await expect(
			caller.machines.colour.set({ id: randomUUID(), color: "red" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		const { id } = await HAOS();
		for (const color of ["red;", "#fff", "#GGGGGG", "url(x)"])
			await expect(
				caller.machines.colour.set({ id, color: color as never }),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	test("a machine keeps its colour through a rename and loses it with a delete", async () => {
		const caller = appRouter.createCaller(signedIn());
		const { id } = await HAOS();
		await caller.machines.colour.set({ id, color: "sand" });
		await expect(
			caller.machines.rename({ name: "haos", title: "Home" }),
		).resolves.toMatchObject({ id, color: "sand" });
		await caller.machines.delete({
			name: "haos",
			deleteDisks: true,
			opId: randomUUID(),
		});
		expect([...new LookStore(db).machineColors()]).toEqual([]);
	});

	test("delete drops the machine's terminal enrolment, host keys and sessions with it", async () => {
		const gone: { id: string; name: string }[] = [];
		const base = signedIn();
		const ctx = {
			...base,
			services: {
				...base.services,
				terminalAccess: {
					machineDeleted: (m: { id: string; name: string }) => gone.push(m),
				},
			},
		} as unknown as Context;
		const haos = service.list().find((m) => m.name === "haos");
		await appRouter.createCaller(ctx).machines.delete({
			name: "haos",
			deleteDisks: false,
			opId: randomUUID(),
		});
		expect(gone).toHaveLength(1);
		expect(gone[0]).toMatchObject({ id: haos?.id, name: "haos" });
	});

	test("delete forgets the machine's metrics history", async () => {
		const forgotten: string[] = [];
		const base = signedIn();
		const ctx = {
			...base,
			services: {
				...base.services,
				vmMetrics: { forget: (uuid: string) => forgotten.push(uuid) },
			},
		} as unknown as Context;
		const haos = service.list().find((m) => m.name === "haos");
		await appRouter.createCaller(ctx).machines.delete({
			name: "haos",
			deleteDisks: false,
			opId: randomUUID(),
		});
		expect(forgotten).toEqual([haos?.id]);
	});

	test("delete takes the machine's access to Memory away", async () => {
		const forgotten: string[] = [];
		const base = signedIn();
		const ctx = {
			...base,
			services: {
				...base.services,
				memory: {
					machines: { forget: (target: string) => forgotten.push(target) },
				},
			},
		} as unknown as Context;
		await appRouter.createCaller(ctx).machines.delete({
			name: "haos",
			deleteDisks: false,
			opId: randomUUID(),
		});
		expect(forgotten).toEqual(["haos"]);
	});

	test("the audit row of a router call is the owner's for the panel, and `assistant` with the chat id for a call a tool made", async () => {
		const renameBy = async (ctx: Context, title: string) =>
			appRouter.createCaller(ctx).machines.rename({ name: "haos", title });
		await renameBy(signedIn(), "By the panel");
		await renameBy(
			{ ...signedIn(), assistant: { chatId: "chat-7" } } as Context,
			"By a tool",
		);
		const rows = db
			.select()
			.from(audit)
			.all()
			.filter((row) => row.action === "machine.rename");
		expect(rows).toEqual([
			expect.objectContaining({
				actor: "owner-1",
				target: "haos",
				ip: "127.0.0.1",
				detail: null,
			}),
			expect.objectContaining({
				actor: "assistant",
				target: "haos",
				ip: "127.0.0.1",
				detail: { chatId: "chat-7" },
			}),
		]);
	});

	const deleteWithAssistant = (machineDeleted: (name: string) => void) => {
		const base = signedIn();
		const ctx = {
			...base,
			services: { ...base.services, assistant: { machineDeleted } },
		} as unknown as Context;
		return appRouter.createCaller(ctx).machines.delete({
			name: "haos",
			deleteDisks: false,
			opId: randomUUID(),
		});
	};

	test("delete tells the Assistant, so a grant by this name is dropped", async () => {
		const dropped: string[] = [];
		await deleteWithAssistant((name) => dropped.push(name));
		expect(dropped).toEqual(["haos"]);
	});

	test("an Assistant that cannot drop its grants does not turn the delete into an error", async () => {
		await expect(
			deleteWithAssistant(() => {
				throw new Error("SQLITE_BUSY");
			}),
		).resolves.toEqual({ ok: true });
		expect(service.list().some((m) => m.name === "haos")).toBe(false);
	});

	test("an enrolment cleanup that fails after the machine is gone does not turn the delete into an error", async () => {
		const base = signedIn();
		const ctx = {
			...base,
			services: {
				...base.services,
				terminalAccess: {
					machineDeleted: () => {
						throw new Error("SQLITE_BUSY");
					},
				},
			},
		} as unknown as Context;
		await expect(
			appRouter.createCaller(ctx).machines.delete({
				name: "haos",
				deleteDisks: false,
				opId: randomUUID(),
			}),
		).resolves.toEqual({ ok: true });
		expect(service.list().some((m) => m.name === "haos")).toBe(false);
	});

	test("power needs CSRF", async () => {
		csrfOk = false;
		const input = {
			name: "haos",
			action: "start",
			opId: randomUUID(),
		} as const;
		await expect(
			appRouter.createCaller(signedIn()).machines.power(input),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(service.list().find((m) => m.name === "haos")?.state).toBe(
			"stopped",
		);
		csrfOk = true;
		expect(
			await appRouter.createCaller(signedIn()).machines.power(input),
		).toEqual({ ok: true });
		expect(service.list().find((m) => m.name === "haos")?.state).toBe(
			"running",
		);
	});

	test("power is audited with the action and the machine", async () => {
		await appRouter
			.createCaller(signedIn())
			.machines.power({ name: "haos", action: "start", opId: randomUUID() });
		const rows = db.select().from(audit).all();
		expect(rows.at(-1)).toMatchObject({
			action: "machine.power start",
			target: "haos",
			actor: "owner-1",
			ip: "127.0.0.1",
		});
	});

	test("a refused power is CONFLICT and not audited", async () => {
		await expect(
			appRouter.createCaller(signedIn()).machines.power({
				name: "haos",
				action: "shutdown",
				opId: randomUUID(),
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(db.select().from(audit).all()).toEqual([]);
	});

	test("rename sets the title, returns the machine and audits", async () => {
		const caller = appRouter.createCaller(signedIn());
		const renamed = await caller.machines.rename({
			name: "haos",
			title: "Home Assistant",
		});
		expect(renamed).toMatchObject({ name: "haos", title: "Home Assistant" });
		expect(db.select().from(audit).all().at(-1)).toMatchObject({
			action: "machine.rename",
			target: "haos",
		});
		expect(
			(await caller.machines.rename({ name: "haos", title: null })).title,
		).toBeNull();
	});

	test("rename rejects a title with control characters", async () => {
		await expect(
			appRouter
				.createCaller(signedIn())
				.machines.rename({ name: "haos", title: "a\nb" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			appRouter
				.createCaller(signedIn())
				.machines.rename({ name: "haos", title: "a\u0085b" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	test("watch starts with a snapshot, also after resubscribing", async () => {
		const caller = appRouter.createCaller(signedIn());
		for (let round = 0; round < 2; round++) {
			const stream = await caller.machines.watch();
			const iterator = stream[Symbol.asyncIterator]();
			const first = (await iterator.next()).value as MachinesEvent;
			expect(first.kind).toBe("snapshot");
			expect(
				first.kind === "snapshot" && first.machines.map((m) => m.name),
			).toEqual(["dev-debian-01", "haos", "win11-desktop"]);
			await iterator.return?.(undefined);
		}
		// Nothing is left subscribed.
		expect(service.events.listenerCount("change")).toBe(0);
	});

	test("watch then yields the changes", async () => {
		const caller = appRouter.createCaller(signedIn());
		const iterator = (await caller.machines.watch())[Symbol.asyncIterator]();
		await iterator.next();
		const next = iterator.next();
		await service.driver.power("haos", "start");
		await ticks();
		await service.refresh("haos");
		const event = (await next).value as MachinesEvent;
		expect(event).toMatchObject({
			kind: "upsert",
			machine: { name: "haos", state: "running" },
		});
		await iterator.return?.(undefined);
	});

	test("watch ends UNAUTHENTICATED after revoke", async () => {
		const caller = appRouter.createCaller(signedIn());
		const iterator = (await caller.machines.watch())[Symbol.asyncIterator]();
		expect(((await iterator.next()).value as MachinesEvent).kind).toBe(
			"snapshot",
		);
		active = false;
		const pending = iterator.next().then(
			(r) => r,
			(e: unknown) => e,
		);
		await service.driver.power("haos", "start");
		await service.refresh("haos");
		expect(code(await pending)).toBe("UNAUTHENTICATED");
		expect(service.events.listenerCount("change")).toBe(0);
	});

	test("a slow reader gets a fresh snapshot instead of an endless backlog", async () => {
		const caller = appRouter.createCaller(signedIn());
		const iterator = (await caller.machines.watch())[Symbol.asyncIterator]();
		await iterator.next();
		// 300 changes arrive while nobody reads.
		for (let i = 0; i < 300; i++)
			service.events.emit("change", { kind: "remove", name: `gone-${i}` });
		const first = (await iterator.next()).value as MachinesEvent;
		expect(first.kind).toBe("snapshot");
		await iterator.return?.(undefined);
	});
});

describe("machines hardware router", () => {
	const GIB = 2 ** 30;
	const guardCalls: Array<{ bytes: number; purpose: string }> = [];
	let guardRefuses = false;
	let reserved = 0;
	let hw: MachineService;

	beforeEach(async () => {
		guardCalls.length = 0;
		guardRefuses = false;
		reserved = 0;
		hw = new MachineService({
			driver: createMockVm(),
			db,
			clock: Date.now,
			guard: {
				check: async (need) => {
					guardCalls.push(need);
					if (guardRefuses)
						throw new NeoError("CONFLICT", "The pool is almost full");
					reserved += 1;
					return () => {
						reserved -= 1;
					};
				},
			},
			pollMs: 3_600_000,
		});
		await hw.start();
	});
	afterEach(async () => {
		await hw.stop();
	});

	const caller = () => appRouter.createCaller(signedIn(hw));
	test("the room promised for a disk change is given back, also when the change fails (M-1)", async () => {
		await caller().machines.disks.add({
			name: "haos",
			sizeGiB: 8,
			bus: "virtio",
			opId: randomUUID(),
		});
		await caller().machines.disks.expand({
			name: "haos",
			target: "vda",
			newSizeGiB: 50,
			opId: randomUUID(),
		});
		expect(guardCalls).toHaveLength(2);
		expect(reserved).toBe(0);
		await expect(
			caller().machines.disks.add({
				name: "dev-debian-01",
				sizeGiB: 8,
				bus: "sata",
				opId: randomUUID(),
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(reserved).toBe(0);
	});

	const auditActions = () =>
		db
			.select()
			.from(audit)
			.all()
			.map((row) => `${row.action}|${row.target}`);

	test("hardware.update changes a stopped machine, audits the keys and needs CSRF", async () => {
		const result = await caller().machines.hardware.update({
			name: "haos",
			patch: { vcpus: 2, keymap: "de" },
			opId: randomUUID(),
		});
		expect(result.pendingRestart).toEqual([]);
		expect(await caller().machines.get({ name: "haos" })).toMatchObject({
			vcpus: 2,
			keymap: "de",
		});
		expect(auditActions()).toContain("machine.hardware keymap,vcpus|haos");
		csrfOk = false;
		await expect(
			caller().machines.hardware.update({
				name: "haos",
				patch: { vcpus: 1 },
				opId: randomUUID(),
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	test("hardware.update of a running machine reports what waits for a restart", async () => {
		const result = await caller().machines.hardware.update({
			name: "dev-debian-01",
			patch: { vcpus: 2 },
			opId: randomUUID(),
		});
		expect(result.pendingRestart).toContain("vcpus");
	});

	test("the same opId changes the machine once", async () => {
		const opId = randomUUID();
		const input = { name: "haos", patch: { vcpus: 3 }, opId };
		await caller().machines.hardware.update(input);
		await caller().machines.hardware.update({ ...input, patch: { vcpus: 5 } });
		expect((await caller().machines.get({ name: "haos" })).vcpus).toBe(3);
	});

	test("expand asks the guard for the growth", async () => {
		const before = (await caller().machines.get({ name: "haos" })).disks[0];
		expect(before?.capacityBytes).toBe(20 * GIB);
		const result = await caller().machines.disks.expand({
			name: "haos",
			target: "vda",
			newSizeGiB: 50,
			opId: randomUUID(),
		});
		expect(result).toEqual({ capacityBytes: 50 * GIB });
		expect(guardCalls).toEqual([{ bytes: 30 * GIB, purpose: "disk" }]);
		expect(auditActions()).toContain("machine.disk.expand vda 50GiB|haos");
	});

	test("a refused guard stops the expand", async () => {
		guardRefuses = true;
		await expect(
			caller().machines.disks.expand({
				name: "haos",
				target: "vda",
				newSizeGiB: 50,
				opId: randomUUID(),
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(
			(await caller().machines.get({ name: "haos" })).disks[0]?.capacityBytes,
		).toBe(20 * GIB);
	});

	test("expanding to the same size is INVALID and the guard is not asked", async () => {
		await expect(
			caller().machines.disks.expand({
				name: "haos",
				target: "vda",
				newSizeGiB: 20,
				opId: randomUUID(),
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(guardCalls).toEqual([]);
	});

	test("add disk asks the guard for its size; sata on a running machine is CONFLICT", async () => {
		const added = await caller().machines.disks.add({
			name: "haos",
			sizeGiB: 8,
			bus: "virtio",
			opId: randomUUID(),
		});
		expect(added.target).toMatch(/^vd[b-z]$/);
		expect(guardCalls).toEqual([{ bytes: 8 * GIB, purpose: "disk" }]);
		await expect(
			caller().machines.disks.add({
				name: "dev-debian-01",
				sizeGiB: 8,
				bus: "sata",
				opId: randomUUID(),
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	test("an NVMe disk cannot be added: INVALID before the guard or the driver are asked (M-10)", async () => {
		guardCalls.length = 0;
		await expect(
			caller().machines.disks.add({
				name: "haos",
				sizeGiB: 8,
				bus: "nvme",
				opId: randomUUID(),
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(guardCalls).toEqual([]);
	});

	test("cdrom.set inserts a library image and ejects it again", async () => {
		const image = {
			pool: "neo-iso" as const,
			volume: "memtest86-plus-7.20.iso",
		};
		await caller().machines.cdrom.set({
			name: "haos",
			image,
			opId: randomUUID(),
		});
		expect(
			(await caller().machines.get({ name: "haos" })).cdroms[0]?.image,
		).toEqual(image);
		await caller().machines.cdrom.set({
			name: "haos",
			image: null,
			opId: randomUUID(),
		});
		expect(
			(await caller().machines.get({ name: "haos" })).cdroms[0]?.image,
		).toBeNull();
		await expect(
			caller().machines.cdrom.set({
				name: "haos",
				image: { pool: "neo-iso", volume: "nope.iso" },
				opId: randomUUID(),
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test("hostile names, targets and images are refused at the edge", async () => {
		const opId = randomUUID();
		await expect(
			caller().machines.hardware.update({
				name: "-rf",
				patch: { vcpus: 1 },
				opId,
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			caller().machines.disks.expand({
				name: "haos",
				target: "vda --shrink",
				newSizeGiB: 50,
				opId,
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			caller().machines.cdrom.set({
				name: "haos",
				target: "sda;rm",
				image: null,
				opId,
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			caller().machines.cdrom.set({
				name: "haos",
				image: { pool: "neo-iso", volume: "../x.iso" },
				opId,
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});
});

describe("machines snapshots router", () => {
	const guardCalls: Array<{ bytes: number; purpose: string }> = [];
	let guardRefuses = false;
	let reserved = 0;
	let sn: MachineService;

	beforeEach(async () => {
		guardCalls.length = 0;
		guardRefuses = false;
		reserved = 0;
		sn = new MachineService({
			driver: createMockVm(),
			db,
			clock: Date.now,
			helper: createMockHelper(),
			guard: {
				check: async (need) => {
					guardCalls.push(need);
					if (guardRefuses)
						throw new NeoError("CONFLICT", "The pool is almost full");
					reserved += 1;
					return () => {
						reserved -= 1;
					};
				},
			},
			pollMs: 3_600_000,
		});
		await sn.start();
	});
	afterEach(async () => {
		features.length = 0;
		await sn.stop();
	});

	const caller = () => appRouter.createCaller(signedIn(sn));
	const names = async (machine: string) =>
		(await caller().machines.snapshots.list({ name: machine })).map(
			(s) => s.name,
		);

	test("list shows the snapshots of a machine; an unknown machine is NOT_FOUND", async () => {
		expect(await names("dev-debian-01")).toContain("before-docker");
		await expect(
			caller().machines.snapshots.list({ name: "nope" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test("list fills the sizes: the RAM of an internal snapshot from the helper, none for a disk-only one", async () => {
		const list = await caller().machines.snapshots.list({
			name: "dev-debian-01",
		});
		expect(list.find((s) => s.name === "pre-upgrade")).toMatchObject({
			sizeBytes: null,
			memoryBytes: 2 * 2 ** 30,
		});
		expect(list.find((s) => s.name === "before-docker")).toMatchObject({
			sizeBytes: null,
			memoryBytes: null,
		});
	});

	test("create asks the guard for a quarter of the disk use, plus the RAM of a running machine", async () => {
		const detail = await caller().machines.get({ name: "dev-debian-01" });
		const made = await caller().machines.snapshots.create({
			name: "dev-debian-01",
			snapshot: "fresh",
			description: "d",
			memory: true,
			opId: randomUUID(),
		});
		expect(made).toMatchObject({ name: "fresh", includesMemory: true });
		expect(guardCalls).toEqual([
			{
				bytes:
					Math.round(detail.diskAllocationBytes / 4) +
					detail.memoryMiB * 2 ** 20,
				purpose: "snapshot",
			},
		]);
		expect(await names("dev-debian-01")).toContain("fresh");
		const rows = db.select().from(audit).all();
		expect(rows.map((r) => r.action)).toContain(
			"machine.snapshot.create fresh",
		);
	});

	test("a stopped machine needs only the disk part", async () => {
		const detail = await caller().machines.get({ name: "haos" });
		await caller().machines.snapshots.create({
			name: "haos",
			snapshot: "cold",
			description: "",
			memory: false,
			opId: randomUUID(),
		});
		expect(guardCalls[0]?.bytes).toBe(
			Math.round(detail.diskAllocationBytes / 4),
		);
	});

	describe("external snapshots of a running machine", () => {
		const rawMachine = async () => {
			const driver = sn.driver;
			const caps = await driver.capabilities();
			await driver.createVolume("neo-vms", "ext-disk0.raw", 2 ** 26, "raw");
			await driver.define({
				name: "ext",
				uuid: randomUUID(),
				title: null,
				arch: caps.arch,
				accel: caps.accel,
				preset: "linux",
				vcpus: 1,
				memoryMiB: 512,
				maxMemoryMiB: 1024,
				firmware: { kind: "uefi", secureBoot: false },
				tpm: false,
				disks: [
					{
						target: "vda",
						bus: "virtio",
						pool: "neo-vms",
						volume: "ext-disk0.raw",
						format: "raw",
					},
				],
				cdroms: [],
				nics: [
					{
						mac: "52:54:00:aa:bb:cc",
						model: "virtio",
						source: { kind: "nat" },
					},
				],
				keymap: "en-us",
				video: "virtio",
				bootOrder: ["disk"],
				clipboard: false,
				createdAt: Date.now(),
			});
			await driver.power("ext", "start");
			await ticks();
			await ticks();
		};

		test("without machines.memory-snapshots the snapshot is disk-only", async () => {
			await rawMachine();
			const made = await caller().machines.snapshots.create({
				name: "ext",
				snapshot: "one",
				description: "",
				memory: true,
				opId: "11111111-1111-4111-8111-111111111111",
			});
			expect(made).toMatchObject({ kind: "external", includesMemory: false });
		});

		test("list shows an external snapshot's size: its overlay plus the memory file", async () => {
			features.push("machines.memory-snapshots");
			await rawMachine();
			await caller().machines.snapshots.create({
				name: "ext",
				snapshot: "one",
				description: "",
				memory: true,
				opId: "11111111-1111-4111-8111-111111111121",
			});
			await caller().machines.snapshots.create({
				name: "ext",
				snapshot: "two",
				description: "",
				memory: false,
				opId: "11111111-1111-4111-8111-111111111122",
			});
			const list = await caller().machines.snapshots.list({ name: "ext" });
			expect(list.find((s) => s.name === "one")).toMatchObject({
				sizeBytes: 196_608 + 512 * 2 ** 20,
				memoryBytes: 512 * 2 ** 20,
			});
			expect(list.find((s) => s.name === "two")).toMatchObject({
				sizeBytes: 196_608,
				memoryBytes: null,
			});
			await caller().machines.snapshots.delete({
				name: "ext",
				snapshot: "two",
				opId: "11111111-1111-4111-8111-111111111123",
			});
			const volumes = await sn.driver.volumes("neo-vms");
			expect(volumes.map((v) => v.name)).not.toContain("ext-disk0.two.qcow2");
		});

		test("with the feature the owner's choice counts: memory on, memory off", async () => {
			features.push("machines.memory-snapshots");
			await rawMachine();
			const withMemory = await caller().machines.snapshots.create({
				name: "ext",
				snapshot: "one",
				description: "",
				memory: true,
				opId: "11111111-1111-4111-8111-111111111112",
			});
			expect(withMemory).toMatchObject({ includesMemory: true });
			const without = await caller().machines.snapshots.create({
				name: "ext",
				snapshot: "two",
				description: "",
				memory: false,
				opId: "11111111-1111-4111-8111-111111111113",
			});
			expect(without).toMatchObject({ includesMemory: false });
		});
	});

	test("the room promised to a snapshot is given back after it succeeds and after it fails", async () => {
		await caller().machines.snapshots.create({
			name: "haos",
			snapshot: "cold",
			description: "",
			memory: false,
			opId: randomUUID(),
		});
		expect(guardCalls).toHaveLength(1);
		expect(reserved).toBe(0);
		// A duplicate name fails inside the driver, after the guard has promised the room.
		await expect(
			caller().machines.snapshots.create({
				name: "haos",
				snapshot: "cold",
				description: "",
				memory: false,
				opId: randomUUID(),
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(guardCalls).toHaveLength(2);
		expect(reserved).toBe(0);
	});

	test("a refused guard stops create", async () => {
		guardRefuses = true;
		await expect(
			caller().machines.snapshots.create({
				name: "haos",
				snapshot: "cold",
				description: "",
				memory: false,
				opId: randomUUID(),
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(await names("haos")).not.toContain("cold");
	});

	test("create on a running TPM machine is CONFLICT with the reason", async () => {
		await expect(
			caller().machines.snapshots.create({
				name: "win11-desktop",
				snapshot: "nope",
				description: "",
				memory: true,
				opId: randomUUID(),
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringMatching(/shut/i),
		});
	});

	test("revert with a safety snapshot takes it first", async () => {
		await caller().machines.snapshots.revert({
			name: "dev-debian-01",
			snapshot: "before-docker",
			safetySnapshot: "before-rollback-1200",
			opId: randomUUID(),
		});
		const list = await caller().machines.snapshots.list({
			name: "dev-debian-01",
		});
		const safety = list.find((s) => s.name === "before-rollback-1200");
		expect(safety?.description).toContain("before-docker");
		expect(list.find((s) => s.name === "before-docker")?.current).toBe(true);
	});

	test("revert with a failing safety snapshot does not revert", async () => {
		// the safety name is taken: creating it fails, so the machine stays where it is
		const before = await caller().machines.snapshots.list({
			name: "dev-debian-01",
		});
		const current = before.find((s) => s.current)?.name;
		await expect(
			caller().machines.snapshots.revert({
				name: "dev-debian-01",
				snapshot: "before-docker",
				safetySnapshot: "pre-upgrade",
				opId: randomUUID(),
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		const after = await caller().machines.snapshots.list({
			name: "dev-debian-01",
		});
		expect(after.find((s) => s.current)?.name).toBe(current);
		expect(after).toHaveLength(before.length);
	});

	test("a refused guard for the safety snapshot also stops the revert", async () => {
		guardRefuses = true;
		await expect(
			caller().machines.snapshots.revert({
				name: "dev-debian-01",
				snapshot: "before-docker",
				safetySnapshot: "safe",
				opId: randomUUID(),
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(await names("dev-debian-01")).not.toContain("safe");
		expect(
			(await caller().machines.snapshots.list({ name: "dev-debian-01" })).find(
				(s) => s.current,
			)?.name,
		).not.toBe("before-docker");
	});

	test("reverting an unknown snapshot is NOT_FOUND and takes no safety snapshot", async () => {
		await expect(
			caller().machines.snapshots.revert({
				name: "dev-debian-01",
				snapshot: "nope",
				safetySnapshot: "safe",
				opId: randomUUID(),
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(await names("dev-debian-01")).not.toContain("safe");
	});

	test("delete removes a snapshot; hostile names are refused at the edge", async () => {
		await caller().machines.snapshots.delete({
			name: "dev-debian-01",
			snapshot: "before-docker",
			opId: randomUUID(),
		});
		expect(await names("dev-debian-01")).not.toContain("before-docker");
		for (const snapshot of ["-x", "../x", "A", "a b"])
			await expect(
				caller().machines.snapshots.delete({
					name: "dev-debian-01",
					snapshot,
					opId: randomUUID(),
				}),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});
});

describe("machines stats and logs router", () => {
	let metricsService: MachineService;
	let log: MachineEventLog;
	let metrics: VmMetricsService;
	const points: VmStatsPoint[] = [];

	beforeEach(async () => {
		points.length = 0;
		metricsService = new MachineService({
			driver: createMockVm(),
			db,
			clock: Date.now,
			guard: permissiveGuard,
			pollMs: 3_600_000,
		});
		await metricsService.start();
		log = new MachineEventLog(db, Date.now);
		metrics = new VmMetricsService({
			driver: createMockVm(),
			clock: Date.now,
			timers: { setTimeout: () => 0, clearTimeout: () => {} },
		});
	});
	afterEach(async () => {
		await metricsService.stop();
	});

	const ctx = (): Context => {
		const base = signedIn(metricsService) as unknown as {
			services: Record<string, unknown>;
		};
		base.services.vmMetrics = metrics;
		base.services.machineLog = log;
		return base as unknown as Context;
	};
	const idOf = (name: string) =>
		metricsService.list().find((m) => m.name === name)?.id ?? "";

	test("logs and stats need a session", async () => {
		const caller = appRouter.createCaller(signedOut);
		await expect(
			caller.machines.logs({ name: "haos", source: "events", lines: 10 }),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		await expect(
			caller.machines.stats({ name: "haos", range: "1h" }),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
	});

	test("logs: the events of a machine, newest lines, oldest first", async () => {
		const id = idOf("haos");
		for (let i = 1; i <= 4; i++) log.add(id, "info", "neo", `line ${i}`);
		const lines = await appRouter
			.createCaller(ctx())
			.machines.logs({ name: "haos", source: "events", lines: 3 });
		expect(lines.map((l) => l.message)).toEqual(["line 2", "line 3", "line 4"]);
		await expect(
			appRouter
				.createCaller(ctx())
				.machines.logs({ name: "nope", source: "events", lines: 3 }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test("logs: the agent source lists what the guest says, or that it is not connected", async () => {
		const caller = appRouter.createCaller(ctx());
		const connected = await caller.machines.logs({
			name: "dev-debian-01",
			source: "agent",
			lines: 50,
		});
		expect(connected.length).toBeGreaterThan(0);
		expect(connected.every((l) => l.source === "agent")).toBe(true);
		expect(
			await caller.machines.logs({ name: "haos", source: "agent", lines: 50 }),
		).toEqual([
			expect.objectContaining({
				source: "agent",
				message: "The guest agent is not connected",
			}),
		]);
	});

	describe("qemu source", () => {
		const calls: Array<{ op: string; args: unknown }> = [];
		const qemuCtx = (helper = createMockHelper()): Context => {
			const base = ctx() as unknown as { deps: Record<string, unknown> };
			const spy: typeof helper = {
				available: () => helper.available(),
				call: (op, args) => {
					calls.push({ op, args });
					return helper.call(op, args);
				},
			};
			base.deps.host = { helper: spy };
			return base as unknown as Context;
		};
		beforeEach(() => {
			calls.length = 0;
			features.push("machines.qemu-log");
		});
		afterEach(() => {
			features.length = 0;
		});

		test("qemu logs come from the helper and are capped", async () => {
			const lines = await appRouter.createCaller(qemuCtx()).machines.logs({
				name: "dev-debian-01",
				source: "qemu",
				lines: 2,
			});
			expect(lines).toHaveLength(2);
			expect(
				lines.every((l) => l.source === "qemu" && l.level === "info"),
			).toBe(true);
			expect(lines.at(-1)?.message).toContain("shutting down");
			expect(calls).toEqual([
				{ op: "qemu.log.tail", args: { domain: "dev-debian-01", lines: 2 } },
			]);
		});

		test("qemu source without the feature is UNAVAILABLE and asks nobody", async () => {
			features.length = 0;
			await expect(
				appRouter.createCaller(qemuCtx()).machines.logs({
					name: "haos",
					source: "qemu",
					lines: 5,
				}),
			).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
			expect(calls).toEqual([]);
		});

		test("a helper that is not running says what to check", async () => {
			await expect(
				appRouter
					.createCaller(qemuCtx(createMockHelper({ running: false })))
					.machines.logs({ name: "haos", source: "qemu", lines: 5 }),
			).rejects.toMatchObject({
				code: "SERVICE_UNAVAILABLE",
				message:
					"The QEMU log needs neo-helper (sudo systemctl status neo-helper.socket)",
			});
		});

		test("a machine that never started has no log yet, which is not an error", async () => {
			const lines = await appRouter
				.createCaller(qemuCtx(createMockHelper({ machines: [] })))
				.machines.logs({ name: "haos", source: "qemu", lines: 5 });
			expect(lines).toEqual([
				expect.objectContaining({
					source: "qemu",
					message: "QEMU has not written a log for this machine yet",
				}),
			]);
		});

		test("the name that reaches the helper is a checked one: hostile names stop at the edge and unknown machines before the helper", async () => {
			const caller = appRouter.createCaller(qemuCtx());
			await expect(
				caller.machines.logs({ name: "-rf", source: "qemu", lines: 5 }),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
			await expect(
				caller.machines.logs({ name: "nope", source: "qemu", lines: 5 }),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
			expect(calls).toEqual([]);
		});

		test("log text is passed on untouched as text (the view escapes it)", async () => {
			const helper = createMockHelper();
			const evil = "<img src=x onerror=alert(1)>";
			const wrapped: typeof helper = {
				available: () => helper.available(),
				call: (async () => ({ lines: [evil], truncated: false })) as never,
			};
			const lines = await appRouter
				.createCaller(qemuCtx(wrapped))
				.machines.logs({ name: "haos", source: "qemu", lines: 5 });
			expect(lines[0]?.message).toBe(evil);
		});
	});

	test("logs without the log service is UNAVAILABLE", async () => {
		await expect(
			appRouter
				.createCaller(signedIn(metricsService))
				.machines.logs({ name: "haos", source: "events", lines: 3 }),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
	});

	test("hostile names and sizes are refused at the edge", async () => {
		const caller = appRouter.createCaller(ctx());
		await expect(
			caller.machines.logs({ name: "-rf", source: "events", lines: 3 }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			caller.machines.logs({ name: "haos", source: "events", lines: 5000 }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			caller.machines.stats({ name: "haos", range: "1y" as never }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	test("stats answers from the history of the machine", async () => {
		const caller = appRouter.createCaller(ctx());
		expect(await caller.machines.stats({ name: "haos", range: "1h" })).toEqual(
			[],
		);
		await expect(
			caller.machines.stats({ name: "nope", range: "1h" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test("statsLive starts with a snapshot, then sends each new point, and ends with the session", async () => {
		const id = idOf("dev-debian-01");
		let push: (p: VmStatsPoint) => void = () => {};
		vi.spyOn(metrics, "subscribe").mockImplementation((uuid, cb) => {
			expect(uuid).toBe(id);
			push = cb;
			return () => {};
		});
		const iterator = (
			await appRouter
				.createCaller(ctx())
				.machines.statsLive({ name: "dev-debian-01" })
		)[Symbol.asyncIterator]();
		const first = (await iterator.next()).value as VmStatsLiveEvent;
		expect(first).toEqual({ kind: "snapshot", points: [] });
		const point: VmStatsPoint = {
			at: 1,
			cpuPercent: 5,
			memoryUsedMiB: 100,
			diskReadBps: 0,
			diskWriteBps: 0,
			netRxBps: 0,
			netTxBps: 0,
		};
		const next = iterator.next();
		push(point);
		expect((await next).value).toEqual({ kind: "point", point });
		active = false;
		const ended = iterator.next().then(
			(r) => r,
			(e: unknown) => e,
		);
		push(point);
		expect(code(await ended)).toBe("UNAUTHENTICATED");
	});

	test("statsLive of an unknown machine is NOT_FOUND", async () => {
		const stream = await appRouter
			.createCaller(ctx())
			.machines.statsLive({ name: "nope" });
		const error = await stream[Symbol.asyncIterator]()
			.next()
			.then(
				() => undefined,
				(e: unknown) => e,
			);
		expect(code(error)).toBe("NOT_FOUND");
	});
});

describe("machines create router", () => {
	const guardCalls: Array<{ bytes: number; purpose: string }> = [];
	let guardRefuses = false;
	/** Reservations handed out by the guard and not yet given back. */
	let reserved = 0;
	let cr: MachineService;
	let started: Array<{ kind: string; params: Record<string, unknown> }>;
	let listeners: Array<(view: { state: string }) => void>;
	let jobState: string;

	const fakeJobs = () => ({
		start: vi.fn(async (kind: string, params: Record<string, unknown>) => {
			started.push({ kind, params });
			return {
				id: `job${String(started.length).padStart(9, "0")}`,
				state: "running",
			};
		}),
		// like JobService.watch: the current view first, then every change
		watch: vi.fn((_id: string, listener: (view: { state: string }) => void) => {
			listeners.push(listener);
			listener({ state: jobState });
			return () => {};
		}),
		get: vi.fn(() => ({ state: jobState })),
		// no upload or download is running
		activeParams: vi.fn((): { params: unknown }[] => []),
		// the work of the job is over when this resolves (a cancel flips the row first)
		ended: vi.fn(async () => {
			await endedGate;
		}),
	});
	let endedGate: Promise<void> = Promise.resolve();
	const flush = () => new Promise((done) => setTimeout(done, 0));
	let jobs: ReturnType<typeof fakeJobs>;

	const build = async (
		patch: Partial<ReturnType<typeof createMockVm>> = {},
	) => {
		const base = createMockVm();
		cr = new MachineService({
			driver: { ...base, ...patch },
			db,
			clock: Date.now,
			guard: {
				check: async (need) => {
					guardCalls.push(need);
					if (guardRefuses)
						throw new NeoError("CONFLICT", "The pool is almost full");
					reserved += 1;
					return () => {
						reserved -= 1;
					};
				},
			},
			pollMs: 3_600_000,
		});
		await cr.start();
	};

	beforeEach(async () => {
		guardCalls.length = 0;
		guardRefuses = false;
		reserved = 0;
		started = [];
		listeners = [];
		jobState = "running";
		endedGate = Promise.resolve();
		jobs = fakeJobs();
		await build();
	});
	afterEach(async () => {
		await cr.stop();
	});

	const caller = () =>
		appRouter.createCaller({
			...signedIn(cr),
			services: { guard: permissiveGuard, machines: cr, jobs },
		} as unknown as Context);

	const input = (over: Record<string, unknown> = {}) => ({
		opId: randomUUID(),
		name: "new-box",
		preset: "linux" as const,
		source: { kind: "blank" as const },
		vcpus: 2,
		memoryMiB: 2048,
		diskGiB: 20,
		diskBus: "virtio" as const,
		network: { kind: "nat" as const },
		startAfter: true,
		...over,
	});
	const iso = {
		kind: "iso" as const,
		image: {
			pool: "neo-iso" as const,
			volume: "debian-13.1.0-amd64-netinst.iso",
		},
	};

	test("starts a machine.create job with a fresh uuid and audits it", async () => {
		const result = await caller().machines.create(input({ source: iso }));
		expect(result).toEqual({ jobId: "job000000001" });
		expect(started).toHaveLength(1);
		const call = started[0] as (typeof started)[number];
		expect(call.kind).toBe("machine.create");
		expect(call.params).toMatchObject({
			name: "new-box",
			preset: "linux",
			source: iso,
		});
		expect(call.params).not.toHaveProperty("opId");
		expect(call.params.uuid).toMatch(/^[0-9a-f-]{36}$/);
		expect(guardCalls).toEqual([{ bytes: 20 * 2 ** 30, purpose: "create" }]);
		// the room the guard reserved rides along, so a restart of neo can reserve it again (2c.0)
		expect(call.params.reserveBytes).toBe(20 * 2 ** 30);
		expect(
			db
				.select()
				.from(audit)
				.all()
				.map((r) => r.action),
		).toContain("machine.create iso linux");
	});

	test("the name stays taken until the job ends, and is free again after", async () => {
		await caller().machines.create(input());
		expect(cr.isReserved("new-box")).toBe(true);
		await expect(caller().machines.create(input())).rejects.toMatchObject({
			code: "CONFLICT",
		});
		for (const l of listeners) l({ state: "succeeded" });
		await flush();
		expect(cr.isReserved("new-box")).toBe(false);
	});

	test("the disk room stays promised to the job until it has ended, and a job that cannot start gives it back (M-1)", async () => {
		let finish = () => {};
		endedGate = new Promise<void>((resolve) => {
			finish = resolve;
		});
		await caller().machines.create(input());
		expect(reserved).toBe(1);
		for (const l of listeners) l({ state: "succeeded" });
		await flush();
		expect(reserved).toBe(1);
		finish();
		await flush();
		expect(reserved).toBe(0);
		jobs.start.mockRejectedValueOnce(new NeoError("UNAVAILABLE", "no jobs"));
		await expect(
			caller().machines.create(input({ name: "other-box" })),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
		expect(reserved).toBe(0);
	});

	test("a failed or cancelled job frees the name too", async () => {
		await caller().machines.create(input());
		for (const l of listeners) l({ state: "failed" });
		await flush();
		expect(cr.isReserved("new-box")).toBe(false);
	});

	test("a cancelled job keeps the name and a clone source until its work is really over (I-3)", async () => {
		const source = cr.list().find((m) => m.state === "stopped") as {
			name: string;
		};
		let finish = () => {};
		endedGate = new Promise<void>((resolve) => {
			finish = resolve;
		});
		await caller().machines.create(
			input({ source: { kind: "clone", from: source.name } }),
		);
		// the row says cancelled at once, the unit is still undoing
		for (const l of listeners) l({ state: "cancelled" });
		await flush();
		expect(cr.isReserved("new-box")).toBe(true);
		await expect(
			caller().machines.power({
				name: source.name,
				action: "start",
				opId: randomUUID(),
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(caller().machines.create(input())).rejects.toMatchObject({
			code: "CONFLICT",
		});
		finish();
		await flush();
		expect(cr.isReserved("new-box")).toBe(false);
		await caller().machines.power({
			name: source.name,
			action: "start",
			opId: randomUUID(),
		});
	});

	test("a machine that is being created cannot be started or changed by the owner meanwhile (M-6)", async () => {
		await caller().machines.create(input());
		expect(cr.list().find((m) => m.name === "new-box")).toBeUndefined();
		await expect(
			caller().machines.power({
				name: "new-box",
				action: "start",
				opId: randomUUID(),
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: "new-box is being created",
		});
		for (const l of listeners) l({ state: "succeeded" });
		await flush();
	});

	test("a job that already ended frees the name at once", async () => {
		jobState = "succeeded";
		await caller().machines.create(input());
		await flush();
		expect(cr.isReserved("new-box")).toBe(false);
	});

	test("the same opId starts one job and answers with it again", async () => {
		const request = input();
		const first = await caller().machines.create(request);
		const second = await caller().machines.create(request);
		expect(second).toEqual(first);
		expect(started).toHaveLength(1);
	});

	test("an existing machine name is CONFLICT; so is a left-over disk volume", async () => {
		await expect(
			caller().machines.create(input({ name: "dev-debian-01" })),
		).rejects.toMatchObject({
			code: "CONFLICT",
		});
		await cr.driver.createVolume(
			"neo-vms",
			"orphan-disk0.qcow2",
			1024,
			"qcow2",
		);
		await expect(
			caller().machines.create(input({ name: "orphan" })),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("orphan-disk0.qcow2"),
		});
		expect(started).toHaveLength(0);
		expect(cr.isReserved("orphan")).toBe(false);
	});

	test("a bridge the host does not have is INVALID", async () => {
		await expect(
			caller().machines.create(
				input({ network: { kind: "bridge", bridge: "br9" } }),
			),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await build({
			capabilities: async () => ({
				...(await createMockVm().capabilities()),
				bridges: [],
				natAvailable: false,
			}),
		});
		await expect(
			caller().machines.create(
				input({ network: { kind: "bridge", bridge: "br0" } }),
			),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(caller().machines.create(input())).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		expect(started).toHaveLength(0);
	});

	test("a preset the host cannot run is INVALID (Windows 11 on aarch64)", async () => {
		await build({
			capabilities: async () => ({
				...(await createMockVm().capabilities()),
				arch: "aarch64",
				presets: ["linux", "other"],
			}),
		});
		await expect(
			caller().machines.create(
				input({ preset: "windows11", diskBus: "sata", source: iso }),
			),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: "Windows 11 needs an x86_64 host",
		});
	});

	test("an NVMe disk is INVALID", async () => {
		await expect(
			caller().machines.create(input({ diskBus: "nvme" })),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
	});

	test("an iso that is not in the library is NOT_FOUND; an import must be a disk image", async () => {
		await expect(
			caller().machines.create(
				input({
					source: {
						kind: "iso",
						image: { pool: "neo-iso", volume: "gone.iso" },
					},
				}),
			),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
			message: "No image named gone.iso",
		});
		await expect(
			caller().machines.create(
				input({ source: { kind: "import", image: iso.image } }),
			),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(started).toHaveLength(0);
	});

	test("a running clone source is CONFLICT; a stopped one is held until the job ends", async () => {
		await expect(
			caller().machines.create(
				input({ source: { kind: "clone", from: "dev-debian-01" } }),
			),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: "Shut down dev-debian-01 before cloning",
		});
		await expect(
			caller().machines.create(
				input({ source: { kind: "clone", from: "nope" } }),
			),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(started).toHaveLength(0);

		const source = cr.list().find((m) => m.state === "stopped");
		expect(source).toBeDefined();
		const from = (source as { name: string }).name;
		await caller().machines.create(input({ source: { kind: "clone", from } }));
		expect(guardCalls.at(-1)?.bytes).toBe(
			Math.max(
				20 * 2 ** 30,
				(source as { diskCapacityBytes: number }).diskCapacityBytes,
			),
		);
		await expect(
			caller().machines.power({
				name: from,
				action: "start",
				opId: randomUUID(),
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		for (const l of listeners) l({ state: "succeeded" });
		await caller().machines.power({
			name: from,
			action: "start",
			opId: randomUUID(),
		});
	});

	test("a refused guard stops the create and leaves nothing held", async () => {
		guardRefuses = true;
		const source = cr.list().find((m) => m.state === "stopped") as {
			name: string;
		};
		await expect(
			caller().machines.create(
				input({ source: { kind: "clone", from: source.name } }),
			),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: "The pool is almost full",
		});
		expect(started).toHaveLength(0);
		expect(cr.isReserved("new-box")).toBe(false);
		guardRefuses = false;
		await caller().machines.power({
			name: source.name,
			action: "start",
			opId: randomUUID(),
		});
	});

	test("a job that cannot start releases the name and the source", async () => {
		jobs.start.mockRejectedValueOnce(new NeoError("UNAVAILABLE", "no runner"));
		await expect(caller().machines.create(input())).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
		});
		expect(cr.isReserved("new-box")).toBe(false);
	});

	test("a clone source that is not a machine of ours is NOT_FOUND, whatever it looks like", async () => {
		await expect(
			caller().machines.create(
				input({ source: { kind: "clone", from: "$(id)" } }),
			),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(started).toHaveLength(0);
	});

	test.each([
		{ name: "-rf" },
		{ name: "a b" },
		{ name: "x;rm" },
		{ name: "../x" },
		{ name: "" },
		{ vcpus: 0 },
		{ memoryMiB: 1 },
		{ diskGiB: -1 },
		{ mac: "zz:zz" },
		{
			source: {
				kind: "iso",
				image: { pool: "neo-iso", volume: "../../etc/passwd" },
			},
		},
		{
			source: { kind: "import", image: { pool: "neo-vms", volume: "x.qcow2" } },
		},
		{ network: { kind: "bridge", bridge: "br0; rm" } },
	])("hostile input %j is rejected before anything happens", async (bad) => {
		await expect(caller().machines.create(input(bad))).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		expect(started).toHaveLength(0);
		expect(guardCalls).toHaveLength(0);
	});
});

describe("machines.storage (2a.21)", () => {
	test("get answers the default reserve of 10 %", async () => {
		const caller = appRouter.createCaller(signedIn());
		expect(await caller.machines.storage.get()).toEqual({ reservePercent: 10 });
	});

	test("set stores it, audits it, and get reads it back", async () => {
		const caller = appRouter.createCaller(signedIn());
		expect(await caller.machines.storage.set({ reservePercent: 20 })).toEqual({
			reservePercent: 20,
		});
		expect(await caller.machines.storage.get()).toEqual({ reservePercent: 20 });
		const rows = db
			.select()
			.from(audit)
			.all()
			.filter((r) => r.action === "machines.storage.set");
		expect(rows).toHaveLength(1);
		expect(rows[0]?.target).toBe("20 %");
	});

	test.each([4, 51, 12.5, -1, "10", null])(
		"%j is refused before anything is stored",
		async (reservePercent) => {
			const caller = appRouter.createCaller(signedIn());
			await expect(
				caller.machines.storage.set({ reservePercent } as never),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
			expect(await caller.machines.storage.get()).toEqual({
				reservePercent: 10,
			});
		},
	);

	test("a change needs the CSRF token and a session, machines off is UNAVAILABLE", async () => {
		csrfOk = false;
		await expect(
			appRouter
				.createCaller(signedIn())
				.machines.storage.set({ reservePercent: 20 }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		csrfOk = true;
		await expect(
			appRouter
				.createCaller(signedOut)
				.machines.storage.set({ reservePercent: 20 }),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		await expect(
			appRouter.createCaller(signedOut).machines.storage.get(),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		const off = appRouter.createCaller(signedIn(null as unknown as undefined));
		await expect(off.machines.storage.get()).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
		});
	});

	test("capacity follows the setting", async () => {
		const own = new MachineService({
			driver: createMockVm(),
			db,
			clock: Date.now,
			guard: permissiveGuard,
			pollMs: 3_600_000,
			reservePercent: () => 25,
		});
		await own.start();
		try {
			const capacity = await own.capacity();
			expect(capacity.reservePercent).toBe(25);
			expect(capacity.reserveBytes).toBe(
				Math.floor(capacity.pool.capacityBytes * 0.25),
			);
		} finally {
			await own.stop();
		}
	});
});
