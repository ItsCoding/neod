import { createMockVm } from "@neo/host";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { Context } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { permissiveGuard } from "../machines/guard.js";
import { MachineService } from "../machines/service.js";
import { appRouter } from "./index.js";

let db: Db;
let service: MachineService;
let active = true;
const reserve = { value: 10 };

beforeEach(async () => {
	db = openDb(":memory:");
	runMigrations(db);
	// the mock pool is nearly full: 931 GB with 412 GB used becomes 460 GB, below the 10 % reserve
	service = new MachineService({
		driver: createMockVm({ poolBytes: 440_000_000_000 }),
		db,
		clock: Date.now,
		guard: permissiveGuard,
		pollMs: 3_600_000,
		reservePercent: () => reserve.value,
	});
	await service.start();
	active = true;
	reserve.value = 10;
});
afterEach(async () => {
	await service.stop();
});

const ctx = (machines: MachineService | undefined = service): Context =>
	({
		session: { id: "s1", ownerId: "owner-1" },
		peer: "127.0.0.1",
		ip: "127.0.0.1",
		network: "lan",
		services: { guard: permissiveGuard, machines },
		deps: { db, clock: Date.now, auth: { isActive: () => active } },
		csrf: { valid: () => true },
		csrfHeader: "csrf",
	}) as unknown as Context;

const signedOut = {
	session: null,
	services: { guard: permissiveGuard },
	deps: { auth: { isActive: () => false } },
	csrf: { valid: () => false },
} as unknown as Context;

describe("attention router", () => {
	test("list and watch need a session", async () => {
		const caller = appRouter.createCaller(signedOut);
		await expect(caller.attention.list()).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
		await expect(
			caller.attention.watch().then((s) => s[Symbol.asyncIterator]().next()),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
	});

	test("list answers from the machines and the pool", async () => {
		const items = await appRouter.createCaller(ctx()).attention.list();
		expect(items.map((i) => i.id)).toEqual(["pool-below-reserve"]);
	});

	// A source with words someone else chose (the mounts of a second box) keeps them for the owner's own panel.
	test.each([
		["the owner's panel", {}, "the panel"],
		["an Assistant run", { assistant: { chatId: "chat-1" } }, "a program"],
		[
			"an API token, as over MCP",
			{ apiToken: { id: "t1", name: "script" } },
			"a program",
		],
	])("a source is told that %s reads the list", async (_who, over, title) => {
		const base = ctx(null as unknown as undefined);
		const context = {
			...base,
			...over,
			services: {
				...base.services,
				attentionSources: [
					(reader: { panel: boolean }) => [
						{
							id: "from-source",
							level: "warn",
							title: reader.panel ? "the panel" : "a program",
							detail: "d",
							href: "/",
						},
					],
				],
			},
		} as unknown as Context;
		const items = await appRouter.createCaller(context).attention.list();
		expect(items.map((i) => i.title)).toEqual([title]);
	});

	test("without the machines feature the list is empty, not an error", async () => {
		expect(
			await appRouter
				.createCaller(ctx(null as unknown as undefined))
				.attention.list(),
		).toEqual([]);
	});

	test("watch starts with the list and says nothing more while it does not change", async () => {
		const controller = new AbortController();
		const stream = await appRouter
			.createCaller(ctx(), { signal: controller.signal })
			.attention.watch();
		const iterator = stream[Symbol.asyncIterator]();
		const first = await iterator.next();
		expect(first.value?.map((i: { id: string }) => i.id)).toEqual([
			"pool-below-reserve",
		]);
		const again = await Promise.race([
			iterator.next().then(() => "changed"),
			new Promise((done) => setTimeout(() => done("quiet"), 300)),
		]);
		expect(again).toBe("quiet");
		controller.abort();
	});

	test("watch re-reads on a machine event and sends the new list when the answer changed", async () => {
		const controller = new AbortController();
		const stream = await appRouter
			.createCaller(ctx(), { signal: controller.signal })
			.attention.watch();
		const iterator = stream[Symbol.asyncIterator]();
		const first = await iterator.next();
		expect(first.value).toHaveLength(1);
		// the owner lowers the reserve, and an event makes the stream look again
		reserve.value = 5;
		service.events.emit("change", {
			kind: "snapshot",
			machines: service.list(),
		});
		const second = await iterator.next();
		expect(second.value).toEqual([]);
		controller.abort();
	});

	// R5 M3: an Assistant item shows up on Home at once, without a faster poll for everything.
	test("watch re-reads when the Assistant says its attention changed, and stops listening when it ends", async () => {
		const listeners = new Set<() => void>();
		let items: { id: string }[] = [];
		const base = ctx();
		const context = {
			...base,
			services: {
				...base.services,
				assistant: {
					onAttentionChange: (listener: () => void) => {
						listeners.add(listener);
						return () => listeners.delete(listener);
					},
				},
				attentionSources: [
					() =>
						items.map((item) => ({
							id: item.id,
							level: "warn",
							title: "t",
							detail: "d",
							href: "/assistant/c1",
						})),
				],
			},
		} as unknown as Context;
		const controller = new AbortController();
		const stream = await appRouter
			.createCaller(context, { signal: controller.signal })
			.attention.watch();
		const iterator = stream[Symbol.asyncIterator]();
		const first = await iterator.next();
		expect(first.value?.map((i: { id: string }) => i.id)).toEqual([
			"pool-below-reserve",
		]);
		expect(listeners.size).toBe(1);
		// well inside the 30 s poll
		items = [{ id: "assistant-needs-you:c1" }];
		for (const listener of listeners) listener();
		const second = await Promise.race([
			iterator.next(),
			new Promise<never>((_, reject) =>
				setTimeout(() => reject(new Error("no refresh within 3 s")), 3_000),
			),
		]);
		expect(second.value?.map((i: { id: string }) => i.id)).toContain(
			"assistant-needs-you:c1",
		);
		controller.abort();
		await iterator.return?.(undefined);
		expect(listeners.size).toBe(0);
	});
});
