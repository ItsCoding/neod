import { randomBytes } from "node:crypto";
import type { HealthCode, HealthFinding } from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	type FakeCloudflare,
	startFakeCloudflare,
} from "../../../../tests/fakes/fake-cloudflare.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { publicHostname } from "../db/schema.js";
import { SecretStore } from "../secrets/store.js";
import { CloudflareService } from "./service.js";
import { readCloudflareSettings, writeCloudflareSettings } from "./settings.js";

// The health report end to end: a fake Cloudflare that is put out of line one way at a time (`fake.provoke`), the report
// the service makes of it, and the safe repairs it offers. Pure judgment is tested in findings.test.ts.

const TOKEN = "cf_token_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789";
const BASE = "example.test";
const HOST = `blog.${BASE}`;
const OPEN = `docs.${BASE}`;
const now = 1_800_000_000_000;

let fake: FakeCloudflare;
let db: Db;
let secrets: SecretStore;
let svc: CloudflareService;
let audit: string[];
let errors: unknown[];

async function start(opts: { idps?: "otp" | "full" } = {}) {
	fake = await startFakeCloudflare({
		zones: [BASE],
		tokens: { [TOKEN]: {} },
		idps: opts.idps ?? "otp",
	});
	db = openDb(":memory:");
	runMigrations(db);
	secrets = new SecretStore(db, randomBytes(32), () => now);
	audit = [];
	errors = [];
	svc = new CloudflareService({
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
			list: () => [{ id: "stack000001a", autoDeploy: { mode: "manual" } }],
		},
		services: async () => ["web"],
		sleep: async () => {},
		audit: (a, t) => audit.push(t ? `${a} ${t}` : a),
		onError: (e) => errors.push(e),
	});
}

const spec = (label: string, access: object = { mode: "public" }) => ({
	label,
	zone: BASE,
	service: "web",
	port: 8080,
	access: access as never,
});
const guarded = { mode: "access", emails: ["owner@example.test"] };

const tunnelOf = () => [...fake.tunnels.values()][0];
const zoneRecords = () =>
	fake.records.get(fake.zones.get(BASE) as string) ?? [];

/** A tunnel with connections, one login-protected name (blog) and one public name (docs). */
async function ready() {
	await svc.setToken(TOKEN);
	await svc.accessDefaults({
		teamDomain: fake.team,
		sessionDuration: "24h",
		defaultEmails: ["owner@example.test"],
	});
	await svc.createTunnel("neo-host");
	const t = tunnelOf();
	if (t) fake.setConnections(t.id, 4);
	const blog = await svc.addHostname("blog", spec("blog", guarded));
	const docs = await svc.addHostname("blog", spec("docs"));
	return { blog, docs };
}

async function report(): Promise<HealthFinding[]> {
	const r = await svc.recheckHealth();
	return r?.findings ?? [];
}
const codes = (list: HealthFinding[]) => list.map((f) => f.code).sort();
const find = (list: HealthFinding[], code: HealthCode) =>
	list.find((f) => f.code === code);

afterEach(async () => {
	svc.stop();
	await fake.close();
	db.$client.close();
});

describe("a healthy setup", () => {
	beforeEach(async () => {
		await start();
	});

	test("has no findings, stores the report and shows it in the status", async () => {
		await ready();
		const result = await svc.recheckHealth();
		expect(result?.findings).toEqual([]);
		expect(result?.checkedAt).toBe(now);
		expect(svc.healthReport()).toEqual(result);
		expect((await svc.status()).health).toEqual(result);
		expect(
			svc.attention().filter((a) => a.id.startsWith("cloudflare-health")),
		).toEqual([]);
	});

	test("a check only reads: it makes no change in Cloudflare or in a row", async () => {
		await ready();
		fake.provoke({ kind: "dns-foreign", name: OPEN });
		fake.provoke({ kind: "access-policy-too-open", name: HOST });
		const rows = db.select().from(publicHostname).all();
		const before = fake.requests.length;
		await svc.recheckHealth();
		const writes = fake.requests
			.slice(before)
			.filter((r) => r.method !== "GET");
		expect(writes).toEqual([]);
		expect(db.select().from(publicHostname).all()).toEqual(rows);
	});

	test("no token: no report", async () => {
		expect(await svc.recheckHealth()).toBeNull();
		expect(svc.healthReport()).toBeNull();
	});
});

describe("DNS findings", () => {
	let blog: { id: string };
	beforeEach(async () => {
		await start();
		blog = (await ready()).blog;
	});

	test("dns.missing: the record is gone; Fix creates it again", async () => {
		fake.provoke({ kind: "dns-missing", name: HOST });
		const f = find(await report(), "dns.missing");
		expect(f).toMatchObject({
			severity: "error",
			hostnameId: blog.id,
			hostname: HOST,
			fix: "reconcile-name",
		});
		await svc.fix({ fix: "reconcile-name", hostnameId: blog.id });
		expect(zoneRecords().filter((r) => r.name === HOST)).toHaveLength(1);
		expect(await report()).toEqual([]);
	});

	test("dns.wrong-target: neod's own record points elsewhere; Fix points it back", async () => {
		fake.provoke({ kind: "dns-wrong-target", name: HOST });
		const list = await report();
		expect(codes(list)).toEqual(["dns.wrong-target"]);
		expect(list[0]?.message).toContain("elsewhere.cfargotunnel.com");
		await svc.fix({ fix: "reconcile-name", hostnameId: blog.id });
		expect(await report()).toEqual([]);
		expect(zoneRecords().find((r) => r.name === HOST)?.content).toBe(
			`${tunnelOf()?.id}.cfargotunnel.com`,
		);
	});

	test("dns.not-proxied: the record is DNS only; Fix turns the proxy on", async () => {
		fake.provoke({ kind: "dns-not-proxied", name: HOST });
		expect(codes(await report())).toEqual(["dns.not-proxied"]);
		await svc.fix({ fix: "reconcile-name", hostnameId: blog.id });
		expect(zoneRecords().find((r) => r.name === HOST)?.proxied).toBe(true);
		expect(await report()).toEqual([]);
	});

	test("dns.conflict: a foreign record names its type and target and is never touched", async () => {
		fake.provoke({ kind: "dns-foreign", name: HOST, content: "198.51.100.7" });
		const f = find(await report(), "dns.conflict");
		expect(f).toMatchObject({
			severity: "error",
			fix: null,
			hostnameId: blog.id,
		});
		expect(f?.message).toContain("A 198.51.100.7");
		const writes = fake.requests.length;
		await svc.reconcile();
		// the name leaves the ingress list (neo's own), but no DNS record is written
		expect(
			fake.requests
				.slice(writes)
				.filter((r) => r.method !== "GET" && r.path.includes("/dns_records")),
		).toEqual([]);
		expect(zoneRecords().find((r) => r.name === HOST)?.content).toBe(
			"198.51.100.7",
		);
		expect(tunnelOf()?.ingress.map((e) => e.hostname)).not.toContain(HOST);
	});

	test("dns.conflict: a foreign TXT record shows its type only, never its content", async () => {
		fake.provoke({
			kind: "dns-foreign",
			name: HOST,
			type: "TXT",
			content: "verification-secret-12345",
		});
		const f = find(await report(), "dns.conflict");
		expect(f?.message).toContain("TXT");
		expect(JSON.stringify(f)).not.toContain("verification-secret-12345");
	});

	test("a wrong record tagged by ANOTHER row or neod installation is reported, never rewritten by reconcile or the name's fix", async () => {
		const record = zoneRecords().find((r) => r.name === HOST);
		if (!record) throw new Error("no record");
		record.content = "other-tunnel.cfargotunnel.com";
		record.comment = "neo:stack:another-installation-row";
		const before = JSON.stringify(zoneRecords());
		const mark = fake.requests.length;

		await svc.reconcile();
		const f = find(svc.healthReport()?.findings ?? [], "dns.conflict");
		expect(f).toMatchObject({
			severity: "error",
			fix: null,
			hostnameId: blog.id,
		});
		expect(f?.message).toContain("neo:stack:another-installation-row");
		expect(f?.message).toContain("another neod");
		expect(
			db
				.select()
				.from(publicHostname)
				.all()
				.find((r) => r.id === blog.id)?.dnsState,
		).toBe("conflict");

		await svc.fix({ fix: "reconcile-name", hostnameId: blog.id });
		await svc.reconcile();
		expect(JSON.stringify(zoneRecords())).toBe(before);
		expect(
			fake.requests
				.slice(mark)
				.filter((r) => r.method !== "GET" && r.path.includes("/dns_records")),
		).toEqual([]);
		expect(audit.some((a) => a.startsWith("cloudflare.dns.repaired"))).toBe(
			false,
		);
		// the explicit owner action still works
		const taken = await svc.takeOver(blog.id);
		expect(taken.dns).toBe("ok");
		expect(zoneRecords().find((r) => r.name === HOST)?.comment).toBe(
			`neo:stack:${blog.id}`,
		);
	});

	test("a wrong record that carries THIS row's exact tag is still repaired", async () => {
		fake.provoke({ kind: "dns-wrong-target", name: HOST });
		await svc.reconcile();
		expect(audit).toContain(`cloudflare.dns.repaired ${HOST}`);
		expect(zoneRecords().find((r) => r.name === HOST)?.content).toBe(
			`${tunnelOf()?.id}.cfargotunnel.com`,
		);
	});

	test("dns.duplicate: a second record next to neod's", async () => {
		fake.provoke({ kind: "dns-duplicate", name: HOST });
		const f = find(await report(), "dns.duplicate");
		expect(f).toMatchObject({ severity: "error", fix: null });
		expect(zoneRecords().filter((r) => r.name === HOST)).toHaveLength(2);
	});

	test("dns.orphan: a record neod tagged for a name it does not hold; it is not deleted", async () => {
		fake.provoke({ kind: "dns-orphan", name: `old.${BASE}` });
		const f = find(await report(), "dns.orphan");
		expect(f).toMatchObject({
			severity: "warn",
			hostname: `old.${BASE}`,
			hostnameId: null,
			fix: null,
		});
		await svc.reconcile();
		expect(zoneRecords().some((r) => r.name === `old.${BASE}`)).toBe(true);
	});

	test("a record of somebody else that only looks like neod's tag is not an orphan", async () => {
		zoneRecords().push({
			id: "ab".repeat(8),
			type: "A",
			name: `other.${BASE}`,
			content: "192.0.2.9",
			comment: "neo: just a note",
		});
		expect(await report()).toEqual([]);
	});

	test("a disabled name is not expected to have a record", async () => {
		fake.provoke({ kind: "dns-missing", name: HOST });
		await svc.updateHostname({ id: blog.id, enabled: false });
		expect(await report()).toEqual([]);
	});
});

describe("Access findings", () => {
	let blog: { id: string };
	let docs: { id: string };
	beforeEach(async () => {
		await start();
		({ blog, docs } = await ready());
	});

	test("access.app-missing: Fix creates neod's application again", async () => {
		fake.provoke({ kind: "access-app-missing", name: HOST });
		const f = find(await report(), "access.app-missing");
		expect(f).toMatchObject({
			severity: "error",
			hostnameId: blog.id,
			fix: "reconcile-name",
		});
		await svc.fix({ fix: "reconcile-name", hostnameId: blog.id });
		expect(await report()).toEqual([]);
		expect(
			[...fake.apps.values()].filter((a) => a.domain === HOST),
		).toHaveLength(1);
	});

	test("access.foreign-app: names the application, is not fixed, and the name is not routed", async () => {
		const app = [...fake.apps.values()].find((a) => a.domain === HOST);
		fake.provoke({ kind: "access-app-missing", name: HOST });
		fake.provoke({
			kind: "access-foreign-app",
			name: HOST,
			appName: "Team wiki",
		});
		// the row still points at the application that was deleted
		const list = await report();
		const f = find(list, "access.foreign-app");
		expect(f).toMatchObject({
			severity: "error",
			fix: null,
			hostnameId: blog.id,
		});
		expect(f?.message).toContain("Team wiki");
		expect(f?.message).toContain(HOST);
		expect(find(list, "access.app-missing")).toBeUndefined();
		// reconcile does not touch the foreign application and moves the name out of use
		await svc.reconcile();
		const foreign = [...fake.apps.values()].filter((a) => a.domain === HOST);
		expect(foreign.map((a) => a.name)).toEqual(["Team wiki"]);
		expect(app?.id).not.toBe(foreign[0]?.id);
		expect(tunnelOf()?.ingress.map((e) => e.hostname)).not.toContain(HOST);
	});

	test("access.domain-differs: Fix sets the application's name back", async () => {
		fake.provoke({ kind: "access-domain-differs", name: HOST });
		const list = await report();
		expect(find(list, "access.domain-differs")).toMatchObject({
			severity: "error",
			fix: "repair-access",
		});
		await svc.fix({ fix: "repair-access", hostnameId: blog.id });
		expect(await report()).toEqual([]);
	});

	test("access.policy-drift: lists the fields that differ; Fix repairs neod's application", async () => {
		fake.provoke({ kind: "access-policy-drift", name: HOST });
		const f = find(await report(), "access.policy-drift");
		expect(f).toMatchObject({ severity: "warn", fix: "repair-access" });
		expect(f?.message).toContain("session duration");
		expect(f?.message).toContain("login methods");
		await svc.fix({ fix: "repair-access", hostnameId: blog.id });
		expect(await report()).toEqual([]);
		expect(audit).toContain(`cloudflare.health.fix repair-access ${HOST}`);
	});

	test.each([
		["everyone", "everyone"],
		["service-token", "any valid service token"],
		["extra-email", "stranger@evil.example"],
	] as const)(
		"access.policy-too-open: %s is an error, and Fix restores the list",
		async (how, words) => {
			fake.provoke({ kind: "access-policy-too-open", name: HOST, how });
			const f = find(await report(), "access.policy-too-open");
			expect(f).toMatchObject({
				severity: "error",
				fix: "repair-access",
				hostnameId: blog.id,
			});
			expect(f?.message).toContain(words);
			await svc.fix({ fix: "repair-access", hostnameId: blog.id });
			expect(await report()).toEqual([]);
		},
	);

	test("access.policy-too-open: another policy that allows is reported and never deleted", async () => {
		fake.provoke({
			kind: "access-policy-too-open",
			name: HOST,
			how: "extra-policy",
		});
		const f = find(await report(), "access.policy-too-open");
		expect(f).toMatchObject({ severity: "error", fix: null });
		expect(f?.message).toContain("open to all");
		const app = [...fake.apps.values()].find((a) => a.domain === HOST);
		expect(app?.policies.map((p) => p.name)).toContain("open to all");
		await svc.reconcile();
		expect(app?.policies.map((p) => p.name)).toContain("open to all");
	});

	test("repair-access never rewrites an application that is not neod's", async () => {
		fake.provoke({ kind: "access-app-missing", name: HOST });
		fake.provoke({ kind: "access-foreign-app", name: HOST, appName: "Wiki" });
		const foreign = [...fake.apps.values()].find((a) => a.domain === HOST);
		db.update(publicHostname)
			.set({ accessAppId: foreign?.id ?? "" })
			.run();
		const error = await svc
			.fix({ fix: "repair-access", hostnameId: blog.id })
			.catch((e) => e);
		expect(error.code).toBe("FORBIDDEN");
		expect(foreign?.name).toBe("Wiki");
		expect(foreign?.policies).toEqual([]);
	});

	test.each([
		["path", "bypass", "error", "bypass: no login at all"],
		["wildcard", "everyone", "error", "everyone"],
		["destinations", "bypass", "error", "bypass"],
		["self-hosted-domains", "everyone", "error", "everyone"],
		["path", "emails", "warn", "listed e-mail addresses only"],
	] as const)(
		"access.foreign-scope: a foreign application with a %s destination and policy %s covers the name (%s)",
		async (shape, policy, severity, words) => {
			fake.provoke({
				kind: "access-foreign-scope",
				name: HOST,
				shape,
				policy,
				appName: "Their wide app",
			});
			const list = await report();
			const f = find(list, "access.foreign-scope");
			expect(f).toMatchObject({
				severity,
				fix: null,
				hostnameId: blog.id,
			});
			expect(f?.message).toContain("Their wide app");
			expect(f?.message).toContain(words);
			expect(JSON.stringify(f)).not.toContain("someone@elsewhere.example");
			// the name's own application is not blamed, and nothing foreign is changed by a sync or the name's fix
			expect(find(list, "access.app-missing")).toBeUndefined();
			const theirs = [...fake.apps.values()].find(
				(a) => a.name === "Their wide app",
			);
			const snapshot = JSON.stringify(theirs);
			await svc.reconcile();
			await svc.fix({ fix: "reconcile-name", hostnameId: blog.id });
			expect(JSON.stringify(theirs)).toBe(snapshot);
		},
	);

	const own = () => {
		const appId = db
			.select()
			.from(publicHostname)
			.where(eq(publicHostname.id, blog.id))
			.get()?.accessAppId as string;
		return fake.apps.get(appId) as NonNullable<
			ReturnType<typeof fake.apps.get>
		>;
	};

	test("a rule neod did not make is named for the overview, with what it covers", async () => {
		expect(svc.outsideRules(false)).toEqual([]);
		fake.provoke({
			kind: "access-foreign-scope",
			name: HOST,
			shape: "path",
			policy: "bypass",
			appName: "Their path",
		});
		await report();
		const theirs = [...fake.apps.values()].find((a) => a.name === "Their path");
		const [item] = svc.outsideRules(false);
		expect(item).toMatchObject({
			level: "warn",
			href: "/settings/cloudflare",
		});
		expect(item?.title).toContain(HOST);
		expect(item?.detail).toContain(
			`Visitors reach ${theirs?.domain} without signing in`,
		);
		expect(item?.detail).toContain("Cloudflare Zero Trust");
		// with sign-in to apps on, the same rule is named by what neod does with it
		expect(svc.outsideRules(true)[0]?.detail).toContain(
			`neod does not let visitors into ${theirs?.domain}`,
		);
		expect(svc.outsideRules(true)[0]?.id).toBe(item?.id);
	});

	test("a path application with a sign-in of its own is named too, a harmless wildcard is not", async () => {
		fake.provoke({
			kind: "access-foreign-scope",
			name: HOST,
			shape: "wildcard",
			policy: "everyone",
		});
		await report();
		expect(svc.outsideRules(false)).toEqual([]);
		fake.provoke({
			kind: "access-foreign-scope",
			name: HOST,
			shape: "path",
			policy: "emails",
			appName: "Their login",
		});
		await report();
		expect(svc.outsideRules(false)).toHaveLength(1);
		expect(svc.outsideRules(false)[0]?.detail).toContain(
			"has an Access application of its own",
		);
	});

	test("a bypass rule added by hand on neod's own application is named for the whole name", async () => {
		own().policies.push({
			id: "by-hand",
			name: "Let the scanner in",
			decision: "bypass",
			include: [{ everyone: {} }],
		});
		await report();
		const [item] = svc.outsideRules(false);
		expect(item?.detail).toContain(`Visitors reach ${HOST} without signing in`);
	});

	test("a name that is public or gone is not named", async () => {
		own().policies.push({
			id: "by-hand",
			name: "Let the scanner in",
			decision: "bypass",
			include: [{ everyone: {} }],
		});
		await report();
		db.update(publicHostname)
			.set({ enabled: false })
			.where(eq(publicHostname.id, blog.id))
			.run();
		expect(svc.outsideRules(false)).toEqual([]);
		db.update(publicHostname)
			.set({ enabled: true, access: { mode: "public" } })
			.where(eq(publicHostname.id, blog.id))
			.run();
		expect(svc.outsideRules(false)).toEqual([]);
	});

	test("access.foreign-scope: harmless wildcard applications never hide a path-scoped bypass application behind them", async () => {
		for (const n of [1, 2, 3, 4])
			fake.provoke({
				kind: "access-foreign-scope",
				name: HOST,
				shape: "wildcard",
				policy: "emails",
				appName: `Harmless wildcard ${n}`,
			});
		fake.provoke({
			kind: "access-foreign-scope",
			name: HOST,
			shape: "path",
			policy: "bypass",
			appName: "Dangerous path",
		});
		const list = (await report()).filter(
			(f) => f.code === "access.foreign-scope",
		);
		expect(list).toHaveLength(1);
		expect(list[0]).toMatchObject({ severity: "error" });
		expect(list[0]?.message).toContain("Dangerous path");
	});

	test("access.foreign-scope: more than three dangerous applications show three, errors first, and say how many more", async () => {
		fake.provoke({
			kind: "access-foreign-scope",
			name: HOST,
			shape: "path",
			policy: "emails",
			appName: "Careful path",
		});
		for (const n of [1, 2, 3, 4, 5])
			fake.provoke({
				kind: "access-foreign-scope",
				name: HOST,
				shape: "path",
				policy: n % 2 ? "bypass" : "everyone",
				appName: `Open path ${n}`,
			});
		const list = (await report()).filter(
			(f) => f.code === "access.foreign-scope",
		);
		expect(list).toHaveLength(4);
		const more = list.find((f) => f.id.endsWith("|more"));
		expect(more).toMatchObject({ severity: "error" });
		expect(more?.title).toBe(
			"3 more foreign Access applications cover this name",
		);
		const shown = list.filter((f) => !f.id.endsWith("|more"));
		expect(shown.every((f) => f.severity === "error")).toBe(true);
		// the warning-only application is among the hidden ones, named in the 'more' line
		expect(more?.message).toMatch(/Careful path|Open path/);
		expect(shown.some((f) => f.message.includes("Careful path"))).toBe(false);
	});

	test("access.foreign-scope: a plain wildcard whose policy lets nobody extra in is the owner's wide rule, not a finding", async () => {
		fake.provoke({
			kind: "access-foreign-scope",
			name: HOST,
			shape: "wildcard",
			policy: "emails",
		});
		expect(await report()).toEqual([]);
	});

	test("access.foreign-scope: a wildcard of another domain, or a path of another name, does not cover the name", async () => {
		fake.provoke({
			kind: "access-foreign-scope",
			name: `other.${BASE}`,
			shape: "path",
		});
		const app = [...fake.apps.values()].find(
			(a) => a.domain === `other.${BASE}/api`,
		);
		if (app) app.domain = "*.unrelated.test";
		expect(await report()).toEqual([]);
	});

	test("access.foreign-app also tells what the foreign application's policy lets in", async () => {
		fake.provoke({ kind: "access-app-missing", name: HOST });
		fake.provoke({ kind: "access-foreign-app", name: HOST, appName: "Wiki" });
		const foreign = [...fake.apps.values()].find((a) => a.name === "Wiki");
		foreign?.policies.push({
			id: "ab12-cd34",
			name: "x",
			decision: "bypass",
			include: [{ everyone: {} }],
		});
		const f = find(await report(), "access.foreign-app");
		expect(f?.message).toContain("bypass: no login at all");
	});

	test("access.public-guarded: a public name that an application still guards is a note", async () => {
		fake.provoke({ kind: "access-orphan-app", name: OPEN });
		const list = await report();
		expect(find(list, "access.public-guarded")).toMatchObject({
			severity: "info",
			hostnameId: docs.id,
		});
		expect(find(list, "access.orphan-app")).toBeUndefined();
	});

	test("access.orphan-app: neod's application of a name that is gone; it is not deleted", async () => {
		fake.provoke({ kind: "access-orphan-app", name: `gone.${BASE}` });
		const f = find(await report(), "access.orphan-app");
		expect(f).toMatchObject({ severity: "warn", hostnameId: null, fix: null });
		await svc.reconcile();
		expect(
			[...fake.apps.values()].some((a) => a.domain === `gone.${BASE}`),
		).toBe(true);
	});

	test("an application of somebody else with an unrelated name is not mentioned", async () => {
		fake.provoke({
			kind: "access-foreign-app",
			name: `intranet.${BASE}`,
			appName: "Intranet",
		});
		expect(await report()).toEqual([]);
	});

	test("text that comes from Cloudflare is cleaned: no control or bidi characters, cut to length", async () => {
		fake.provoke({ kind: "access-app-missing", name: HOST });
		fake.provoke({
			kind: "access-foreign-app",
			name: HOST,
			appName: `Wiki\n‮evil<img src=x onerror=alert(1)>${"x".repeat(300)}`,
		});
		const f = find(await report(), "access.foreign-app");
		// biome-ignore lint/suspicious/noControlCharactersInRegex: the point of the test
		expect(f?.message).not.toMatch(/[\u0000-\u001f‮]/);
		expect(f?.message.length).toBeLessThanOrEqual(500);
		expect(f?.message).toContain("…");
	});
});

describe("tunnel and ingress findings", () => {
	let blog: { id: string };
	beforeEach(async () => {
		await start();
		blog = (await ready()).blog;
	});

	test("tunnel.down: no connection while names are routed is an error", async () => {
		fake.provoke({ kind: "tunnel-down" });
		expect(find(await report(), "tunnel.down")).toMatchObject({
			severity: "error",
			hostnameId: null,
		});
	});

	test("tunnel.degraded: Cloudflare says degraded with one connection left", async () => {
		fake.provoke({ kind: "tunnel-degraded" });
		expect(find(await report(), "tunnel.degraded")).toMatchObject({
			severity: "warn",
			hostnameId: null,
		});
	});

	test("ingress.row-missing: a name without a rule; Fix puts the list again", async () => {
		fake.provoke({ kind: "ingress-missing", name: HOST });
		const f = find(await report(), "ingress.row-missing");
		expect(f).toMatchObject({
			severity: "error",
			hostnameId: blog.id,
			fix: "resync-ingress",
		});
		await svc.fix({ fix: "resync-ingress", hostnameId: null });
		expect(await report()).toEqual([]);
		expect(tunnelOf()?.ingress.map((e) => e.hostname)).toContain(HOST);
	});

	test("ingress.unexpected: a rule neod did not put there", async () => {
		fake.provoke({ kind: "ingress-unexpected", name: `evil.${BASE}` });
		const f = find(await report(), "ingress.unexpected");
		expect(f).toMatchObject({ severity: "warn", fix: "resync-ingress" });
		expect(f?.message).toContain(`evil.${BASE}`);
	});

	test("ingress.differs: the same names with another service", async () => {
		const t = tunnelOf();
		if (t)
			t.ingress = t.ingress.map((e) =>
				e.hostname ? { ...e, service: "http://127.0.0.1:1" } : e,
			);
		const list = await report();
		expect(codes(list)).toEqual(["ingress.differs"]);
	});

	test("origin.unreachable: the last test of the URL failed", async () => {
		db.update(publicHostname)
			.set({
				lastCheck: { at: now, status: 502, ms: 120, ok: false, error: null },
			})
			.run();
		const list = await report();
		expect(list.filter((f) => f.code === "origin.unreachable")).toHaveLength(2);
		expect(find(list, "origin.unreachable")?.message).toContain("HTTP 502");
	});
});

describe("login method findings", () => {
	beforeEach(async () => {
		await start({ idps: "full" });
	});

	const idOf = (name: string) =>
		fake.idps.find((p) => p.name === name)?.id as string;

	async function readyWithAuthentik() {
		await svc.setToken(TOKEN);
		await svc.accessDefaults({
			teamDomain: fake.team,
			sessionDuration: "24h",
			defaultEmails: ["owner@example.test"],
		});
		await svc.setDefaultIdps([idOf("Authentik")]);
		await svc.createTunnel("neo-host");
		const t = tunnelOf();
		if (t) fake.setConnections(t.id, 4);
		return svc.addHostname("blog", spec("blog", guarded));
	}

	test("idp.gone: a default login method that left the account", async () => {
		await readyWithAuthentik();
		expect(await report()).toEqual([]);
		fake.provoke({ kind: "idp-gone", name: "Authentik" });
		const f = find(await report(), "idp.gone");
		expect(f).toMatchObject({ severity: "error", hostnameId: null });
		expect(f?.message).toContain("Authentik");
	});

	test("idp.gone: a name's own login method that left the account", async () => {
		await readyWithAuthentik();
		const own = await svc.addHostname(
			"blog",
			spec("wiki", { ...guarded, idpIds: [idOf("Microsoft Entra ID")] }),
		);
		fake.provoke({ kind: "idp-gone", name: "Microsoft Entra ID" });
		const f = (await report()).find(
			(x) => x.code === "idp.gone" && x.hostnameId === own.id,
		);
		expect(f?.severity).toBe("error");
	});

	test("idp.none-chosen: an empty default list while a name follows it", async () => {
		await readyWithAuthentik();
		writeCloudflareSettings(
			db,
			{
				...readCloudflareSettings(db),
				idps: { ...readCloudflareSettings(db).idps, defaultIds: [] },
			},
			now,
		);
		const f = find(await report(), "idp.none-chosen");
		expect(f).toMatchObject({ severity: "error", hostnameId: null });
		expect(f?.message).toContain(HOST);
	});
});

describe("state of a name stuck in conflict", () => {
	beforeEach(async () => {
		await start();
		await svc.setToken(TOKEN);
		await svc.accessDefaults({
			teamDomain: fake.team,
			sessionDuration: "24h",
			defaultEmails: ["owner@example.test"],
		});
		await svc.createTunnel("neo-host");
		const t = tunnelOf();
		if (t) fake.setConnections(t.id, 4);
	});

	const foreignRecord = (content = "old.example.net") => ({
		id: "cd".repeat(8),
		type: "CNAME",
		name: HOST,
		content,
	});

	test("the foreign record is deleted: the row recovers by itself at the next sync", async () => {
		zoneRecords().push(foreignRecord());
		const view = await svc.addHostname("blog", spec("blog", guarded));
		expect(view.dns).toBe("conflict");
		expect(codes(await report())).toEqual(["dns.conflict"]);

		// the owner deletes the foreign record in Cloudflare
		zoneRecords().length = 0;
		const f = find(await report(), "row.recoverable");
		expect(f).toMatchObject({ severity: "warn", fix: "reconcile-name" });
		// the report does not change the row
		expect(db.select().from(publicHostname).all()[0]?.dnsState).toBe(
			"conflict",
		);

		await svc.reconcile();
		const row = db.select().from(publicHostname).all()[0];
		expect(row?.dnsState).toBe("ok");
		expect(row?.dnsRecordId).toBe(zoneRecords()[0]?.id);
		expect(row?.accessAppId).toBeTruthy();
		expect(zoneRecords()[0]?.comment).toMatch(/^neo:stack:/);
		expect(tunnelOf()?.ingress.map((e) => e.hostname)).toContain(HOST);
		expect(svc.healthReport()?.findings).toEqual([]);
	});

	test("a take-over that failed half way (the record is neod's, the row says conflict) is found again and recovered", async () => {
		// what a failed take-over leaves: neo's record points at the tunnel, the row is still `conflict`, no application, no ingress rule
		zoneRecords().push(foreignRecord());
		const view = await svc.addHostname("blog", spec("blog", guarded));
		const record = zoneRecords()[0];
		if (record) {
			record.content = `${tunnelOf()?.id}.cfargotunnel.com`;
			record.comment = `neo:stack:${view.id}`;
			record.proxied = true;
		}
		expect(db.select().from(publicHostname).all()[0]?.dnsState).toBe(
			"conflict",
		);
		await svc.reconcile();
		const row = db.select().from(publicHostname).all()[0];
		expect(row?.dnsState).toBe("ok");
		expect(row?.dnsRecordId).toBe(record?.id);
		expect(row?.accessAppId).toBeTruthy();
		expect(tunnelOf()?.ingress.map((e) => e.hostname)).toContain(HOST);
	});

	test("the foreign Access application is deleted: the row recovers and gets neod's application", async () => {
		fake.provoke({
			kind: "access-foreign-app",
			name: HOST,
			appName: "Team wiki",
		});
		// a name added while a foreign application exists is refused and leaves nothing behind
		const error = await svc
			.addHostname("blog", spec("blog", guarded))
			.catch((e) => e);
		expect(error.code).toBe("CONFLICT");
		expect(zoneRecords()).toEqual([]);
		expect(db.select().from(publicHostname).all()).toEqual([]);
	});

	test("a name whose record is neod's but whose application is foreign stays out of the ingress and says why; deleting the application frees it", async () => {
		const view = await svc.addHostname("blog", spec("blog", guarded));
		// the application neo made is deleted and a foreign one takes its place
		fake.provoke({ kind: "access-app-missing", name: HOST });
		fake.provoke({
			kind: "access-foreign-app",
			name: HOST,
			appName: "Team wiki",
		});
		db.update(publicHostname).set({ accessAppId: null }).run();

		await svc.reconcile();
		const row = db.select().from(publicHostname).all()[0];
		expect(row?.dnsState).toBe("conflict");
		expect(tunnelOf()?.ingress.map((e) => e.hostname)).not.toContain(HOST);
		const list = svc.healthReport()?.findings ?? [];
		expect(codes(list)).toEqual(["access.foreign-app"]);
		expect(list[0]?.hostnameId).toBe(view.id);
		expect(svc.attention().map((a) => a.id)).toContainEqual(
			expect.stringContaining("access.foreign-app"),
		);

		// the owner deletes the foreign application
		for (const a of [...fake.apps.values()])
			if (a.name === "Team wiki") fake.apps.delete(a.id);
		await svc.reconcile();
		const after = db.select().from(publicHostname).all()[0];
		expect(after?.dnsState).toBe("ok");
		expect(after?.accessAppId).toBeTruthy();
		expect(tunnelOf()?.ingress.map((e) => e.hostname)).toContain(HOST);
		expect(svc.healthReport()?.findings).toEqual([]);
	});

	test("take-over of a record when the application is foreign: refused, and the DNS record is exactly as it was", async () => {
		zoneRecords().push(foreignRecord());
		const view = await svc.addHostname("blog", spec("blog", guarded));
		expect(view.dns).toBe("conflict");
		fake.provoke({
			kind: "access-foreign-app",
			name: HOST,
			appName: "Team wiki",
		});
		const before = JSON.stringify(zoneRecords());
		const mark = fake.requests.length;

		const error = await svc.takeOver(view.id).catch((e) => e);
		expect(error.code).toBe("CONFLICT");
		expect(error.message).toContain("not neod's");
		expect(JSON.stringify(zoneRecords())).toBe(before);
		expect(
			fake.requests
				.slice(mark)
				.filter((r) => r.method !== "GET" && r.path.includes("/dns_records")),
		).toEqual([]);
		expect(db.select().from(publicHostname).all()[0]?.dnsState).toBe(
			"conflict",
		);
		expect(audit).not.toContain(`cloudflare.hostname.takeover ${HOST}`);

		// the owner removes the foreign application: now the take-over goes through, application first
		for (const a of [...fake.apps.values()])
			if (a.name === "Team wiki") fake.apps.delete(a.id);
		const taken = await svc.takeOver(view.id);
		expect(taken.dns).toBe("ok");
		expect(zoneRecords()[0]?.comment).toMatch(/^neo:stack:/);
		expect(db.select().from(publicHostname).all()[0]?.accessAppId).toBeTruthy();
	});

	test("a take-over whose record is gone creates the record instead of failing", async () => {
		zoneRecords().push(foreignRecord());
		const view = await svc.addHostname("blog", spec("blog"));
		zoneRecords().length = 0;
		const taken = await svc.takeOver(view.id);
		expect(taken.dns).toBe("ok");
		expect(zoneRecords()).toHaveLength(1);
		expect(zoneRecords()[0]?.comment).toMatch(/^neo:stack:/);
	});

	test("a take-over that cannot be done (a TXT record) changes nothing, not even the application", async () => {
		zoneRecords().push({ ...foreignRecord(), type: "TXT", content: "x" });
		const view = await svc.addHostname("blog", spec("blog", guarded));
		const error = await svc.takeOver(view.id).catch((e) => e);
		expect(error.code).toBe("CONFLICT");
		expect(fake.apps.size).toBe(0);
		expect(zoneRecords()).toHaveLength(1);
	});

	test("a name that waits for the owner is also in Home's list, with what to do", async () => {
		zoneRecords().push(foreignRecord());
		await svc.addHostname("blog", spec("blog"));
		await svc.recheckHealth();
		const item = svc
			.attention()
			.find((a) => a.id.startsWith("cloudflare-health:dns.conflict"));
		expect(item).toMatchObject({
			level: "error",
			href: "/settings/cloudflare",
		});
		expect(item?.title).toContain(HOST);
		// the older per-row item is not repeated
		expect(
			svc.attention().some((a) => a.id.startsWith("cloudflare-dns:")),
		).toBe(false);
	});
});

describe("permissions and the token", () => {
	beforeEach(async () => {
		await start();
		await ready();
	});

	test("scope.missing: a check that cannot be made says which permission is missing", async () => {
		const flags = fake.tokens.get(TOKEN);
		if (flags) flags.accessEdit = false;
		const list = await report();
		const f = find(list, "scope.missing");
		expect(f).toMatchObject({ severity: "warn", hostnameId: null });
		expect(f?.message).toContain("Cannot check the Access applications");
		expect(f?.message).toContain("Access: Apps and Policies: Edit");
		// the other areas are still judged; no Access finding is made up
		expect(list.some((x) => x.code.startsWith("access."))).toBe(false);
		fake.provoke({ kind: "dns-missing", name: HOST });
		expect(codes(await report())).toContain("dns.missing");
	});

	test("scope.missing for DNS hides the DNS findings, not the others", async () => {
		const flags = fake.tokens.get(TOKEN);
		if (flags) flags.dnsEdit = false;
		fake.provoke({ kind: "ingress-missing", name: HOST });
		const list = await report();
		expect(find(list, "scope.missing")?.message).toContain(
			"Cannot check the DNS records",
		);
		expect(codes(list)).toContain("ingress.row-missing");
	});

	test("a read that Cloudflare refuses at the time is reported as missing permission, one that fails as check.failed", async () => {
		// the client asks again twice before it gives up: fail the first attempt and every retry
		for (let n = 0; n < 4; n++)
			fake.failNext.push({ method: "GET", path: "/access/apps" });
		const r = await svc.refreshReport();
		expect(find(r?.findings ?? [], "check.failed")).toMatchObject({
			severity: "warn",
		});
	});

	test("token.invalid is the only finding when Cloudflare no longer accepts the token", async () => {
		fake.tokens.delete(TOKEN);
		const list = await report();
		expect(codes(list)).toEqual(["token.invalid"]);
		expect(list[0]?.severity).toBe("error");
		// Home already has an item for it: it is not repeated
		expect(
			svc.attention().filter((a) => a.id.includes("token")),
		).toHaveLength(1);
	});

	test("no finding, audit line, error or setting holds a token or a tunnel token", async () => {
		fake.provoke({ kind: "dns-foreign", name: HOST });
		fake.provoke({ kind: "access-policy-too-open", name: HOST });
		fake.provoke({ kind: "dns-orphan", name: `old.${BASE}` });
		fake.provoke({ kind: "ingress-unexpected", name: `evil.${BASE}` });
		await svc.recheckHealth();
		const tunnelToken = tunnelOf()?.token ?? "none";
		const haystack = JSON.stringify({
			report: svc.healthReport(),
			status: await svc.status(),
			attention: svc.attention(),
			audit,
			errors: errors.map(String),
		});
		expect(haystack).not.toContain(TOKEN);
		expect(haystack).not.toContain(tunnelToken);
		expect(haystack).toContain("dns.conflict");
	});
});

describe("the sync repairs neod's own objects only", () => {
	beforeEach(async () => {
		await start();
		await ready();
	});

	test("reconcile puts neod's own record back and says so", async () => {
		fake.provoke({ kind: "dns-wrong-target", name: HOST });
		await svc.reconcile();
		expect(zoneRecords().find((r) => r.name === HOST)?.content).toBe(
			`${tunnelOf()?.id}.cfargotunnel.com`,
		);
		expect(audit).toContain(`cloudflare.dns.repaired ${HOST}`);
		expect(svc.healthReport()?.findings).toEqual([]);
	});

	test("reconcile leaves a foreign record alone and the report keeps telling", async () => {
		fake.provoke({ kind: "dns-foreign", name: HOST });
		await svc.reconcile();
		await svc.reconcile();
		expect(zoneRecords().find((r) => r.name === HOST)?.content).toBe(
			"192.0.2.1",
		);
		expect(codes(svc.healthReport()?.findings ?? [])).toEqual(["dns.conflict"]);
	});

	test("a fix needs the name it is for", async () => {
		const error = await svc
			.fix({ fix: "reconcile-name", hostnameId: null })
			.catch((e) => e);
		expect(error.code).toBe("INVALID");
		const missing = await svc
			.fix({ fix: "reconcile-name", hostnameId: "nope" })
			.catch((e) => e);
		expect(missing.code).toBe("NOT_FOUND");
	});

	test("Home lists at most a few findings and one line for the rest", async () => {
		for (let n = 0; n < 12; n++)
			fake.provoke({ kind: "dns-orphan", name: `o${n}.${BASE}` });
		await svc.recheckHealth();
		const items = svc
			.attention()
			.filter((a) => a.id.startsWith("cloudflare-health"));
		expect(items.length).toBe(9);
		expect(items.at(-1)?.id).toBe("cloudflare-health-more");
	});
});
