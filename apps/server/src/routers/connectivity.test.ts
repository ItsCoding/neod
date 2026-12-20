import { createHost } from "@neo/host";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ok, type ProbeResult } from "../connectivity/probes.js";
import type { ProbeSpec } from "../connectivity/service.js";
import { createConnectivity } from "../connectivity/wire.js";
import type { Context } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { appRouter } from "./index.js";

let db: Db;
let now: number;
let active: boolean;
let probe: ReturnType<typeof vi.fn<(spec: ProbeSpec) => Promise<ProbeResult>>>;
let parts: ReturnType<typeof createConnectivity>;
let features: string[];

beforeEach(async () => {
	db = openDb(":memory:");
	runMigrations(db);
	now = 20_000 * 24 * 3_600_000;
	active = true;
	features = ["activity"];
	probe = vi.fn(async () => ok(4));
	parts = createConnectivity(
		{
			db,
			clock: () => now,
			host: createHost({ NEO_HOST: "mock" }),
			cloudflare: () => undefined,
			onError: () => {},
		},
		{ probe, resolve4: async () => ["93.184.216.34"] },
	);
	await parts.start();
});
afterEach(() => parts.stop());

const ctx = (over: Partial<Context> = {}): Context =>
	({
		session: { id: "s1", ownerId: "owner-1" },
		peer: "127.0.0.1",
		ip: "127.0.0.1",
		network: "lan",
		services: { connectivity: parts },
		deps: {
			db,
			clock: () => now,
			auth: { isActive: () => active },
			config: { features },
		},
		csrf: { valid: () => true },
		csrfHeader: "csrf",
		...over,
	}) as unknown as Context;

const caller = () => appRouter.createCaller(ctx());

const tcpTarget = (over: object = {}) => ({
	name: "NAS web",
	kind: "tcp" as const,
	group: "network" as const,
	host: "192.168.1.20",
	port: 443,
	...over,
});

const audits = () =>
	db.$client
		.prepare("select action, target, actor from audit order by id")
		.all() as { action: string; target: string | null; actor: string | null }[];

describe("connectivity router access", () => {
	test("every call needs a session", async () => {
		const signedOut = appRouter.createCaller(
			ctx({
				session: null,
				deps: { auth: { isActive: () => false } },
			} as never),
		);
		await expect(signedOut.connectivity.status()).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
		await expect(signedOut.connectivity.targets.list()).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
		await expect(
			signedOut.connectivity.targets.create(tcpTarget()),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
	});

	test("a mutation needs the CSRF token", async () => {
		const bad = appRouter.createCaller(
			ctx({ csrf: { valid: () => false } } as never),
		);
		await expect(
			bad.connectivity.targets.create(tcpTarget()),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			bad.connectivity.targets.remove({ id: "default-nas" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			bad.connectivity.targets.test(tcpTarget()),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	test("with the feature off, or without the service, the router is not there", async () => {
		features = [];
		await expect(caller().connectivity.status()).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		features = ["activity"];
		const without = appRouter.createCaller(ctx({ services: {} } as never));
		await expect(without.connectivity.targets.list()).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});
});

describe("targets", () => {
	test("the list starts with the defaults; create adds one at the end and audits the id only", async () => {
		const c = caller();
		expect(await c.connectivity.targets.list()).toHaveLength(9);
		const created = await c.connectivity.targets.create(tcpTarget());
		expect(created).toMatchObject({
			name: "NAS web",
			host: "192.168.1.20",
			port: 443,
			isDefault: false,
		});
		expect((await c.connectivity.targets.list()).at(-1)?.id).toBe(created.id);
		expect(audits()).toEqual([
			{
				action: "connectivity.target.create",
				target: created.id,
				actor: "owner-1",
			},
		]);
		expect(JSON.stringify(audits())).not.toContain("192.168");
		expect(JSON.stringify(audits())).not.toContain("NAS web");
	});

	test.each([
		["a loopback address", tcpTarget({ host: "127.0.0.1" }), /loopback/],
		[
			"the metadata address",
			tcpTarget({ host: "169.254.169.254" }),
			/metadata/,
		],
		[
			"an https URL on the metadata address",
			{
				name: "m",
				kind: "https",
				group: "network",
				url: "https://169.254.169.254/latest",
			},
			/metadata/,
		],
		[
			"an https URL on a disguised loopback",
			{
				name: "m",
				kind: "https",
				group: "network",
				url: "https://2130706433/",
			},
			/loopback/,
		],
		["localhost", tcpTarget({ host: "localhost" }), /this host/],
	])("refuses %s before anything is stored", async (_what, input, message) => {
		await expect(
			caller().connectivity.targets.create(input as never),
		).rejects.toThrow(message);
		expect(await caller().connectivity.targets.list()).toHaveLength(9);
		expect(audits()).toEqual([]);
	});

	test("refuses input that is not a target (a command, a field of another kind, a 61 character name)", async () => {
		const c = caller();
		for (const bad of [
			tcpTarget({ host: "1.1.1.1; reboot" }),
			tcpTarget({ url: "https://example.com" }),
			tcpTarget({ name: "x".repeat(61) }),
			{ ...tcpTarget(), command: "ping" },
		])
			await expect(
				c.connectivity.targets.create(bad as never),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(await c.connectivity.targets.list()).toHaveLength(9);
	});

	test("a name that resolves to a forbidden address is refused, one that does not resolve is accepted", async () => {
		const forbidden = createConnectivity(
			{
				db,
				clock: () => now,
				host: createHost({ NEO_HOST: "mock" }),
				cloudflare: () => undefined,
				onError: () => {},
			},
			{ probe, resolve4: async () => ["127.0.0.1"] },
		);
		const c = appRouter.createCaller(
			ctx({ services: { connectivity: forbidden } } as never),
		);
		await expect(
			c.connectivity.targets.create(tcpTarget({ host: "rebind.example" })),
		).rejects.toThrow(/loopback/);
		const silent = createConnectivity(
			{
				db,
				clock: () => now,
				host: createHost({ NEO_HOST: "mock" }),
				cloudflare: () => undefined,
				onError: () => {},
			},
			{
				probe,
				resolve4: async () => {
					throw new Error("ENOTFOUND");
				},
			},
		);
		const d = appRouter.createCaller(
			ctx({ services: { connectivity: silent } } as never),
		);
		await expect(
			d.connectivity.targets.create(tcpTarget({ host: "later.example" })),
		).resolves.toMatchObject({ host: "later.example" });
	});

	test("a duplicate name is a CONFLICT, and so is the 31st target", async () => {
		const c = caller();
		await expect(
			c.connectivity.targets.create(tcpTarget({ name: "tailscale" })),
		).rejects.toMatchObject({ code: "CONFLICT" });
		for (let i = 0; i < 21; i += 1) {
			await c.connectivity.targets.create(tcpTarget({ name: `extra ${i}` }));
			// the edit limiter lets 20 through a minute
			if (i % 10 === 9) now += 61_000;
		}
		await expect(
			c.connectivity.targets.create(tcpTarget({ name: "one too many" })),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringMatching(/at most 30/i),
		});
	});

	test("update changes a target and audits it; remove deletes it and says so; both refuse an unknown id", async () => {
		const c = caller();
		const created = await c.connectivity.targets.create(tcpTarget());
		const updated = await c.connectivity.targets.update({
			id: created.id,
			target: tcpTarget({ name: "NAS ssh", port: 22 }),
		});
		expect(updated).toMatchObject({
			id: created.id,
			name: "NAS ssh",
			port: 22,
		});
		await c.connectivity.targets.remove({ id: created.id });
		expect(
			(await c.connectivity.targets.list()).map((t) => t.id),
		).not.toContain(created.id);
		expect(audits().map((a) => a.action)).toEqual([
			"connectivity.target.create",
			"connectivity.target.update",
			"connectivity.target.remove",
		]);
		await expect(
			c.connectivity.targets.remove({ id: "nope" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			c.connectivity.targets.update({ id: "nope", target: tcpTarget() }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test("a default can be removed and put back", async () => {
		const c = caller();
		await c.connectivity.targets.remove({ id: "default-nas" });
		expect(await c.connectivity.targets.list()).toHaveLength(8);
		expect(await c.connectivity.targets.resetDefaults()).toEqual({ added: 1 });
		expect(await c.connectivity.targets.list()).toHaveLength(9);
		expect(audits().map((a) => a.action)).toContain(
			"connectivity.target.reset",
		);
	});

	test("test runs one probe, stores nothing, refuses a forbidden address before probing, and is rate limited", async () => {
		const c = caller();
		probe.mockResolvedValueOnce(ok(12.5));
		expect(await c.connectivity.targets.test(tcpTarget())).toMatchObject({
			outcome: "ok",
			latencyMs: 12.5,
		});
		expect(await c.connectivity.targets.list()).toHaveLength(9);
		expect(
			db.$client
				.prepare("select count(*) from connectivity_result")
				.pluck()
				.get(),
		).toBe(0);
		const calls = probe.mock.calls.length;
		await expect(
			c.connectivity.targets.test(tcpTarget({ host: "127.0.0.1" })),
		).rejects.toThrow(/loopback/);
		expect(probe.mock.calls.length).toBe(calls);
		// the refused address above used a slot too: the limiter is in front of the look-up
		for (let i = 2; i < 12; i += 1)
			await c.connectivity.targets.test(tcpTarget());
		await expect(
			c.connectivity.targets.test(tcpTarget()),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
	});

	test("a limited test and a limited edit do no network look-up at all", async () => {
		const c = caller();
		const refresh = vi.spyOn(parts.net, "refresh");
		for (let i = 0; i < 12; i += 1)
			await c.connectivity.targets.test(tcpTarget());
		refresh.mockClear();
		await expect(
			c.connectivity.targets.test(tcpTarget()),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
		expect(refresh).not.toHaveBeenCalled();

		now += 61_000;
		for (let i = 0; i < 20; i += 1)
			await c.connectivity.targets.create(tcpTarget({ name: `many ${i}` }));
		refresh.mockClear();
		await expect(
			c.connectivity.targets.create(tcpTarget({ name: "one more" })),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
		const [first] = await c.connectivity.targets.list();
		await expect(
			c.connectivity.targets.update({
				id: (first as { id: string }).id,
				target: tcpTarget({ name: "renamed" }),
			}),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
		expect(refresh).not.toHaveBeenCalled();
		// a minute later it works again
		now += 61_000;
		await expect(
			c.connectivity.targets.create(tcpTarget({ name: "one more" })),
		).resolves.toMatchObject({ name: "one more" });
	});
});

describe("status, history, outages and settings", () => {
	test("status lists the targets; after probes the internet is up; history and outages answer", async () => {
		const c = caller();
		expect((await c.connectivity.status()).internet.state).toBe("unknown");
		now += 5000;
		await parts.service.tick();
		const status = await c.connectivity.status();
		expect(status.targets).toHaveLength(9);
		expect(status.internet).toMatchObject({ state: "up", total: 3 });
		const history = await c.connectivity.history({
			id: "default-cloudflare",
			range: "1h",
		});
		expect(history.points.length).toBeGreaterThan(0);
		await expect(
			c.connectivity.history({ id: "nope", range: "24h" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(await c.connectivity.outages({ limit: 10 })).toEqual([]);
		await expect(c.connectivity.outages({ limit: 500 })).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
	});

	test("the quorum is 2 by default, can be set from 1 to 30, and is audited", async () => {
		const c = caller();
		expect(await c.connectivity.settings.get()).toEqual({ quorum: 2 });
		expect(await c.connectivity.settings.set({ quorum: 3 })).toEqual({
			quorum: 3,
		});
		expect(await c.connectivity.settings.get()).toEqual({ quorum: 3 });
		await expect(
			c.connectivity.settings.set({ quorum: 0 }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			c.connectivity.settings.set({ quorum: 31 }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(audits().map((a) => a.action)).toEqual([
			"connectivity.settings.set",
		]);
	});

	test("watch gives the status first and again after probes, and ends when the session is revoked", async () => {
		const abort = new AbortController();
		const stream = await appRouter
			.createCaller(ctx(), { signal: abort.signal })
			.connectivity.watch();
		const it = stream[Symbol.asyncIterator]();
		const first = await it.next();
		expect(first.value?.targets).toHaveLength(9);
		const second = it.next();
		now += 5000;
		await parts.service.tick();
		expect((await second).value?.internet.state).toBe("up");
		active = false;
		const third = it.next();
		await parts.service.tick();
		parts.service.changed();
		await expect(third).rejects.toMatchObject({
			code: "UNAUTHENTICATED",
		});
		abort.abort();
	});
});
