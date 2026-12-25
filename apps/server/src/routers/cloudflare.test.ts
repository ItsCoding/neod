import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	type FakeCloudflare,
	startFakeCloudflare,
} from "../../../../tests/fakes/fake-cloudflare.js";
import { CloudflareService } from "../cloudflare/service.js";
import type { Context } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { SecretStore } from "../secrets/store.js";
import { appRouter } from "./index.js";

const TOKEN = "cf_token_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789";
let db: Db;
let fake: FakeCloudflare;
let service: CloudflareService;
let csrfOk = true;

beforeEach(async () => {
	csrfOk = true;
	fake = await startFakeCloudflare({
		zones: ["example.test"],
		tokens: { [TOKEN]: {} },
	});
	db = openDb(":memory:");
	runMigrations(db);
	service = new CloudflareService({
		db,
		secrets: new SecretStore(db, randomBytes(32)),
		clock: () => 1_800_000_000_000,
		gateway: { names: () => ({ base: "example.test", sub: "lab" }) },
		refreshTunnel: async () => {},
		api: fake.api,
		caddyPort: 8444,
		stacks: { byName: () => null, byId: () => null, list: () => [] },
		sleep: async () => {},
		audit: () => {},
		onError: () => {},
	});
});
afterEach(async () => {
	await fake.close();
	db.$client.close();
});

const ctx = (withService = true): Context =>
	({
		session: { id: "s1", ownerId: "owner" },
		ip: "127.0.0.1",
		network: "lan",
		peer: "127.0.0.1",
		services: withService ? { cloudflare: service } : {},
		deps: {
			db,
			clock: () => 1_800_000_000_000,
			auth: {
				isActive: () => true,
			},
		},
		csrf: { valid: () => csrfOk },
		csrfHeader: "csrf",
	}) as unknown as Context;

const caller = (c: Context = ctx()) => appRouter.createCaller(c);

describe("cloudflare router (3.11)", () => {
	test("setToken never returns the token", async () => {
		expect(service.hasToken).toBe(false);
		const status = await caller().cloudflare.setToken({ token: TOKEN });
		expect(status.configured).toBe(true);
		expect(JSON.stringify(status)).not.toContain(TOKEN);
		expect(JSON.stringify(await caller().cloudflare.status())).not.toContain(
			TOKEN,
		);
	});

	test("a bad token is INVALID through the router", async () => {
		await expect(
			caller().cloudflare.setToken({
				token: "cf_wrong_token_0123456789abcdefgh",
			}),
		).rejects.toMatchObject({ cause: { code: "INVALID" } });
	});

	test("the panel gate cannot be opened without Access, and the config lists the ingress", async () => {
		await caller().cloudflare.setToken({ token: TOKEN });
		await caller().cloudflare.createTunnel({ name: "neo-host" });
		await expect(
			caller().cloudflare.panel({
				enabled: true,
				label: "dev-host",
				zone: "example.test",
				emails: ["a@example.com"],
			}),
		).rejects.toMatchObject({ cause: { code: "FORBIDDEN" } });
		expect(await caller().cloudflare.config()).toEqual({ ingress: [] });
		expect(await caller().cloudflare.hostnames()).toEqual([]);
	});

	test("more people for a published panel take the password, fewer do not", async () => {
		const now = await service.status();
		vi.spyOn(service, "status").mockResolvedValue({
			...now,
			panel: { ...now.panel, enabled: true, emails: ["a@example.com"] },
		});
		const published = vi.spyOn(service, "panel").mockResolvedValue(now);
		let confirmed = false;
		const c = ctx();
		(c.deps.auth as unknown as { consumeCritical(): void }).consumeCritical =
			() => {
				if (!confirmed) throw new Error("Confirm with your password");
				confirmed = false;
			};
		const change = (...emails: string[]) =>
			caller(c).cloudflare.panel({
				enabled: true,
				label: "dev-host",
				zone: "example.test",
				emails,
			});
		await expect(change("a@example.com", "b@example.com")).rejects.toThrow(
			/password/,
		);
		expect(published).not.toHaveBeenCalled();
		confirmed = true;
		await change("a@example.com", "b@example.com");
		expect(confirmed).toBe(false);
		await change("A@example.com");
		expect(published).toHaveBeenCalledTimes(2);
	});

	test("status shows the last four characters of the token and the session duration, never the token (3.17)", async () => {
		expect((await caller().cloudflare.status()).token).toBeNull();
		await caller().cloudflare.setToken({ token: TOKEN });
		const status = await caller().cloudflare.status();
		expect(status.token?.last4).toBe(TOKEN.slice(-4));
		expect(status.access.sessionDuration).toBe("24h");
		expect(JSON.stringify(status)).not.toContain(TOKEN.slice(0, -4));
		await caller().cloudflare.removeToken();
		expect((await caller().cloudflare.status()).token).toBeNull();
	});

	test("a tunnel and the default Access policy need a CSRF token (3.17)", async () => {
		await caller().cloudflare.setToken({ token: TOKEN });
		csrfOk = false;
		await expect(
			caller().cloudflare.createTunnel({ name: "neo-host" }),
		).rejects.toThrow("CSRF");
		await expect(caller().cloudflare.recheck()).rejects.toThrow("CSRF");
		await expect(caller().cloudflare.removeToken()).rejects.toThrow("CSRF");
	});

	test("login methods: the list is fresh and without configuration; saving the default needs CSRF and an id that exists (access.*)", async () => {
		await caller().cloudflare.setToken({ token: TOKEN });
		await caller().cloudflare.accessDefaults({
			teamDomain: fake.team,
			sessionDuration: "24h",
			defaultEmails: ["a@example.com"],
		});
		const list = await caller().cloudflare.access.providers();
		expect(list.providers.map((p) => p.type)).toEqual(["onetimepin"]);
		expect(JSON.stringify(list)).not.toContain("config");
		const id = list.providers[0]?.id as string;
		csrfOk = false;
		await expect(
			caller().cloudflare.access.setDefault({ idpIds: [id] }),
		).rejects.toThrow("CSRF");
		csrfOk = true;
		await expect(
			caller().cloudflare.access.setDefault({ idpIds: ["nope"] }),
		).rejects.toMatchObject({ cause: { code: "INVALID" } });
		await expect(
			caller().cloudflare.access.setDefault({ idpIds: [] }),
		).rejects.toThrow();
		const saved = await caller().cloudflare.access.setDefault({ idpIds: [id] });
		expect(saved.failed).toEqual([]);
		expect(saved.status.access.idps).toMatchObject({
			defaultIds: [id],
			chosen: true,
		});
	});

	test("recheck probes the token again and reconcile repairs the tunnel (3.17)", async () => {
		await caller().cloudflare.setToken({ token: TOKEN });
		const checked = await caller().cloudflare.recheck();
		expect(checked.token?.valid).toBe(true);
		expect(await caller().cloudflare.reconcile()).toEqual({ ok: true });
	});

	test("health: get is the last report, check asks Cloudflare again, fix needs CSRF and a name; the status carries the report", async () => {
		expect(await caller().cloudflare.health.get()).toBeNull();
		await caller().cloudflare.setToken({ token: TOKEN });
		await caller().cloudflare.createTunnel({ name: "neo-host" });
		const checked = await caller().cloudflare.health.check();
		expect(checked?.checkedAt).toBe(1_800_000_000_000);
		// the tunnel has no connection yet and no name is routed: a warning, with its words
		expect(checked?.findings.map((f) => f.code)).toEqual(["tunnel.down"]);
		expect(await caller().cloudflare.health.get()).toEqual(checked);
		expect((await caller().cloudflare.status()).health).toEqual(checked);

		await expect(
			caller().cloudflare.health.fix({
				fix: "reconcile-name",
				hostnameId: null,
			}),
		).rejects.toMatchObject({ cause: { code: "INVALID" } });
		const fixed = await caller().cloudflare.health.fix({
			fix: "resync-ingress",
			hostnameId: null,
		});
		expect(fixed?.findings.map((f) => f.code)).toEqual(["tunnel.down"]);
		csrfOk = false;
		await expect(caller().cloudflare.health.check()).rejects.toThrow("CSRF");
		await expect(
			caller().cloudflare.health.fix({
				fix: "resync-ingress",
				hostnameId: null,
			}),
		).rejects.toThrow("CSRF");
		await expect(
			caller().cloudflare.health.fix({
				fix: "wipe" as never,
				hostnameId: null,
			}),
		).rejects.toThrow();
	});

	test("without the service every call is UNAVAILABLE", async () => {
		await expect(caller(ctx(false)).cloudflare.status()).rejects.toMatchObject({
			cause: { code: "UNAVAILABLE" },
		});
	});
});
