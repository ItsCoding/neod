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
import { NeoError, ownerSlotOf } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	type FakeCloudflare,
	startFakeCloudflare,
} from "../../../../tests/fakes/fake-cloudflare.js";
import { readPolicy, writePolicy } from "../access/policy.js";
import { giveAccess } from "../app-login/guest-access.js";
import type { Context } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import {
	appPerson,
	audit,
	publicHostname,
	stack,
	stackExposure,
} from "../db/schema.js";
import { ServiceGrants } from "../desktop/grants.js";
import { png } from "../desktop/icon-fixtures.js";
import { DesktopServices } from "../desktop/service.js";
import { Gateway } from "../gateway/service.js";
import { appRouter } from "./index.js";

const TOKEN = "cf_token_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789";
const NAMES = { base: "example.test", sub: "lab" };
const T0 = 1_800_000_000_000;
const UUID = "d4c2a6e0-8b52-4a3e-9b57-0a6d6f8f1c11";
const UPSTREAM = {
	host: "192.168.1.50",
	port: 3000,
	scheme: "http" as const,
	tlsInsecure: false,
};

let dir: string;
let fake: FakeCloudflare;
let db: ReturnType<typeof openDb>;
let gateway: Gateway;
let caddy: MockCaddy;
let grants: ServiceGrants;
let desktop: DesktopServices;
let features: string[];
let active: boolean;
let csrfOk: boolean;
let confirmed: boolean;
let mode: "gateway" | "interim";
let probed: string[];
let iconAsked: string[];
let iconTable: Record<
	string,
	{
		status: number;
		headers: Record<string, string>;
		body: Buffer;
		truncated: boolean;
	}
>;
let probeStatus: number;
let setStackAuthCalls: [string, string, string][];
/** `stackIconLabel` was asked for (stack id, slot); the table answers by `id|slot`. */
let iconLabelCalls: [string, string][];
let iconLabels: Record<string, string>;

beforeEach(async () => {
	iconLabelCalls = [];
	iconLabels = {};
	dir = mkdtempSync(join(tmpdir(), "neo-desktop-router-"));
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
		appLoginSocket: "/run/neo/app-login.sock",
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
	});
	await gateway.configure({ names: NAMES, token: TOKEN });
	grants = new ServiceGrants({
		clock: () => T0,
		routes: () => gateway.routes(),
		names: () => gateway.names(),
		isLive: () => active,
	});
	probed = [];
	iconAsked = [];
	iconTable = {};
	probeStatus = 200;
	setStackAuthCalls = [];
	desktop = new DesktopServices({
		gateway,
		grants,
		clock: () => T0,
		stackName: (id) => (id === "notes" ? "Notes" : undefined),
		machineName: (uuid) => (uuid === UUID ? "dev-box" : undefined),
		appName: (id) => (id === "mnopqrstuvwx" ? "Home Assistant" : undefined),
		setStackAuth: async (id, slot, auth, options) => {
			setStackAuthCalls.push([id, slot, auth]);
			const route = gateway
				.routes()
				.find(
					(r) =>
						r.owner.kind === "stack" &&
						r.owner.id === id &&
						ownerSlotOf(r.owner) === slot,
				);
			if (route) await gateway.setRouteAuth(route.id, auth, options);
		},
		stackIconLabel: async (id, slot) => {
			iconLabelCalls.push([id, slot]);
			return iconLabels[`${id}|${slot}`];
		},
		probeGet: async (target) => {
			probed.push(
				"host" in target ? `${target.host}:${target.port}` : target.socketPath,
			);
			return { status: probeStatus, headers: {} };
		},
		// the apps' icons are looked for at the same fake upstreams: never a real dial
		iconGet: async (target, path) => {
			iconAsked.push(`${target.host}:${target.port}${path}`);
			const hit = iconTable[path];
			return (
				hit ?? {
					status: 404,
					headers: {},
					body: Buffer.alloc(0),
					truncated: false,
				}
			);
		},
	});
	features = ["gateway", "desktop", "desktop.services"];
	active = true;
	csrfOk = true;
	confirmed = false;
	mode = "gateway";
});
afterEach(async () => {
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
		policy: { transportMode: () => mode },
		...over,
		services: { gateway, desktop, serviceGrants: grants },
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

const stackRoute = (
	id: string,
	label: string,
	auth: "none" | "neo",
	slot?: string,
) =>
	gateway.putRoute({
		owner: { kind: "stack", id, ...(slot ? { slot } : {}) },
		label,
		upstream: UPSTREAM,
		auth,
	});

describe("desktop.services access", () => {
	test("every procedure needs a session", async () => {
		const c = caller(false);
		const r = await stackRoute("notes", "notes", "neo");
		const unauthenticated = isCode("UNAUTHENTICATED", "UNAUTHORIZED");
		await expect(c.desktop.services.list()).rejects.toSatisfy(unauthenticated);
		await expect(c.desktop.services.open({ routeId: r.id })).rejects.toSatisfy(
			unauthenticated,
		);
		await expect(c.desktop.services.probe({ routeId: r.id })).rejects.toSatisfy(
			unauthenticated,
		);
		await expect(
			c.desktop.services.setAuth({ routeId: r.id, auth: "none" }),
		).rejects.toSatisfy(unauthenticated);
		// a revoked session counts the same
		active = false;
		await expect(caller().desktop.services.list()).rejects.toSatisfy(
			unauthenticated,
		);
	});

	test("the mutations need the CSRF token", async () => {
		const r = await stackRoute("notes", "notes", "neo");
		csrfOk = false;
		for (const call of [
			() => caller().desktop.services.open({ routeId: r.id }),
			() => caller().desktop.services.probe({ routeId: r.id }),
			() => caller().desktop.services.setAuth({ routeId: r.id, auth: "none" }),
		])
			await expect(call()).rejects.toSatisfy(isCode("FORBIDDEN"));
		expect(grants.count("s1").tickets).toBe(0);
		expect(gateway.routes()[0]?.auth).toBe("neo");
		// a query needs none
		await expect(caller().desktop.services.list()).resolves.toHaveLength(1);
	});

	test("each of the three features is required: desktop, desktop.services and gateway", async () => {
		const r = await stackRoute("notes", "notes", "neo");
		for (const missing of ["desktop", "desktop.services", "gateway"]) {
			features = ["gateway", "desktop", "desktop.services"].filter(
				(f) => f !== missing,
			);
			const c = caller();
			for (const call of [
				() => c.desktop.services.list(),
				() => c.desktop.services.open({ routeId: r.id }),
				() => c.desktop.services.probe({ routeId: r.id }),
				() => c.desktop.services.setAuth({ routeId: r.id, auth: "none" }),
			])
				await expect(call(), missing).rejects.toSatisfy(
					isCode("UNAVAILABLE", "SERVICE_UNAVAILABLE"),
				);
		}
		expect(grants.count("s1").tickets).toBe(0);
		expect(probed).toEqual([]);
		expect(gateway.routes()[0]?.auth).toBe("neo");
	});

	test("without the desktop service object it is UNAVAILABLE too", async () => {
		const c = appRouter.createCaller({
			...ctx(),
			services: { gateway },
		} as unknown as Context);
		await expect(c.desktop.services.list()).rejects.toSatisfy(
			isCode("UNAVAILABLE", "SERVICE_UNAVAILABLE"),
		);
	});
});

describe("desktop.services.list", () => {
	test("every route with its owner, title, origin, access and framing; the panel is not in it", async () => {
		await stackRoute("notes", "notes", "neo");
		await gateway.putRoute({
			owner: { kind: "machine", uuid: UUID },
			label: "dev",
			upstream: { ...UPSTREAM, host: "192.168.1.51" },
		});
		await gateway.putRoute({
			owner: { kind: "app", id: "abcdefghijkl" },
			label: "nas",
			upstream: { ...UPSTREAM, host: "192.168.1.60" },
			auth: "neo",
		});
		const list = await caller().desktop.services.list();
		expect(list.map((s) => s.label)).toEqual(["dev", "nas", "notes"]);
		expect(list.find((s) => s.label === "notes")).toMatchObject({
			title: "Notes",
			origin: "https://notes.lab.example.test",
			owner: { kind: "stack", name: "Notes" },
			auth: "neo",
			frame: "unknown",
			checkedAt: null,
		});
		expect(list.find((s) => s.label === "dev")).toMatchObject({
			owner: { kind: "machine", name: "dev-box" },
			auth: "none",
		});
		expect(list.find((s) => s.label === "nas")).toMatchObject({
			owner: { kind: "app", name: "nas" },
			auth: "neo",
		});
		expect(JSON.stringify(list)).not.toContain("192.168.1");
	});

	test("a custom app's route is titled with the app's name, and with its label when the app is not known", async () => {
		await gateway.putRoute({
			owner: { kind: "app", id: "mnopqrstuvwx" },
			label: "ha",
			upstream: { ...UPSTREAM, host: "192.168.1.61" },
			auth: "neo",
		});
		const list = await caller().desktop.services.list();
		expect(list).toEqual([
			expect.objectContaining({
				label: "ha",
				title: "Home Assistant",
				owner: { kind: "app", name: "Home Assistant" },
			}),
		]);
	});

	test("a route whose owner is gone is not listed", async () => {
		await stackRoute("deleted-stack", "ghost", "neo");
		expect(await caller().desktop.services.list()).toEqual([]);
	});

	test("the app's own icon: none at first, a same-origin URL (no address) once the server has found it", async () => {
		iconTable["/favicon.ico"] = {
			status: 200,
			headers: {},
			body: png(32, 32),
			truncated: false,
		};
		await gateway.putRoute({
			owner: { kind: "app", id: "abcdefghijkl" },
			label: "nas",
			upstream: { ...UPSTREAM, host: "192.168.1.60" },
			auth: "neo",
		});
		const first = (await caller().desktop.services.list())[0];
		expect(first?.iconUrl).toBeUndefined();
		// the list started the search in the background; wait for it
		await desktop.icons.get(first?.routeId ?? "");
		const second = (await caller().desktop.services.list())[0];
		expect(second?.iconUrl).toMatch(
			/^\/api\/desktop\/icon\/[a-z0-9]{12}\?v=[a-f0-9]{12}$/,
		);
		// the upstream was asked at its pinned address, and the list shows no address
		expect(iconAsked.every((a) => a.startsWith("192.168.1.60:3000/"))).toBe(
			true,
		);
		expect(JSON.stringify(second)).not.toContain("192.168.1");
	});

	test("a route that answers for the first time is looked at again for its icon", async () => {
		await gateway.putRoute({
			owner: { kind: "app", id: "abcdefghijkl" },
			label: "nas",
			upstream: { ...UPSTREAM, host: "192.168.1.60" },
			auth: "neo",
		});
		const routeId = (await caller().desktop.services.list())[0]?.routeId ?? "";
		expect(await desktop.icons.get(routeId)).toBeNull();
		iconTable["/favicon.ico"] = {
			status: 200,
			headers: {},
			body: png(32, 32),
			truncated: false,
		};
		// still the negative answer: it is remembered
		expect(await desktop.icons.get(routeId)).toBeNull();
		await caller().desktop.services.probe({ routeId });
		expect((await desktop.icons.get(routeId))?.kind).toBe("png");
	});
});

describe("desktop.services.open", () => {
	test("returns the one-time URL on the app's own host: the ticket and the path, nothing else", async () => {
		const r = await stackRoute("notes", "notes", "neo");
		const res = await caller().desktop.services.open({ routeId: r.id });
		const url = new URL(res.url);
		expect(url.origin).toBe("https://notes.lab.example.test");
		expect(url.pathname).toBe("/.well-known/neo-desktop/enter");
		expect([...url.searchParams.keys()].sort()).toEqual(["next", "t"]);
		expect(url.searchParams.get("next")).toBe("/");
		expect(url.searchParams.get("t")).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(res.expiresAt).toBe(T0 + 30_000);
		// the ticket is for this session and this host
		const entered = grants.enter(
			url.searchParams.get("t") ?? "",
			"notes.lab.example.test",
		);
		expect(entered.ok).toBe(true);
	});

	test("the path is kept (Browser app), validated by the schema before anything is issued", async () => {
		const r = await stackRoute("notes", "notes", "neo");
		const res = await caller().desktop.services.open({
			routeId: r.id,
			next: "/a/b?x=1",
		});
		expect(new URL(res.url).searchParams.get("next")).toBe("/a/b?x=1");
		for (const next of [
			"//evil.test",
			"/\\evil.test",
			"https://evil.test",
			"x",
			"",
		])
			await expect(
				caller().desktop.services.open({ routeId: r.id, next }),
			).rejects.toSatisfy(isCode("BAD_REQUEST", "INVALID"));
		// 1 ticket for the good call, none for the refused ones
		expect(grants.count("s1").tickets).toBe(1);
	});

	test("the panel must be locked to the gateway: in the interim mode it is UNAVAILABLE and no ticket exists", async () => {
		const r = await stackRoute("notes", "notes", "neo");
		mode = "interim";
		await expect(
			caller().desktop.services.open({ routeId: r.id }),
		).rejects.toSatisfy(isCode("UNAVAILABLE", "SERVICE_UNAVAILABLE"));
		expect(grants.count("s1").tickets).toBe(0);
		// reading the list is allowed (the Services section explains what is missing)
		await expect(caller().desktop.services.list()).resolves.toHaveLength(1);
	});

	test("a route that is not desktop-only, or does not exist, is NOT_FOUND", async () => {
		const plain = await stackRoute("plain", "plain", "none");
		await expect(
			caller().desktop.services.open({ routeId: plain.id }),
		).rejects.toSatisfy(isCode("NOT_FOUND"));
		await expect(
			caller().desktop.services.open({ routeId: "aaaaaaaaaaaa" }),
		).rejects.toSatisfy(isCode("NOT_FOUND"));
		await expect(
			caller().desktop.services.open({ routeId: "../x" } as never),
		).rejects.toBeDefined();
		expect(grants.count("s1").tickets).toBe(0);
	});

	test("opening is a plain authed mutation (owner decision Q4)", async () => {
		const r = await stackRoute("notes", "notes", "neo");
		await expect(
			caller().desktop.services.open({ routeId: r.id }),
		).resolves.toBeDefined();
	});
});

describe("desktop.services.setAuth", () => {
	test("neod to none switches it, audits it and drops the route's grants", async () => {
		const r = await stackRoute("notes", "notes", "neo");
		grants.issueTicket("s1", T0 + 1e9, r.id);
		await caller().desktop.services.setAuth({ routeId: r.id, auth: "none" });
		expect(gateway.routes()[0]?.auth).toBe("none");
		expect(grants.count("s1").tickets).toBe(0);
		expect(setStackAuthCalls).toEqual([["notes", "", "none"]]);
		expect(db.select().from(audit).all()).toMatchObject([
			{ action: "desktop.service.auth none", target: "notes", actor: "owner" },
		]);
	});

	test("a stack with several internal names: each is its own app, and setAuth of one route passes that route's slot", async () => {
		const a = await stackRoute("notes", "notes", "neo", "aaa111");
		const b = await stackRoute("notes", "notes-api", "neo", "bbb222");
		const apps = await caller().desktop.services.list();
		expect(apps.map((s) => s.label).sort()).toEqual(["notes", "notes-api"]);
		expect(new Set(apps.map((s) => s.routeId)).size).toBe(2);
		// one stack, one title: the apps differ by route
		expect(new Set(apps.map((s) => s.title))).toEqual(new Set(["Notes"]));
		await caller().desktop.services.setAuth({ routeId: b.id, auth: "none" });
		expect(setStackAuthCalls).toEqual([["notes", "bbb222", "none"]]);
		expect(gateway.routes().find((r) => r.id === a.id)?.auth).toBe("neo");
		expect(gateway.routes().find((r) => r.id === b.id)?.auth).toBe("none");
	});

	test("the icon label is asked per route: the stack and the slot of that very route", async () => {
		iconLabels["notes|aaa111"] = "jellyfin";
		const a = await stackRoute("notes", "notes", "neo", "aaa111");
		const b = await stackRoute("notes", "notes-api", "neo", "bbb222");
		await desktop.icons.get(a.id);
		await desktop.icons.get(b.id);
		expect(iconLabelCalls).toEqual([
			["notes", "aaa111"],
			["notes", "bbb222"],
		]);
	});

	test("a sign-in switched on beside a public name for anyone takes `widen` and the password", async () => {
		features = ["gateway", "desktop", "desktop.services", "app-login"];
		db.insert(stack)
			.values({
				id: "notes",
				name: "notes",
				sourceKind: "inline",
				source: { kind: "inline" },
				tags: [],
				autoDeploy: {},
				restartPolicy: "unless-stopped",
				hooks: {},
				limits: {},
				createdAt: 1,
				updatedAt: 1,
			} as unknown as typeof stack.$inferInsert)
			.run();
		db.insert(stackExposure)
			.values({
				id: "aaa111",
				stackId: "notes",
				label: "notes",
				service: "web",
				port: 3000,
				access: { kind: "any" },
				auth: "neo",
				updatedAt: 1,
			})
			.run();
		db.insert(publicHostname)
			.values({
				id: "p1",
				kind: "stack",
				stackId: "notes",
				hostname: "notes.example.test",
				zone: "example.test",
				service: "web",
				port: 3000,
				access: { mode: "public" },
				createdAt: 1,
			})
			.run();
		const r = await stackRoute("notes", "notes", "neo", "aaa111");
		const set = (widen?: boolean, over: Partial<Context> = {}) =>
			caller(true, over).desktop.services.setAuth({
				routeId: r.id,
				auth: "login",
				...(widen ? { widen } : {}),
			});
		await expect(set()).rejects.toThrow(/widen: true/);
		await expect(set(true)).rejects.toThrow(/Confirm with your password/);
		confirmed = true;
		for (const over of [{ apiToken: {} }, { assistant: {} }])
			await expect(set(true, over as Partial<Context>)).rejects.toBeDefined();
		expect(gateway.routes()[0]?.auth).toBe("neo");
		expect(confirmed).toBe(true);
		await set(true);
		expect(gateway.routes()[0]?.auth).toBe("login");
		expect(confirmed).toBe(false);
	});

	/** A desktop-only address of a LAN app that a guest was given. */
	const withGuest = async () => {
		features = ["gateway", "desktop", "desktop.services", "app-login"];
		const route = await gateway.putRoute({
			owner: { kind: "app", id: "mnopqrstuvwx" },
			label: "ha",
			upstream: UPSTREAM,
			auth: "neo",
		});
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
		giveAccess(db, T0, "guest", route, {});
		return route;
	};

	test("a desktop-only address with guests takes a sign-in with `widen` and the password", async () => {
		const r = await withGuest();
		const set = (widen?: boolean, over: Partial<Context> = {}) =>
			caller(true, over).desktop.services.setAuth({
				routeId: r.id,
				auth: "login",
				...(widen ? { widen } : {}),
			});
		await expect(set()).rejects.toThrow(
			/the guests you gave this address get in.*widen: true/s,
		);
		await expect(set(true)).rejects.toThrow(/Confirm with your password/);
		confirmed = true;
		for (const over of [{ apiToken: {} }, { assistant: {} }])
			await expect(set(true, over as Partial<Context>)).rejects.toBeDefined();
		expect(gateway.routes()[0]?.auth).toBe("neo");
		expect(confirmed).toBe(true);
		await set(true);
		expect(gateway.routes()[0]?.auth).toBe("login");
		expect(confirmed).toBe(false);
	});

	test("beside a public name and with guests both are said, and one password covers both", async () => {
		features = ["gateway", "desktop", "desktop.services", "app-login"];
		db.insert(publicHostname)
			.values({
				id: "p1",
				kind: "machine",
				machineId: UUID,
				hostname: "vm.example.test",
				zone: "example.test",
				port: 3000,
				access: { mode: "public" },
				createdAt: 1,
			})
			.run();
		const r = await gateway.putRoute({
			owner: { kind: "machine", uuid: UUID },
			label: "vm",
			upstream: UPSTREAM,
			auth: "neo",
		});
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
		giveAccess(db, T0, "guest", r, {});
		const set = (widen?: boolean) =>
			caller().desktop.services.setAuth({
				routeId: r.id,
				auth: "login",
				...(widen ? { widen } : {}),
			});
		await expect(set()).rejects.toThrow(
			/vm\.example\.test.*guests you gave this address get in.*widen: true/s,
		);
		confirmed = true;
		await set(true);
		expect(gateway.routes()[0]?.auth).toBe("login");
		expect(confirmed).toBe(false);
	});

	test("a change that is refused asks for no password", async () => {
		features = ["gateway", "desktop", "desktop.services", "app-login"];
		const guarded = await stackRoute("notes", "notes", "neo", "aaaaaaaaaaaa");
		const side = await stackRoute("notes", "side", "neo", "bbbbbbbbbbbb");
		for (const routeId of [guarded.id, side.id])
			await caller().desktop.services.setAuth({ routeId, auth: "login" });
		confirmed = true;
		// it stands beside an address with sign-in, and it has one itself, which is not taken off from here
		await expect(
			caller().desktop.services.setAuth({
				routeId: side.id,
				auth: "none",
				widen: true,
			}),
		).rejects.toThrow(/Reload neod and change it under Sign-in/);
		expect(confirmed).toBe(true);
		expect(gateway.routes().map((route) => route.auth)).toEqual([
			"login",
			"login",
		]);
	});

	test("none to neod narrows the exposure: the session is enough", async () => {
		const r = await stackRoute("notes", "notes", "none");
		await caller().desktop.services.setAuth({ routeId: r.id, auth: "neo" });
		expect(gateway.routes()[0]?.auth).toBe("neo");
	});

	test("a switch to neod that Caddy did not take is retried by the same call: a second failure still fails, a success applies and audits (N1)", async () => {
		const r = await stackRoute("notes", "notes", "none");
		const load = caddy.load.bind(caddy);
		caddy.load = async () => {
			throw new NeoError("UNAVAILABLE", "Caddy refused the configuration");
		};
		const set = () =>
			caller().desktop.services.setAuth({ routeId: r.id, auth: "neo" });
		await expect(set()).rejects.toSatisfy(isCode("UNAVAILABLE"));
		expect(gateway.routes()[0]?.auth).toBe("neo");
		// the app is still open in Caddy: the retry must try again, and say so while it keeps failing
		await expect(set()).rejects.toSatisfy(isCode("UNAVAILABLE"));
		caddy.load = load;
		await set();
		expect(JSON.stringify(await caddy.config())).toContain("handle_response");
		// a further call finds Caddy running it: nothing to apply, nothing more to audit
		await set();
		expect(db.select().from(audit).all()).toMatchObject([
			{ action: "desktop.service.auth neo (not applied)", target: "notes" },
			{ action: "desktop.service.auth neo", target: "notes" },
		]);
		expect(db.select().from(audit).all()).toHaveLength(2);
	});

	test("to `login` the session is enough, and a switch Caddy did not take is retried like the one to desktop-only", async () => {
		const r = await stackRoute("notes", "notes", "none");
		const load = caddy.load.bind(caddy);
		caddy.load = async () => {
			throw new NeoError("UNAVAILABLE", "Caddy refused the configuration");
		};
		const set = () =>
			caller().desktop.services.setAuth({ routeId: r.id, auth: "login" });
		await expect(set()).rejects.toSatisfy(isCode("UNAVAILABLE"));
		expect(gateway.routes()[0]?.auth).toBe("login");
		await expect(set()).rejects.toSatisfy(isCode("UNAVAILABLE"));
		caddy.load = load;
		await set();
		expect(JSON.stringify(await caddy.config())).toContain("handle_response");
	});

	test("an address behind the sign-in is taken off it by neither value", async () => {
		const r = await stackRoute("notes", "notes", "none");
		await caller().desktop.services.setAuth({ routeId: r.id, auth: "login" });
		for (const auth of ["none", "neo"] as const)
			await expect(
				caller().desktop.services.setAuth({ routeId: r.id, auth }),
			).rejects.toThrow(/sign-in with neod/);
		expect(gateway.routes()[0]?.auth).toBe("login");
	});

	test("opening an address beside one that asks for sign-in takes the owner's step", async () => {
		features.push("app-login");
		const guarded = await stackRoute("notes", "notes", "neo", "aaaaaaaaaaaa");
		const side = await stackRoute("notes", "side", "neo", "bbbbbbbbbbbb");
		await caller().desktop.services.setAuth({
			routeId: guarded.id,
			auth: "login",
		});
		await expect(
			caller().desktop.services.setAuth({ routeId: side.id, auth: "none" }),
		).rejects.toThrow(/notes asks for sign-in with neod.*widen: true/s);
		expect(gateway.routes().find((r) => r.id === side.id)?.auth).toBe("neo");
		// what the panel's switch sends: the password is asked first, and the retry opens it
		const asked = { routeId: side.id, auth: "none" as const, widen: true };
		await expect(caller().desktop.services.setAuth(asked)).rejects.toThrow(
			/Confirm with your password/,
		);
		confirmed = true;
		await caller().desktop.services.setAuth(asked);
		expect(gateway.routes().find((r) => r.id === side.id)?.auth).toBe("none");
		expect(confirmed).toBe(false);
	});

	test("with no address behind the sign-in, or without the feature, opening one needs the session only", async () => {
		const first = await stackRoute("notes", "notes", "neo", "aaaaaaaaaaaa");
		const side = await stackRoute("notes", "side", "neo", "bbbbbbbbbbbb");
		const open = () =>
			caller().desktop.services.setAuth({ routeId: side.id, auth: "none" });
		const authOfSide = () =>
			gateway.routes().find((r) => r.id === side.id)?.auth;

		features.push("app-login");
		await open();
		expect(authOfSide()).toBe("none");

		// an address left behind the sign-in from a time when the feature was on
		await caller().desktop.services.setAuth({ routeId: side.id, auth: "neo" });
		await caller().desktop.services.setAuth({
			routeId: first.id,
			auth: "login",
		});
		features = features.filter((f) => f !== "app-login");
		await open();
		expect(authOfSide()).toBe("none");
	});

	test("`widen` asks for no password where no sign-in lies beside", async () => {
		features.push("app-login");
		const r = await stackRoute("notes", "notes", "neo");
		await caller().desktop.services.setAuth({
			routeId: r.id,
			auth: "none",
			widen: true,
		});
		expect(gateway.routes().find((x) => x.id === r.id)?.auth).toBe("none");
	});

	test("setting what it already is changes nothing", async () => {
		const r = await stackRoute("notes", "notes", "neo");
		await caller().desktop.services.setAuth({ routeId: r.id, auth: "neo" });
		expect(setStackAuthCalls).toEqual([]);
		const p = await stackRoute("plain", "plain", "none");
		await caller().desktop.services.setAuth({ routeId: p.id, auth: "none" });
		expect(db.select().from(audit).all()).toEqual([]);
	});

	test("machines and custom apps go straight to the route (it is their only record)", async () => {
		const m = await gateway.putRoute({
			owner: { kind: "machine", uuid: UUID },
			label: "dev",
			upstream: { ...UPSTREAM, host: "192.168.1.51" },
			auth: "neo",
		});
		await caller().desktop.services.setAuth({ routeId: m.id, auth: "none" });
		expect(gateway.routes().find((r) => r.id === m.id)?.auth).toBe("none");
		expect(setStackAuthCalls).toEqual([]);
	});

	test("a route of a machine or custom app is widened and narrowed by the session alone (R3 test gap)", async () => {
		for (const [owner, label, host] of [
			[{ kind: "machine" as const, uuid: UUID }, "dev", "192.168.1.51"],
			[{ kind: "app" as const, id: "abcdefghijkl" }, "nas", "192.168.1.52"],
		] as const) {
			const r = await gateway.putRoute({
				owner,
				label,
				upstream: { ...UPSTREAM, host },
				auth: "neo",
			});
			await caller().desktop.services.setAuth({ routeId: r.id, auth: "none" });
			expect(gateway.routes().find((x) => x.id === r.id)?.auth).toBe("none");
			await caller().desktop.services.setAuth({ routeId: r.id, auth: "neo" });
			expect(gateway.routes().find((x) => x.id === r.id)?.auth).toBe("neo");
			db.delete(audit).run();
		}
	});

	test("unknown routes and unknown values", async () => {
		await expect(
			caller().desktop.services.setAuth({
				routeId: "aaaaaaaaaaaa",
				auth: "neo",
			}),
		).rejects.toSatisfy(isCode("NOT_FOUND"));
		const r = await stackRoute("notes", "notes", "neo");
		await expect(
			caller().desktop.services.setAuth({
				routeId: r.id,
				auth: "all" as never,
			}),
		).rejects.toBeDefined();
	});
});

describe("desktop.services.probe", () => {
	test("probes the stored upstream, remembers the answer and the list shows it", async () => {
		const r = await stackRoute("notes", "plain", "none");
		// a redirect decides nothing (FA: the app's framing headers are not read, the gateway rewrites them)
		probeStatus = 302;
		const res = await caller().desktop.services.probe({ routeId: r.id });
		expect(res).toMatchObject({ frame: "unknown", checkedAt: T0 });
		expect(probed).toEqual(["192.168.1.50:3000"]);
		expect(await caller().desktop.services.list()).toMatchObject([
			{ label: "plain", frame: "unknown", checkedAt: T0 },
		]);
		probeStatus = 200;
		await caller().desktop.services.probe({ routeId: r.id });
		expect((await caller().desktop.services.list())[0]?.frame).toBe("ok");
	});

	test("an upstream the owner's policy would refuse now is never dialled", async () => {
		const r = await gateway.putRoute({
			owner: { kind: "app", id: "abcdefghijkl" },
			label: "nas",
			upstream: { ...UPSTREAM, host: "192.168.1.60" },
		});
		gateway.registerUpstreamPolicy("app", () => {
			throw new NeoError("INVALID", "That address belongs to this host");
		});
		await expect(
			caller().desktop.services.probe({ routeId: r.id }),
		).rejects.toSatisfy(isCode("INVALID", "BAD_REQUEST"));
		expect(probed).toEqual([]);
	});

	test("an unknown route is NOT_FOUND and nothing is dialled", async () => {
		await expect(
			caller().desktop.services.probe({ routeId: "aaaaaaaaaaaa" }),
		).rejects.toSatisfy(isCode("NOT_FOUND"));
		expect(probed).toEqual([]);
	});
});

describe("desktop.services.refreshIcon", () => {
	const actions = () =>
		db
			.select()
			.from(audit)
			.all()
			.map((a) => `${a.action} ${a.target}`);

	test("needs a session and the CSRF token, and all three features", async () => {
		const r = await stackRoute("notes", "notes", "neo");
		await expect(
			caller(false).desktop.services.refreshIcon({ routeId: r.id }),
		).rejects.toSatisfy(isCode("UNAUTHENTICATED", "UNAUTHORIZED"));
		csrfOk = false;
		await expect(
			caller().desktop.services.refreshIcon({ routeId: r.id }),
		).rejects.toSatisfy(isCode("FORBIDDEN"));
		csrfOk = true;
		features = ["gateway", "desktop"];
		await expect(
			caller().desktop.services.refreshIcon({ routeId: r.id }),
		).rejects.toSatisfy(isCode("UNAVAILABLE", "SERVICE_UNAVAILABLE"));
		expect(iconAsked).toEqual([]);
		expect(actions()).toEqual([]);
	});

	test("forgets the icon, looks again at the route's own upstream, and audits the route's name", async () => {
		const r = await stackRoute("notes", "notes", "neo");
		iconTable = {
			"/": {
				status: 200,
				headers: { "content-type": "text/html" },
				body: Buffer.from('<head><link rel="icon" href="/a.png"></head>'),
				truncated: false,
			},
			"/a.png": {
				status: 200,
				headers: {},
				body: png(64, 64),
				truncated: false,
			},
		};
		await caller().desktop.services.list();
		await new Promise((resolve) => setTimeout(resolve, 20));
		const first = (await caller().desktop.services.list())[0]?.iconUrl;
		expect(first).toMatch(/^\/api\/desktop\/icon\//);
		iconAsked = [];
		iconTable["/a.png"] = {
			status: 200,
			headers: {},
			body: png(128, 128),
			truncated: false,
		};
		await expect(
			caller().desktop.services.refreshIcon({ routeId: r.id }),
		).resolves.toEqual({ ok: true });
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(iconAsked).toEqual([
			"192.168.1.50:3000/",
			"192.168.1.50:3000/a.png",
		]);
		const second = (await caller().desktop.services.list())[0]?.iconUrl;
		expect(second).toMatch(/^\/api\/desktop\/icon\//);
		expect(second).not.toBe(first);
		expect(actions()).toEqual(["desktop.service.refresh-icon notes"]);
	});

	test("a second click within 30 seconds is CONFLICT, dials nothing and is not audited again", async () => {
		const r = await stackRoute("notes", "notes", "neo");
		await caller().desktop.services.refreshIcon({ routeId: r.id });
		await new Promise((resolve) => setTimeout(resolve, 20));
		iconAsked = [];
		await expect(
			caller().desktop.services.refreshIcon({ routeId: r.id }),
		).rejects.toSatisfy(isCode("CONFLICT"));
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(iconAsked).toEqual([]);
		expect(actions()).toEqual(["desktop.service.refresh-icon notes"]);
	});

	test("an unknown route, a malformed id and the panel's own route are NOT_FOUND", async () => {
		for (const routeId of ["aaaaaaaaaaaa", "not a route id"])
			await expect(
				caller().desktop.services.refreshIcon({ routeId }),
			).rejects.toSatisfy(isCode("NOT_FOUND", "BAD_REQUEST"));
		const panel = gateway.routes().find((r) => r.owner.kind === "panel");
		if (panel)
			await expect(
				caller().desktop.services.refreshIcon({ routeId: panel.id }),
			).rejects.toSatisfy(isCode("NOT_FOUND"));
		expect(iconAsked).toEqual([]);
		expect(actions()).toEqual([]);
	});
});

describe("desktop.services.list run state of a stack's app", () => {
	beforeEach(async () => {
		desktop = new DesktopServices({
			gateway,
			grants,
			clock: () => T0,
			stackName: (id) => (id === "notes" ? "Notes" : undefined),
			machineName: () => undefined,
			ownerRun: async () => () => ({ state: "partial", service: "web" }),
			ownerRunTtlMs: 0,
		});
		await stackRoute("notes", "notes", "neo", "web");
	});

	test("carries the state and the service where Docker is visible", async () => {
		expect(await caller().desktop.services.list()).toMatchObject([
			{ label: "notes", ownerState: "partial", ownerService: "web" },
		]);
	});

	test("leaves both out for a network where the policy hides Docker but shows Desktop-only apps", async () => {
		const policy = readPolicy(db);
		policy.levels.docker.tailscale = "hidden";
		policy.levels.serviceApps.tailscale = "full";
		writePolicy(db, policy, "owner", T0);
		const list = await caller(true, {
			network: "tailscale",
		}).desktop.services.list();
		expect(list).toHaveLength(1);
		expect(list[0]?.ownerState).toBeUndefined();
		expect(list[0]?.ownerService).toBeUndefined();
	});
});
