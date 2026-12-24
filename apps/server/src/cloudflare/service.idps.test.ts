import { randomBytes } from "node:crypto";
import { type AccessPolicy, NeoError } from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	type FakeCloudflare,
	startFakeCloudflare,
} from "../../../../tests/fakes/fake-cloudflare.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { publicHostname, setting } from "../db/schema.js";
import { SecretStore } from "../secrets/store.js";
import { CloudflareService } from "./service.js";
import { readCloudflareSettings } from "./settings.js";

// Login methods (identity providers) of Cloudflare Access: the default list, a name's own selection, the live check at
// apply time, and the repair of an application whose providers drifted.

const TOKEN = "cf_token_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789";
const BASE = "example.test";
const now = 1_800_000_000_000;

let fake: FakeCloudflare;
let db: Db;
let secrets: SecretStore;
let audit: string[];
let svc: CloudflareService;

function build() {
	return new CloudflareService({
		db,
		secrets,
		clock: () => now,
		gateway: { names: () => ({ base: BASE, sub: "lab" }) },
		refreshTunnel: async () => {},
		api: fake.api,
		certsUrl: fake.certs,
		caddyPort: 8444,
		stacks: {
			byName: (n) =>
				n === "blog" ? { id: "stack000001a", name: "blog" } : null,
			byId: (i) =>
				i === "stack000001a" ? { id: "stack000001a", name: "blog" } : null,
			list: () => [],
		},
		services: async () => ["web"],
		sleep: async () => {},
		audit: (a, t) => audit.push(t ? `${a} ${t}` : a),
		onError: () => {},
	});
}

async function start(idps: "otp" | "full" = "full", flags: object = {}) {
	fake = await startFakeCloudflare({
		zones: [BASE],
		tokens: { [TOKEN]: flags },
		idps,
	});
	db = openDb(":memory:");
	runMigrations(db);
	secrets = new SecretStore(db, randomBytes(32), () => now);
	audit = [];
	svc = build();
	await svc.setToken(TOKEN);
	await svc.accessDefaults({
		teamDomain: fake.team,
		sessionDuration: "24h",
		defaultEmails: ["owner@example.test"],
	});
	await svc.createTunnel("neo-host");
}

afterEach(async () => {
	svc.stop();
	await fake.close();
	db.$client.close();
});

const idOf = (type: string) =>
	fake.idps.find((p) => p.type === type)?.id as string;
const access = (extra: Partial<AccessPolicy> = {}) =>
	({ mode: "access", emails: ["a@example.test"], ...extra }) as AccessPolicy;
const spec = (label: string, policy: AccessPolicy = access()) => ({
	label,
	zone: BASE,
	service: "web",
	port: 8080,
	access: policy,
});
const appOf = (label: string) =>
	[...fake.apps.values()].find((a) => a.domain === `${label}.${BASE}`);
const code = async (p: Promise<unknown>) =>
	p.then(
		() => undefined,
		(e: unknown) => (e as NeoError).code,
	);

describe("stored settings from before login methods existed", () => {
	test("a row with the old otp flag parses, the flag is dropped and nothing is chosen", async () => {
		await start("otp");
		db.update(setting)
			.set({
				value: {
					account: { id: "acc", name: "A" },
					zone: null,
					tunnel: null,
					ingressHash: null,
					teamDomain: "neo-test.cloudflareaccess.com",
					otp: true,
					sessionDuration: "24h",
					defaultEmails: ["a@example.test"],
					health: null,
					panel: null,
				},
			})
			.where(eq(setting.key, "cloudflare"))
			.run();
		const s = readCloudflareSettings(db);
		expect(s.teamDomain).toBe("neo-test.cloudflareaccess.com");
		expect(s.defaultEmails).toEqual(["a@example.test"]);
		expect(s.idps).toEqual({ defaultIds: null, known: null, checkedAt: null });
		expect("otp" in s).toBe(false);
	});

	test("an existing install whose only provider is the One-time PIN keeps working without any action", async () => {
		await start("otp");
		// simulate the upgrade: the stored row has no idps at all
		const row = db
			.select()
			.from(setting)
			.where(eq(setting.key, "cloudflare"))
			.get();
		const old: Record<string, unknown> = {
			...(row?.value as Record<string, unknown>),
			otp: true,
		};
		delete old.idps;
		db.update(setting)
			.set({ value: old })
			.where(eq(setting.key, "cloudflare"))
			.run();
		const status = await svc.status();
		expect(status.access.idps.chosen).toBe(false);
		expect(status.access.idps.defaultIds).toEqual([idOf("onetimepin")]);
		const view = await svc.addHostname("blog", spec("blog"));
		expect(view.access.mode).toBe("access");
		expect(appOf("blog")?.allowed_idps).toEqual([idOf("onetimepin")]);
		expect(appOf("blog")?.auto_redirect_to_identity).toBe(true);
		expect((await svc.status()).panel.gate.ok).toBe(true);
	});
});

describe("the default list", () => {
	beforeEach(() => start());

	test("providers are listed live, without their configuration", async () => {
		const list = await svc.identityProviders();
		expect(list.providers.map((p) => p.type).sort()).toEqual([
			"azureAD",
			"oidc",
			"onetimepin",
		]);
		expect(JSON.stringify(list)).not.toContain("client_id");
		expect(JSON.stringify(await svc.status())).not.toContain(
			"fake-entra-client",
		);
		fake.idps.pop();
		expect((await svc.identityProviders()).providers).toHaveLength(2);
	});

	test("nothing chosen with several providers: an Access name is refused and nothing is created", async () => {
		const error = await svc.addHostname("blog", spec("blog")).catch((e) => e);
		expect(error).toBeInstanceOf(NeoError);
		expect(error.code).toBe("INVALID");
		expect(error.message).toContain("Choose at least one");
		expect(fake.apps.size).toBe(0);
		expect(fake.created).toEqual([]);
		expect(db.select().from(publicHostname).all()).toEqual([]);
		const status = await svc.status();
		expect(status.access.idps.defaultIds).toEqual([]);
		expect(status.panel.gate.ok).toBe(false);
		expect(status.panel.gate.reason).toContain("login methods");
	});

	test("a saved default is used: one provider redirects straight to it, several show the chooser", async () => {
		const entra = idOf("azureAD");
		const authentik = idOf("oidc");
		const saved = await svc.setDefaultIdps([entra]);
		expect(saved.failed).toEqual([]);
		expect(saved.status.access.idps).toMatchObject({
			defaultIds: [entra],
			chosen: true,
		});
		await svc.addHostname("blog", spec("blog"));
		expect(appOf("blog")?.allowed_idps).toEqual([entra]);
		expect(appOf("blog")?.auto_redirect_to_identity).toBe(true);
		await svc.setDefaultIdps([entra, authentik]);
		expect(appOf("blog")?.allowed_idps).toEqual([entra, authentik]);
		expect(appOf("blog")?.auto_redirect_to_identity).toBe(false);
	});

	test("the e-mail allow-list stays the only rule whatever the provider", async () => {
		await svc.setDefaultIdps([idOf("oidc")]);
		await svc.addHostname("blog", spec("blog"));
		expect(appOf("blog")?.policies.map((p) => p.include)).toEqual([
			[{ email: { email: "a@example.test" } }],
		]);
	});

	test("an id Cloudflare does not know is INVALID and the stored default is kept", async () => {
		await svc.setDefaultIdps([idOf("azureAD")]);
		expect(await code(svc.setDefaultIdps(["no-such-provider"]))).toBe(
			"INVALID",
		);
		expect((await svc.status()).access.idps.defaultIds).toEqual([
			idOf("azureAD"),
		]);
	});

	test("the audit trail names the providers, no secret", async () => {
		await svc.setDefaultIdps([idOf("azureAD")]);
		await svc.addHostname("blog", spec("blog"));
		expect(audit).toContain(
			`cloudflare.access.idps.default Microsoft Entra ID (${idOf("azureAD")})`,
		);
		expect(audit).toContain(
			`cloudflare.access.idps blog.${BASE}: Microsoft Entra ID (${idOf("azureAD")})`,
		);
		expect(JSON.stringify(audit)).not.toContain(TOKEN);
	});

	test("changing the default re-syncs only the names that follow it; a name's own selection stays", async () => {
		const [otp, entra, authentik] = [
			idOf("onetimepin"),
			idOf("azureAD"),
			idOf("oidc"),
		];
		await svc.setDefaultIdps([entra]);
		await svc.addHostname("blog", spec("blog"));
		await svc.addHostname("blog", spec("wiki", access({ idpIds: [otp] })));
		await svc.setDefaultIdps([authentik]);
		expect(appOf("blog")?.allowed_idps).toEqual([authentik]);
		expect(appOf("wiki")?.allowed_idps).toEqual([otp]);
	});

	test("a name that cannot be updated is reported and the others still are", async () => {
		const [entra, authentik] = [idOf("azureAD"), idOf("oidc")];
		await svc.setDefaultIdps([entra]);
		await svc.addHostname("blog", spec("blog"));
		await svc.addHostname("blog", spec("wiki"));
		// the client retries a 500 a few times: fail more often than it retries
		for (let i = 0; i < 6; i++)
			fake.failNext.push({
				method: "PUT",
				path: `/access/apps/${appOf("blog")?.id}`,
			});
		const saved = await svc.setDefaultIdps([authentik]);
		expect(saved.failed).toEqual([
			{
				hostname: `blog.${BASE}`,
				message: expect.stringContaining("Cloudflare"),
			},
		]);
		expect(appOf("wiki")?.allowed_idps).toEqual([authentik]);
		expect(appOf("blog")?.allowed_idps).toEqual([entra]);
		// the default itself is saved; the next reconcile repairs the name that failed
		expect((await svc.status()).access.idps.defaultIds).toEqual([authentik]);
		await svc.reconcile();
		expect(appOf("blog")?.allowed_idps).toEqual([authentik]);
	});
});

describe("a name's own login methods", () => {
	beforeEach(() => start());

	test("the selection is sent exactly and stored with the name; absent means the default", async () => {
		const [otp, entra, authentik] = [
			idOf("onetimepin"),
			idOf("azureAD"),
			idOf("oidc"),
		];
		await svc.setDefaultIdps([entra]);
		const view = await svc.addHostname(
			"blog",
			spec("blog", access({ idpIds: [authentik, otp] })),
		);
		expect(appOf("blog")?.allowed_idps).toEqual([authentik, otp]);
		expect(view.access).toMatchObject({
			mode: "access",
			idpIds: [authentik, otp],
		});
		// back to the default
		const back = await svc.updateHostname({ id: view.id, access: access() });
		expect(appOf("blog")?.allowed_idps).toEqual([entra]);
		expect(back.access).toEqual(access());
	});

	test("a selection that does not exist any more is UNAVAILABLE, names the provider and creates nothing", async () => {
		const entra = idOf("azureAD");
		await svc.setDefaultIdps([entra]);
		// the owner's page was refreshed, then the provider was deleted in Cloudflare
		await svc.identityProviders();
		fake.idps.splice(
			fake.idps.findIndex((p) => p.id === entra),
			1,
		);
		const error = await svc.addHostname("blog", spec("blog")).catch((e) => e);
		expect(error.code).toBe("UNAVAILABLE");
		expect(error.message).toContain(`Microsoft Entra ID (${entra})`);
		expect(fake.apps.size).toBe(0);
		expect(fake.created).toEqual([]);
		expect(db.select().from(publicHostname).all()).toEqual([]);
		const own = await svc
			.addHostname("blog", spec("blog", access({ idpIds: ["gone-id"] })))
			.catch((e) => e);
		expect(own.code).toBe("UNAVAILABLE");
		expect(own.message).toContain("gone-id");
	});

	test("changing a name to a vanished provider keeps the application as it was", async () => {
		const [entra, authentik] = [idOf("azureAD"), idOf("oidc")];
		await svc.setDefaultIdps([entra]);
		const view = await svc.addHostname("blog", spec("blog"));
		fake.idps.splice(
			fake.idps.findIndex((p) => p.id === authentik),
			1,
		);
		const error = await svc
			.updateHostname({ id: view.id, access: access({ idpIds: [authentik] }) })
			.catch((e) => e);
		expect(error.code).toBe("UNAVAILABLE");
		expect(appOf("blog")?.allowed_idps).toEqual([entra]);
	});

	test("going back to the default while the default has a vanished provider fails and keeps the application", async () => {
		const [entra, authentik] = [idOf("azureAD"), idOf("oidc")];
		await svc.setDefaultIdps([entra]);
		const view = await svc.addHostname(
			"blog",
			spec("blog", access({ idpIds: [authentik] })),
		);
		fake.idps.splice(
			fake.idps.findIndex((p) => p.id === entra),
			1,
		);
		const error = await svc
			.updateHostname({ id: view.id, access: access() })
			.catch((e) => e);
		expect(error.code).toBe("UNAVAILABLE");
		expect(error.message).toContain("Microsoft Entra ID");
		expect(appOf("blog")?.allowed_idps).toEqual([authentik]);
		const row = db.select().from(publicHostname).all()[0];
		expect(row?.access).toMatchObject({ idpIds: [authentik] });
	});

	test("a conflicting name that is taken over later gets the effective providers", async () => {
		const entra = idOf("azureAD");
		await svc.setDefaultIdps([entra]);
		const zone = fake.zones.get(BASE) as string;
		fake.records.set(zone, [
			{
				id: "aa11",
				type: "CNAME",
				name: `blog.${BASE}`,
				content: "elsewhere.test",
			},
		]);
		const conflict = await svc.addHostname("blog", spec("blog"));
		expect(conflict.dns).toBe("conflict");
		expect(fake.apps.size).toBe(0);
		const taken = await svc.takeOver(conflict.id);
		expect(taken.dns).toBe("ok");
		expect(appOf("blog")?.allowed_idps).toEqual([entra]);
	});
});

describe("reconcile and the login methods", () => {
	beforeEach(() => start());

	test("an application whose providers drifted (or were emptied = everyone) is repaired and audited", async () => {
		const entra = idOf("azureAD");
		await svc.setDefaultIdps([entra]);
		await svc.addHostname("blog", spec("blog"));
		const app = appOf("blog");
		if (!app) throw new Error("no app");
		app.allowed_idps = [];
		await svc.reconcile();
		expect(app.allowed_idps).toEqual([entra]);
		expect(
			audit.some((a) => a.startsWith("cloudflare.access.idps.repaired blog.")),
		).toBe(true);
		app.allowed_idps = [idOf("onetimepin"), entra];
		await svc.reconcile();
		expect(app.allowed_idps).toEqual([entra]);
	});

	test("a vanished default provider is reported per name and the application is not widened", async () => {
		const [entra, authentik] = [idOf("azureAD"), idOf("oidc")];
		await svc.setDefaultIdps([entra, authentik]);
		await svc.addHostname("blog", spec("blog"));
		fake.idps.splice(
			fake.idps.findIndex((p) => p.id === authentik),
			1,
		);
		await svc.reconcile();
		expect(appOf("blog")?.allowed_idps).toEqual([entra, authentik]);
		const items = svc.attention();
		const item = items.find((i) => i.id === "cloudflare-reconcile");
		expect(item?.detail).toContain(`blog.${BASE}`);
		expect(item?.detail).toContain("Authentik");
	});

	test("a missing DNS record of an Access name is not recreated while its login methods cannot be resolved", async () => {
		const entra = idOf("azureAD");
		await svc.setDefaultIdps([entra]);
		await svc.addHostname("blog", spec("blog"));
		fake.records.set(fake.zones.get(BASE) as string, []);
		fake.idps.splice(
			fake.idps.findIndex((p) => p.id === entra),
			1,
		);
		await svc.reconcile();
		expect(fake.records.get(fake.zones.get(BASE) as string)).toHaveLength(0);
	});
});

describe("the panel's hostname follows the same rule", () => {
	const PANEL = {
		enabled: true,
		label: "dev-host",
		zone: BASE,
		emails: ["owner@example.test"],
	};
	beforeEach(() => start());

	test("without a default or its own selection the panel cannot be published", async () => {
		const error = await svc.panel(PANEL).catch((e) => e);
		expect(error.code).toBe("FORBIDDEN");
		expect(error.message).toContain("login methods");
		expect(fake.apps.size).toBe(0);
	});

	test("it uses the default and follows a change of it", async () => {
		const [entra, authentik] = [idOf("azureAD"), idOf("oidc")];
		await svc.setDefaultIdps([entra]);
		const status = await svc.panel(PANEL);
		expect(status.panel.idpIds).toBeNull();
		expect(appOf("dev-host")?.allowed_idps).toEqual([entra]);
		await svc.setDefaultIdps([authentik]);
		expect(appOf("dev-host")?.allowed_idps).toEqual([authentik]);
	});

	test("its own selection is kept and does not follow the default", async () => {
		const [otp, entra] = [idOf("onetimepin"), idOf("azureAD")];
		await svc.setDefaultIdps([entra]);
		const status = await svc.panel({ ...PANEL, idpIds: [otp] });
		expect(status.panel.idpIds).toEqual([otp]);
		expect(appOf("dev-host")?.allowed_idps).toEqual([otp]);
		await svc.setDefaultIdps([idOf("oidc")]);
		expect(appOf("dev-host")?.allowed_idps).toEqual([otp]);
	});

	test("its own selection is enough when no default is chosen", async () => {
		const status = await svc.panel({ ...PANEL, idpIds: [idOf("oidc")] });
		expect(status.panel.enabled).toBe(true);
		expect(appOf("dev-host")?.allowed_idps).toEqual([idOf("oidc")]);
	});

	test("republishing with a provider that vanished fails before the published panel is taken down", async () => {
		const [entra, authentik] = [idOf("azureAD"), idOf("oidc")];
		await svc.setDefaultIdps([entra]);
		await svc.panel({ ...PANEL, idpIds: [authentik] });
		const app = appOf("dev-host");
		fake.idps.splice(
			fake.idps.findIndex((p) => p.id === authentik),
			1,
		);
		const error = await svc
			.panel({ ...PANEL, idpIds: [authentik] })
			.catch((e) => e);
		expect(error.code).toBe("UNAVAILABLE");
		expect(appOf("dev-host")).toBe(app);
		expect((await svc.status()).panel.enabled).toBe(true);
		expect(svc.panelGate()).not.toBeNull();
		expect(
			fake.records.get(fake.zones.get(BASE) as string)?.map((r) => r.name),
		).toContain(`dev-host.${BASE}`);
	});

	test("taking over a conflicting panel name creates its application and adopts the audience", async () => {
		await svc.setDefaultIdps([idOf("azureAD")]);
		fake.records.set(fake.zones.get(BASE) as string, [
			{
				id: "bb22",
				type: "CNAME",
				name: `dev-host.${BASE}`,
				content: "elsewhere.test",
			},
		]);
		const error = await svc.panel(PANEL).catch((e) => e);
		expect(error.code).toBe("CONFLICT");
		const row = db.select().from(publicHostname).all()[0];
		if (!row) throw new Error("no panel row");
		await svc.takeOver(row.id);
		const app = appOf("dev-host");
		expect(app?.allowed_idps).toEqual([idOf("azureAD")]);
		expect(secrets.get("cloudflare/panel-aud")?.reveal()).toBe(app?.aud);
	});

	test("an application that is created again keeps the gate working: the panel's audience follows", async () => {
		const [entra, authentik] = [idOf("azureAD"), idOf("oidc")];
		await svc.setDefaultIdps([entra]);
		await svc.panel(PANEL);
		const old = appOf("dev-host");
		if (!old) throw new Error("no panel app");
		fake.apps.delete(old.id);
		await svc.setDefaultIdps([authentik]);
		const fresh = appOf("dev-host");
		expect(fresh?.id).not.toBe(old.id);
		expect(fresh?.allowed_idps).toEqual([authentik]);
		expect(svc.panelGate()?.aud).toBe(fresh?.aud);
		// a restart reads it from the vault
		const restarted = build();
		expect(restarted.panelGate()?.aud).toBe(fresh?.aud);
		restarted.stop();
		// the same through the reconcile repair
		const second = appOf("dev-host");
		if (!second) throw new Error("no panel app");
		fake.apps.delete(second.id);
		await svc.reconcile();
		const third = appOf("dev-host");
		expect(third?.id).not.toBe(second.id);
		expect(svc.panelGate()?.aud).toBe(third?.aud);
	});
});

describe("status when the providers cannot be fetched", () => {
	test("status does not throw, says the login methods are not chosen and asks Cloudflare once a minute at most", async () => {
		await start("otp");
		// an install from before login methods: no idps in the stored row, so the cache is empty
		const row = db
			.select()
			.from(setting)
			.where(eq(setting.key, "cloudflare"))
			.get();
		const old: Record<string, unknown> = {
			...(row?.value as Record<string, unknown>),
		};
		delete old.idps;
		db.update(setting)
			.set({ value: old })
			.where(eq(setting.key, "cloudflare"))
			.run();
		for (let i = 0; i < 12; i++)
			fake.failNext.push({ method: "GET", path: "/access/identity_providers" });
		const calls = () =>
			fake.requests.filter((r) => r.path.includes("/identity_providers"))
				.length;
		const before = calls();
		const first = await svc.status();
		expect(first.access.idps).toMatchObject({ known: null, defaultIds: [] });
		expect(first.panel.gate.reason).toContain("login methods");
		const afterFirst = calls();
		expect(afterFirst).toBeGreaterThan(before);
		await svc.status();
		await svc.status();
		expect(calls()).toBe(afterFirst);
	});
});

describe("the token cannot read the identity providers", () => {
	test("the page gets the clear missing-permission sentence", async () => {
		fake = await startFakeCloudflare({
			zones: [BASE],
			tokens: { [TOKEN]: { accessOrgRead: false } },
			idps: "full",
		});
		db = openDb(":memory:");
		runMigrations(db);
		secrets = new SecretStore(db, randomBytes(32), () => now);
		audit = [];
		svc = build();
		await svc.setToken(TOKEN);
		const error = await svc.identityProviders().catch((e) => e);
		expect(error.code).toBe("FORBIDDEN");
		expect(error.message).toContain(
			"Account > Access: Organizations, Identity Providers, and Groups: Read",
		);
	});
});
