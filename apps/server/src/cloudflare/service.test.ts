import { randomBytes } from "node:crypto";
import type { GatewayRoute } from "@neo/shared";
import { NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	type FakeCloudflare,
	startFakeCloudflare,
} from "../../../../tests/fakes/fake-cloudflare.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import {
	appAccess,
	appPerson,
	publicHostname,
	sealedSecret,
	setting,
	stack,
	stackExposure,
} from "../db/schema.js";
import { SecretStore } from "../secrets/store.js";
import {
	CloudflareService,
	type CloudflareServiceOptions,
	TOKEN_SECRET,
	TUNNEL_TOKEN_SECRET,
} from "./service.js";
import { readCloudflareSettings, writeCloudflareSettings } from "./settings.js";

const TOKEN = "cf_token_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789";
const BASE = "example.test";

let fake: FakeCloudflare;
let db: Db;
let secrets: SecretStore;
let audit: string[];
let logs: string[];
let errors: unknown[];
let refreshed: number;
/** Set: the next hand-over of the tunnel server fails with it (one shot), as Caddy refusing the config would. */
let refreshFails: Error | null;
let svc: CloudflareService;
let stackNames: Array<{
	id: string;
	name: string;
	autoDeploy: { mode: string };
}>;
const now = 1_800_000_000_000;

function build(extra: Partial<CloudflareServiceOptions> = {}) {
	return new CloudflareService({
		db,
		secrets,
		clock: () => now,
		gateway: { names: () => ({ base: BASE, sub: "lab" }) },
		refreshTunnel: async () => {
			if (refreshFails) {
				const error = refreshFails;
				refreshFails = null;
				throw error;
			}
			refreshed++;
		},
		api: fake.api,
		certsUrl: fake.certs,
		caddyPort: 8444,
		stacks: {
			byName: (n) => stackNames.find((s) => s.name === n) ?? null,
			byId: (i) => stackNames.find((s) => s.id === i) ?? null,
			list: () => stackNames,
		},
		services: async () => ["web", "api"],
		sleep: async () => {},
		log: (l) => logs.push(l),
		audit: (a, t) => audit.push(t ? `${a} ${t}` : a),
		onError: (e) => errors.push(e),
		...extra,
	});
}

async function start(tokens: Record<string, object> = { [TOKEN]: {} }) {
	fake = await startFakeCloudflare({ zones: [BASE], tokens });
	db = openDb(":memory:");
	runMigrations(db);
	secrets = new SecretStore(db, randomBytes(32), () => now);
	audit = [];
	logs = [];
	errors = [];
	refreshed = 0;
	refreshFails = null;
	stackNames = [
		{ id: "stack000001a", name: "blog", autoDeploy: { mode: "manual" } },
	];
	svc = build();
}

afterEach(async () => {
	svc.stop();
	await fake.close();
	db.$client.close();
});

const spec = (label: string, access: object = { mode: "public" }) => ({
	label,
	zone: BASE,
	service: "web",
	port: 8080,
	access: access as never,
});

const tunnelOf = () => [...fake.tunnels.values()][0];
const posts = (path: string) =>
	fake.requests.filter((r) => r.method !== "GET" && r.path.includes(path));

async function ready(access = true) {
	await svc.setToken(TOKEN);
	if (access) {
		await svc.accessDefaults({
			teamDomain: fake.team,
			sessionDuration: "24h",
			defaultEmails: ["owner@example.test"],
		});
	}
	await svc.createTunnel("neo-host");
}

describe("setToken", () => {
	beforeEach(() => start());

	test("a bad token is INVALID and stores nothing", async () => {
		const error = await svc
			.setToken("cf_not_a_token_0123456789abcdef")
			.catch((e) => e);
		expect(error).toBeInstanceOf(NeoError);
		expect(error.code).toBe("INVALID");
		expect(secrets.has(TOKEN_SECRET)).toBe(false);
		// nothing but the row the upgrade writes by itself
		expect(
			db
				.select()
				.from(setting)
				.all()
				.map((row) => row.key),
		).toEqual(["backup.keep-since"]);
		expect(audit).toEqual([]);
	});

	test("a token that verifies is sealed, audited and never part of the status", async () => {
		const status = await svc.setToken(TOKEN);
		expect(secrets.has(TOKEN_SECRET)).toBe(true);
		expect(audit).toContain("cloudflare.token.set");
		expect(status.configured).toBe(true);
		expect(status.token?.valid).toBe(true);
		expect(status.token?.scopes.every((s) => s.ok)).toBe(true);
		expect(status.zones).toEqual([BASE]);
		expect(JSON.stringify(status)).not.toContain(TOKEN);
		const blob = db.select().from(sealedSecret).all()[0];
		expect(JSON.stringify(blob)).not.toContain(TOKEN);
	});

	test("a disabled token is INVALID", async () => {
		fake.tokens.set("cf_disabled_token_0123456789abcd", {
			active: false,
			zoneRead: true,
			dnsEdit: true,
			tunnelEdit: true,
			accessEdit: true,
			accessOrgRead: true,
		});
		const error = await svc
			.setToken("cf_disabled_token_0123456789abcd")
			.catch((e) => e);
		expect(error.code).toBe("INVALID");
		expect(secrets.has(TOKEN_SECRET)).toBe(false);
	});

	test("an account-owned token (cfat_) is verified at its account's endpoint and works as the management token", async () => {
		const ACCOUNT_TOKEN = "cfat_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789ab";
		fake.tokens.set(ACCOUNT_TOKEN, {
			kind: "account",
			active: true,
			zoneRead: true,
			dnsEdit: true,
			tunnelEdit: true,
			accessEdit: true,
			accessOrgRead: true,
		});
		const status = await svc.setToken(ACCOUNT_TOKEN);
		expect(status.configured).toBe(true);
		expect(status.token?.valid).toBe(true);
		expect(status.token?.scopes.every((s) => s.ok)).toBe(true);
		expect(JSON.stringify(status)).not.toContain(ACCOUNT_TOKEN);
		expect(
			fake.requests.some((r) => r.path.endsWith("/tokens/verify")) &&
				fake.requests.some((r) =>
					/\/accounts\/[a-f0-9]+\/tokens\/verify$/.test(r.path),
				),
		).toBe(true);
	});

	test("an account token that cannot list its account is INVALID, and a disabled one too", async () => {
		fake.tokens.set("cfat_noaccounts_0123456789abcdefghij", {
			kind: "account",
			active: true,
			accountRead: false,
			zoneRead: true,
			dnsEdit: true,
		});
		fake.tokens.set("cfat_disabled_0123456789abcdefghijkl", {
			kind: "account",
			active: false,
			zoneRead: true,
			dnsEdit: true,
		});
		for (const token of [
			"cfat_noaccounts_0123456789abcdefghij",
			"cfat_disabled_0123456789abcdefghijkl",
		]) {
			const error = await svc.setToken(token).catch((e) => e);
			expect(error.code).toBe("INVALID");
			expect(secrets.has(TOKEN_SECRET)).toBe(false);
		}
	});

	test("a token missing the Access scope shows it missing and blocks Access hostnames", async () => {
		await fake.close();
		await start({ [TOKEN]: { accessEdit: false } });
		const status = await svc.setToken(TOKEN);
		const access = status.token?.scopes.find((s) =>
			s.scope.includes("Apps and Policies"),
		);
		expect(access?.ok).toBe(false);
		expect(status.token?.scopes.filter((s) => !s.ok)).toHaveLength(1);
		await svc.createTunnel("neo-host");
		const error = await svc
			.addHostname(
				"blog",
				spec("blog", { mode: "access", emails: ["a@example.test"] }),
			)
			.catch((e) => e);
		expect(error.code).toBe("FORBIDDEN");
		expect(error.message).toContain("Apps and Policies");
		// a public name needs no Access permission
		const view = await svc.addHostname("blog", spec("blog"));
		expect(view.dns).toBe("ok");
		expect(svc.attention().map((a) => a.id)).toContain("cloudflare-scopes");
	});

	test("removeToken forgets the token and audits", async () => {
		await svc.setToken(TOKEN);
		await svc.removeToken();
		expect(secrets.has(TOKEN_SECRET)).toBe(false);
		expect(audit).toContain("cloudflare.token.removed");
		expect((await svc.status()).configured).toBe(false);
	});
});

describe("status from what is stored", () => {
	beforeEach(() => start());

	test("says what is set up without asking Cloudflare anything", async () => {
		await ready(false);
		// a service just started: it has read nothing from Cloudflare yet
		svc = build();
		fake.requests.length = 0;
		const view = await svc.status({ stored: true });
		expect(fake.requests).toEqual([]);
		expect(view.configured).toBe(true);
		expect(view.token?.valid).toBe(true);
		expect(view.tunnel?.name).toBe("neo-host");
		expect(view.panel.gate).toEqual({ ok: false, reason: "Not checked" });
		// the full answer does ask
		await svc.status();
		expect(fake.requests.length).toBeGreaterThan(0);
	});

	test("does not fetch the login methods it has never read", async () => {
		await ready();
		// a team domain is set, and no list of login methods is stored yet: the full answer reads it
		const stored = readCloudflareSettings(db);
		writeCloudflareSettings(
			db,
			{ ...stored, idps: { ...stored.idps, known: null, checkedAt: null } },
			now,
		);
		svc = build();
		fake.requests.length = 0;
		await svc.status({ stored: true });
		expect(fake.requests).toEqual([]);
		await svc.status();
		expect(
			fake.requests.some((r) => r.path.includes("/identity_providers")),
		).toBe(true);
	});
});

describe("tunnel", () => {
	beforeEach(() => start());

	test("createTunnel makes a remote-managed tunnel, seals its token and puts the catch-all", async () => {
		await svc.setToken(TOKEN);
		const written: string[] = [];
		svc = build({
			process: {
				writeToken: (t) => void written.push(t),
				removeToken: () => {},
				hasToken: () => written.length > 0,
				restart: async () => {},
				stop: async () => {},
				logs: async () => [],
				status: async () => ({ active: true, ready: true, version: null }),
			},
		});
		expect(svc.tunnelWanted()).toBe(false);
		const status = await svc.createTunnel("neo-host");
		const t = tunnelOf();
		expect(svc.tunnelWanted()).toBe(true);
		expect(t?.config_src).toBe("cloudflare");
		expect(status.tunnel).toMatchObject({ id: t?.id, name: "neo-host" });
		expect(secrets.get(TUNNEL_TOKEN_SECRET)?.reveal()).toBe(t?.token);
		expect(written).toEqual([t?.token]);
		expect(t?.ingress).toEqual([{ service: "http_status:404" }]);
		expect(JSON.stringify(status)).not.toContain(t?.token ?? "x");
		// idempotent
		await svc.createTunnel("neo-host");
		expect(fake.tunnels.size).toBe(1);
		const other = await svc.createTunnel("another").catch((e) => e);
		expect(other.code).toBe("CONFLICT");
		// its token is gone from this server: the unit cannot start, and nobody switched it off
		written.length = 0;
		expect(svc.tunnelWanted()).toBeNull();
	});
});

describe("public hostnames", () => {
	beforeEach(async () => {
		await start();
		await ready();
	});

	test("labels that would shadow the internal zone or the panel are refused", async () => {
		for (const label of ["lab", "neo"]) {
			const error = await svc.addHostname("blog", spec(label)).catch((e) => e);
			expect(error.code, label).toBe("INVALID");
		}
		const wrongZone = await svc
			.addHostname("blog", { ...spec("blog"), zone: "other.test" })
			.catch((e) => e);
		expect(wrongZone.code).toBe("INVALID");
		expect(fake.apps.size).toBe(0);
		expect(fake.created).toEqual([]);
	});

	test("addHostname creates the Access app, the CNAME and the ingress in that order", async () => {
		const view = await svc.addHostname(
			"blog",
			spec("blog", { mode: "access", emails: ["Owner@Example.test"] }),
		);
		expect(view).toMatchObject({
			hostname: `blog.${BASE}`,
			dns: "ok",
			enabled: true,
		});
		const order = fake.requests
			.filter((r) => r.method !== "GET")
			.map(
				(r) =>
					`${r.method} ${r.path.replace(/\/client\/v4\/(accounts|zones)\/[a-f0-9]+/, "")}`,
			);
		const app = order.findIndex(
			(o) => o.startsWith("POST /access/apps") && !o.includes("policies"),
		);
		const policy = order.findIndex((o) => o.includes("/policies"));
		const cname = order.findIndex((o) => o.startsWith("POST /dns_records"));
		const ingress = order.findLastIndex((o) =>
			o.startsWith("PUT /cfd_tunnel/"),
		);
		expect(app).toBeGreaterThanOrEqual(0);
		expect(app).toBeLessThan(policy);
		expect(policy).toBeLessThan(cname);
		expect(cname).toBeLessThan(ingress);
		const record = fake.created[0];
		expect(record).toMatchObject({
			type: "CNAME",
			name: `blog.${BASE}`,
			content: `${tunnelOf()?.id}.cfargotunnel.com`,
			proxied: true,
		});
		expect(record?.comment).toMatch(/^neo:stack:/);
		const [a] = [...fake.apps.values()];
		expect(a?.domain).toBe(`blog.${BASE}`);
		expect(a?.policies[0]?.include).toEqual([
			{ email: { email: "owner@example.test" } },
		]);
		expect(a?.allowed_idps).toHaveLength(1);
	});

	test("a failing CNAME rolls back the app, the row and the ingress", async () => {
		fake.failCreate.add(`blog.${BASE}`);
		const before = refreshed;
		const error = await svc
			.addHostname(
				"blog",
				spec("blog", { mode: "access", emails: ["a@example.test"] }),
			)
			.catch((e) => e);
		expect(error).toBeInstanceOf(NeoError);
		expect(error.message).toContain("could not create the record");
		expect(fake.apps.size).toBe(0);
		expect(db.select().from(publicHostname).all()).toEqual([]);
		expect(tunnelOf()?.ingress).toEqual([{ service: "http_status:404" }]);
		expect(refreshed).toBeGreaterThanOrEqual(before);
	});

	test("a foreign record is a conflict and is left untouched", async () => {
		const zoneId = fake.zones.get(BASE) as string;
		fake.records.set(zoneId, [
			{
				id: "ab".repeat(8),
				type: "A",
				name: `blog.${BASE}`,
				content: "192.0.2.1",
			},
		]);
		const view = await svc.addHostname("blog", spec("blog"));
		expect(view.dns).toBe("conflict");
		expect(fake.records.get(zoneId)).toEqual([
			{
				id: "ab".repeat(8),
				type: "A",
				name: `blog.${BASE}`,
				content: "192.0.2.1",
			},
		]);
		expect(posts("/dns_records")).toEqual([]);
		expect(fake.apps.size).toBe(0);
		// a conflicting name is not routed
		expect(tunnelOf()?.ingress).toEqual([{ service: "http_status:404" }]);
		// removing it deletes nothing foreign
		await svc.removeHostname(view.id);
		expect(fake.records.get(zoneId)).toHaveLength(1);
	});

	test("a foreign CNAME can be taken over only after the owner asks, and then carries neod's tag", async () => {
		const zoneId = fake.zones.get(BASE) as string;
		fake.records.set(zoneId, [
			{
				id: "cd".repeat(8),
				type: "CNAME",
				name: `blog.${BASE}`,
				content: "old.example.net",
			},
		]);
		const view = await svc.addHostname("blog", spec("blog"));
		expect(view.dns).toBe("conflict");
		const taken = await svc.takeOver(view.id);
		expect(taken.dns).toBe("ok");
		const [rec] = fake.records.get(zoneId) ?? [];
		expect(rec?.content).toBe(`${tunnelOf()?.id}.cfargotunnel.com`);
		expect(rec?.comment).toMatch(/^neo:stack:/);
		expect(tunnelOf()?.ingress.map((e) => e.hostname)).toEqual([
			`blog.${BASE}`,
			undefined,
		]);
	});

	test("remove deletes only neo-owned records and the app", async () => {
		const view = await svc.addHostname(
			"blog",
			spec("blog", { mode: "access", emails: ["a@example.test"] }),
		);
		const zoneId = fake.zones.get(BASE) as string;
		const other = {
			id: "ef".repeat(8),
			type: "TXT",
			name: `keep.${BASE}`,
			content: "x",
		};
		fake.records.get(zoneId)?.push(other);
		await svc.removeHostname(view.id);
		expect(fake.records.get(zoneId)).toEqual([other]);
		expect(fake.apps.size).toBe(0);
		expect(tunnelOf()?.ingress).toEqual([{ service: "http_status:404" }]);
		expect(db.select().from(publicHostname).all()).toEqual([]);
		expect(audit).toContain(`cloudflare.hostname.remove blog.${BASE}`);
	});

	test("remove does not delete a record whose tag was taken away", async () => {
		const view = await svc.addHostname("blog", spec("blog"));
		const zoneId = fake.zones.get(BASE) as string;
		const [rec] = fake.records.get(zoneId) ?? [];
		if (rec) rec.comment = "someone else";
		await svc.removeHostname(view.id);
		expect(fake.records.get(zoneId)).toHaveLength(1);
	});

	test("the ingress always ends with the 404 catch-all and every service is Caddy's loopback tunnel server", async () => {
		await svc.addHostname("blog", spec("blog"));
		await svc.addHostname("blog", spec("zeta"));
		await svc.addHostname("blog", spec("alpha"));
		expect(tunnelOf()?.ingress).toEqual([
			{ hostname: `alpha.${BASE}`, service: "http://127.0.0.1:8444" },
			{ hostname: `blog.${BASE}`, service: "http://127.0.0.1:8444" },
			{ hostname: `zeta.${BASE}`, service: "http://127.0.0.1:8444" },
			{ service: "http_status:404" },
		]);
		expect(svc.config().ingress.map((i) => i.hostname)).toEqual([
			`alpha.${BASE}`,
			`blog.${BASE}`,
			`zeta.${BASE}`,
		]);
	});

	test("a sign-in switched on while a change waits is looked at before anything is written", async () => {
		db.insert(stack)
			.values({
				id: "stack000001a",
				name: "blog",
				sourceKind: "inline",
				source: {},
				tags: [],
				autoDeploy: {},
				restartPolicy: "unless-stopped",
				hooks: [],
				limits: {},
				createdAt: now,
				updatedAt: now,
			})
			.run();
		const view = await svc.addHostname("blog", spec("blog"));
		svc.stop();
		svc = build({
			// the change asks Docker for the stack's services; meanwhile the owner asks for sign-in at home
			services: async () => {
				db.insert(stackExposure)
					.values({
						id: "home",
						stackId: "stack000001a",
						label: "home",
						service: "api",
						port: 8080,
						access: { kind: "any" },
						auth: "login",
						updatedAt: 1,
					})
					.run();
				return ["web", "api"];
			},
		});
		await expect(
			svc.updateHostname({ id: view.id, service: "api" }),
		).rejects.toThrow(/asks for sign-in with neod/);
		expect(db.select().from(publicHostname).get()?.service).toBe("web");
	});

	test("adding and disabling a hostname hands the new tunnel input to Caddy", async () => {
		const before = refreshed;
		const view = await svc.addHostname("blog", spec("blog"));
		expect(refreshed).toBeGreaterThan(before);
		const mid = refreshed;
		const off = await svc.updateHostname({ id: view.id, enabled: false });
		expect(off.enabled).toBe(false);
		expect(refreshed).toBeGreaterThan(mid);
		// DNS and the record stay, the route does not
		expect(fake.records.get(fake.zones.get(BASE) as string)).toHaveLength(1);
		expect(tunnelOf()?.ingress).toEqual([{ service: "http_status:404" }]);
		const on = await svc.updateHostname({ id: view.id, enabled: true });
		expect(on.enabled).toBe(true);
		expect(tunnelOf()?.ingress).toHaveLength(2);
	});

	test("switching a name from Access to public removes the application", async () => {
		const view = await svc.addHostname(
			"blog",
			spec("blog", { mode: "access", emails: ["a@example.test"] }),
		);
		expect(fake.apps.size).toBe(1);
		await svc.updateHostname(
			{ id: view.id, access: { mode: "public" } },
			{ allow: () => {} },
		);
		expect(fake.apps.size).toBe(0);
		await svc.updateHostname({
			id: view.id,
			access: { mode: "access", emails: ["b@example.test"] },
		});
		expect(fake.apps.size).toBe(1);
	});

	test("a service the stack does not have is refused before anything is created", async () => {
		const error = await svc
			.addHostname("blog", { ...spec("blog"), service: "ghost" })
			.catch((e) => e);
		expect(error.code).toBe("INVALID");
		expect(fake.created).toEqual([]);
	});

	test("the same name twice is a CONFLICT", async () => {
		await svc.addHostname("blog", spec("blog"));
		const error = await svc.addHostname("blog", spec("blog")).catch((e) => e);
		expect(error.code).toBe("CONFLICT");
		expect(fake.created).toHaveLength(1);
	});

	test("an Access name needs the Access team", async () => {
		await fake.close();
		await start();
		await ready(false);
		const error = await svc
			.addHostname(
				"blog",
				spec("blog", { mode: "access", emails: ["a@example.test"] }),
			)
			.catch((e) => e);
		expect(error.code).toBe("FORBIDDEN");
		expect(fake.apps.size).toBe(0);
	});

	test("deleting a stack removes its names in Cloudflare too", async () => {
		await svc.addHostname(
			"blog",
			spec("blog", { mode: "access", emails: ["a@example.test"] }),
		);
		await svc.removeForStack("stack000001a");
		expect(fake.apps.size).toBe(0);
		expect(fake.records.get(fake.zones.get(BASE) as string)).toEqual([]);
		expect(db.select().from(publicHostname).all()).toEqual([]);
	});

	test("the hooks hostname is public (no Access app) and exists only once", async () => {
		expect(svc.hooksHostname()).toBeNull();
		expect(await svc.ensureHooks()).toBe(`neo-hooks.${BASE}`);
		expect(await svc.ensureHooks()).toBe(`neo-hooks.${BASE}`);
		expect(svc.hooksHostname()).toBe(`neo-hooks.${BASE}`);
		expect(fake.apps.size).toBe(0);
		expect(tunnelOf()?.ingress.map((e) => e.hostname)).toEqual([
			`neo-hooks.${BASE}`,
			undefined,
		]);
	});

	describe("the public name of the sign-in", () => {
		test("publishing makes one public name without Access", async () => {
			expect(svc.signInHostname()).toBeNull();
			expect(await svc.publishSignIn("signin")).toBe(`signin.${BASE}`);
			expect(svc.signInHostname()).toBe(`signin.${BASE}`);
			// a name that works is not a stuck one; one without a good record is
			expect(svc.signInBroken()).toBeNull();
			db.update(publicHostname).set({ dnsState: "conflict" }).run();
			expect(svc.signInHostname()).toBeNull();
			expect(svc.signInBroken()).toBe(`signin.${BASE}`);
			db.update(publicHostname).set({ dnsState: "ok" }).run();
			expect(fake.apps.size).toBe(0);
			expect(tunnelOf()?.ingress.map((e) => e.hostname)).toContain(
				`signin.${BASE}`,
			);
			expect(db.select().from(publicHostname).all()[0]).toMatchObject({
				kind: "signin",
				hostname: `signin.${BASE}`,
				access: { mode: "public" },
				accessAppId: null,
				dnsState: "ok",
			});
			expect(audit.some((a) => a.includes("add signin"))).toBe(true);
			// not a name of a stack, and there is one only
			expect(svc.list()).toEqual([]);
			await expect(svc.publishSignIn("other")).rejects.toMatchObject({
				code: "CONFLICT",
			});
			expect(db.select().from(publicHostname).all()).toHaveLength(1);
		});

		test("a taken or foreign name leaves nothing behind", async () => {
			await svc.addHostname("blog", spec("blog"));
			await expect(svc.publishSignIn("blog")).rejects.toMatchObject({
				code: "CONFLICT",
			});
			fake.records.set(fake.zones.get(BASE) as string, [
				{
					id: "ab".repeat(8),
					type: "A",
					name: `foreign.${BASE}`,
					content: "192.0.2.1",
				},
			]);
			await expect(svc.publishSignIn("foreign")).rejects.toMatchObject({
				code: "CONFLICT",
			});
			await expect(svc.publishSignIn("Bad.Name")).rejects.toMatchObject({
				code: "INVALID",
			});
			expect(
				db
					.select()
					.from(publicHostname)
					.all()
					.map((r) => r.kind),
			).toEqual(["stack"]);
			expect(svc.signInHostname()).toBeNull();
		});

		test("unpublishing takes the tunnel entry and the record, and Drop's name stays", async () => {
			await svc.publishDrop("drop");
			await svc.publishSignIn("signin");
			await svc.unpublishSignIn();
			expect(svc.signInHostname()).toBeNull();
			expect(svc.dropHostname()).toBe(`drop.${BASE}`);
			expect(tunnelOf()?.ingress.map((e) => e.hostname)).not.toContain(
				`signin.${BASE}`,
			);
			const records = fake.records.get(fake.zones.get(BASE) as string) ?? [];
			expect(records.map((r) => r.name)).not.toContain(`signin.${BASE}`);
			// nothing happens when there is none
			await svc.unpublishSignIn();
		});
	});

	describe("neod Drop's public hostname", () => {
		test("publishing makes DNS and the tunnel entry, with no Access application, and names it", async () => {
			expect(svc.dropHostname()).toBeNull();
			expect(await svc.publishDrop("drop")).toBe(`drop.${BASE}`);
			expect(svc.dropHostname()).toBe(`drop.${BASE}`);
			expect(fake.apps.size).toBe(0);
			expect(tunnelOf()?.ingress.map((e) => e.hostname)).toContain(
				`drop.${BASE}`,
			);
			const records = fake.records.get(fake.zones.get(BASE) as string) ?? [];
			expect(records.map((r) => r.name)).toContain(`drop.${BASE}`);
			const row = db.select().from(publicHostname).all()[0];
			expect(row).toMatchObject({
				kind: "drop",
				hostname: `drop.${BASE}`,
				access: { mode: "public" },
				accessAppId: null,
				dnsState: "ok",
			});
			expect(refreshed).toBeGreaterThan(0);
			expect(audit.some((a) => a.includes("add drop"))).toBe(true);
		});

		test("it is not in the list of stack names, and there is one name only", async () => {
			await svc.publishDrop("drop");
			expect(svc.list()).toEqual([]);
			const again = await svc.publishDrop("other").catch((e) => e);
			expect(again).toMatchObject({ code: "CONFLICT" });
			expect(db.select().from(publicHostname).all()).toHaveLength(1);
		});

		test("a name that is a stack's or the panel's is refused and nothing is left behind", async () => {
			await svc.addHostname("blog", spec("blog"));
			const taken = await svc.publishDrop("blog").catch((e) => e);
			expect(taken).toMatchObject({ code: "CONFLICT" });
			expect(
				db
					.select()
					.from(publicHostname)
					.all()
					.map((r) => r.kind),
			).toEqual(["stack"]);
			expect(svc.dropHostname()).toBeNull();
		});

		test("a label that is not a DNS label is refused before anything is made", async () => {
			for (const label of [
				"",
				"Drop",
				"a.b",
				"-x",
				"x-",
				"x".repeat(64),
				"a b",
			]) {
				const error = await svc.publishDrop(label).catch((e) => e);
				expect(error, label).toMatchObject({ code: "INVALID" });
			}
			expect(db.select().from(publicHostname).all()).toEqual([]);
		});

		test("a DNS record that is not neod's is not taken over: the name is refused and no row stays", async () => {
			const zoneId = fake.zones.get(BASE) as string;
			fake.records.set(zoneId, [
				{
					id: "foreign1",
					type: "A",
					name: `drop.${BASE}`,
					content: "203.0.113.5",
					proxied: false,
					comment: "",
				} as never,
			]);
			const error = await svc.publishDrop("drop").catch((e) => e);
			expect(error).toMatchObject({ code: "CONFLICT" });
			expect(error.message).toContain("not neod's");
			expect(db.select().from(publicHostname).all()).toEqual([]);
			expect((fake.records.get(zoneId) ?? []).map((r) => r.id)).toEqual([
				"foreign1",
			]);
		});

		test("unpublishing removes the tunnel entry, the record and the row; with none it does nothing", async () => {
			await svc.unpublishDrop();
			await svc.publishDrop("drop");
			await svc.unpublishDrop();
			expect(svc.dropHostname()).toBeNull();
			expect(db.select().from(publicHostname).all()).toEqual([]);
			expect(fake.records.get(fake.zones.get(BASE) as string)).toEqual([]);
			expect(tunnelOf()?.ingress.map((e) => e.hostname)).not.toContain(
				`drop.${BASE}`,
			);
			// and the name can be made again
			expect(await svc.publishDrop("files")).toBe(`files.${BASE}`);
		});

		test("the availability says why a name cannot be made", async () => {
			expect(svc.dropAvailability()).toEqual({ base: BASE, reason: null });
			svc = build({ gateway: { names: () => null } });
			expect(svc.dropAvailability().reason).toMatch(/base domain/);
		});
	});

	test("test() reports the status of the public URL", async () => {
		const view = await svc.addHostname("blog", spec("blog"));
		let asked = "";
		svc = build({
			fetch: (async (url: string | URL) => {
				asked = String(url);
				return new Response(null, { status: 302 });
			}) as typeof fetch,
		});
		const result = await svc.test(view.id);
		expect(asked).toBe(`https://blog.${BASE}/`);
		expect(result).toMatchObject({ ok: true, status: 302 });
		svc = build({
			fetch: (async () => {
				throw new Error("down");
			}) as typeof fetch,
		});
		expect(await svc.test(view.id)).toMatchObject({ ok: false, status: null });
	});

	test.each([
		["https://team.cloudflareaccess.com/cdn-cgi/access/login/x", true],
		["https://team.cloudflareaccess.com.example.com/login", false],
		["http://team.cloudflareaccess.com/cdn-cgi/access/login/x", false],
		["/login", false],
	])(
		"test() says whether the answer %s sends the visitor to Cloudflare's sign-in",
		async (location, signIn) => {
			const view = await svc.addHostname("blog", spec("blog"));
			svc = build({
				fetch: (async () =>
					new Response(null, {
						status: 302,
						headers: { location },
					})) as typeof fetch,
			});
			expect((await svc.test(view.id)).accessSignIn === true).toBe(signIn);
		},
	);
});

describe("public names of machines", () => {
	const MID = "5b1b1b8e-0000-4000-8000-000000000001";
	/** The address the machine reports now: what the stub of the upstream checks pins. */
	let machineIp: string;
	/** Set: the stub of the upstream checks refuses with it (the real checks are tested with WebAddressService). */
	let refuse: NeoError | null;
	/** What the service asked the upstream checks: machine, port, scheme, acknowledgement. */
	let asserted: Array<[string, number, string, boolean]>;
	/** What the acknowledgement let through, when the stub is told so. */
	let overridden: string | null;
	let known: Array<{ id: string; name: string }>;
	/** `MachineService.loaded`: false until libvirt answered once (the machine list is empty before that). */
	let loaded: boolean;
	/** The clock of the service: moved past the health result's age, the next write checks the token again. */
	let clockNow: number;
	/** Holds every Cloudflare request while set (an interleaving test releases it). */
	let gate: Promise<void> | null;
	/** How many requests the gate is holding. */
	let held: number;

	const machineSpec = (label: string, access: object = { mode: "public" }) => ({
		label,
		zone: BASE,
		access: access as never,
		target: { port: 8123, scheme: "http" as const, tlsInsecure: false },
	});

	/** `machines.assertUpstream` as app.ts wires it, with the real checks replaced by this stub. */
	const assertUpstream = async (
		id: string,
		port: number,
		scheme: "http" | "https",
		acknowledged: boolean,
	) => {
		asserted.push([id, port, scheme, acknowledged]);
		if (refuse) throw refuse;
		return { host: machineIp, overridden: acknowledged ? overridden : null };
	};

	beforeEach(async () => {
		await start();
		machineIp = "192.168.122.41";
		refuse = null;
		asserted = [];
		overridden = null;
		known = [{ id: MID, name: "ha" }];
		loaded = true;
		clockNow = now;
		gate = null;
		held = 0;
		svc.stop();
		svc = build({
			clock: () => clockNow,
			fetch: async (input, init) => {
				if (gate) {
					held++;
					await gate;
				}
				return fetch(input, init);
			},
			machines: {
				byName: (name) => known.find((m) => m.name === name),
				byId: (id) => known.find((m) => m.id === id),
				assertUpstream,
				loaded: () => loaded,
			},
		});
		await ready();
	});

	test("a cleanup that cannot write to Cloudflare (token lost dns_edit) switches every name off locally, so a later web address does not bring them back", async () => {
		await svc.addMachineHostname("ha", machineSpec("one"));
		await svc.addMachineHostname("ha", machineSpec("two"));
		const flags = fake.tokens.get(TOKEN);
		if (flags) flags.dnsEdit = false;
		clockNow = now + 31 * 60 * 1000;
		const refreshedBefore = refreshed;
		await expect(svc.removeMachineHostnames(MID)).resolves.toBeUndefined();
		const rows = db.select().from(publicHostname).all();
		expect(rows).toHaveLength(2);
		expect(rows.every((r) => r.enabled === false)).toBe(true);
		expect(
			audit.filter((a) => a.startsWith("cloudflare.hostname.cleanup-failed")),
		).toHaveLength(2);
		expect(errors.length).toBeGreaterThan(0);
		expect(refreshed).toBeGreaterThan(refreshedBefore);
		// still listed, so the owner can remove them from the Publishing tab
		expect(
			svc
				.list()
				.filter((h) => h.machine === "ha")
				.every((h) => !h.enabled),
		).toBe(true);
	});

	test("an add that waits for Cloudflare while the machine is deleted is cleaned up by the removal that queued behind it", async () => {
		// the stored health result is old: the add checks the token first, and that request is held
		clockNow = now + 31 * 60 * 1000;
		let release = () => {};
		gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const adding = svc.addMachineHostname("ha", machineSpec("late"));
		// the add has passed its checks and waits for Cloudflare; no row exists yet
		await vi.waitFor(() => expect(held).toBeGreaterThan(0));
		expect(db.select().from(publicHostname).all()).toEqual([]);
		// the machine is deleted: the cleanup runs
		known = [];
		const removing = svc.removeMachineHostnames(MID);
		release();
		await adding.catch(() => undefined);
		await removing;
		expect(db.select().from(publicHostname).all()).toEqual([]);
		expect(fake.apps.size).toBe(0);
		expect(fake.records.get(fake.zones.get(BASE) as string) ?? []).toEqual([]);
		expect(tunnelOf()?.ingress.map((e) => e.hostname)).toEqual([undefined]);
	});

	test("a removal with nothing to clean up does not wait for the queue; one with an add in flight still does (N2, I4)", async () => {
		clockNow = now + 31 * 60 * 1000;
		let release = () => {};
		gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		// the queue is held by an add that waits for Cloudflare
		const adding = svc.addMachineHostname("ha", machineSpec("slow"));
		await vi.waitFor(() => expect(held).toBeGreaterThan(0));
		// another machine, no names, no add: done at once
		await expect(
			svc.removeMachineHostnames("5b1b1b8e-0000-4000-8000-0000000000ff"),
		).resolves.toBeUndefined();
		// the machine of the add in flight waits for it (the I4 race stays closed)
		let removed = false;
		const removing = svc.removeMachineHostnames(MID).then(() => {
			removed = true;
		});
		await new Promise((r) => setTimeout(r, 20));
		expect(removed).toBe(false);
		release();
		await adding.catch(() => undefined);
		await removing;
		expect(db.select().from(publicHostname).all()).toEqual([]);
		expect(fake.apps.size).toBe(0);
		// the marker is gone with the add: a later removal with no rows returns without the queue
		clockNow += 31 * 60 * 1000;
		const heldBefore = held;
		gate = new Promise<void>(() => {});
		void svc.reconcile();
		await vi.waitFor(() => expect(held).toBeGreaterThan(heldBefore));
		await expect(svc.removeMachineHostnames(MID)).resolves.toBeUndefined();
	});

	test("an upstream that the checks refuse creates nothing in Cloudflare or in the database, and the owner's acknowledgement is passed on", async () => {
		refuse = new NeoError(
			"INVALID",
			"A machine's web address must point at a private address (10.x.x.x, 172.16-31.x.x or 192.168.x.x)",
		);
		const error = await svc
			.addMachineHostname("ha", machineSpec("late"))
			.catch((e) => e);
		expect(error).toBeInstanceOf(NeoError);
		expect(error.code).toBe("INVALID");
		expect(db.select().from(publicHostname).all()).toEqual([]);
		expect(fake.created).toEqual([]);
		refuse = null;
		await svc.addMachineHostname("ha", {
			...machineSpec("later"),
			acknowledgeInfrastructure: true,
		});
		expect(asserted.map((a) => a[3])).toEqual([false, true]);
	});

	test("two names of one machine with different ports are two rows with their own pinned targets, and no web address is needed", async () => {
		const first = await svc.addMachineHostname("ha", machineSpec("one"));
		const second = await svc.addMachineHostname("ha", {
			...machineSpec("two"),
			target: { port: 8443, scheme: "https", tlsInsecure: true },
		});
		expect(first.target).toEqual({
			host: "192.168.122.41",
			port: 8123,
			scheme: "http",
			tlsInsecure: false,
		});
		expect(second.target).toEqual({
			host: "192.168.122.41",
			port: 8443,
			scheme: "https",
			tlsInsecure: true,
		});
		expect(
			db
				.select()
				.from(publicHostname)
				.all()
				.map((r) => [
					r.hostname,
					r.machineHost,
					r.port,
					r.machineScheme,
					r.machineTlsInsecure,
					r.service,
				]),
		).toEqual([
			[`one.${BASE}`, "192.168.122.41", 8123, "http", false, null],
			[`two.${BASE}`, "192.168.122.41", 8443, "https", true, null],
		]);
		expect(svc.list().map((h) => h.target?.port)).toEqual([8123, 8443]);
		// the checks were made for each name with its own port and scheme
		expect(asserted.map((a) => [a[1], a[2]])).toEqual([
			[8123, "http"],
			[8443, "https"],
		]);
	});

	test("the pinned address is the one the machine reports at the save; a later address is never followed, saving the target again re-pins it", async () => {
		const added = await svc.addMachineHostname("ha", machineSpec("pin"));
		machineIp = "192.168.122.77";
		// nothing follows the new address on its own
		expect(svc.list()[0]?.target?.host).toBe("192.168.122.41");
		// an update that leaves the target out does not re-pin either
		await svc.updateHostname({ id: added.id, enabled: true });
		expect(svc.list()[0]?.target?.host).toBe("192.168.122.41");
		// "save again": the same fields pin the current address
		const again = await svc.updateHostname({
			id: added.id,
			target: { port: 8123, scheme: "http", tlsInsecure: false },
		});
		expect(again.target).toEqual({
			host: "192.168.122.77",
			port: 8123,
			scheme: "http",
			tlsInsecure: false,
		});
		// another port in the same save
		const moved = await svc.updateHostname({
			id: added.id,
			target: { port: 9000, scheme: "https", tlsInsecure: true },
		});
		expect(moved.target).toMatchObject({ port: 9000, scheme: "https" });
		expect(moved.port).toBe(9000);
	});

	test("an update whose upstream checks refuse changes nothing; a stack name has no target and a machine name no service", async () => {
		const added = await svc.addMachineHostname("ha", machineSpec("keep"));
		machineIp = "8.8.8.8";
		refuse = new NeoError("INVALID", "must be private");
		await expect(
			svc.updateHostname({
				id: added.id,
				target: { port: 9000, scheme: "http", tlsInsecure: false },
			}),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(svc.list()[0]?.target).toEqual(added.target);
		refuse = null;
		await expect(
			svc.updateHostname({ id: added.id, service: "web" }),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			svc.updateHostname({ id: added.id, port: 9000 }),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(svc.list()[0]?.target).toEqual(added.target);
	});

	test("a told name's target is not saved where a guest has an address that tells nothing", async () => {
		const guest = "a".repeat(32);
		const nas = {
			id: "nasroute",
			owner: { kind: "app", id: "nasappnasapp" },
			label: "nas",
			upstream: {
				host: "192.168.122.77",
				port: 8123,
				scheme: "http",
				tlsInsecure: false,
			},
			auth: "login",
		} as unknown as GatewayRoute;
		svc.stop();
		svc = build({
			gateway: {
				names: () => ({ base: BASE, sub: "lab" }),
				routes: () => [nas],
			},
			machines: {
				byName: (name) => known.find((m) => m.name === name),
				byId: (id) => known.find((m) => m.id === id),
				assertUpstream,
				loaded: () => loaded,
			},
		});
		await ready();
		db.insert(appPerson)
			.values({
				id: guest,
				kind: "guest",
				shortName: "robin",
				email: "robin@example.com",
				displayName: "Robin",
				state: "active",
				createdAt: 1,
				updatedAt: 1,
			})
			.run();
		db.insert(appAccess)
			.values({
				personId: guest,
				ownerKind: "app",
				ownerRef: "nasappnasapp",
				ownerSlot: "",
				createdAt: 1,
			})
			.run();
		const added = await svc.addMachineHostname(
			"ha",
			machineSpec("told", { mode: "access", emails: ["sam@example.com"] }),
		);
		await svc.updateHostname({
			id: added.id,
			tellApp: true,
			confirmNoOtherWay: true,
		});
		const save = () =>
			svc.updateHostname(
				{
					id: added.id,
					target: { port: 8123, scheme: "http", tlsInsecure: false },
				},
				{ allow: () => {} },
			);
		await save();
		machineIp = "192.168.122.77";
		await expect(save()).rejects.toThrow(
			/At nas neod tells the app no name, and a guest has that address/,
		);
		expect(db.select().from(publicHostname).get()?.machineHost).toBe(
			"192.168.122.41",
		);
	});

	test("the acknowledgement that let the router / a nameserver address through is audited per save, add and update alike", async () => {
		overridden = "192.168.122.41 is your router";
		const added = await svc.addMachineHostname("ha", {
			...machineSpec("pihole"),
			acknowledgeInfrastructure: true,
		});
		await svc.updateHostname({
			id: added.id,
			target: { port: 8123, scheme: "http", tlsInsecure: false },
			acknowledgeInfrastructure: true,
		});
		// a save without it leaves no such line
		await svc.updateHostname({
			id: added.id,
			target: { port: 8123, scheme: "http", tlsInsecure: false },
		});
		expect(
			audit.filter((a) =>
				a.startsWith("cloudflare.hostname.acknowledged-infrastructure"),
			),
		).toEqual([
			`cloudflare.hostname.acknowledged-infrastructure pihole.${BASE}: 192.168.122.41 is your router`,
			`cloudflare.hostname.acknowledged-infrastructure pihole.${BASE}: 192.168.122.41 is your router`,
		]);
	});

	test("an update whose Cloudflare step fails keeps the old pinned target: the row, and so the tunnel's served set (review I3)", async () => {
		const added = await svc.addMachineHostname("ha", machineSpec("keep"));
		machineIp = "192.168.122.77";
		const target = { port: 9000, scheme: "https" as const, tlsInsecure: true };
		// the Access call fails (the client retries a 500: fail more often than it retries)
		for (let i = 0; i < 6; i++)
			fake.failNext.push({ method: "POST", path: "/access/apps" });
		await expect(
			svc.updateHostname({
				id: added.id,
				target,
				access: { mode: "access", emails: ["a@example.test"] },
				acknowledgeInfrastructure: true,
			}),
		).rejects.toBeInstanceOf(NeoError);
		expect(svc.list()[0]?.target).toEqual(added.target);
		expect(svc.list()[0]?.port).toBe(8123);
		// no line says the update happened
		expect(
			audit.filter((a) => a.startsWith("cloudflare.hostname.update")),
		).toEqual([]);
		// the same update with Cloudflare answering pins the new target and says so
		const ok = await svc.updateHostname({ id: added.id, target });
		expect(ok.target).toEqual({ host: "192.168.122.77", ...target });
		expect(
			audit.filter((a) => a.startsWith("cloudflare.hostname.update")),
		).toEqual([`cloudflare.hostname.update keep.${BASE}`]);
	});

	test("an update whose tunnel hand-over fails puts the old target back and hands the old set to the tunnel again", async () => {
		const added = await svc.addMachineHostname("ha", machineSpec("keep"));
		machineIp = "192.168.122.77";
		const before = refreshed;
		refreshFails = new NeoError("UNAVAILABLE", "caddy refused the config");
		await expect(
			svc.updateHostname({
				id: added.id,
				target: { port: 9000, scheme: "http", tlsInsecure: false },
			}),
		).rejects.toThrow("caddy refused the config");
		expect(svc.list()[0]?.target).toEqual(added.target);
		// the failed hand-over was followed by one with the restored row
		expect(refreshed).toBe(before + 1);
		expect(
			audit.filter((a) => a.startsWith("cloudflare.hostname.update")),
		).toEqual([]);
	});

	test("an update that pins a new target is audited with the target, and the acknowledgement line stays per save", async () => {
		overridden = "192.168.122.41 is your router";
		const added = await svc.addMachineHostname("ha", {
			...machineSpec("pihole"),
			acknowledgeInfrastructure: true,
		});
		await svc.updateHostname({
			id: added.id,
			target: { port: 9000, scheme: "https", tlsInsecure: true },
			acknowledgeInfrastructure: true,
		});
		expect(
			audit.filter((a) => a.startsWith("cloudflare.hostname.target")),
		).toEqual([
			`cloudflare.hostname.target pihole.${BASE}: https://192.168.122.41:9000`,
		]);
		expect(
			audit.filter((a) =>
				a.startsWith("cloudflare.hostname.acknowledged-infrastructure"),
			),
		).toHaveLength(2);
	});

	test("an add for a machine that was deleted while it waited is NOT_FOUND inside the queue", async () => {
		const holder = svc.removeMachineHostnames("nobody-has-rows");
		const adding = svc
			.addMachineHostname("ha", machineSpec("late"))
			.catch((e) => e);
		known = [];
		await holder;
		const error = await adding;
		expect(error.code).toBe("NOT_FOUND");
		expect(db.select().from(publicHostname).all()).toEqual([]);
	});

	test("reconcile removes the names of a machine that is gone, and audits each", async () => {
		await svc.addMachineHostname("ha", machineSpec("gone"));
		await svc.addMachineHostname("ha", machineSpec("bare"));
		fake.failDelete.add(`gone.${BASE}`);
		fake.failDelete.add(`bare.${BASE}`);
		// the machine was deleted during an outage: the cleanup could not delete the records
		known = [];
		await svc.removeMachineHostnames(MID);
		expect(db.select().from(publicHostname).all()).toHaveLength(2);
		// no machine tab lists them any more (the machine is gone), and the health report cannot see them: reconcile must
		expect(svc.list().map((h) => [h.machine, h.orphan])).toEqual([
			[null, true],
			[null, true],
		]);
		fake.failDelete.clear();
		// seen orphaned once: only a second pass removes them
		await svc.reconcile();
		expect(db.select().from(publicHostname).all()).toHaveLength(2);
		await svc.reconcile();
		expect(db.select().from(publicHostname).all()).toEqual([]);
		expect(fake.records.get(fake.zones.get(BASE) as string) ?? []).toEqual([]);
		expect(
			audit.filter((a) =>
				a.startsWith("cloudflare.hostname.remove machine orphan"),
			),
		).toHaveLength(2);
		expect(tunnelOf()?.ingress.map((e) => e.hostname)).toEqual([undefined]);
	});

	test("reconcile leaves the names of a machine that still exists alone, and retries a disabled orphan whose removal fails again next time", async () => {
		await svc.addMachineHostname("ha", machineSpec("kept"));
		await svc.reconcile();
		expect(db.select().from(publicHostname).all()).toHaveLength(1);
		// the machine is fine (and has no web address at all): any number of passes keep the name
		for (let i = 0; i < 3; i++) await svc.reconcile();
		expect(db.select().from(publicHostname).all()).toMatchObject([
			{ enabled: true },
		]);
		// the machine goes while Cloudflare cannot delete the record: the cleanup switches the name off
		known = [];
		fake.failDelete.add(`kept.${BASE}`);
		await svc.removeMachineHostnames(MID);
		expect(db.select().from(publicHostname).all()).toMatchObject([
			{ enabled: false },
		]);
		await svc.reconcile(); // first sighting: kept as it is
		expect(db.select().from(publicHostname).all()).toHaveLength(1);
		await svc.reconcile(); // second: removal is tried and fails; the name stays switched off
		expect(db.select().from(publicHostname).all()).toMatchObject([
			{ enabled: false },
		]);
		fake.failDelete.clear();
		await svc.reconcile(); // still a suspect: retried at once
		expect(db.select().from(publicHostname).all()).toEqual([]);
	});

	describe("the orphan sweep does not take the names of machines that merely are not known yet (N1)", () => {
		const names = () => db.select().from(publicHostname).all();
		const records = () =>
			fake.records.get(fake.zones.get(BASE) as string) ?? [];

		test("machines not loaded (libvirt not reachable at boot): row, DNS record and Access app stay, however often reconcile runs; one audit line says why", async () => {
			await svc.addMachineHostname(
				"ha",
				machineSpec("ha", { mode: "access", emails: ["a@example.test"] }),
			);
			expect(fake.apps.size).toBe(1);
			// the cache of the machines service is still empty
			loaded = false;
			known = [];
			for (let i = 0; i < 4; i++) await svc.reconcile();
			expect(names()).toHaveLength(1);
			expect(names()[0]?.enabled).toBe(true);
			expect(fake.apps.size).toBe(1);
			expect(records().length).toBeGreaterThan(0);
			expect(
				audit.filter((a) => a.startsWith("cloudflare.hostname.remove")),
			).toEqual([]);
			expect(
				audit.filter((a) => a.startsWith("cloudflare.orphan-sweep.skipped")),
			).toHaveLength(1);
			// libvirt answers and lists the machine: nothing is removed
			loaded = true;
			known = [{ id: MID, name: "ha" }];
			for (let i = 0; i < 4; i++) await svc.reconcile();
			expect(names()).toHaveLength(1);
			expect(names()[0]?.enabled).toBe(true);
			expect(fake.apps.size).toBe(1);
			expect(records().length).toBeGreaterThan(0);
			expect(audit.filter((a) => a.includes("machine orphan"))).toEqual([]);
		});

		test("an ENABLED name of a machine that looks gone is never removed, however many passes: row, DNS record and Access app stay; said once", async () => {
			await svc.addMachineHostname(
				"ha",
				machineSpec("ha", { mode: "access", emails: ["a@example.test"] }),
			);
			expect(fake.apps.size).toBe(1);
			// a successful but wrong list (a mapping regression, the wrong libvirt URI)
			known = [];
			for (let i = 0; i < 5; i++) await svc.reconcile();
			expect(names()).toHaveLength(1);
			expect(names()[0]?.enabled).toBe(true);
			expect(fake.apps.size).toBe(1);
			expect(records().length).toBeGreaterThan(0);
			expect(audit.filter((a) => a.includes("machine orphan"))).toEqual([]);
			expect(
				audit.filter((a) => a.startsWith("cloudflare.orphan-sweep.kept")),
			).toEqual([
				`cloudflare.orphan-sweep.kept machine not found, not removed ha.${BASE}`,
			]);
		});

		test("a DISABLED name (its cleanup already failed) of a machine that is really gone is removed on the second pass, not the first", async () => {
			await svc.addMachineHostname("ha", machineSpec("ha"));
			fake.failDelete.add(`ha.${BASE}`);
			known = [];
			await svc.removeMachineHostnames(MID);
			expect(names()).toMatchObject([{ enabled: false }]);
			fake.failDelete.clear();
			await svc.reconcile();
			expect(names()).toHaveLength(1);
			expect(records().length).toBeGreaterThan(0);
			await svc.reconcile();
			expect(names()).toEqual([]);
			expect(records()).toEqual([]);
			expect(audit.filter((a) => a.includes("machine orphan"))).toHaveLength(1);
		});

		test("a machine that is back in the next pass is not removed, and its earlier sighting does not count later", async () => {
			await svc.addMachineHostname("ha", machineSpec("ha"));
			// switched off by the owner (a DISABLED row is the only kind the sweep removes)
			await svc.updateHostname({ id: names()[0]?.id ?? "", enabled: false });
			known = []; // missing from list() for one pass (a title virsh edited, a half-loaded poll)
			await svc.reconcile();
			known = [{ id: MID, name: "ha" }];
			await svc.reconcile();
			expect(names()).toHaveLength(1);
			// missing again: that is a first sighting once more, not a second
			known = [];
			await svc.reconcile();
			expect(names()).toHaveLength(1);
			known = [{ id: MID, name: "ha" }];
			await svc.reconcile();
			expect(names()).toHaveLength(1);
			expect(audit.filter((a) => a.includes("machine orphan"))).toEqual([]);
		});

		test("a name of a machine with no web address at all is never swept: it owns its target", async () => {
			await svc.addMachineHostname("ha", machineSpec("ha"));
			await svc.updateHostname({ id: names()[0]?.id ?? "", enabled: false });
			for (let i = 0; i < 4; i++) await svc.reconcile();
			expect(names()).toHaveLength(1);
			expect(audit.filter((a) => a.includes("machine orphan"))).toEqual([]);
			expect(
				audit.filter((a) => a.startsWith("cloudflare.orphan-sweep.kept")),
			).toEqual([]);
		});

		test("the kept line is written from the second sighting on, names the cause, and comes once per name per run", async () => {
			await svc.addMachineHostname("ha", machineSpec("ha"));
			const kept = () =>
				audit.filter((a) => a.startsWith("cloudflare.orphan-sweep.kept"));
			// a one-pass gap in the machine list says nothing
			known = [];
			await svc.reconcile();
			expect(kept()).toEqual([]);
			known = [{ id: MID, name: "ha" }];
			await svc.reconcile();
			expect(kept()).toEqual([]);
			// the machine is gone for two passes in a row: said from the second sighting on, and only once
			known = [];
			await svc.reconcile();
			expect(kept()).toEqual([]);
			await svc.reconcile();
			await svc.reconcile();
			expect(kept()).toEqual([
				`cloudflare.orphan-sweep.kept machine not found, not removed ha.${BASE}`,
			]);
			// back for a pass: the earlier sightings do not count, and it is said again after two more
			known = [{ id: MID, name: "ha" }];
			await svc.reconcile();
			known = [];
			await svc.reconcile();
			expect(kept()).toHaveLength(1);
			await svc.reconcile();
			expect(kept()).toEqual([
				`cloudflare.orphan-sweep.kept machine not found, not removed ha.${BASE}`,
				`cloudflare.orphan-sweep.kept machine not found, not removed ha.${BASE}`,
			]);
		});
	});

	describe("a machine name whose machine neod does not know can be removed by the owner, and reconcile does not bring it back (N1)", () => {
		const names = () => db.select().from(publicHostname).all();
		const records = () =>
			fake.records.get(fake.zones.get(BASE) as string) ?? [];
		const accessSpec = { mode: "access", emails: ["a@example.test"] };

		test("an enabled row of an unknown machine is listed as an orphan; removeOrphan removes it, its record, application and ingress entry", async () => {
			await svc.addMachineHostname("ha", machineSpec("ha", accessSpec));
			expect(fake.apps.size).toBe(1);
			expect(svc.list()).toMatchObject([
				{ machine: "ha", stack: null, hostname: `ha.${BASE}` },
			]);
			expect(svc.list()[0]?.orphan).toBeUndefined();
			known = [];
			for (let i = 0; i < 3; i++) await svc.reconcile();
			// still there (R1), but the owner can see it now
			expect(names()).toHaveLength(1);
			const listed = svc.list();
			expect(listed).toHaveLength(1);
			expect(listed[0]).toMatchObject({
				machine: null,
				stack: null,
				orphan: true,
				hostname: `ha.${BASE}`,
				enabled: true,
			});
			await svc.removeOrphan(listed[0]?.id ?? "");
			expect(names()).toEqual([]);
			expect(records()).toEqual([]);
			expect(fake.apps.size).toBe(0);
			expect(tunnelOf()?.ingress.map((e) => e.hostname)).toEqual([undefined]);
			expect(audit).toContain(`cloudflare.hostname.remove ha.${BASE}`);
			expect(svc.list()).toEqual([]);
		});

		test("removeOrphan refuses a stack row, a machine row whose machine exists, and any row while the machines are not loaded", async () => {
			const stackView = await svc.addHostname("blog", spec("blog"));
			await svc.addMachineHostname("ha", machineSpec("ha"));
			const machineRow = names().find((r) => r.kind === "machine");
			const id = machineRow?.id ?? "";
			// the machine exists
			await expect(svc.removeOrphan(id)).rejects.toMatchObject({
				code: "INVALID",
			});
			// a stack row, even when the machine list is empty
			known = [];
			await expect(svc.removeOrphan(stackView.id)).rejects.toMatchObject({
				code: "INVALID",
			});
			// not loaded: an empty list says nothing
			loaded = false;
			await expect(svc.removeOrphan(id)).rejects.toMatchObject({
				code: "INVALID",
			});
			expect(names()).toHaveLength(2);
			expect(svc.list().map((h) => h.hostname)).toEqual([`blog.${BASE}`]);
			expect(
				audit.filter((a) => a.startsWith("cloudflare.hostname.remove")),
			).toEqual([]);
			// an id that is no row at all
			await expect(svc.removeOrphan("nope")).rejects.toMatchObject({
				code: "NOT_FOUND",
			});
		});

		test("a record and an application deleted in the Cloudflare dashboard are not re-created for an unknown machine, but are for a known one", async () => {
			await svc.addMachineHostname("ha", machineSpec("ha", accessSpec));
			const zoneId = fake.zones.get(BASE) as string;
			// control: with the machine known, a dashboard deletion is repaired
			fake.records.set(zoneId, []);
			fake.apps.clear();
			await svc.reconcile();
			expect(records().length).toBeGreaterThan(0);
			expect(fake.apps.size).toBe(1);
			// the machine is gone: the owner deletes the application and the record in the dashboard
			known = [];
			fake.records.set(zoneId, []);
			fake.apps.clear();
			for (let i = 0; i < 3; i++) await svc.reconcile();
			expect(records()).toEqual([]);
			expect(fake.apps.size).toBe(0);
			expect(tunnelOf()?.ingress.map((e) => e.hostname)).toEqual([undefined]);
			// the row is still there, so the owner can remove it (nothing is left to delete in Cloudflare)
			expect(names()).toHaveLength(1);
			await svc.removeOrphan(svc.list()[0]?.id ?? "");
			expect(names()).toEqual([]);
		});

		test("while the machines are not loaded the row is neither listed nor left out of the ingress", async () => {
			await svc.addMachineHostname("ha", machineSpec("ha"));
			known = [];
			loaded = false;
			await svc.reconcile();
			expect(svc.list()).toEqual([]);
			expect(tunnelOf()?.ingress.map((e) => e.hostname)).toContain(
				`ha.${BASE}`,
			);
		});
	});

	test("without machines wired in (the feature is off) a machine name is not on the ingress list and reconcile keeps its row", async () => {
		await svc.addMachineHostname("ha", machineSpec("ha"));
		svc.stop();
		svc = build({ clock: () => clockNow });
		await svc.reconcile();
		expect(tunnelOf()?.ingress.map((e) => e.hostname)).toEqual([undefined]);
		expect(db.select().from(publicHostname).all()).toHaveLength(1);
		expect(svc.list()).toEqual([]);
	});

	test("a machine that is stopped or has no address is refused by the upstream checks and nothing is created", async () => {
		refuse = new NeoError("CONFLICT", "Start ha first");
		const error = await svc
			.addMachineHostname("ha", machineSpec("ha"))
			.catch((e) => e);
		expect(error).toBeInstanceOf(NeoError);
		expect(error.code).toBe("CONFLICT");
		expect(error.message).toBe("Start ha first");
		expect(fake.created).toEqual([]);
		expect(fake.apps.size).toBe(0);
		expect(db.select().from(publicHostname).all()).toEqual([]);
	});

	test("an unknown machine is NOT_FOUND, another zone is INVALID, a reserved label is INVALID", async () => {
		const unknown = await svc
			.addMachineHostname("ghost", machineSpec("ha"))
			.catch((e) => e);
		expect(unknown.code).toBe("NOT_FOUND");
		const zone = await svc
			.addMachineHostname("ha", { ...machineSpec("ha"), zone: "other.test" })
			.catch((e) => e);
		expect(zone.code).toBe("INVALID");
		for (const label of ["lab", "neo"]) {
			const error = await svc
				.addMachineHostname("ha", machineSpec(label))
				.catch((e) => e);
			expect(error.code, label).toBe("INVALID");
		}
		expect(fake.created).toEqual([]);
		expect(fake.apps.size).toBe(0);
	});

	test("creates the Access app, the CNAME and the ingress entry, in the order of a stack name", async () => {
		const view = await svc.addMachineHostname(
			"ha",
			machineSpec("ha", { mode: "access", emails: ["Owner@Example.test"] }),
		);
		expect(view).toMatchObject({
			hostname: `ha.${BASE}`,
			dns: "ok",
			enabled: true,
			stack: null,
			machine: "ha",
		});
		const order = fake.requests
			.filter((r) => r.method !== "GET")
			.map(
				(r) =>
					`${r.method} ${r.path.replace(/\/client\/v4\/(accounts|zones)\/[a-f0-9]+/, "")}`,
			);
		const app = order.findIndex(
			(o) => o.startsWith("POST /access/apps") && !o.includes("policies"),
		);
		const cname = order.findIndex((o) => o.startsWith("POST /dns_records"));
		const ingress = order.findLastIndex((o) =>
			o.startsWith("PUT /cfd_tunnel/"),
		);
		expect(app).toBeGreaterThanOrEqual(0);
		expect(app).toBeLessThan(cname);
		expect(cname).toBeLessThan(ingress);
		expect(fake.created[0]?.comment).toMatch(/^neo:machine:/);
		expect(fake.created[0]).toMatchObject({
			type: "CNAME",
			name: `ha.${BASE}`,
			content: `${tunnelOf()?.id}.cfargotunnel.com`,
			proxied: true,
		});
		expect(tunnelOf()?.ingress.map((e) => e.hostname)).toEqual([
			`ha.${BASE}`,
			undefined,
		]);
		// the row stores its own target: the address the machine reported at the save, the port and the scheme
		expect(db.select().from(publicHostname).all()).toMatchObject([
			{
				kind: "machine",
				machineId: MID,
				stackId: null,
				service: null,
				port: 8123,
				machineHost: "192.168.122.41",
				machineScheme: "http",
				machineTlsInsecure: false,
			},
		]);
		expect(audit).toContain(`cloudflare.hostname.add machine ha.${BASE}`);
	});

	test("the policy is the input's: Access makes an application, public (explicit) makes none", async () => {
		await svc.addMachineHostname(
			"ha",
			machineSpec("guarded", { mode: "access", emails: ["a@example.test"] }),
		);
		expect(fake.apps.size).toBe(1);
		const open = await svc.addMachineHostname("ha", machineSpec("open"));
		expect(open.access).toEqual({ mode: "public" });
		expect(fake.apps.size).toBe(1);
		// Access cannot be had without the Access team: it is refused, not silently made public
		await fake.close();
		await start();
		svc.stop();
		svc = build({
			machines: {
				byName: (name) => known.find((m) => m.name === name),
				byId: (id) => known.find((m) => m.id === id),
				assertUpstream,
				loaded: () => true,
			},
		});
		await ready(false);
		const error = await svc
			.addMachineHostname(
				"ha",
				machineSpec("ha", { mode: "access", emails: ["a@example.test"] }),
			)
			.catch((e) => e);
		expect(error.code).toBe("FORBIDDEN");
		expect(fake.apps.size).toBe(0);
		expect(db.select().from(publicHostname).all()).toEqual([]);
	});

	test("the same name twice is a CONFLICT; a failing CNAME rolls everything back", async () => {
		await svc.addMachineHostname("ha", machineSpec("ha"));
		const twice = await svc
			.addMachineHostname("ha", machineSpec("ha"))
			.catch((e) => e);
		expect(twice.code).toBe("CONFLICT");
		fake.failCreate.add(`two.${BASE}`);
		const failed = await svc
			.addMachineHostname(
				"ha",
				machineSpec("two", { mode: "access", emails: ["a@example.test"] }),
			)
			.catch((e) => e);
		expect(failed).toBeInstanceOf(NeoError);
		expect(fake.apps.size).toBe(0);
		expect(db.select().from(publicHostname).all()).toHaveLength(1);
	});

	test("updateHostname on a machine row changes access and enabled, and refuses service and port", async () => {
		const view = await svc.addMachineHostname(
			"ha",
			machineSpec("ha", { mode: "access", emails: ["a@example.test"] }),
		);
		const refusedService = await svc
			.updateHostname({ id: view.id, service: "web" })
			.catch((e) => e);
		expect(refusedService.code).toBe("INVALID");
		const refusedPort = await svc
			.updateHostname({ id: view.id, port: 8080 })
			.catch((e) => e);
		expect(refusedPort.code).toBe("INVALID");
		expect(db.select().from(publicHostname).all()[0]).toMatchObject({
			service: null,
			port: 8123,
		});
		const off = await svc.updateHostname({ id: view.id, enabled: false });
		expect(off).toMatchObject({ enabled: false, machine: "ha", stack: null });
		expect(tunnelOf()?.ingress).toEqual([{ service: "http_status:404" }]);
		const open = await svc.updateHostname(
			{ id: view.id, enabled: true, access: { mode: "public" } },
			{ allow: () => {} },
		);
		expect(open.access).toEqual({ mode: "public" });
		expect(fake.apps.size).toBe(0);
		const back = await svc.updateHostname({
			id: view.id,
			access: { mode: "access", emails: ["b@example.test"] },
		});
		expect(back.access).toMatchObject({ mode: "access" });
		expect(fake.apps.size).toBe(1);
	});

	test("list carries the machine name with stack null, and stack names carry machine null", async () => {
		await svc.addMachineHostname("ha", machineSpec("ha"));
		await svc.addHostname("blog", spec("blog"));
		const byHost = new Map(svc.list().map((h) => [h.hostname, h]));
		expect(byHost.get(`ha.${BASE}`)).toMatchObject({
			stack: null,
			machine: "ha",
		});
		expect(byHost.get(`blog.${BASE}`)).toMatchObject({
			stack: "blog",
			machine: null,
		});
		// a machine that was renamed is listed under its new name (the row keeps the uuid)
		known[0] = { id: MID, name: "renamed" };
		expect(svc.list().find((h) => h.hostname === `ha.${BASE}`)?.machine).toBe(
			"renamed",
		);
	});

	test("hostnamesOfMachine and machineNameOfHostname see only machine names", async () => {
		const mine = await svc.addMachineHostname("ha", machineSpec("ha"));
		const stackName = await svc.addHostname("blog", spec("blog"));
		expect(svc.hostnamesOfMachine(MID).map((r) => r.id)).toEqual([mine.id]);
		expect(svc.hostnamesOfMachine("other")).toEqual([]);
		expect(svc.machineNameOfHostname(mine.id)).toBe("ha");
		expect(() => svc.machineNameOfHostname(stackName.id)).toThrow(NeoError);
		expect(() => svc.stackNameOfHostname(mine.id)).toThrow(NeoError);
	});

	test("a machine row that also carries a stack id is still not a stack's name", async () => {
		db.insert(publicHostname)
			.values({
				id: "both",
				kind: "machine",
				machineId: MID,
				stackId: "stack000001a",
				hostname: `both.${BASE}`,
				zone: BASE,
				access: { mode: "public" },
				createdAt: now,
			})
			.run();
		expect(() => svc.stackNameOfHostname("both")).toThrow(NeoError);
		expect(svc.machineNameOfHostname("both")).toBe("ha");
	});

	test("a foreign record is a conflict and can be taken over, tagged for the machine", async () => {
		const zoneId = fake.zones.get(BASE) as string;
		fake.records.set(zoneId, [
			{
				id: "cd".repeat(8),
				type: "CNAME",
				name: `ha.${BASE}`,
				content: "old.example.net",
			},
		]);
		const view = await svc.addMachineHostname("ha", machineSpec("ha"));
		expect(view.dns).toBe("conflict");
		const taken = await svc.takeOver(view.id);
		expect(taken).toMatchObject({ dns: "ok", machine: "ha" });
		expect(fake.records.get(zoneId)?.[0]?.comment).toMatch(/^neo:machine:/);
	});

	test("removeMachineHostnames drops the DNS record, the Access app and the row, and the ingress no longer lists the name", async () => {
		await svc.addMachineHostname(
			"ha",
			machineSpec("ha", { mode: "access", emails: ["a@example.test"] }),
		);
		await svc.addMachineHostname("ha", machineSpec("ha2"));
		const stackName = await svc.addHostname("blog", spec("blog"));
		await svc.removeMachineHostnames(MID);
		expect(fake.apps.size).toBe(0);
		expect(
			fake.records.get(fake.zones.get(BASE) as string)?.map((r) => r.name),
		).toEqual([`blog.${BASE}`]);
		expect(db.select().from(publicHostname).all()).toMatchObject([
			{ id: stackName.id },
		]);
		expect(tunnelOf()?.ingress.map((e) => e.hostname)).toEqual([
			`blog.${BASE}`,
			undefined,
		]);
		await svc.removeMachineHostnames(MID);
	});

	test("without a token the rows are simply dropped", async () => {
		await svc.addMachineHostname("ha", machineSpec("ha"));
		await fake.close();
		await start();
		db.insert(publicHostname)
			.values({
				id: "x",
				kind: "machine",
				machineId: MID,
				hostname: `ha.${BASE}`,
				zone: BASE,
				access: { mode: "public" },
				createdAt: now,
			})
			.run();
		await svc.removeMachineHostnames(MID);
		expect(db.select().from(publicHostname).all()).toEqual([]);
	});

	test("a Cloudflare failure during cleanup is audited and does not throw; the other names are still removed", async () => {
		await svc.addMachineHostname("ha", machineSpec("bad"));
		await svc.addMachineHostname("ha", machineSpec("good"));
		fake.failDelete.add(`bad.${BASE}`);
		await expect(svc.removeMachineHostnames(MID)).resolves.toBeUndefined();
		expect(
			audit.some((a) => a.startsWith(`cloudflare.hostname.cleanup-failed`)),
		).toBe(true);
		expect(audit.join("\n")).toContain(`bad.${BASE}`);
		expect(errors.length).toBeGreaterThan(0);
		const left = db.select().from(publicHostname).all();
		expect(left.map((r) => r.hostname)).toEqual([`bad.${BASE}`]);
		// the leftover name is switched off, so it is not served
		expect(left.every((r) => r.enabled === false)).toBe(true);
		expect(
			fake.records.get(fake.zones.get(BASE) as string)?.map((r) => r.name),
		).toEqual([`bad.${BASE}`]);
	});
});

describe("reconcile", () => {
	beforeEach(async () => {
		await start();
		await ready();
	});

	test("drift in the remote ingress is repaired and audited", async () => {
		await svc.addHostname("blog", spec("blog"));
		const t = tunnelOf();
		if (t)
			t.ingress = [
				{ hostname: "evil.example.test", service: "http://127.0.0.1:1" },
				{ service: "http_status:404" },
			];
		await svc.reconcile();
		expect(tunnelOf()?.ingress).toEqual([
			{ hostname: `blog.${BASE}`, service: "http://127.0.0.1:8444" },
			{ service: "http_status:404" },
		]);
		expect(audit.some((a) => a.startsWith("cloudflare.ingress.repaired"))).toBe(
			true,
		);
	});

	test("a deleted DNS record is created again", async () => {
		await svc.addHostname("blog", spec("blog"));
		fake.records.set(fake.zones.get(BASE) as string, []);
		await svc.reconcile();
		expect(fake.records.get(fake.zones.get(BASE) as string)).toHaveLength(1);
	});

	test("a webhook stack makes the hooks hostname", async () => {
		const stack = stackNames[0];
		if (stack) stack.autoDeploy = { mode: "webhook" };
		await svc.reconcile();
		expect(svc.hooksHostname()).toBe(`neo-hooks.${BASE}`);
	});

	test("a token that lost a scope pauses writes with a clear message", async () => {
		const flags = fake.tokens.get(TOKEN);
		if (flags) flags.tunnelEdit = false;
		await svc.reconcile();
		const error = await svc.addHostname("blog", spec("blog")).catch((e) => e);
		expect(error.code).toBe("FORBIDDEN");
		expect(error.message).toContain("Cloudflare Tunnel");
		expect(svc.attention().map((a) => a.id)).toContain("cloudflare-scopes");
	});

	test("a revoked token is reported and writes stop", async () => {
		fake.tokens.delete(TOKEN);
		await svc.reconcile();
		expect(svc.attention().map((a) => a.id)).toContain(
			"cloudflare-token-invalid",
		);
	});
});

describe("secrets in logs", () => {
	beforeEach(() => start());

	test("no request log line, audit entry, error or setting contains a token", async () => {
		await ready();
		const view = await svc.addHostname(
			"blog",
			spec("blog", { mode: "access", emails: ["a@example.test"] }),
		);
		fake.failCreate.add(`x.${BASE}`);
		await svc.addHostname("blog", spec("x")).catch((e) => errors.push(e));
		await svc.removeHostname(view.id);
		await svc.reconcile();
		const tunnelToken = tunnelOf()?.token ?? "none";
		expect(logs.length).toBeGreaterThan(10);
		const haystack = JSON.stringify({
			logs,
			audit,
			errors: errors.map((e) => String(e)),
			settings: db.select().from(setting).all(),
			rows: db.select().from(publicHostname).all(),
			status: await svc.status(),
		});
		expect(haystack).not.toContain(TOKEN);
		expect(haystack).not.toContain(tunnelToken);
		expect(
			logs.every((l) =>
				/^(GET|POST|PUT|DELETE) \/\S* (\d+|failed|timeout)$/.test(l),
			),
		).toBe(true);
	});
});

describe("publishing the panel (3.12)", () => {
	const PANEL = {
		enabled: true,
		label: "dev-host",
		zone: BASE,
		emails: ["owner@example.test"],
	};

	test("enabling without an Access team is FORBIDDEN and says why", async () => {
		await start();
		await ready(false);
		const error = await svc.panel(PANEL).catch((e) => e);
		expect(error.code).toBe("FORBIDDEN");
		expect(error.message).toContain("Cloudflare Access");
		expect(fake.apps.size).toBe(0);
		expect(db.select().from(publicHostname).all()).toEqual([]);
		expect((await svc.status()).panel.gate.ok).toBe(false);
	});

	test("enabling without a tunnel is FORBIDDEN", async () => {
		await start();
		await svc.setToken(TOKEN);
		const error = await svc.panel(PANEL).catch((e) => e);
		expect(error.code).toBe("FORBIDDEN");
		expect(error.message).toContain("tunnel");
	});

	test("enabling when the Access signing keys cannot be fetched is FORBIDDEN", async () => {
		await start();
		await ready();
		svc = build({ certsUrl: "http://127.0.0.1:9/certs" });
		const error = await svc.panel(PANEL).catch((e) => e);
		expect(error.code).toBe("FORBIDDEN");
		expect(error.message).toContain("signing keys");
		expect(fake.apps.size).toBe(0);
	});

	test("enabling needs the Access permission of the token", async () => {
		await start({ [TOKEN]: { accessEdit: false } });
		await svc.setToken(TOKEN);
		await svc.createTunnel("neo-host");
		const error = await svc.panel(PANEL).catch((e) => e);
		expect(error.code).toBe("FORBIDDEN");
	});

	test("enabling creates the Access application with the allowed e-mails, the record and the ingress; the gate verifies its audience", async () => {
		await start();
		await ready();
		expect(svc.panelGate()).toBeNull();
		expect(svc.panelOrigins()).toEqual([]);
		const status = await svc.panel(PANEL);
		expect(status.panel).toMatchObject({
			hostname: `dev-host.${BASE}`,
			enabled: true,
			gate: { ok: true },
		});
		const [app] = [...fake.apps.values()];
		expect(app?.domain).toBe(`dev-host.${BASE}`);
		expect(app?.policies[0]?.include).toEqual([
			{ email: { email: "owner@example.test" } },
		]);
		expect(tunnelOf()?.ingress.map((e) => e.hostname)).toEqual([
			`dev-host.${BASE}`,
			undefined,
		]);
		expect(fake.created[0]?.comment).toMatch(/^neo:panel:/);
		// the origin and Host lists gain the public URL, only while it is on
		expect(svc.panelOrigins()).toEqual([`https://dev-host.${BASE}`]);
		const gate = svc.panelGate();
		expect(gate).toMatchObject({ hostname: `dev-host.${BASE}`, aud: app?.aud });
		await expect(
			gate?.verifier.verify(fake.issueJwt({ aud: app?.aud ?? "" }), gate.aud),
		).resolves.toBeTruthy();
		await expect(
			gate?.verifier.verify(fake.issueJwt({ aud: "x".repeat(64) }), gate.aud),
		).rejects.toMatchObject({ code: "wrong_audience" });
		expect(audit).toContain(`cloudflare.panel.published dev-host.${BASE}`);
	});

	test("the published audience survives a restart (it is in the vault)", async () => {
		await start();
		await ready();
		await svc.panel(PANEL);
		const aud = svc.panelGate()?.aud;
		svc = build();
		expect(svc.panelGate()?.aud).toBe(aud);
	});

	test("disabling removes the ingress, the record and the application, and the lists lose the URL", async () => {
		await start();
		await ready();
		await svc.panel(PANEL);
		const status = await svc.panel({ ...PANEL, enabled: false });
		expect(status.panel.enabled).toBe(false);
		expect(fake.apps.size).toBe(0);
		expect(fake.records.get(fake.zones.get(BASE) as string)).toEqual([]);
		expect(tunnelOf()?.ingress).toEqual([{ service: "http_status:404" }]);
		expect(svc.panelOrigins()).toEqual([]);
		expect(svc.panelGate()).toBeNull();
		expect(audit).toContain("cloudflare.panel.unpublished");
	});

	test("a foreign record on the panel name stops the publishing and leaves the panel off", async () => {
		await start();
		await ready();
		fake.records.set(fake.zones.get(BASE) as string, [
			{
				id: "ab".repeat(8),
				type: "A",
				name: `dev-host.${BASE}`,
				content: "192.0.2.9",
			},
		]);
		const error = await svc.panel(PANEL).catch((e) => e);
		expect(error.code).toBe("CONFLICT");
		expect(svc.panelOrigins()).toEqual([]);
		expect(svc.panelGate()).toBeNull();
		expect(fake.records.get(fake.zones.get(BASE) as string)).toHaveLength(1);
	});

	test("the panel hostname is not a stack's name", async () => {
		await start();
		await ready();
		await svc.panel(PANEL);
		expect(svc.list()).toEqual([]);
		const error = await svc
			.addHostname("blog", spec("dev-host"))
			.catch((e) => e);
		expect(error.code).toBe("CONFLICT");
	});
});
