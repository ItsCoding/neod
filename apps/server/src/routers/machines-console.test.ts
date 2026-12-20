import { createMockVm } from "@neo/host";
import { ConsoleTicket, TRANSPORT_REFUSED_MESSAGE } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { ConsoleTickets } from "../console/tickets.js";
import type { Context } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { permissiveGuard } from "../machines/guard.js";
import { MachineService } from "../machines/service.js";
import { appRouter } from "./index.js";

let db: Db;
let service: MachineService;
const NOW = 1_800_000_000_000;

beforeEach(async () => {
	db = openDb(":memory:");
	runMigrations(db);
	service = new MachineService({
		driver: createMockVm(),
		db,
		clock: () => NOW,
		guard: permissiveGuard,
		pollMs: 3_600_000,
	});
	await service.start();
});
afterEach(async () => {
	await service.stop();
});

function ctxFor(over: {
	peer?: string;
	forwardedProto?: string;
	listener?: string;
	mode?: "interim" | "gateway";
	tickets?: ConsoleTickets | null;
	refusals?: string[];
}): Context {
	const refusals = over.refusals ?? [];
	return {
		session: { id: "s1", ownerId: "owner-1" },
		peer: over.peer ?? "127.0.0.1",
		ip: over.peer ?? "127.0.0.1",
		network: "lan",
		forwardedProto: over.forwardedProto,
		listener: over.listener,
		policy: { transportMode: () => over.mode ?? "interim" },
		services: {
			guard: permissiveGuard,
			machines: service,
			consoleTickets:
				over.tickets === null
					? undefined
					: (over.tickets ?? new ConsoleTickets({ clock: () => NOW })),
		},
		refusal: (reason: string) => refusals.push(`terminal ${reason}`),
		consoleRefusal: (reason: string) => refusals.push(`console ${reason}`),
		deps: {
			db,
			clock: () => NOW,
			auth: {
				isActive: () => true,
			},
		},
		csrf: { valid: () => true },
		csrfHeader: "csrf",
	} as unknown as Context;
}

describe("machines.console.ticket", () => {
	test("a running machine gets a ticket bound to the session", async () => {
		const tickets = new ConsoleTickets({ clock: () => NOW });
		const caller = appRouter.createCaller(ctxFor({ tickets }));
		const t = await caller.machines.console.ticket({ name: "dev-debian-01" });
		expect(ConsoleTicket.safeParse(t).success).toBe(true);
		expect(t.url).toBe(`/ws/console/dev-debian-01?ticket=${t.ticket}`);
		expect(tickets.consume(t.ticket, "s1", "dev-debian-01")).toBe(true);
	});

	test("a stopped machine is CONFLICT, an unknown one NOT_FOUND, a hostile name BAD_REQUEST", async () => {
		const caller = appRouter.createCaller(ctxFor({}));
		await expect(
			caller.machines.console.ticket({ name: "haos" }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: "haos is not running",
		});
		await expect(
			caller.machines.console.ticket({ name: "nope" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		for (const name of ["-rf", "a/b", "a\nb", "x".repeat(201)])
			await expect(
				caller.machines.console.ticket({ name }),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	test("a machine that libvirt already runs but the cache still holds as stopped gets a ticket (the Console tab race)", async () => {
		await service.stop();
		const vm = createMockVm();
		// No events reach the service and the poll is an hour away: the cache only learns by being asked.
		service = new MachineService({
			driver: { ...vm, watch: () => () => {} },
			db,
			clock: () => NOW,
			guard: permissiveGuard,
			pollMs: 3_600_000,
		});
		await service.start();
		expect(service.list().find((m) => m.name === "haos")?.state).toBe(
			"stopped",
		);
		await vm.power("haos", "start");
		expect(service.list().find((m) => m.name === "haos")?.state).toBe(
			"stopped",
		);
		const t = await appRouter
			.createCaller(ctxFor({}))
			.machines.console.ticket({ name: "haos" });
		expect(t.url).toContain("/ws/console/haos?ticket=");
		expect(service.list().find((m) => m.name === "haos")?.state).toBe(
			"running",
		);
	});

	test("plain HTTP from a LAN peer is refused and audited as console.refused", async () => {
		const refusals: string[] = [];
		const caller = appRouter.createCaller(
			ctxFor({ peer: "192.168.1.20", refusals }),
		);
		await expect(
			caller.machines.console.ticket({ name: "dev-debian-01" }),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: TRANSPORT_REFUSED_MESSAGE,
		});
		expect(refusals).toEqual(["console transport"]);
	});

	test("Tailscale, loopback and an https gateway are allowed", async () => {
		for (const [peer, forwardedProto] of [
			["100.100.1.1", undefined],
			["127.0.0.1", undefined],
			["127.0.0.1", "https"],
		] as const)
			await expect(
				appRouter
					.createCaller(ctxFor({ peer, forwardedProto }))
					.machines.console.ticket({ name: "dev-debian-01" }),
			).resolves.toBeDefined();
	});

	test("the ticket follows the same policy as the terminal in gateway mode (the old console constant is gone)", async () => {
		const ticket = (over: Parameters<typeof ctxFor>[0]) =>
			appRouter
				.createCaller(ctxFor({ mode: "gateway", ...over }))
				.machines.console.ticket({ name: "dev-debian-01" });
		await expect(
			ticket({
				peer: "127.0.0.1",
				forwardedProto: "https",
				listener: "internal",
			}),
		).resolves.toBeDefined();
		await expect(ticket({ peer: "127.0.0.1" })).resolves.toBeDefined();
		for (const over of [
			{ peer: "100.100.1.1" },
			{ peer: "192.168.1.20", forwardedProto: "https", listener: "internal" },
			{ peer: "127.0.0.1", forwardedProto: "http", listener: "internal" },
			{ peer: "127.0.0.1", forwardedProto: "https", listener: "tunnel" },
		])
			await expect(ticket(over)).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	test("without the machines feature it is UNAVAILABLE", async () => {
		const ctx = ctxFor({ tickets: null });
		(ctx.services as { machines?: MachineService }).machines = undefined;
		await expect(
			appRouter
				.createCaller(ctx)
				.machines.console.ticket({ name: "dev-debian-01" }),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
	});
});
