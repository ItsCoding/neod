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
import {
	DEFAULT_LOGIN_POLICY,
	type GatewayRoute,
	NeoError,
	type TcpUpstream,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	type FakeCloudflare,
	startFakeCloudflare,
} from "../../../../tests/fakes/fake-cloudflare.js";
import { clientOf, saveClient, storedClient } from "../app-login/clients.js";
import { giveAccess, mayOpen } from "../app-login/guest-access.js";
import type { Context } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import {
	appPerson,
	appPublic,
	audit,
	desktopApp,
	publicHostname,
	stackExposure,
} from "../db/schema.js";
import { AppTargets, disabledAppAttention } from "../desktop/app-target.js";
import { DesktopApps } from "../desktop/apps.js";
import { RouteStore } from "../gateway/routes.js";
import { Gateway } from "../gateway/service.js";
import { appRouter } from "./index.js";

const TOKEN = "cf_token_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789";
const NAMES = { base: "example.test", sub: "lab" };
const T0 = 1_800_000_000_000;
const NAS = "http://192.168.1.50:8123";

let dir: string;
let fake: FakeCloudflare;
let db: ReturnType<typeof openDb>;
let gateway: Gateway;
let caddy: MockCaddy;
let targets: AppTargets;
let apps: DesktopApps;
let features: string[];
let active: boolean;
let csrfOk: boolean;
let confirmed: boolean;
let own: string[];
let dns: Record<string, string[]>;
let probed: string[];
let stackRows: unknown[];
let stackServices: Record<string, unknown[]>;
let off: () => void;

beforeEach(async () => {
	confirmed = false;
	dir = mkdtempSync(join(tmpdir(), "neo-desktop-apps-"));
	fake = await startFakeCloudflare({
		zones: ["example.test"],
		tokens: { [TOKEN]: {} },
	});
	db = openDb(":memory:");
	caddy = createMockCaddy();
	runMigrations(db);
	gateway = new Gateway({
		db,
		clock: () => T0,
		caddy,
		units: createMockUnits(["neo-caddy.service"]),
		addresses: createMockAddresses({ tailscale: createMockTailscale() }),
		panelPort: 8080,
		issuer: "internal",
		acmeCa: "production",
		tokenFile: join(dir, "caddy", "cf-dns-token"),
		cloudflare: { api: fake.api },
		debounceMs: 1,
		probe: async () => ({
			issuer: "Test CA",
			notAfter: T0 + 90 * 86_400_000,
			sans: ["*.lab.example.test"],
		}),
		appLoginSocket: "/run/neo/app-login.sock",
	});
	await gateway.configure({ names: NAMES, token: TOKEN });
	own = ["192.168.1.2"];
	dns = {};
	probed = [];
	targets = new AppTargets({
		ownAddresses: () => own,
		interfaces: () => [
			{ name: "eth0", address: "192.168.1.2", cidr: "192.168.1.2/24" },
			{ name: "docker0", address: "172.17.0.1", cidr: "172.17.0.1/16" },
			{ name: "virbr0", address: "192.168.122.1", cidr: "192.168.122.1/24" },
		],
		resolve4: async (name) => {
			const answer = dns[name];
			if (!answer) throw new Error("ENOTFOUND");
			return answer;
		},
	});
	off = targets.register(gateway);
	stackRows = [];
	stackServices = {};
	apps = new DesktopApps({
		db,
		clock: () => T0,
		gateway,
		targets,
		stacks: {
			list: () => stackRows as never,
			services: async (name) => (stackServices[name] ?? []) as never,
		},
		lanIp: () => "192.168.1.2",
		probe: async (target) => {
			probed.push(`${target.ip}:${target.port}`);
			return {
				tcp: "ok",
				certificate: target.scheme === "https" ? "untrusted" : null,
			};
		},
	});
	features = ["gateway", "desktop", "desktop.services"];
	active = true;
	csrfOk = true;
});
afterEach(async () => {
	off();
	gateway.stop();
	await fake.close();
	db.$client.close();
	rmSync(dir, { recursive: true, force: true });
});

const ctx = (signedIn = true, over: Partial<Context> = {}): Context =>
	({
		session: signedIn
			? { id: "s1", ownerId: "owner", expiresAt: T0 + 30 * 24 * 3_600_000 }
			: null,
		ip: "10.0.0.9",
		network: "lan",
		peer: "127.0.0.1",
		forwardedProto: "https",
		listener: "internal",
		origin: "https://neo.lab.example.test",
		policy: { transportMode: () => "gateway" },
		...over,
		services: { gateway, desktopApps: apps },
		deps: {
			db,
			clock: () => T0,
			config: { features },
			auth: {
				isActive: () => active,
				consumeCritical: () => {
					if (!confirmed)
						throw new NeoError("FORBIDDEN", "Confirm with your password");
					confirmed = false;
				},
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
const isCode =
	(...codes: string[]) =>
	(e: unknown) =>
		codes.includes(code(e) ?? "");

const route = {
	label: "nas",
	auth: "neo" as const,
	access: { kind: "any" as const },
	tlsInsecure: false,
};
const appRoutes = () => gateway.routes().filter((r) => r.owner.kind === "app");
const rows = () => db.select().from(desktopApp).all();
const auditActions = () =>
	db
		.select()
		.from(audit)
		.all()
		.map((a) => a.action);

describe("desktop.apps while Caddy does not load", () => {
	test("what was stored is in the log too", async () => {
		caddy.load = async () => {
			throw new NeoError("UNAVAILABLE", "Caddy refused the configuration");
		};
		const address = {
			label: "nas",
			auth: "neo" as const,
			access: { kind: "any" as const },
			tlsInsecure: false,
		};
		await expect(
			caller().desktop.apps.create({
				title: "NAS",
				url: "http://192.168.1.50:5000",
				route: address,
			}),
		).rejects.toThrow(/not live yet/);
		const [row] = rows();
		await expect(
			caller().desktop.apps.update({
				id: row?.id ?? "",
				route: { ...address, label: "disk" },
			}),
		).rejects.toThrow(/not live yet/);
		expect(auditActions()).toEqual([
			expect.stringContaining("desktop.app.create routed nas"),
			expect.stringContaining("desktop.app.update routed disk"),
		]);
	});
});

describe("desktop.apps: the id an address's passes are made for", () => {
	test("is new for another origin saved together with the address's settings", async () => {
		const c = caller();
		const address = {
			label: "nas",
			auth: "neo" as const,
			access: { kind: "any" as const },
			tlsInsecure: false,
		};
		confirmed = true;
		const { id } = await c.desktop.apps.create({
			title: "NAS",
			url: "http://192.168.1.50:5000",
			route: address,
		});
		const owner = { kind: "app", id } as const;
		saveClient(db, 1, owner, {
			name: "nas",
			policy: DEFAULT_LOGIN_POLICY,
			enabled: true,
		});
		const first = storedClient(db, owner)?.id;
		confirmed = true;
		await c.desktop.apps.update({
			id,
			url: "http://192.168.1.50:5001",
			route: address,
		});
		expect(storedClient(db, owner)?.id).not.toBe(first);
	});

	test("is new for another origin or a removed address, and stays for another path, name or a new look", async () => {
		const c = caller();
		const address = {
			label: "nas",
			auth: "neo" as const,
			access: { kind: "any" as const },
			tlsInsecure: false,
		};
		const confirm = () => {
			confirmed = true;
		};
		confirm();
		const { id } = await c.desktop.apps.create({
			title: "NAS",
			url: "http://192.168.1.50:5000",
			route: address,
		});
		const owner = { kind: "app", id } as const;
		saveClient(db, 1, owner, {
			name: "nas",
			policy: DEFAULT_LOGIN_POLICY,
			enabled: true,
		});
		const client = () => storedClient(db, owner)?.id;
		const first = client();
		confirm();
		await c.desktop.apps.update({ id, url: "http://192.168.1.50:5000/docs" });
		confirm();
		await c.desktop.apps.update({ id, route: { ...address, label: "disk" } });
		confirm();
		await c.desktop.apps.recheck({ id });
		expect(client()).toBe(first);

		// refused: an address of this host is no app, and nothing moved
		confirm();
		await expect(
			c.desktop.apps.update({ id, url: "http://192.168.1.2:9000" }),
		).rejects.toBeDefined();
		expect(client()).toBe(first);

		confirm();
		await c.desktop.apps.update({ id, url: "http://192.168.1.50:5001" });
		const second = client();
		expect(second).not.toBe(first);
		confirm();
		await c.desktop.apps.update({ id, route: null });
		expect(client()).not.toBe(second);
	});
});

describe("desktop.apps: what a guest was given", () => {
	test("is lost for another origin or a removed address, and kept for another path or name", async () => {
		const c = caller();
		const address = {
			label: "nas",
			auth: "neo" as const,
			access: { kind: "any" as const },
			tlsInsecure: false,
		};
		const confirm = () => {
			confirmed = true;
		};
		db.insert(appPerson)
			.values({
				id: "guest",
				kind: "guest",
				shortName: "robin",
				email: "robin@example.com",
				displayName: "Robin",
				state: "active",
				createdAt: 1,
				updatedAt: 1,
			})
			.run();
		confirm();
		const { id } = await c.desktop.apps.create({
			title: "NAS",
			url: "http://192.168.1.50:5000",
			route: address,
		});
		const owner = { kind: "app", id } as const;
		const give = () => {
			const route = new RouteStore(db, () => 1)
				.list()
				.find((r) => r.owner.kind === "app") as GatewayRoute;
			giveAccess(db, 1, "guest", route, {});
		};
		const has = () => mayOpen(db, "guest", owner);
		give();
		confirm();
		await c.desktop.apps.update({ id, url: "http://192.168.1.50:5000/docs" });
		confirm();
		await c.desktop.apps.update({ id, route: { ...address, label: "disk" } });
		expect(has()).toBe(true);
		confirm();
		await c.desktop.apps.update({ id, url: "http://192.168.1.50:5001" });
		expect(has()).toBe(false);
		give();
		confirm();
		await c.desktop.apps.update({ id, route: null });
		expect(has()).toBe(false);
		confirm();
		await c.desktop.apps.update({ id, route: address });
		expect(has()).toBe(false);
	});
});

describe("desktop.apps: a desktop-only address that guests have", () => {
	test("takes a sign-in with `widen` and the password, and nothing of the change without", async () => {
		features = ["gateway", "desktop", "desktop.services", "app-login"];
		db.insert(appPerson)
			.values({
				id: "guest",
				kind: "guest",
				shortName: "robin",
				email: "robin@example.com",
				displayName: "Robin",
				state: "active",
				createdAt: 1,
				updatedAt: 1,
			})
			.run();
		const { id } = await caller().desktop.apps.create({
			title: "NAS",
			url: NAS,
			route,
		});
		giveAccess(db, 1, "guest", appRoutes()[0] as GatewayRoute, {});
		const change = (widen?: boolean) =>
			caller().desktop.apps.update({
				id,
				title: "Disk",
				route: { ...route, auth: "login" },
				...(widen ? { widen } : {}),
			});
		await expect(change()).rejects.toThrow(
			/the guests you gave this address get in.*widen: true/s,
		);
		await expect(change(true)).rejects.toThrow(/Confirm with your password/);
		expect(appRoutes()[0]?.auth).toBe("neo");
		expect(rows()[0]?.title).toBe("NAS");
		confirmed = true;
		await change(true);
		expect(appRoutes()[0]?.auth).toBe("login");
		expect(rows()[0]?.title).toBe("Disk");
		expect(confirmed).toBe(false);
	});
});

describe("desktop.apps access", () => {
	test("every procedure needs a session", async () => {
		const c = caller(false);
		const bad = isCode("UNAUTHENTICATED", "UNAUTHORIZED");
		const id = "abcdefghijkl";
		await expect(c.desktop.apps.list()).rejects.toSatisfy(bad);
		await expect(c.desktop.sources.list()).rejects.toSatisfy(bad);
		await expect(
			c.desktop.apps.create({ title: "a", url: "https://example.org" }),
		).rejects.toSatisfy(bad);
		await expect(c.desktop.apps.update({ id, title: "b" })).rejects.toSatisfy(
			bad,
		);
		await expect(c.desktop.apps.delete({ id })).rejects.toSatisfy(bad);
		await expect(c.desktop.apps.recheck({ id })).rejects.toSatisfy(bad);
		await expect(c.desktop.apps.check({ url: NAS })).rejects.toSatisfy(bad);
		active = false;
		await expect(caller().desktop.apps.list()).rejects.toSatisfy(bad);
	});

	test("the mutations need the CSRF token", async () => {
		csrfOk = false;
		const id = "abcdefghijkl";
		for (const call of [
			() =>
				caller().desktop.apps.create({
					title: "a",
					url: "https://example.org",
				}),
			() => caller().desktop.apps.update({ id, title: "b" }),
			() => caller().desktop.apps.delete({ id }),
			() => caller().desktop.apps.recheck({ id }),
			() => caller().desktop.apps.check({ url: NAS }),
		])
			await expect(call()).rejects.toSatisfy(isCode("FORBIDDEN"));
		expect(rows()).toHaveLength(0);
	});

	test("the feature `desktop` gates everything; routing also needs `desktop.services` and the gateway", async () => {
		features = ["gateway", "desktop.services"];
		await expect(caller().desktop.apps.list()).rejects.toSatisfy(
			isCode("UNAVAILABLE"),
		);
		await expect(caller().desktop.sources.list()).rejects.toSatisfy(
			isCode("UNAVAILABLE"),
		);
		// links work with `desktop` alone
		features = ["desktop"];
		const link = await caller().desktop.apps.create({
			title: "Docs",
			url: "https://example.org/docs",
		});
		expect(link.route).toBeNull();
		for (const set of [["desktop"], ["desktop", "gateway"]]) {
			features = set;
			await expect(
				caller().desktop.apps.create({ title: "NAS", url: NAS, route }),
			).rejects.toSatisfy(isCode("UNAVAILABLE"));
			await expect(caller().desktop.apps.check({ url: NAS })).rejects.toSatisfy(
				isCode("UNAVAILABLE"),
			);
		}
		expect(rows()).toHaveLength(1);
		expect(appRoutes()).toHaveLength(0);
	});
});

describe("desktop.apps validation", () => {
	test("titles: 1 to 60 plain characters, trimmed", async () => {
		const create = (title: string) =>
			caller().desktop.apps.create({ title, url: "https://example.org" });
		for (const title of [
			"",
			"   ",
			"x".repeat(61),
			"a\nb",
			"a\u0000b",
			"a​b", // zero width space
			"a‮b", // right-to-left override
			"a b",
		])
			await expect(create(title)).rejects.toSatisfy(isCode("BAD_REQUEST"));
		const ok = await create("  Docs  ");
		expect(ok.title).toBe("Docs");
		await expect(create("x".repeat(60))).resolves.toMatchObject({});
	});

	test.each([
		["javascript:alert(1)"],
		["JaVaScRiPt:alert(1)"],
		["data:text/html,<script>alert(1)</script>"],
		["file:///etc/passwd"],
		["ftp://example.org/"],
		["ws://example.org/"],
		["blob:https://example.org/x"],
		["//example.org"],
		["/relative"],
		["example.org"],
		["https://user:pw@example.org/"],
		["https://user@example.org/"],
		["https://example.org/a b"],
		["https://example.org/\u0000"],
		["https://exa\\mple.org/"],
		["http://"],
		[`https://example.org/${"a".repeat(2100)}`],
	])("the address %s is refused by the schema", async (url) => {
		await expect(
			caller().desktop.apps.create({ title: "x", url }),
		).rejects.toSatisfy(isCode("BAD_REQUEST"));
		expect(rows()).toHaveLength(0);
	});

	test.each([
		["http://127.0.0.1:8080/", /special|local|this/i],
		["http://127.1/", /special|local|this/i],
		["http://2130706433/", /special|local|this/i],
		["http://0x7f.0.0.1/", /special|local|this/i],
		["http://localhost/", /special|local|this/i],
		["http://app.localhost/", /special|local|this/i],
		["http://169.254.169.254/latest/meta-data", /special|local|this|metadata/i],
		["http://169.254.170.2/", /special|local|this|metadata/i],
		["http://100.100.100.200/", /special|local|this|metadata/i],
		["http://100.64.0.9/", /special|local|this|tailscale/i],
		["http://[::1]/", /ipv6/i],
		["http://[fe80::1]/", /ipv6/i],
		["http://127.0.0.1.nip.io/", /./],
		["http://192-168-1-50.sslip.io/", /./],
		["http://localtest.me/", /./],
	])(
		"a link to %s is refused by the classifier, with or without a route",
		async (url, message) => {
			for (const withRoute of [false, true]) {
				const error = await caller()
					.desktop.apps.create({
						title: "x",
						url,
						...(withRoute ? { route } : {}),
					})
					.catch((e: unknown) => e);
				expect(code(error)).toBe("INVALID");
				expect(String((error as Error).message)).toMatch(message);
			}
			expect(rows()).toHaveLength(0);
			expect(appRoutes()).toHaveLength(0);
		},
	);

	test("neod itself is refused, and an address under the zone is an app of neod, not a route", async () => {
		await expect(
			caller().desktop.apps.create({
				title: "x",
				url: "https://neo.lab.example.test/",
			}),
		).rejects.toSatisfy(isCode("INVALID"));
		await expect(
			caller().desktop.apps.create({
				title: "x",
				url: "https://example.test/",
				// a published panel name of this site is `panel`, too
			}),
		).resolves.toMatchObject({ route: null });
		// a stack route exists: a shortcut to it is fine, a route to it is not
		await gateway.putRoute({
			owner: { kind: "stack", id: "notes" },
			label: "notes",
			upstream: {
				host: "192.168.1.60",
				port: 3000,
				scheme: "http",
				tlsInsecure: false,
			},
		});
		const url = "https://notes.lab.example.test/";
		await expect(
			caller().desktop.apps.create({ title: "Notes", url }),
		).resolves.toMatchObject({ url });
		await expect(
			caller().desktop.apps.create({
				title: "Notes",
				url,
				route: { ...route, label: "again" },
			}),
		).rejects.toSatisfy(isCode("INVALID"));
		expect(appRoutes()).toHaveLength(0);
	});

	test("the route input: a label of the rules, a known auth and access, nothing extra", async () => {
		for (const bad of [
			{ ...route, label: "NAS" },
			{ ...route, label: "xn--nas" },
			{ ...route, label: "neo" },
			{ ...route, label: "a.b" },
			{ ...route, label: "" },
			{ ...route, auth: "admin" },
			{ ...route, access: { kind: "world" } },
			{ ...route, extra: 1 },
		])
			await expect(
				caller().desktop.apps.create({
					title: "x",
					url: NAS,
					route: bad as never,
				}),
			).rejects.toSatisfy(isCode("BAD_REQUEST", "INVALID"));
		expect(rows()).toHaveLength(0);
		expect(appRoutes()).toHaveLength(0);
	});

	test("an icon is a built-in name or the favicon marker, nothing else", async () => {
		for (const icon of [
			{ kind: "builtin", name: "../x" },
			{ kind: "builtin", name: "UPPER" },
			{ kind: "url", url: "https://example.org/i.png" },
			{ kind: "favicon", extra: true },
		])
			await expect(
				caller().desktop.apps.create({
					title: "x",
					url: "https://example.org",
					icon: icon as never,
				}),
			).rejects.toSatisfy(isCode("BAD_REQUEST"));
		const ok = await caller().desktop.apps.create({
			title: "x",
			url: "https://example.org",
			icon: { kind: "builtin", name: "server" },
		});
		expect(ok.icon).toEqual({ kind: "builtin", name: "server" });
	});
});

describe("desktop.apps: links", () => {
	test("create, list, update and delete a link; no gateway route, audited", async () => {
		const c = caller();
		const created = await c.desktop.apps.create({
			title: "Docs",
			url: "https://example.org/docs",
		});
		expect(created).toMatchObject({
			title: "Docs",
			url: "https://example.org/docs",
			// an app that picked no icon uses its own (milestone AI), and the globe where it has none
			icon: { kind: "favicon" },
			route: null,
			createdAt: T0,
		});
		expect(created.id).toMatch(/^[a-z0-9]{12}$/);
		expect(await c.desktop.apps.list()).toEqual([created]);
		const updated = await c.desktop.apps.update({
			id: created.id,
			title: "Docs 2",
			icon: { kind: "builtin", name: "book" },
		});
		expect(updated).toMatchObject({ title: "Docs 2", url: created.url });
		await c.desktop.apps.delete({ id: created.id });
		expect(await c.desktop.apps.list()).toEqual([]);
		expect(appRoutes()).toHaveLength(0);
		expect(auditActions()).toEqual([
			"desktop.app.create",
			"desktop.app.update",
			"desktop.app.delete",
		]);
	});

	test("a link needs no recent login, and never touches the gateway", async () => {
		const before = caddy.loads?.length ?? 0;
		const link = await caller().desktop.apps.create({
			title: "Docs",
			url: "https://example.org/",
		});
		await caller().desktop.apps.update({ id: link.id, title: "Docs 2" });
		await caller().desktop.apps.delete({ id: link.id });
		expect(caddy.loads?.length ?? 0).toBe(before);
	});

	test("update and delete of an unknown app are NOT_FOUND", async () => {
		await expect(
			caller().desktop.apps.update({ id: "abcdefghijkl", title: "x" }),
		).rejects.toSatisfy(isCode("NOT_FOUND"));
		await expect(
			caller().desktop.apps.delete({ id: "abcdefghijkl" }),
		).rejects.toSatisfy(isCode("NOT_FOUND"));
		await expect(
			caller().desktop.apps.recheck({ id: "abcdefghijkl" }),
		).rejects.toSatisfy(isCode("NOT_FOUND"));
		await expect(
			caller().desktop.apps.update({ id: "ABC", title: "x" }),
		).rejects.toSatisfy(isCode("BAD_REQUEST"));
	});

	test("a link cannot be re-checked", async () => {
		const link = await caller().desktop.apps.create({
			title: "Docs",
			url: "https://example.org/",
		});
		await expect(
			caller().desktop.apps.recheck({ id: link.id }),
		).rejects.toSatisfy(isCode("INVALID"));
	});

	test("a route on an external address is refused by the target check (a public name, a public literal)", async () => {
		dns["wiki.example.com"] = ["93.184.216.34"];
		for (const url of [
			"https://wiki.example.com/",
			"http://8.8.8.8:8080/",
			"http://93.184.216.34/",
		])
			await expect(
				caller().desktop.apps.create({ title: "x", url, route }),
			).rejects.toSatisfy(isCode("INVALID"));
		expect(rows()).toHaveLength(0);
		expect(appRoutes()).toHaveLength(0);
	});
});

describe("desktop.apps: routed LAN apps (9.11)", () => {
	test("creating a route resolves, pins, puts the route as <label>.lab.<base> and stores the row", async () => {
		const app = await caller().desktop.apps.create({
			title: "Home Assistant",
			url: NAS,
			route,
		});
		expect(app.route).toMatchObject({
			label: "nas",
			origin: "https://nas.lab.example.test",
			auth: "neo",
			ip: "192.168.1.50",
			port: 8123,
			scheme: "http",
			tlsInsecure: false,
			disabled: null,
		});
		const stored = appRoutes();
		expect(stored).toHaveLength(1);
		expect(stored[0]).toMatchObject({
			owner: { kind: "app", id: app.id },
			label: "nas",
			auth: "neo",
			upstream: { host: "192.168.1.50", port: 8123, scheme: "http" },
		});
		expect(rows()[0]?.routeId).toBe(stored[0]?.id);
		// Caddy was given the route, behind the forward-auth of a desktop-only app
		const config = JSON.stringify(caddy.loads.at(-1)?.config);
		expect(config).toContain("nas.lab.example.test");
		expect(config).toContain("192.168.1.50:8123");
		expect(auditActions()).toContain(
			"desktop.app.create routed nas 192.168.1.50:8123",
		);
		// the audit never carries the address as typed (it may hold a token in its query)
		expect(JSON.stringify(db.select().from(audit).all())).not.toContain(
			"8123/",
		);
	});

	test("a name is resolved once, every answer must pass, the first in numeric order is pinned", async () => {
		dns["nas.home.arpa"] = ["192.168.1.60", "192.168.1.50"];
		const app = await caller().desktop.apps.create({
			title: "NAS",
			url: "https://nas.home.arpa:5001/",
			route: { ...route, tlsInsecure: true },
		});
		expect(app.route).toMatchObject({
			ip: "192.168.1.50",
			port: 5001,
			scheme: "https",
			tlsInsecure: true,
		});
		// the stored address stays the name, for display
		expect(app.url).toBe("https://nas.home.arpa:5001/");
	});

	test("tlsInsecure is dropped for an http device instead of failing the route", async () => {
		const app = await caller().desktop.apps.create({
			title: "NAS",
			url: NAS,
			route: { ...route, tlsInsecure: true },
		});
		expect(app.route?.tlsInsecure).toBe(false);
	});

	test("an https device typed by name is verified for that name; by IP, an http device and the self-signed option are not", async () => {
		dns["nas.home.arpa"] = ["192.168.1.50"];
		const byName = await caller().desktop.apps.create({
			title: "NAS",
			url: "https://nas.home.arpa:5001/",
			route,
		});
		expect(appRoutes()[0]?.upstream).toEqual({
			host: "192.168.1.50",
			port: 5001,
			scheme: "https",
			tlsInsecure: false,
			serverName: "nas.home.arpa",
		});
		// the Caddy configuration verifies for the typed name and dials the pinned IP
		const loaded = JSON.stringify(caddy.loads.at(-1)?.config);
		expect(loaded).toContain('"server_name":"nas.home.arpa"');
		expect(loaded).toContain("192.168.1.50:5001");
		// an address moved to a different name carries the new name, "Re-check address" keeps it
		await caller().desktop.apps.recheck({ id: byName.id });
		expect(
			(appRoutes()[0]?.upstream as TcpUpstream | undefined)?.serverName,
		).toBe("nas.home.arpa");
		await caller().desktop.apps.delete({ id: byName.id });

		// an IP has no name: verified against the IP as before
		await caller().desktop.apps.create({
			title: "IP",
			url: "https://192.168.1.50:5001/",
			route,
		});
		expect(appRoutes()[0]?.upstream).toEqual({
			host: "192.168.1.50",
			port: 5001,
			scheme: "https",
			tlsInsecure: false,
		});
		await caller().desktop.apps.delete({ id: rows()[0]?.id ?? "" });

		// the self-signed option stays: no verification, no server name in Caddy
		await caller().desktop.apps.create({
			title: "Self",
			url: "https://nas.home.arpa:5001/",
			route: { ...route, tlsInsecure: true },
		});
		expect(
			(appRoutes()[0]?.upstream as TcpUpstream | undefined)?.tlsInsecure,
		).toBe(true);
		expect(JSON.stringify(caddy.loads.at(-1)?.config)).not.toContain(
			"server_name",
		);
		await caller().desktop.apps.delete({ id: rows()[0]?.id ?? "" });

		// plain http: nothing about TLS
		await caller().desktop.apps.create({
			title: "Plain",
			url: "http://nas.home.arpa:8123/",
			route,
		});
		expect(
			(appRoutes()[0]?.upstream as TcpUpstream | undefined)?.serverName,
		).toBeUndefined();
	});

	test.each([
		["http://192.168.1.2:3000", /this host/], // the host's own address
		["http://172.17.0.5:80", /Docker network/], // docker0
		["http://172.17.0.1:80", /(this host|Docker network)/],
		["http://192.168.122.40:80", /virtual machine/], // libvirt
		["http://192.168.1.0:80", /network or broadcast/],
		["http://192.168.1.255:80", /network or broadcast/],
		["http://10.0.0.1.nip.io/", /./],
	])("%s is refused before any route exists", async (url, message) => {
		const error = await caller()
			.desktop.apps.create({ title: "x", url, route })
			.catch((e: unknown) => e);
		expect(code(error)).toBe("INVALID");
		expect(String((error as Error).message)).toMatch(message);
		expect(rows()).toHaveLength(0);
		expect(appRoutes()).toHaveLength(0);
	});

	test("Docker's networks, neod's proxy and LAN networks and the stack pool are refused at the router, by address and by name (R3 test gap)", async () => {
		const strict = new AppTargets({
			ownAddresses: () => own,
			interfaces: () => [
				{ name: "eth0", address: "192.168.1.2", cidr: "192.168.1.2/24" },
			],
			proxySubnet: "172.30.0.0/24",
			lanSubnet: "192.168.90.0/24",
			dockerPool: "10.200.0.0/16",
			docker: {
				networks: async () => [
					{
						id: "n1",
						name: "stack_net",
						driver: "bridge",
						internal: false,
						subnets: [{ subnet: "192.168.80.0/24", gateway: "192.168.80.1" }],
						labels: {},
						containers: [],
					},
				],
			},
			resolve4: async (name) => {
				const answer = dns[name];
				if (!answer) throw new Error("ENOTFOUND");
				return answer;
			},
		});
		const offStrict = strict.register(gateway);
		apps = new DesktopApps({
			db,
			clock: () => T0,
			gateway,
			targets: strict,
			probe: async (target) => {
				probed.push(`${target.ip}:${target.port}`);
				return { tcp: "ok", certificate: null };
			},
		});
		dns["sneaky.home.arpa"] = ["192.168.1.60", "172.30.0.7"];
		dns["pooled.home.arpa"] = ["10.200.4.4"];
		for (const url of [
			"http://172.30.0.5:80", // neo-proxy
			"http://192.168.90.9:80", // neo-lan
			"http://10.200.1.1:80", // the stack pool
			"http://192.168.80.5:80", // a network Docker reports, not in any interface
			"http://172.17.0.9:80", // the default bridge, no interface shown
			"http://sneaky.home.arpa:80", // a name that also answers with a proxy address
			"http://pooled.home.arpa:80",
		]) {
			const asked = await caller()
				.desktop.apps.check({ url })
				.catch((e: unknown) => e);
			expect(code(asked), url).toBe("INVALID");
			const created = await caller()
				.desktop.apps.create({ title: "x", url, route })
				.catch((e: unknown) => e);
			expect(code(created), url).toBe("INVALID");
		}
		expect(probed).toEqual([]);
		expect(rows()).toHaveLength(0);
		expect(appRoutes()).toHaveLength(0);
		// a plain LAN address still works with the same picture
		const ok = await caller().desktop.apps.create({
			title: "NAS",
			url: NAS,
			route,
		});
		expect(ok.route?.ip).toBe("192.168.1.50");
		offStrict();
	});

	test("DNS rebinding style names: a name that also answers with a public, loopback, metadata or host address is refused", async () => {
		for (const answers of [
			["192.168.1.50", "8.8.8.8"],
			["127.0.0.1"],
			["169.254.169.254"],
			["192.168.1.50", "192.168.1.2"],
			["100.100.100.200"],
			[],
		]) {
			dns["rebind.home.arpa"] = answers;
			await expect(
				caller().desktop.apps.create({
					title: "x",
					url: "http://rebind.home.arpa/",
					route,
				}),
			).rejects.toSatisfy(isCode("INVALID"));
		}
		// a name that does not resolve at all
		await expect(
			caller().desktop.apps.create({
				title: "x",
				url: "http://unknown.home.arpa/",
				route,
			}),
		).rejects.toSatisfy(isCode("INVALID"));
		expect(rows()).toHaveLength(0);
		expect(appRoutes()).toHaveLength(0);
		// nothing of it ever reached Caddy
		const everything = JSON.stringify(caddy.loads);
		for (const address of ["8.8.8.8", "169.254.169.254", "rebind"])
			expect(everything).not.toContain(address);
	});

	test("a taken or reserved label writes nothing", async () => {
		await gateway.putRoute({
			owner: { kind: "stack", id: "notes" },
			label: "nas",
			upstream: {
				host: "192.168.1.60",
				port: 3000,
				scheme: "http",
				tlsInsecure: false,
			},
		});
		await expect(
			caller().desktop.apps.create({ title: "x", url: NAS, route }),
		).rejects.toSatisfy(isCode("CONFLICT"));
		await expect(
			caller().desktop.apps.create({
				title: "x",
				url: NAS,
				route: { ...route, label: "neo" },
			}),
		).rejects.toSatisfy(isCode("INVALID", "BAD_REQUEST"));
		expect(rows()).toHaveLength(0);
		expect(appRoutes()).toHaveLength(0);
	});

	test("a failing row insert removes the route that was just put", async () => {
		const broken = new DesktopApps({
			db,
			clock: () => T0,
			gateway,
			targets,
			newId: () => "abcdefghijkl",
		});
		await broken.create({ title: "a", url: "https://example.org" }, {});
		// the same id again: the insert fails after the route was put
		await expect(
			broken.create({ title: "b", url: NAS, route }, {}),
		).rejects.toBeDefined();
		expect(appRoutes()).toHaveLength(0);
		expect(rows()).toHaveLength(1);
	});

	test("check shows the pinned address and the device's answer, and stores nothing", async () => {
		dns["nas.home.arpa"] = ["192.168.1.50"];
		const result = await caller().desktop.apps.check({
			url: "https://nas.home.arpa:5001/",
		});
		expect(result).toEqual({
			ip: "192.168.1.50",
			port: 5001,
			scheme: "https",
			hostname: "nas.home.arpa",
			resolved: ["192.168.1.50"],
			tcp: "ok",
			certificate: "untrusted",
		});
		expect(probed).toEqual(["192.168.1.50:5001"]);
		expect(rows()).toHaveLength(0);
		expect(appRoutes()).toHaveLength(0);
		// a refused target is never dialled
		probed.length = 0;
		await expect(
			caller().desktop.apps.check({ url: "http://192.168.1.2:22" }),
		).rejects.toSatisfy(isCode("INVALID"));
		await expect(
			caller().desktop.apps.check({ url: "http://169.254.169.254/" }),
		).rejects.toSatisfy(isCode("INVALID"));
		expect(probed).toEqual([]);
	});

	test("update: a new route, a changed address re-points the route, removing the route keeps the link", async () => {
		const link = await caller().desktop.apps.create({ title: "NAS", url: NAS });
		const routed = await caller().desktop.apps.update({ id: link.id, route });
		expect(routed.route).toMatchObject({ ip: "192.168.1.50", auth: "neo" });
		// a rename needs nothing
		await caller().desktop.apps.update({ id: link.id, title: "NAS 2" });
		const moved = await caller().desktop.apps.update({
			id: link.id,
			url: "http://192.168.1.51:8123",
		});
		expect(moved.route).toMatchObject({
			ip: "192.168.1.51",
			label: "nas",
			auth: "neo",
		});
		// a refused new address leaves the old pin
		await expect(
			caller().desktop.apps.update({
				id: link.id,
				url: "http://169.254.169.254/",
			}),
		).rejects.toSatisfy(isCode("INVALID"));
		await expect(
			caller().desktop.apps.update({ id: link.id, url: "http://192.168.1.2/" }),
		).rejects.toSatisfy(isCode("INVALID"));
		expect((appRoutes()[0]?.upstream as TcpUpstream | undefined)?.host).toBe(
			"192.168.1.51",
		);
		expect((await caller().desktop.apps.list())[0]?.url).toBe(
			"http://192.168.1.51:8123",
		);
		// removing the route: the app stays as a link
		const plain = await caller().desktop.apps.update({
			id: link.id,
			route: null,
		});
		expect(plain.route).toBeNull();
		expect(appRoutes()).toHaveLength(0);
		expect(rows()).toHaveLength(1);
	});

	test("update can rename the route and widen or narrow who may open it", async () => {
		const app = await caller().desktop.apps.create({
			title: "NAS",
			url: NAS,
			route,
		});
		const widened = await caller().desktop.apps.update({
			id: app.id,
			route: { ...route, label: "home", auth: "none" },
		});
		expect(widened.route).toMatchObject({ label: "home", auth: "none" });
		const narrowed = await caller().desktop.apps.update({
			id: app.id,
			route: { ...route, label: "home", auth: "neo" },
		});
		expect(narrowed.route).toMatchObject({ label: "home", auth: "neo" });
		expect(appRoutes()).toHaveLength(1);
	});

	test("widening, narrowing and renaming through apps.update are the session alone (R3 test gap)", async () => {
		const app = await caller().desktop.apps.create({
			title: "NAS",
			url: NAS,
			route,
		});
		expect(appRoutes()[0]?.auth).toBe("neo");
		await caller().desktop.apps.update({
			id: app.id,
			route: { ...route, auth: "none" },
		});
		expect(appRoutes()[0]?.auth).toBe("none");
		// a plain rename never touches the route
		await caller().desktop.apps.update({ id: app.id, title: "NAS 2" });
		expect(appRoutes()[0]?.auth).toBe("none");
	});

	test("narrowing goes in with the new upstream, widening comes last (R3 m6)", async () => {
		const app = await caller().desktop.apps.create({
			title: "NAS",
			url: NAS,
			route: { ...route, auth: "none" },
		});
		const sent: Array<{ auth?: string; host: string }> = [];
		const put = gateway.putRoute.bind(gateway);
		gateway.putRoute = async (input) => {
			sent.push({
				host: (input.upstream as TcpUpstream).host,
				...(input.auth ? { auth: input.auth } : {}),
			});
			return put(input);
		};
		// an open route that is moved and narrowed at once: the put already says `neo`
		await caller().desktop.apps.update({
			id: app.id,
			url: "http://192.168.1.51:8123",
			route: { ...route, label: "nas2", auth: "neo" },
		});
		expect(sent).toEqual([{ host: "192.168.1.51", auth: "neo" }]);
		expect(appRoutes()[0]).toMatchObject({ label: "nas2", auth: "neo" });
		// a desktop-only route that is moved and widened at once: the put keeps `neo`, the widening follows it
		sent.length = 0;
		const order: string[] = [];
		const setAuth = gateway.setRouteAuth.bind(gateway);
		gateway.setRouteAuth = async (id, auth) => {
			order.push(`auth:${auth}`);
			return setAuth(id, auth);
		};
		await caller().desktop.apps.update({
			id: app.id,
			url: "http://192.168.1.52:8123",
			route: { ...route, label: "nas2", auth: "none" },
		});
		expect(sent).toEqual([{ host: "192.168.1.52" }]);
		expect(order).toEqual(["auth:none"]);
		expect(appRoutes()[0]).toMatchObject({ auth: "none" });
		// a refused new address leaves the route as it was, narrow and open alike
		await expect(
			caller().desktop.apps.update({
				id: app.id,
				url: "http://169.254.169.254/",
				route: { ...route, label: "nas2", auth: "neo" },
			}),
		).rejects.toSatisfy(isCode("INVALID"));
		expect(appRoutes()[0]).toMatchObject({ auth: "none" });
		expect((appRoutes()[0]?.upstream as TcpUpstream | undefined)?.host).toBe(
			"192.168.1.52",
		);
	});

	test("delete removes the route, then the row; a failing removal keeps the row", async () => {
		const app = await caller().desktop.apps.create({
			title: "NAS",
			url: NAS,
			route,
		});
		const original = gateway.removeRoute.bind(gateway);
		gateway.removeRoute = async () => {
			throw new NeoError("UNAVAILABLE", "caddy is away");
		};
		await expect(
			caller().desktop.apps.delete({ id: app.id }),
		).rejects.toSatisfy(isCode("UNAVAILABLE"));
		expect(rows()).toHaveLength(1);
		gateway.removeRoute = original;
		await caller().desktop.apps.delete({ id: app.id });
		expect(rows()).toHaveLength(0);
		expect(appRoutes()).toHaveLength(0);
		expect(auditActions()).toContain("desktop.app.delete routed nas");
	});

	test("recheck re-resolves and re-pins, and a name that turned bad keeps the old pin", async () => {
		dns["nas.home.arpa"] = ["192.168.1.50"];
		const app = await caller().desktop.apps.create({
			title: "NAS",
			url: "http://nas.home.arpa:8123/",
			route,
		});
		dns["nas.home.arpa"] = ["192.168.1.77"];
		const again = await caller().desktop.apps.recheck({ id: app.id });
		expect(again.route?.ip).toBe("192.168.1.77");
		dns["nas.home.arpa"] = ["192.168.1.77", "8.8.8.8"];
		await expect(
			caller().desktop.apps.recheck({ id: app.id }),
		).rejects.toSatisfy(isCode("INVALID"));
		expect((appRoutes()[0]?.upstream as TcpUpstream | undefined)?.host).toBe(
			"192.168.1.77",
		);
		expect(auditActions()).toContain("desktop.app.recheck 192.168.1.77:8123");
	});

	test("an address that later becomes the host's own leaves the route out of Caddy, shown as disabled and in the attention list", async () => {
		const app = await caller().desktop.apps.create({
			title: "My NAS",
			url: NAS,
			route,
		});
		own = ["192.168.1.2", "192.168.1.50"];
		await gateway.recheckApps();
		const [listed] = await caller().desktop.apps.list();
		expect(listed?.route?.disabled).toMatch(/this host/);
		const items = disabledAppAttention(gateway, (id) => apps.titleOf(id));
		expect(items).toHaveLength(1);
		expect(items[0]?.title).toBe("Custom app My NAS was disabled");
		// the row and the stored route stay so the owner can fix it
		expect(rows()).toHaveLength(1);
		expect(appRoutes()).toHaveLength(1);
		expect(app.id).toBe(rows()[0]?.id);
	});

	test("a row whose route is gone lists as a plain link", async () => {
		const app = await caller().desktop.apps.create({
			title: "NAS",
			url: NAS,
			route,
		});
		await gateway.removeRoute({ kind: "app", id: app.id });
		expect((await caller().desktop.apps.list())[0]?.route).toBeNull();
	});

	test("a row that no longer validates is left out of the list", async () => {
		db.insert(desktopApp)
			.values({
				id: "zzzzzzzzzzzz",
				title: "x",
				url: "javascript:alert(1)",
				icon: { kind: "builtin", name: "globe" },
				routeId: null,
				createdAt: T0,
				updatedAt: T0,
			})
			.run();
		expect(await caller().desktop.apps.list()).toEqual([]);
	});
});

describe("desktop.apps: routes that must not be left behind (R3 I1)", () => {
	const routedApp = async () => {
		const app = await caller().desktop.apps.create({
			title: "NAS",
			url: NAS,
			route: { ...route, auth: "none" },
		});
		return app;
	};

	test("without the gateway a routed app cannot be deleted, unrouted, re-pointed or re-checked; nothing is changed", async () => {
		const app = await routedApp();
		const blind = new DesktopApps({ db, clock: () => T0, targets });
		const unavailable = isCode("UNAVAILABLE");
		await expect(blind.delete(app.id)).rejects.toSatisfy(unavailable);
		await expect(
			blind.update({ id: app.id, route: null }, {}),
		).rejects.toSatisfy(unavailable);
		await expect(
			blind.update({ id: app.id, url: "http://192.168.1.51:8123" }, {}),
		).rejects.toSatisfy(unavailable);
		await expect(blind.recheck(app.id, {})).rejects.toSatisfy(unavailable);
		expect(rows()).toHaveLength(1);
		expect(rows()[0]?.routeId).toBe(appRoutes()[0]?.id);
		expect(rows()[0]?.url).toBe(NAS);
		expect(appRoutes()).toHaveLength(1);
		// a rename touches no route
		await blind.update({ id: app.id, title: "NAS 2" }, {});
		expect(rows()[0]?.title).toBe("NAS 2");
		// with the gateway back the delete works and takes the route along
		await apps.delete(app.id);
		expect(appRoutes()).toHaveLength(0);
	});

	test("a link app can be deleted and changed without the gateway", async () => {
		const link = await apps.create(
			{ title: "Docs", url: "https://example.org" },
			{},
		);
		const blind = new DesktopApps({ db, clock: () => T0 });
		await blind.update({ id: link.id, url: "https://example.com" }, {});
		await blind.delete(link.id);
		expect(rows()).toHaveLength(0);
	});

	test("a failed removal in update(route: null) keeps the row pointing at the route", async () => {
		const app = await routedApp();
		const original = gateway.removeRoute.bind(gateway);
		gateway.removeRoute = async () => {
			throw new NeoError("UNAVAILABLE", "caddy is away");
		};
		await expect(
			apps.update({ id: app.id, route: null }, {}),
		).rejects.toSatisfy(isCode("UNAVAILABLE"));
		gateway.removeRoute = original;
		expect(rows()[0]?.routeId).toBe(appRoutes()[0]?.id);
		expect(
			(await apps.update({ id: app.id, route: null }, {})).route,
		).toBeNull();
		expect(appRoutes()).toHaveLength(0);
	});

	test("the route is read through the stored route_id, and only if the app owns it", async () => {
		const first = await routedApp();
		const routeId = appRoutes()[0]?.id ?? "";
		db.insert(desktopApp)
			.values({
				id: "bbbbbbbbbbbb",
				title: "Other",
				url: "http://192.168.1.60:80",
				icon: { kind: "builtin", name: "globe" },
				routeId,
				createdAt: T0 + 1,
				updatedAt: T0 + 1,
			})
			.run();
		const listed = await apps.list();
		expect(listed.find((a) => a.id === first.id)?.route?.routeId).toBe(routeId);
		// an app that points at somebody else's route does not show it (and cannot change or remove it)
		expect(listed.find((a) => a.id === "bbbbbbbbbbbb")?.route).toBeNull();
		await apps.delete("bbbbbbbbbbbb");
		expect(appRoutes()).toHaveLength(1);
	});

	test("an app route without an app is removed by the sweep; routes with an app and other owners stay", async () => {
		const kept = await routedApp();
		await gateway.putRoute({
			owner: { kind: "app", id: "orphanorphan" },
			label: "ghost",
			upstream: {
				host: "192.168.1.60",
				port: 80,
				scheme: "http",
				tlsInsecure: false,
			},
			auth: "none",
		});
		expect(appRoutes()).toHaveLength(2);
		await apps.sweepOrphans();
		expect(appRoutes().map((r) => r.label)).toEqual(["nas"]);
		expect(appRoutes()[0]?.owner).toEqual({ kind: "app", id: kept.id });
	});

	test("the sweep runs in every periodic re-check of the gateway (a crash between the route and the row)", async () => {
		const unregister = gateway.registerRecheck(() => apps.sweepOrphans());
		// what create leaves behind when the process dies after putRoute and before the insert
		await gateway.putRoute({
			owner: { kind: "app", id: "crashcrash12" },
			label: "ghost",
			upstream: {
				host: "192.168.1.60",
				port: 80,
				scheme: "http",
				tlsInsecure: false,
			},
			auth: "none",
		});
		expect(appRoutes()).toHaveLength(1);
		await gateway.recheckApps();
		expect(appRoutes()).toHaveLength(0);
		unregister();
	});

	test("the sweep leaves an app alone whose route is put but whose row is not yet written", async () => {
		const put = gateway.putRoute.bind(gateway);
		let sweptDuringCreate = false;
		gateway.putRoute = async (input) => {
			const result = await put(input);
			await apps.sweepOrphans();
			sweptDuringCreate = true;
			return result;
		};
		const app = await apps.create({ title: "NAS", url: NAS, route }, {});
		expect(sweptDuringCreate).toBe(true);
		expect(app.route).not.toBeNull();
		expect(appRoutes()).toHaveLength(1);
		// afterwards the id is no longer protected
		db.delete(desktopApp).run();
		await apps.sweepOrphans();
		expect(appRoutes()).toHaveLength(0);
	});

	test("a failing removal in the sweep is survived and the other orphans still go", async () => {
		for (const [id, label, host] of [
			["orphanaaaaaa", "ghosta", "192.168.1.60"],
			["orphanbbbbbb", "ghostb", "192.168.1.61"],
		] as const)
			await gateway.putRoute({
				owner: { kind: "app", id },
				label,
				upstream: { host, port: 80, scheme: "http", tlsInsecure: false },
				auth: "none",
			});
		const original = gateway.removeRoute.bind(gateway);
		gateway.removeRoute = async (owner) => {
			if (owner.kind === "app" && owner.id === "orphanaaaaaa")
				throw new NeoError("UNAVAILABLE", "caddy is away");
			return original(owner);
		};
		await apps.sweepOrphans();
		gateway.removeRoute = original;
		expect(appRoutes().map((r) => r.label)).toEqual(["ghosta"]);
	});

	test("a crash after the route was put and before the row was written is healed: the sweep links the route to its app (N2)", async () => {
		const link = await apps.create({ title: "NAS", url: NAS }, {});
		// update() adds a route; the process dies before the row is updated
		const realUpdate = db.update.bind(db);
		db.update = ((table: Parameters<typeof db.update>[0]) => {
			if (table === desktopApp) throw new Error("crash");
			return realUpdate(table);
		}) as never;
		await expect(
			apps.update({ id: link.id, route: { ...route, auth: "none" } }, {}),
		).rejects.toThrow("crash");
		db.update = realUpdate;
		expect(appRoutes()).toHaveLength(1);
		expect(rows()[0]?.routeId).toBeNull();
		expect(apps.get(link.id).route).toBeNull();
		await apps.sweepOrphans();
		expect(rows()[0]?.routeId).toBe(appRoutes()[0]?.id);
		expect(apps.get(link.id).route).toMatchObject({
			label: "nas",
			auth: "none",
		});
		// the app can now remove its route
		await apps.update({ id: link.id, route: null }, {});
		expect(appRoutes()).toHaveLength(0);
	});

	test("a route the row points at wrongly is linked again; a correct link and other apps are left alone (N2)", async () => {
		const first = await routedApp();
		const good = appRoutes()[0]?.id;
		db.update(desktopApp).set({ routeId: "zzzzzzzzzzzz" }).run();
		await apps.sweepOrphans();
		expect(rows()[0]?.routeId).toBe(good);
		expect(rows()[0]?.id).toBe(first.id);
		const before = rows()[0]?.updatedAt;
		await apps.sweepOrphans();
		expect(rows()[0]?.updatedAt).toBe(before);
	});

	test("an app created while the sweep waits for Caddy is not removed with the stale list (N3)", async () => {
		for (const [id, label, host] of [
			["orphanaaaaaa", "ghosta", "192.168.1.60"],
			["orphanbbbbbb", "ghostb", "192.168.1.61"],
		] as const)
			await gateway.putRoute({
				owner: { kind: "app", id },
				label,
				upstream: { host, port: 80, scheme: "http", tlsInsecure: false },
				auth: "none",
			});
		const original = gateway.removeRoute.bind(gateway);
		gateway.removeRoute = async (owner) => {
			await original(owner);
			// while Caddy applied the first removal, the owner finished creating "b" (its row is written)
			if (owner.kind === "app" && owner.id === "orphanaaaaaa")
				db.insert(desktopApp)
					.values({
						id: "orphanbbbbbb",
						title: "B",
						url: "http://192.168.1.61",
						icon: { kind: "builtin", name: "globe" },
						routeId: null,
						createdAt: T0,
						updatedAt: T0,
					})
					.run();
		};
		await apps.sweepOrphans();
		gateway.removeRoute = original;
		expect(appRoutes().map((r) => r.label)).toEqual(["ghostb"]);
		expect(rows()[0]?.routeId).toBe(appRoutes()[0]?.id);
	});

	test("an id that is being created is also checked again right before its removal (N3)", async () => {
		await gateway.putRoute({
			owner: { kind: "app", id: "orphanaaaaaa" },
			label: "ghosta",
			upstream: {
				host: "192.168.1.60",
				port: 80,
				scheme: "http",
				tlsInsecure: false,
			},
			auth: "none",
		});
		await gateway.putRoute({
			owner: { kind: "app", id: "orphanbbbbbb" },
			label: "ghostb",
			upstream: {
				host: "192.168.1.61",
				port: 80,
				scheme: "http",
				tlsInsecure: false,
			},
			auth: "none",
		});
		const original = gateway.removeRoute.bind(gateway);
		gateway.removeRoute = async (owner) => {
			await original(owner);
			// a create() of "b" has put its route and is waiting for the row
			(apps as unknown as { creating: Set<string> }).creating.add(
				"orphanbbbbbb",
			);
		};
		await apps.sweepOrphans();
		gateway.removeRoute = original;
		expect(appRoutes().map((r) => r.label)).toEqual(["ghostb"]);
	});

	test("the sweep does not link an app to a route that was removed while it was busy (R4)", async () => {
		await gateway.putRoute({
			owner: { kind: "app", id: "orphanaaaaaa" },
			label: "ghosta",
			upstream: {
				host: "192.168.1.60",
				port: 80,
				scheme: "http",
				tlsInsecure: false,
			},
			auth: "none",
		});
		const routed = await routedApp();
		const original = gateway.removeRoute.bind(gateway);
		gateway.removeRoute = async (owner) => {
			await original(owner);
			// while Caddy applied that removal, the owner took the route off app "routed" (route removed, then the row written)
			if (owner.kind === "app" && owner.id === "orphanaaaaaa") {
				await original({ kind: "app", id: routed.id });
				db.update(desktopApp)
					.set({ routeId: null })
					.where(eq(desktopApp.id, routed.id))
					.run();
			}
		};
		await apps.sweepOrphans();
		gateway.removeRoute = original;
		expect(appRoutes()).toEqual([]);
		expect(rows().find((r) => r.id === routed.id)?.routeId).toBeNull();
	});

	test("without a gateway the sweep does nothing", async () => {
		await expect(
			new DesktopApps({ db, clock: () => T0 }).sweepOrphans(),
		).resolves.toBeUndefined();
	});
});

describe("desktop.sources.list", () => {
	test("a stack that has an internal name (a row, also switched off, and no route yet) is not offered as a candidate", async () => {
		stackRows = [
			{ id: "aaaaaaaaaaaa", name: "named", direct: null, deployedRev: 1 },
			{ id: "bbbbbbbbbbbb", name: "bare", direct: null, deployedRev: 1 },
		];
		const web = [
			{
				name: "web",
				ports: [{ container: 80, protocol: "tcp" }],
				exposes: [],
				networkMode: null,
			},
		];
		stackServices.named = web;
		stackServices.bare = web;
		db.insert(stackExposure)
			.values({
				id: "0123456789ab",
				stackId: "aaaaaaaaaaaa",
				label: "named",
				service: "web",
				port: 80,
				enabled: false,
				access: { kind: "any" },
				auth: "none",
				updatedAt: T0,
			})
			.run();
		const sources = await caller().desktop.sources.list({ candidates: true });
		expect(sources.candidates.map((c) => c.stack)).toEqual(["bare"]);
	});

	test("public names, direct ports and the candidates without an internal address", async () => {
		stackRows = [
			{
				id: "aaaaaaaaaaaa",
				name: "media",
				direct: { service: "web", containerPort: 8096, hostPort: 8096 },
				deployedRev: 1,
			},
			{
				id: "bbbbbbbbbbbb",
				name: "notes",
				direct: null,
				deployedRev: 1,
			},
			{
				id: "cccccccccccc",
				name: "draft",
				direct: null,
				deployedRev: null,
			},
		];
		stackServices.media = [
			{
				name: "web",
				ports: [{ container: 8096, protocol: "tcp" }],
				exposes: [],
				networkMode: null,
			},
			{ name: "db", ports: [], exposes: [5432], networkMode: null },
		];
		stackServices.notes = [
			{ name: "app", ports: [], exposes: [3000], networkMode: null },
			{ name: "host", ports: [], exposes: [8080], networkMode: "host" },
			{
				name: "dns",
				ports: [{ container: 53, protocol: "udp" }],
				exposes: [],
				networkMode: null,
			},
		];
		stackServices.draft = [
			{
				name: "web",
				ports: [{ container: 80, protocol: "tcp" }],
				exposes: [],
				networkMode: null,
			},
		];
		// notes has a route already: not a candidate
		await gateway.putRoute({
			owner: { kind: "stack", id: "bbbbbbbbbbbb" },
			label: "notes",
			upstream: {
				host: "192.168.1.60",
				port: 3000,
				scheme: "http",
				tlsInsecure: false,
			},
		});
		db.insert(publicHostname)
			.values({
				id: "pub-1",
				stackId: "aaaaaaaaaaaa",
				kind: "stack",
				hostname: "media.example.test",
				zone: "example.test",
				service: "web",
				port: 8096,
				access: { mode: "access", emails: ["a@b.co"] },
				enabled: true,
				dnsState: "ok",
				createdAt: T0,
			})
			.run();
		db.insert(publicHostname)
			.values({
				id: "pub-panel",
				stackId: null,
				kind: "panel",
				hostname: "neo.example.test",
				zone: "example.test",
				service: null,
				port: null,
				access: { mode: "public" },
				enabled: true,
				dnsState: "ok",
				createdAt: T0,
			})
			.run();
		const sources = await caller().desktop.sources.list({ candidates: true });
		// the candidates cost a compose analysis per stack: not computed unless asked
		expect((await caller().desktop.sources.list()).candidates).toEqual([]);
		expect(sources.publicNames).toEqual([
			{
				id: "pub-1",
				stack: "media",
				hostname: "media.example.test",
				url: "https://media.example.test",
				service: "web",
				enabled: true,
				access: "access",
			},
		]);
		expect(sources.direct).toEqual([
			{
				stackId: "aaaaaaaaaaaa",
				stack: "media",
				service: "web",
				hostPort: 8096,
				url: "http://192.168.1.2:8096",
			},
		]);
		// media has no internal address: its web service is offered; db is not a web port; notes has a route; draft is not deployed
		expect(sources.candidates).toEqual([
			{ stack: "media", service: "web", port: 8096 },
		]);
	});

	test("without the gateway there are no candidates, and without stacks nothing", async () => {
		const bare = new DesktopApps({ db, clock: () => T0 });
		expect(await bare.sources()).toEqual({
			publicNames: [],
			direct: [],
			candidates: [],
		});
	});
});

describe("desktop.apps: an app behind neod's sign-in", () => {
	const login = { ...route, auth: "login" as const };
	const made = () =>
		caller().desktop.apps.create({
			title: "Home Assistant",
			url: NAS,
			route: login,
		});
	const refused = /sign-in with neod/;

	test("is made with its rules of sign-in, the strict ones", async () => {
		const app = await made();
		expect(app.route?.auth).toBe("login");
		expect(clientOf(db, { kind: "app", id: app.id })?.policy).toEqual(
			DEFAULT_LOGIN_POLICY,
		);
	});

	test("an old tab that knows only open or desktop-only changes nothing", async () => {
		const app = await made();
		for (const auth of ["none", "neo"] as const) {
			await expect(
				caller().desktop.apps.update({
					id: app.id,
					title: "Renamed",
					route: { ...route, auth },
				}),
			).rejects.toThrow(refused);
		}
		expect(appRoutes()[0]?.auth).toBe("login");
		expect(rows()[0]?.title).toBe("Home Assistant");
	});

	test("renamed, given another name or moved to another address it stays behind the sign-in", async () => {
		const app = await made();
		await caller().desktop.apps.update({ id: app.id, title: "House" });
		await caller().desktop.apps.update({
			id: app.id,
			route: { ...login, label: "house" },
		});
		// another address leaves this one to whoever adds an app for it next: that takes the owner's step
		const move = { id: app.id, url: "http://192.168.1.51:8123" };
		await expect(caller().desktop.apps.update(move)).rejects.toThrow(
			/widen: true/,
		);
		confirmed = true;
		await caller().desktop.apps.update({ ...move, widen: true });
		expect(appRoutes()).toMatchObject([{ label: "house", auth: "login" }]);
	});

	const second = (auth: "none" | "neo") =>
		caller().desktop.apps.create({
			title: "Beside",
			url: NAS,
			route: { ...route, label: "beside", auth },
		});

	test("it is not opened beside itself: not taken off, not made a second time without sign-in", async () => {
		const app = await made();
		for (const call of [
			() => caller().desktop.apps.update({ id: app.id, route: null }),
			() => second("none"),
		])
			await expect(call()).rejects.toThrow(/sign-in with neod.*widen: true/s);
		expect(rows()).toHaveLength(1);
		expect(appRoutes()).toMatchObject([{ label: "nas", auth: "login" }]);
		// for the desktop only it is no way around
		await expect(second("neo")).resolves.toMatchObject({ title: "Beside" });
	});

	const told = /may treat a visitor as its owner/;
	const tells = (id: string) =>
		saveClient(
			db,
			1,
			{ kind: "app", id },
			{
				name: "nas",
				policy: { ...DEFAULT_LOGIN_POLICY, tellApp: true },
				enabled: true,
				portsConfirmed: true,
			},
		);

	test("a second address with sign-in that tells nobody takes the step once the first one tells", async () => {
		tells((await made()).id);
		const another = {
			title: "Beside",
			url: NAS,
			route: { ...login, label: "beside" },
		};
		await expect(caller().desktop.apps.create(another)).rejects.toThrow(told);
		expect(rows()).toHaveLength(1);
		confirmed = true;
		await caller().desktop.apps.create({ ...another, widen: true });
		expect(confirmed).toBe(false);
		expect(rows()).toHaveLength(2);
	});

	test("an open address beside a public name that tells takes the step", async () => {
		db.insert(publicHostname)
			.values({
				id: "p-told",
				kind: "machine",
				machineId: "11111111-2222-4333-8444-555555555555",
				machineHost: "192.168.1.50",
				port: 8123,
				hostname: "house.example.test",
				zone: "example.test",
				access: { mode: "access", emails: ["sam@example.com"] },
				createdAt: 1,
			})
			.run();
		db.insert(appPublic).values({ hostnameId: "p-told", tellApp: true }).run();
		await expect(second("none")).rejects.toThrow(told);
		expect(rows()).toHaveLength(0);
		await expect(second("neo")).resolves.toMatchObject({ title: "Beside" });
	});

	test("the Assistant is refused whatever it sends; the panel goes on with widen and the password", async () => {
		const app = await made();
		const off = { id: app.id, route: null, widen: true };
		confirmed = true;
		await expect(
			caller(true, {
				assistant: { chatId: "c1" },
			} as never).desktop.apps.update(off),
		).rejects.toSatisfy(isCode("FORBIDDEN"));
		expect(confirmed).toBe(true);
		confirmed = false;
		await expect(caller().desktop.apps.update(off)).rejects.toSatisfy(
			isCode("FORBIDDEN"),
		);
		confirmed = true;
		await expect(caller().desktop.apps.update(off)).resolves.toMatchObject({
			id: app.id,
		});
		expect(appRoutes()).toEqual([]);
	});

	test("nor does the Assistant open it beside itself, in any way, whatever it sends", async () => {
		const app = await made();
		confirmed = true;
		const assistant = caller(true, {
			assistant: { chatId: "c1" },
		} as never).desktop.apps;
		for (const call of [
			() =>
				assistant.create({
					title: "Beside",
					url: NAS,
					route: { ...route, label: "beside", auth: "none" },
					widen: true,
				} as never),
			() =>
				assistant.update({
					id: app.id,
					url: "http://192.168.1.50:9999",
					widen: true,
				}),
		])
			await expect(call()).rejects.toSatisfy(isCode("FORBIDDEN"));
		expect(confirmed).toBe(true);
		expect(rows()).toHaveLength(1);
		expect(appRoutes()).toMatchObject([{ label: "nas", auth: "login" }]);
	});

	test("deleting it takes the owner's step: `widen` and the password", async () => {
		const app = await made();
		for (const over of [
			{ assistant: { chatId: "c1" } },
			{ apiToken: { id: "t1", scope: "control" } },
		])
			await expect(
				caller(true, over as never).desktop.apps.delete({
					id: app.id,
					widen: true,
				}),
			).rejects.toSatisfy(isCode("FORBIDDEN"));
		await expect(caller().desktop.apps.delete({ id: app.id })).rejects.toThrow(
			/added again would start without it.*widen: true/s,
		);
		confirmed = false;
		await expect(
			caller().desktop.apps.delete({ id: app.id, widen: true }),
		).rejects.toThrow(/password/i);
		expect(appRoutes()).toMatchObject([{ label: "nas", auth: "login" }]);
		confirmed = true;
		await caller().desktop.apps.delete({ id: app.id, widen: true });
		expect(confirmed).toBe(false);
		expect(appRoutes()).toEqual([]);
	});

	test("an app without sign-in is removed by the Assistant as before", async () => {
		const app = await second("neo");
		await caller(true, {
			assistant: { chatId: "c1" },
		} as never).desktop.apps.delete({ id: app.id });
		expect(rows()).toEqual([]);
	});

	test("an open app is narrowed to the sign-in with the same save", async () => {
		const app = await caller().desktop.apps.create({
			title: "Home Assistant",
			url: NAS,
			route: { ...route, auth: "none" },
		});
		await caller().desktop.apps.update({
			id: app.id,
			route: { ...login, label: "house" },
		});
		expect(appRoutes()).toMatchObject([{ label: "house", auth: "login" }]);
		expect(clientOf(db, { kind: "app", id: app.id })).not.toBeNull();
	});
});
