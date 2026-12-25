import { randomBytes } from "node:crypto";
import { DEFAULT_LOGIN_POLICY, type GatewayRoute, NeoError } from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	type FakeCloudflare,
	startFakeCloudflare,
} from "../../../../tests/fakes/fake-cloudflare.js";
import { writeAudit } from "../auth/audit.js";
import {
	CloudflareService,
	type CloudflareServiceOptions,
} from "../cloudflare/service.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import {
	appAccess,
	appPerson,
	appPublic,
	audit,
	publicHostname,
	stack,
	stackExposure,
} from "../db/schema.js";
import { SecretStore } from "../secrets/store.js";
import { saveClient } from "./clients.js";
import {
	assertPublicNameAllowed,
	behindAccess,
	type PublicState,
	publicForAnyone,
} from "./public-rules.js";
import { planSignIn } from "./settings.js";

const TOKEN = "cf_token_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789";
const BASE = "example.test";
const STACK = "stack000001a";
const MACHINE = "11111111-2222-4333-8444-555555555555";

let db: Db;
const cleanup: Array<() => unknown> = [];
beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
	db.insert(stack)
		.values({
			id: STACK,
			name: "music",
			sourceKind: "inline",
			source: {},
			tags: [],
			autoDeploy: {},
			restartPolicy: "unless-stopped",
			hooks: [],
			limits: {},
			createdAt: 1,
			updatedAt: 1,
		})
		.run();
});
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
	db.$client.close();
});

/** A home address of the stack. */
const home = (
	id: string,
	over: Partial<typeof stackExposure.$inferInsert> = {},
) =>
	db
		.insert(stackExposure)
		.values({
			id,
			stackId: STACK,
			label: id,
			service: "web",
			port: 8080,
			access: { kind: "any" },
			auth: "login",
			updatedAt: 1,
			...over,
		})
		.run();

const name = (over: Partial<PublicState> = {}): PublicState => ({
	id: "h1",
	kind: "stack",
	stackId: STACK,
	machineId: null,
	service: "web",
	port: 8080,
	hostname: `music.${BASE}`,
	mode: "public",
	enabled: true,
	tellApp: false,
	...over,
});

/** A name that is stored, so that another one can stand beside it. */
const stored = (over: Partial<PublicState> = {}) => {
	const n = name({ id: "h2", hostname: `other.${BASE}`, ...over });
	db.insert(publicHostname)
		.values({
			id: n.id as string,
			kind: n.kind,
			stackId: n.stackId,
			machineId: n.machineId,
			hostname: n.hostname,
			zone: BASE,
			service: n.service,
			port: n.port,
			enabled: n.enabled,
			access:
				n.mode === "public"
					? { mode: "public" }
					: { mode: "access", emails: ["sam@example.com"] },
			createdAt: 1,
		})
		.run();
	if (n.tellApp)
		db.insert(appPublic)
			.values({ hostnameId: n.id as string, tellApp: true })
			.run();
	return n;
};

/** What the check asks the owner for; empty: nothing opens. */
const asked = (
	after: PublicState,
	before: PublicState | null = null,
	routes: GatewayRoute[] = [],
): string[] => {
	const found: string[] = [];
	assertPublicNameAllowed(db, routes, after, before, ({ what }) => {
		found.push(what);
	});
	return found;
};

describe("a custom app that leads to a machine with public names", () => {
	test("has them beside it, one for anyone and one behind Access", () => {
		const machine = {
			kind: "machine",
			stackId: null,
			service: null,
			machineId: MACHINE,
			port: 3000,
		} as const;
		db.insert(publicHostname)
			.values({
				id: "vm-open",
				...machine,
				machineHost: "192.168.1.50",
				hostname: `vm.${BASE}`,
				zone: BASE,
				access: { mode: "public" },
				createdAt: 1,
			})
			.run();
		expect(publicForAnyone(db, toldApp)).toEqual({
			host: `vm.${BASE}`,
			samePort: true,
		});
		expect(behindAccess(db, toldApp)).toBe(false);
		db.update(publicHostname)
			.set({ access: { mode: "access", emails: ["sam@example.com"] } })
			.run();
		expect(behindAccess(db, toldApp)).toBe(true);
		db.update(publicHostname).set({ port: 3001 }).run();
		expect(behindAccess(db, toldApp)).toBe(false);
	});
});

describe("a public address for anyone beside the sign-in with neod", () => {
	test("is asked for, in the words of the other openings", () => {
		home("music");
		expect(asked(name())).toEqual([
			`music asks for sign-in with neod, and music.${BASE} would reach the same app without it`,
		]);
	});

	test("without the owner's step it is refused", () => {
		home("music");
		expect(() => assertPublicNameAllowed(db, [], name(), null)).toThrow(
			/would reach the same app without it/,
		);
	});

	test.each([
		["behind Cloudflare Access", { mode: "access" }],
		["switched off", { enabled: false }],
		["for another service", { service: "api" }],
	] as const)("%s nothing is asked", (_, over) => {
		home("music");
		expect(asked(name(over))).toEqual([]);
	});

	test("an app without a sign-in is as before", () => {
		home("music", { auth: "none" });
		expect(asked(name())).toEqual([]);
		expect(() => assertPublicNameAllowed(db, [], name(), null)).not.toThrow();
	});

	test("is asked once for a change that also stands beside a told name: a confirmation counts once", () => {
		home("blog");
		stored({ tellApp: true, mode: "access", enabled: false });
		// the panel's password step: what it confirmed is used up by the first ask
		let confirmed = true;
		const allow = () => {
			if (!confirmed) throw new Error("Confirm with your password");
			confirmed = false;
		};
		expect(() =>
			assertPublicNameAllowed(db, [], name(), null, allow),
		).not.toThrow();
		expect(confirmed).toBe(false);
	});

	test("is asked when a name is changed to it, and not again for a name that is open already", () => {
		home("music");
		const behind = name({ mode: "access" });
		expect(asked(name(), behind)).toHaveLength(1);
		expect(asked(name(), name({ enabled: false }))).toHaveLength(1);
		expect(asked(name(), name({ service: "api" }))).toHaveLength(1);
		expect(asked(name(), name())).toEqual([]);
		// closing asks nothing
		expect(asked(behind, name())).toEqual([]);
	});

	test("a machine's name, beside an address of that machine", () => {
		const route = {
			id: "r".repeat(12),
			label: "nas",
			auth: "login",
			owner: { kind: "machine", uuid: MACHINE },
			upstream: {
				host: "192.168.1.60",
				port: 5000,
				scheme: "http",
				tlsInsecure: false,
			},
		} as unknown as GatewayRoute;
		const machine = name({
			kind: "machine",
			stackId: null,
			machineId: MACHINE,
			service: null,
			port: 80,
		});
		expect(asked(machine, null, [route])).toHaveLength(1);
		expect(asked(machine, null, [])).toEqual([]);
	});
});

describe("beside a name that tells the app", () => {
	test("no public address for anyone goes in, also with the owner's step", () => {
		stored({ mode: "access", tellApp: true });
		expect(() => asked(name())).toThrow(/tells the app who signed in/);
	});

	test("one behind Access does with the owner's step, and one for another port as before", () => {
		stored({ mode: "access", tellApp: true });
		expect(asked(name({ id: null, mode: "access" }), null)).toHaveLength(1);
		expect(asked(name({ port: 9000 }))).toEqual([]);
	});

	test("the name itself cannot become a public address for anyone", () => {
		expect(() =>
			asked(name({ tellApp: true }), name({ mode: "access", tellApp: true })),
		).toThrow(/cannot be a public address for anyone/);
	});

	test("a name cannot tell beside a public address for anyone", () => {
		stored();
		expect(() =>
			asked(name({ mode: "access", tellApp: true }), name({ mode: "access" })),
		).toThrow(/is a public address for anyone/);
	});
});

/** A home address of the stack that tells the app who signed in. */
const toldHome = (id = "music", over: Parameters<typeof home>[1] = {}) => {
	home(id, over);
	saveClient(
		db,
		1,
		{ kind: "stack", id: STACK, slot: id },
		{
			name: id,
			policy: { ...DEFAULT_LOGIN_POLICY, tellApp: true },
			enabled: true,
			portsConfirmed: true,
		},
	);
};

/** A custom app's address that tells, at a host of the home network. */
const toldApp = {
	id: "route0000001",
	label: "wiki",
	owner: { kind: "app", id: "wikiwikiwiki" },
	auth: "login",
	upstream: {
		host: "192.168.1.50",
		port: 3000,
		scheme: "http",
		tlsInsecure: false,
	},
} as unknown as GatewayRoute;
const tellingApp = () =>
	saveClient(db, 1, toldApp.owner, {
		name: "wiki",
		policy: { ...DEFAULT_LOGIN_POLICY, tellApp: true },
		enabled: true,
		portsConfirmed: true,
	});

describe("beside a home address that tells the app", () => {
	const sentence = (told: string, at: string) =>
		`At ${told} the app knows who is there. At ${at} neod tells it no name, and it may treat a visitor as its owner`;
	const added = (over: Partial<PublicState> = {}) =>
		name({ id: null, mode: "access", ...over });

	test("a public name that is told none is added with the owner's step only", () => {
		toldHome();
		expect(asked(added())).toEqual([sentence("music", `music.${BASE}`)]);
		expect(() => assertPublicNameAllowed(db, [], added(), null)).toThrow(
			/treat a visitor as its owner/,
		);
	});

	test("so is one switched on later, or pointed at that port", () => {
		toldHome();
		expect(
			asked(name({ mode: "access" }), name({ mode: "access", enabled: false })),
		).toHaveLength(1);
		expect(
			asked(name({ mode: "access" }), name({ mode: "access", port: 9000 })),
		).toHaveLength(1);
	});

	test("one for another port or service opens nothing, nor beside an address that tells nothing", () => {
		toldHome();
		expect(asked(added({ port: 9000 }))).toEqual([]);
		expect(asked(added({ service: "db" }))).toEqual([]);
		db.delete(appPublic).run();
		home("plain", { port: 9000 });
		expect(asked(added({ port: 9000 }))).toEqual([]);
	});

	test("a machine's public name beside a custom app that tells about the same host and port", () => {
		tellingApp();
		const machine = added({
			kind: "machine",
			stackId: null,
			service: null,
			machineId: MACHINE,
			host: "192.168.1.50",
			port: 3000,
			hostname: `vm.${BASE}`,
		});
		expect(asked(machine, null, [toldApp])).toEqual([
			sentence("wiki", `vm.${BASE}`),
		]);
		expect(asked({ ...machine, port: 3001 }, null, [toldApp])).toEqual([]);
	});

	test("a public address for anyone to a machine is asked beside the sign-in of a custom app to the same place", () => {
		const open = name({
			id: null,
			kind: "machine",
			stackId: null,
			service: null,
			machineId: MACHINE,
			host: "192.168.1.50",
			port: 3000,
			hostname: `vm.${BASE}`,
		});
		expect(asked(open, null, [toldApp])).toEqual([
			expect.stringContaining("wiki asks for sign-in with neod"),
		]);
		expect(asked({ ...open, port: 3001 }, null, [toldApp])).toEqual([]);
	});
});

describe("the public address first, the sign-in second", () => {
	const route = (slot: string, port = 8080) =>
		({
			label: slot,
			owner: { kind: "stack", id: STACK, slot },
			upstream: { host: "172.30.1.2", port },
		}) as unknown as GatewayRoute;

	test("says which public address lets anyone in, and whether it leads to the same port", () => {
		home("music", { auth: "none" });
		stored();
		expect(publicForAnyone(db, route("music"))).toEqual({
			host: `other.${BASE}`,
			samePort: true,
		});
		expect(publicForAnyone(db, route("music", 9000))).toEqual({
			host: `other.${BASE}`,
			samePort: false,
		});
	});

	test("the sign-in that is switched on beside it is something the owner is asked about", () => {
		home("music", { auth: "none" });
		stored();
		const address = { ...route("music"), auth: "none" } as GatewayRoute;
		const plan = planSignIn(db, address, { id: "x", auth: "login" }, []);
		expect(plan.openings).toEqual([
			`the public address other.${BASE} lets anyone in without this sign-in`,
		]);
		// an address that has its sign-in already asks nothing for another change of it
		const signedIn = { ...address, auth: "login" } as GatewayRoute;
		expect(
			planSignIn(db, signedIn, { id: "x", auth: "login" }, []).openings,
		).toEqual([]);
	});

	test.each([
		["behind Access", { mode: "access" }],
		["switched off", { enabled: false }],
		["of another service", { service: "api" }],
	] as const)("none %s", (_, over) => {
		home("music", { auth: "none" });
		stored(over);
		expect(publicForAnyone(db, route("music"))).toBeNull();
	});
});

// ---- where the names are added and changed --------------------------------------------------------------------------

/** The pass audience of the name, each time the gateway was asked to write again. */
let reapplied: (string | null | undefined)[] = [];

describe("the public names of the Cloudflare service", () => {
	let fake: FakeCloudflare;
	let svc: CloudflareService;

	beforeEach(async () => {
		fake = await startFakeCloudflare({
			zones: [BASE],
			tokens: { [TOKEN]: {} },
		});
		const secrets = new SecretStore(db, randomBytes(32), () => 1);
		const stacks = [
			{ id: STACK, name: "music", autoDeploy: { mode: "manual" } },
		];
		reapplied = [];
		const options: CloudflareServiceOptions = {
			db,
			secrets,
			clock: () => 1_800_000_000_000,
			gateway: { names: () => ({ base: BASE, sub: "lab" }), routes: () => [] },
			refreshTunnel: async () => {},
			reapply: async () => {
				reapplied.push(db.select().from(appPublic).get()?.passAudience);
			},
			api: fake.api,
			certsUrl: fake.certs,
			caddyPort: 8444,
			stacks: {
				byName: (n) => stacks.find((s) => s.name === n) ?? null,
				byId: (i) => stacks.find((s) => s.id === i) ?? null,
				list: () => stacks,
			},
			services: async () => ["web", "api"],
			sleep: async () => {},
			log: () => {},
			audit: (action, target) => writeAudit(db, 1, { action, target }),
			onError: () => {},
		};
		svc = new CloudflareService(options);
		cleanup.push(async () => {
			svc.stop();
			await fake.close();
		});
		await svc.setToken(TOKEN);
		await svc.accessDefaults({
			teamDomain: fake.team,
			sessionDuration: "24h",
			defaultEmails: ["sam@example.com"],
		});
		await svc.createTunnel("neo-host");
		home("music");
		saveClient(
			db,
			1,
			{ kind: "stack", id: STACK, slot: "music" },
			{ name: "music", policy: DEFAULT_LOGIN_POLICY, enabled: true },
		);
	});

	const spec = (access: object, label = "out") => ({
		label,
		zone: BASE,
		service: "web",
		port: 8080,
		access: access as never,
	});
	const ANYONE = { mode: "public" };
	const NAMED = { mode: "access", emails: ["sam@example.com"] };
	const rows = () => db.select().from(publicHostname).all();
	const yes = () => {};

	test("without the owner's step nothing is added, in Cloudflare either", async () => {
		const before = fake.requests.filter((r) => r.method !== "GET").length;
		const error = await svc.addHostname("music", spec(ANYONE)).catch((e) => e);
		expect(error).toBeInstanceOf(NeoError);
		expect(rows()).toEqual([]);
		expect(fake.requests.filter((r) => r.method !== "GET")).toHaveLength(
			before,
		);
		await svc.addHostname("music", spec(ANYONE), { allow: yes });
		expect(rows()).toHaveLength(1);
	});

	test("a name behind Access goes in as before, and opening it up is asked for", async () => {
		const added = await svc.addHostname("music", spec(NAMED));
		await expect(
			svc.updateHostname({ id: added.id, access: ANYONE as never }),
		).rejects.toThrow(/without it/);
		expect(rows()[0]?.access).toMatchObject({ mode: "access" });
		await svc.updateHostname(
			{ id: added.id, access: ANYONE as never },
			{ allow: yes },
		);
		expect(rows()[0]?.access).toMatchObject({ mode: "public" });
		// an open name that is changed in no other way asks nothing
		await svc.updateHostname({ id: added.id, port: 8081 });
		expect(rows()[0]?.port).toBe(8081);
	});

	test("more people at a name behind Access take the owner's step, fewer do not", async () => {
		// a service without a home address beside it
		const added = await svc.addHostname("music", {
			...spec(NAMED),
			service: "api",
		});
		const access = (...emails: string[]) =>
			({ mode: "access", emails }) as never;
		const more = access("sam@example.com", "robin@example.com");
		await expect(
			svc.updateHostname({ id: added.id, access: more }),
		).rejects.toThrow(/lets in more people: robin@example\.com/);
		await expect(
			svc.updateHostname({ id: added.id, access: ANYONE as never }),
		).rejects.toThrow(/anyone on the Internet/);
		expect(rows()[0]?.access).toMatchObject(NAMED);
		const asked: string[] = [];
		const allow = ({ what }: { what: string }) => {
			asked.push(what);
		};
		await svc.updateHostname({ id: added.id, access: more }, { allow });
		expect(asked).toHaveLength(1);
		// the same people written another way, and one of them taken away: nothing is asked
		for (const change of [
			access("Robin@example.com", "sam@example.com"),
			access("sam@example.com"),
		])
			await svc.updateHostname({ id: added.id, access: change });
		expect(rows()[0]?.access).toMatchObject(NAMED);
	});

	test("a name does not begin to tell while a guest has a home address of the app that tells nothing", async () => {
		const guest = "a".repeat(32);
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
		const has = (slot: string) =>
			db
				.insert(appAccess)
				.values({
					personId: guest,
					ownerKind: "stack",
					ownerRef: STACK,
					ownerSlot: slot,
					createdAt: 1,
				})
				.run();
		const added = await svc.addHostname("music", {
			...spec(NAMED),
			port: 8080,
		});
		has("music");
		await expect(
			svc.updateHostname({ id: added.id, tellApp: true }),
		).rejects.toThrow(
			/At music neod tells the app no name, and a guest has that address.*Take music from the guests first/,
		);
		db.delete(appAccess).run();
		await svc.updateHostname({ id: added.id, tellApp: true });
		// nor does a told name move to where a guest has such an address
		home("admin", { port: 9000 });
		has("admin");
		await expect(
			svc.updateHostname({ id: added.id, port: 9000 }, { allow: yes }),
		).rejects.toThrow(/At admin neod tells the app no name/);
		expect(rows()[0]?.port).toBe(8080);
	});

	test("Tell the app is written with the change, and a name that leads elsewhere gets new passes", async () => {
		const added = await svc.addHostname("music", {
			...spec(NAMED),
			service: "api",
		});
		const kept = () => db.select().from(appPublic).get();
		const told = await svc.updateHostname({ id: added.id, tellApp: true });
		expect(told.tellApp).toBe(true);
		const first = kept()?.passAudience;
		expect(first).toBeTruthy();
		// the gateway writes its configuration again once the name has its id
		expect(reapplied).toEqual([first]);
		// the access rules change: the same app, the same passes
		await svc.updateHostname(
			{
				id: added.id,
				access: { mode: "access", emails: ["robin@example.com"] },
			},
			{ allow: yes },
		);
		expect(kept()).toMatchObject({ tellApp: true, passAudience: first });
		await svc.updateHostname({ id: added.id, port: 9000 }, { allow: () => {} });
		expect(kept()?.passAudience).not.toBe(first);
		expect(kept()?.tellApp).toBe(true);
		const lines = JSON.stringify(db.select().from(audit).all());
		expect(lines).toContain("app-login.public.changed on");
		expect(lines).toContain(added.id);
		expect(lines).not.toContain("@example.com");
	});

	test("a told name is kept from being opened up", async () => {
		const added = await svc.addHostname("music", spec(NAMED));
		db.insert(appPublic).values({ hostnameId: added.id, tellApp: true }).run();
		await expect(
			svc.updateHostname(
				{ id: added.id, access: ANYONE as never },
				{ allow: yes },
			),
		).rejects.toThrow(/cannot be a public address for anyone/);
		await expect(
			svc.addHostname("music", spec(ANYONE, "second"), { allow: yes }),
		).rejects.toThrow(/tells the app who signed in/);
		expect(rows()).toHaveLength(1);
		expect(
			db
				.select()
				.from(publicHostname)
				.where(eq(publicHostname.id, added.id))
				.get()?.access,
		).toMatchObject({ mode: "access" });
	});
});

describe("a told app is not left without a name", () => {
	let fake: FakeCloudflare;
	let svc: CloudflareService;
	const MUSIC = {
		label: "music",
		zone: BASE,
		service: "web",
		port: 8080,
		access: { mode: "access" as const, emails: ["sam@example.com"] },
	};
	const yes = () => {};
	/** The id of the told name of `web:8080`. */
	let told: string;

	beforeEach(async () => {
		fake = await startFakeCloudflare({
			zones: [BASE],
			tokens: { [TOKEN]: {} },
		});
		const secrets = new SecretStore(db, randomBytes(32), () => 1);
		const stacks = [
			{ id: STACK, name: "music", autoDeploy: { mode: "manual" } },
		];
		svc = new CloudflareService({
			db,
			secrets,
			clock: () => 1_800_000_000_000,
			gateway: { names: () => ({ base: BASE, sub: "lab" }), routes: () => [] },
			refreshTunnel: async () => {},
			api: fake.api,
			certsUrl: fake.certs,
			caddyPort: 8444,
			stacks: {
				byName: (n) => stacks.find((s) => s.name === n) ?? null,
				byId: (i) => stacks.find((s) => s.id === i) ?? null,
				list: () => stacks,
			},
			services: async () => ["web", "api"],
			sleep: async () => {},
			log: () => {},
			audit: () => {},
			onError: () => {},
		});
		cleanup.push(async () => {
			svc.stop();
			await fake.close();
		});
		await svc.setToken(TOKEN);
		await svc.accessDefaults({
			teamDomain: fake.team,
			sessionDuration: "24h",
			defaultEmails: ["sam@example.com"],
		});
		await svc.createTunnel("neo-host");
		told = (await svc.addHostname("music", MUSIC)).id;
		await svc.updateHostname({ id: told, tellApp: true });
	});

	const names = () =>
		db
			.select()
			.from(publicHostname)
			.all()
			.map((r) => `${r.hostname} ${r.service}:${r.port} ${r.enabled}`)
			.sort();
	const refused = /the app knows who is there/;

	test("the questions say in two short sentences what happens at which name", async () => {
		const said: string[] = [];
		const allow = ({ what }: { what: string }) => {
			said.push(what);
		};
		await svc.addHostname("music", { ...MUSIC, label: "second" }, { allow });
		await svc.removeHostname(told, { allow });
		expect(said).toEqual([
			"At music.example.test the app knows who is there. At second.example.test neod tells it no name, and it may treat a visitor as its owner",
			"At music.example.test the app knows who is there. Without that name as it is, it can get visitors with no name, and may treat them as its owner",
		]);
	});

	test("removing the told name is asked for", async () => {
		const before = names();
		await expect(svc.removeHostname(told)).rejects.toThrow(refused);
		expect(names()).toEqual(before);
		await svc.removeHostname(told, { allow: yes });
		expect(names()).toEqual([]);
	});

	test("the question names the command that ends the telling, for a panel that cannot send the yes yet", async () => {
		const ways: (string | undefined)[] = [];
		const allow = ({ instead }: { instead?: string }) => {
			ways.push(instead);
		};
		await svc.addHostname("music", { ...MUSIC, label: "second" }, { allow });
		await svc.removeHostname(told, { allow });
		const way =
			"end the telling first (sudo neo app-login public music.example.test tell off), or leave it as it is";
		expect(ways).toEqual([way, way]);
	});

	test("pointing the told name elsewhere is asked for", async () => {
		for (const change of [{ service: "api" }, { port: 8081 }])
			await expect(svc.updateHostname({ id: told, ...change })).rejects.toThrow(
				refused,
			);
		await svc.updateHostname({ id: told, port: 8081 }, { allow: yes });
		expect(names()).toEqual(["music.example.test web:8081 true"]);
	});

	test("an untold name beside it for the same service and port is asked for", async () => {
		const other = { ...MUSIC, label: "second" };
		await expect(svc.addHostname("music", other)).rejects.toThrow(refused);
		expect(names()).toHaveLength(1);
		await svc.addHostname("music", other, { allow: yes });
		expect(names()).toHaveLength(2);
		// another port, or another service: another app
		await svc.addHostname("music", { ...MUSIC, label: "third", port: 8081 });
		await svc.addHostname("music", {
			...MUSIC,
			label: "fourth",
			service: "api",
		});
		expect(names()).toHaveLength(4);
	});

	test("so is bringing one beside it: by its target, or by switching it on again", async () => {
		const { id } = await svc.addHostname("music", {
			...MUSIC,
			label: "second",
			port: 8081,
		});
		await expect(svc.updateHostname({ id, port: 8080 })).rejects.toThrow(
			refused,
		);
		await svc.updateHostname({ id, enabled: false });
		// switched off it reaches nothing, wherever it points
		await svc.updateHostname({ id, port: 8080 });
		await expect(svc.updateHostname({ id, enabled: true })).rejects.toThrow(
			refused,
		);
		await svc.updateHostname({ id, enabled: true }, { allow: yes });
		// standing there already, the telling is not asked about again: only that more people get in is
		await svc.updateHostname(
			{ id, access: { mode: "access", emails: ["kim@example.com"] } },
			{ allow: yes },
		);
	});

	test("a told name that is switched off still counts", async () => {
		await svc.updateHostname({ id: told, enabled: false });
		await expect(
			svc.addHostname("music", { ...MUSIC, label: "second" }),
		).rejects.toThrow(refused);
		await expect(svc.removeHostname(told)).rejects.toThrow(refused);
	});

	test("an untold name is removed as before", async () => {
		const { id } = await svc.addHostname("music", {
			...MUSIC,
			label: "third",
			port: 8081,
		});
		await svc.removeHostname(id);
		await svc.updateHostname({ id: told, tellApp: false });
		await svc.removeHostname(told);
		expect(names()).toEqual([]);
	});

	test("the same for the name of a machine", () => {
		db.insert(publicHostname)
			.values({
				id: "vm1",
				kind: "machine",
				machineId: MACHINE,
				hostname: "vm.example.test",
				zone: BASE,
				port: 3000,
				access: { mode: "access", emails: [] },
				createdAt: 1,
			})
			.run();
		db.insert(appPublic)
			.values({
				hostnameId: "vm1",
				tellApp: true,
				confirmedTarget: `machine:${MACHINE}:3000`,
			})
			.run();
		const state = (over: Partial<PublicState> = {}): PublicState => ({
			id: null,
			kind: "machine",
			stackId: null,
			machineId: MACHINE,
			service: null,
			port: 3000,
			hostname: "vm2.example.test",
			mode: "access",
			enabled: true,
			tellApp: false,
			...over,
		});
		expect(() => assertPublicNameAllowed(db, [], state(), null)).toThrow(
			refused,
		);
		assertPublicNameAllowed(db, [], state(), null, yes);
		assertPublicNameAllowed(db, [], state({ port: 3001 }), null);
		const own = state({
			id: "vm1",
			hostname: "vm.example.test",
			tellApp: true,
		});
		expect(() =>
			assertPublicNameAllowed(db, [], { ...own, port: 3001 }, own),
		).toThrow(refused);
	});
});
