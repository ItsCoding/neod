import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createMockAddresses,
	createMockCaddy,
	createMockTailscale,
	createMockUnits,
	type MockCaddy,
} from "@neo/host";
import { NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	type FakeCloudflare,
	startFakeCloudflare,
} from "../../../../tests/fakes/fake-cloudflare.js";
import type { Context } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit, setting } from "../db/schema.js";
import type { CertProbe } from "../gateway/certs.js";
import { Gateway } from "../gateway/service.js";
import { appRouter } from "./index.js";

const TOKEN = "cf_token_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789";
const NAMES = { base: "example.test", sub: "lab" };

let dir: string;
let fake: FakeCloudflare;
let caddy: MockCaddy;
let gateway: Gateway;
let db: ReturnType<typeof openDb>;
let features: string[];
let active: boolean;
let csrfOk: boolean;
let probe: CertProbe | null;
let exits: number[];

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-gateway-router-"));
	fake = await startFakeCloudflare({ tokens: { [TOKEN]: {} } });
	caddy = createMockCaddy();
	db = openDb(":memory:");
	runMigrations(db);
	gateway = new Gateway({
		db,
		clock: () => 1_800_000_000_000,
		caddy,
		units: createMockUnits(["neo-caddy.service"]),
		addresses: createMockAddresses({ tailscale: createMockTailscale() }),
		panelPort: 8080,
		issuer: "internal",
		acmeCa: "production",
		tokenFile: join(dir, "caddy", "cf-dns-token"),
		cloudflare: { api: fake.api },
		debounceMs: 1,
		probe: async () => probe,
	});
	features = ["gateway"];
	active = true;
	csrfOk = true;
	probe = null;
	exits = [];
});
afterEach(async () => {
	gateway.stop();
	await fake.close();
	db.$client.close();
	rmSync(dir, { recursive: true, force: true });
});

const PANEL = "https://neo.lab.example.test";
/** A call that came through Caddy's internal listener. */
const viaCaddy = {
	peer: "127.0.0.1",
	forwardedProto: "https",
	listener: "internal",
	origin: PANEL,
};

const ctx = (signedIn = true, over: Partial<Context> = {}): Context =>
	({
		session: signedIn ? { id: "s1", ownerId: "owner" } : null,
		ip: "10.0.0.9",
		network: "lan",
		peer: "192.168.1.20",
		forwardedProto: undefined,
		listener: undefined,
		origin: "http://192.168.1.5:8080",
		...over,
		services: { gateway },
		deps: {
			db,
			clock: () => 1_800_000_000_000,
			exit: (code: number) => exits.push(code),
			config: { features },
			auth: {
				isActive: () => active,
			},
		},
		csrf: { valid: () => csrfOk },
		csrfHeader: "csrf",
	}) as unknown as Context;

const caller = (signedIn = true, over: Partial<Context> = {}) =>
	appRouter.createCaller(ctx(signedIn, over));

const code = (error: unknown): string | undefined => {
	if (error instanceof NeoError) return error.code;
	const cause = (error as { cause?: unknown }).cause;
	return cause instanceof NeoError
		? cause.code
		: (error as { code?: string }).code;
};

describe("network.gateway", () => {
	test("status needs a session", async () => {
		await expect(caller(false).network.gateway.status()).rejects.toSatisfy(
			(e: unknown) =>
				code(e) === "UNAUTHENTICATED" || code(e) === "UNAUTHORIZED",
		);
	});

	test("every call is UNAVAILABLE while the feature is off, and Caddy is not asked", async () => {
		features = ["home"];
		await expect(caller().network.gateway.status()).rejects.toSatisfy(
			(e: unknown) =>
				code(e) === "UNAVAILABLE" || code(e) === "SERVICE_UNAVAILABLE",
		);
		await expect(
			caller().network.gateway.configure({ names: NAMES, token: TOKEN }),
		).rejects.toBeDefined();
		expect(caddy.loads).toHaveLength(0);
	});

	test("status of a fresh gateway", async () => {
		const status = await caller().network.gateway.status();
		expect(status).toMatchObject({
			configured: false,
			names: null,
			caddy: { running: true },
			certificate: { state: "none" },
			token: { set: false },
			locked: false,
		});
	});

	test("configure verifies the token, loads Caddy and writes an audit row without the token", async () => {
		const status = await caller().network.gateway.configure({
			names: NAMES,
			token: TOKEN,
		});
		expect(status).toMatchObject({
			configured: true,
			panelUrl: "https://neo.lab.example.test",
			token: { set: true, last4: TOKEN.slice(-4), zone: "example.test" },
		});
		expect(caddy.loads).toHaveLength(1);
		const rows = db.select().from(audit).all();
		expect(rows.map((r) => [r.action, r.target])).toEqual([
			["gateway.configure", "lab.example.test"],
		]);
		expect(JSON.stringify(rows)).not.toContain(TOKEN);
		expect(JSON.stringify(status)).not.toContain(TOKEN);
	});

	test("a change needs the CSRF token", async () => {
		csrfOk = false;
		await expect(
			caller().network.gateway.configure({ names: NAMES, token: TOKEN }),
		).rejects.toSatisfy((e: unknown) => code(e) === "FORBIDDEN");
		for (const call of [
			() => caller().network.gateway.applyNow(),
			() => caller().network.gateway.renew(),
			() => caller().network.gateway.disable(),
			() =>
				caller().network.gateway.checkToken({
					base: "example.test",
					token: TOKEN,
				}),
		]) {
			await expect(call()).rejects.toSatisfy(
				(e: unknown) => code(e) === "FORBIDDEN",
			);
		}
		expect(caddy.loads).toHaveLength(0);
		expect(fake.requests).toHaveLength(0);
	});

	test("hostile input is refused by the schema before it reaches the service", async () => {
		for (const input of [
			{ names: { base: "{env.HOME}.example", sub: "lab" }, token: TOKEN },
			{
				names: { base: "example.test", sub: "x{file./etc/passwd}" },
				token: TOKEN,
			},
			{ names: { base: "example.test", sub: "neo" }, token: TOKEN },
			{ names: NAMES, token: `${TOKEN} {env.X}` },
			{ names: NAMES, token: TOKEN, extra: 1 },
		]) {
			await expect(
				caller().network.gateway.configure(input as never),
			).rejects.toBeDefined();
		}
		expect(caddy.loads).toHaveLength(0);
		expect(fake.requests).toHaveLength(0);
	});

	test("checkToken answers the zone and saves nothing", async () => {
		expect(
			await caller().network.gateway.checkToken({
				base: "example.test",
				token: TOKEN,
			}),
		).toEqual({ zone: "example.test" });
		expect((await gateway.status()).token.set).toBe(false);
	});

	test("apply, renew and disable", async () => {
		await caller().network.gateway.configure({ names: NAMES, token: TOKEN });
		caddy.loads.length = 0;
		expect(await caller().network.gateway.applyNow()).toEqual({
			ok: true,
			changed: false,
			message: null,
		});
		expect(await caller().network.gateway.renew()).toEqual({ ok: true });
		expect(caddy.loads.map((l) => l.force)).toEqual([true]);
		expect(await caller().network.gateway.disable()).toEqual({ ok: true });
		expect((await gateway.status()).configured).toBe(false);
	});

	test("disable is refused while the panel is locked to loopback", async () => {
		await caller().network.gateway.configure({ names: NAMES, token: TOKEN });
		gateway.setLocked(true);
		await expect(caller().network.gateway.disable()).rejects.toSatisfy(
			(e: unknown) => code(e) === "CONFLICT",
		);
	});

	test("other names are refused while the panel is locked, the same names are not", async () => {
		await caller().network.gateway.configure({ names: NAMES, token: TOKEN });
		gateway.setLocked(true);
		const loads = caddy.loads.length;
		await expect(
			caller().network.gateway.configure({
				names: { base: NAMES.base, sub: "home" },
				token: TOKEN,
			}),
		).rejects.toSatisfy(
			(e: unknown) =>
				code(e) === "CONFLICT" &&
				String((e as Error).message).includes("sudo neo gateway unlock"),
		);
		expect(gateway.names()).toEqual(NAMES);
		expect(caddy.loads).toHaveLength(loads);
		expect(
			await caller().network.gateway.configure({ names: NAMES, token: TOKEN }),
		).toMatchObject({ locked: true, panelUrl: "https://neo.lab.example.test" });
	});

	describe("lock", () => {
		const configure = async () => {
			await caller().network.gateway.configure({ names: NAMES, token: TOKEN });
			probe = {
				issuer: "Caddy Local Authority",
				notAfter: 1_800_000_000_000 + 60 * 86_400_000,
				sans: ["*.lab.example.test"],
			};
			await gateway.apply({ force: true });
			await new Promise((r) => setTimeout(r, 30));
		};

		test("over the plain address it is CONFLICT and says where to go", async () => {
			await configure();
			await expect(caller().network.gateway.lock()).rejects.toSatisfy(
				(e: unknown) =>
					code(e) === "CONFLICT" &&
					String((e as Error).message).includes(PANEL),
			);
			expect(gateway.locked()).toBe(false);
		});

		test.each([
			["a peer that is not loopback", { peer: "192.168.1.20" }],
			["a plain-HTTP forwarded call", { forwardedProto: "http" }],
			["no listener header", { listener: undefined }],
			["the tunnel listener", { listener: "tunnel" }],
			["another origin", { origin: "https://evil.example" }],
			["no origin", { origin: undefined }],
		])("%s is not the gateway: CONFLICT", async (_name, over) => {
			await configure();
			await expect(
				caller(true, { ...viaCaddy, ...over }).network.gateway.lock(),
			).rejects.toSatisfy((e: unknown) => code(e) === "CONFLICT");
			expect(gateway.locked()).toBe(false);
		});

		test("without a valid certificate it is CONFLICT", async () => {
			await caller().network.gateway.configure({ names: NAMES, token: TOKEN });
			await expect(
				caller(true, viaCaddy).network.gateway.lock(),
			).rejects.toSatisfy((e: unknown) => code(e) === "CONFLICT");
			expect(gateway.locked()).toBe(false);
		});

		test("needs the CSRF token", async () => {
			await configure();
			csrfOk = false;
			await expect(
				caller(true, viaCaddy).network.gateway.lock(),
			).rejects.toSatisfy((e: unknown) => code(e) === "FORBIDDEN");
			expect(gateway.locked()).toBe(false);
		});

		test("through the gateway it sets locked, audits, and exits with 75 after the answer", async () => {
			await configure();
			vi.useFakeTimers();
			try {
				expect(await caller(true, viaCaddy).network.gateway.lock()).toEqual({
					ok: true,
				});
				expect(gateway.locked()).toBe(true);
				expect(exits).toEqual([]);
				vi.advanceTimersByTime(499);
				expect(exits).toEqual([]);
				vi.advanceTimersByTime(1);
				expect(exits).toEqual([75]);
			} finally {
				vi.useRealTimers();
			}
			expect(
				db
					.select()
					.from(audit)
					.all()
					.map((r) => r.action),
			).toContain("gateway.lock");
		});
	});

	test("watch sends a snapshot first, then a status after a change", async () => {
		const stream = await caller().network.gateway.watch();
		const iterator = stream[Symbol.asyncIterator]();
		const first = await iterator.next();
		expect(first.value).toMatchObject({ configured: false });
		const next = iterator.next();
		await caller().network.gateway.configure({ names: NAMES, token: TOKEN });
		const second = await next;
		expect(second.value).toBeDefined();
		await iterator.return?.();
	});

	test("a watch ends with UNAUTHENTICATED once the session is revoked", async () => {
		const stream = await caller().network.gateway.watch();
		const iterator = stream[Symbol.asyncIterator]();
		active = false;
		await expect(iterator.next()).rejects.toBeDefined();
	});
});

describe("the public wildcard pins the names", () => {
	const withWildcard = () => {
		db.insert(setting)
			.values({
				key: "dns",
				value: {
					tailscale: { enabled: false },
					lan: { enabled: false, upstreams: [], publicWildcard: true },
				},
				updatedAt: 1,
			})
			.run();
		return appRouter.createCaller({
			...ctx(true),
			services: { gateway, dns: {} },
		} as unknown as Context);
	};

	test("other names or disable are CONFLICT while its record exists; the same names are fine", async () => {
		await caller().network.gateway.configure({ names: NAMES, token: TOKEN });
		const c = withWildcard();
		await expect(
			c.network.gateway.configure({
				names: { base: "example.test", sub: "home" },
			}),
		).rejects.toSatisfy((e: unknown) => code(e) === "CONFLICT");
		await expect(c.network.gateway.disable()).rejects.toSatisfy(
			(e: unknown) => code(e) === "CONFLICT",
		);
		expect((await gateway.status()).names).toEqual(NAMES);
		await expect(
			c.network.gateway.configure({ names: NAMES }),
		).resolves.toMatchObject({ configured: true });
	});
});
