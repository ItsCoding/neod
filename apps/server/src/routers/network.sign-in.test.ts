import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createMockAddresses,
	createMockCaddy,
	createMockTailscale,
	createMockUnits,
} from "@neo/host";
import {
	DEFAULT_LOGIN_POLICY,
	type GatewayRoute,
	type LoginPolicy,
	NeoError,
	type SignInSet,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	type FakeCloudflare,
	startFakeCloudflare,
} from "../../../../tests/fakes/fake-cloudflare.js";
import { clientOf, saveClient } from "../app-login/clients.js";
import {
	accessOf,
	giveAccess,
	guestsOf,
	mayOpen,
} from "../app-login/guest-access.js";
import type { Context } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import {
	appPerson,
	appPublic,
	audit,
	publicHostname,
	stack,
} from "../db/schema.js";
import { markOtherNeod } from "../gateway/other-neod.js";
import { Gateway } from "../gateway/service.js";
import { appRouter } from "./index.js";

// The sign-in settings of an address: the one place where an address is opened to more, and what it takes there.

const TOKEN = "cf_token_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789";
const NAMES = { base: "example.test", sub: "lab" };
const T0 = 1_800_000_000_000;
const MACHINE = "00000000-0000-4000-8000-000000000001";

let dir: string;
let fake: FakeCloudflare;
let db: ReturnType<typeof openDb>;
let gateway: Gateway;
let caddy: ReturnType<typeof createMockCaddy>;
let features: string[];
let confirmed: boolean;
let seen: { status: number; location: string | null } | null;
let asked: string[];
/** `<server address> <path>` of every question put to the gateway. */
let probed: string[];
/** What a path answers where it is not `seen`. */
let byPath: Record<string, { status: number; location: string | null }>;
let stackCalls: unknown[][];

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-sign-in-"));
	fake = await startFakeCloudflare({
		zones: ["example.test"],
		tokens: { [TOKEN]: {} },
	});
	db = openDb(":memory:");
	runMigrations(db);
	seen = null;
	asked = [];
	probed = [];
	byPath = {};
	caddy = createMockCaddy();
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
		visitorRequest: async (address, host, path = "/") => {
			asked.push(host);
			probed.push(`${address} ${path}`);
			return byPath[path] ?? seen;
		},
		appLoginSocket: "/run/neo/app-login.sock",
		vscodeSocketDir: "/var/lib/neo-gateway/vscode",
	});
	await gateway.configure({ names: NAMES, token: TOKEN });
	features = ["gateway", "app-login"];
	confirmed = false;
	stackCalls = [];
});
afterEach(async () => {
	gateway.stop();
	await fake.close();
	db.$client.close();
	rmSync(dir, { recursive: true, force: true });
});

const publishing = {
	setAuth: async (
		id: string,
		slot: string,
		auth: "none" | "neo" | "login",
		options?: { widen?: boolean },
	) => {
		stackCalls.push([id, slot, auth, options]);
		const route = gateway.routesOf("stack", id)[0];
		await gateway.setRouteAuth(route?.id as string, auth, options);
	},
};

const ctx = (over: Partial<Context> = {}): Context =>
	({
		session: { id: "s1", ownerId: "owner", expiresAt: T0 + 3_600_000 },
		ip: "10.0.0.9",
		network: "lan",
		peer: "127.0.0.1",
		forwardedProto: "https",
		listener: "internal",
		origin: "https://neo.lab.example.test",
		policy: { transportMode: () => "gateway" },
		services: { gateway, publishing },
		deps: {
			db,
			clock: () => T0,
			config: { features },
			auth: {
				isActive: () => true,
				consumeCritical: () => {
					if (!confirmed)
						throw new NeoError("FORBIDDEN", "Confirm with your password");
					confirmed = false;
				},
			},
		},
		csrf: { valid: () => true },
		csrfHeader: "csrf",
		...over,
	}) as unknown as Context;

const api = (over: Partial<Context> = {}) =>
	appRouter.createCaller(ctx(over)).network.gateway.route;

const code = (error: unknown) =>
	(error as { cause?: { code?: string } }).cause?.code ??
	(error as { code?: string }).code;

async function addressOf(
	kind: "stack" | "machine" | "app",
	name = "paperless",
) {
	if (kind === "stack")
		db.insert(stack)
			.values({
				id: name,
				name,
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
	const owner =
		kind === "stack"
			? ({ kind, id: name } as const)
			: kind === "machine"
				? ({ kind, uuid: MACHINE } as const)
				: ({ kind, id: kind === "app" ? "nasappnasapp" : name } as const);
	return (
		await gateway.putRoute({
			owner,
			label: name,
			upstream: {
				host: "172.30.1.2",
				port: 80,
				scheme: "http",
				tlsInsecure: false,
			},
		})
	).id;
}

const policy = (change: Partial<LoginPolicy> = {}): LoginPolicy => ({
	...DEFAULT_LOGIN_POLICY,
	...change,
});
const authOf = (id: string) => gateway.routes().find((r) => r.id === id)?.auth;
const actions = () =>
	db
		.select()
		.from(audit)
		.all()
		.map((row) => `${row.action} ${row.target ?? ""}`.trim());
const addPort = (name: string) =>
	db
		.update(stack)
		.set({ direct: { service: "web", containerPort: 80, hostPort: 8000 } })
		.run() && name;

describe("to sign-in with neod", () => {
	test("narrowing needs no password, and the view says what holds", async () => {
		const id = await addressOf("stack");
		await expect(api().get({ id })).resolves.toEqual({
			id,
			label: "paperless",
			auth: "none",
			policy: null,
			ports: { seen: true, direct: [] },
			portsConfirmed: false,
			identity: "off",
			host: "paperless.lab.example.test",
			owner: { kind: "stack", id: "paperless" },
			live: true,
			runs: "none",
			clientId: null,
			guests: [],
		});
		await expect(api().set({ id, auth: "login" })).resolves.toMatchObject({
			auth: "login",
			policy: DEFAULT_LOGIN_POLICY,
			identity: "off",
		});
		expect(authOf(id)).toBe("login");
		expect(actions()).toContain("gateway.route.sign-in login paperless");
	});

	test("a stack's name is switched by way of its stack, so a deploy keeps it", async () => {
		const id = await addressOf("stack");
		await api().set({ id, auth: "login" });
		expect(stackCalls).toEqual([["paperless", "", "login", { widen: false }]]);
	});

	test("asked again while Caddy does not take it, the answer is again that the app is open", async () => {
		const id = await addressOf("app", "nas");
		const load = caddy.load.bind(caddy);
		caddy.load = async () => {
			throw new NeoError("UNAVAILABLE", "Caddy refused the configuration");
		};
		for (const attempt of [1, 2])
			await expect(
				api().set({ id, auth: "login" }),
				`attempt ${attempt}`,
			).rejects.toThrow(/still open/);
		caddy.load = load;
		await expect(api().set({ id, auth: "login" })).resolves.toMatchObject({
			auth: "login",
		});
	});

	test("new rules for an address that has the sign-in are in the log also when Caddy does not load", async () => {
		const id = await addressOf("app", "nas");
		await api().set({ id, auth: "login" });
		caddy.load = async () => {
			throw new NeoError("UNAVAILABLE", "Caddy refused the configuration");
		};
		// another change waits to be loaded, so the next apply has something to do
		await addressOf("stack");
		const lines = () => db.select().from(audit).all().length;
		const before = lines();
		const error = await api()
			.set({
				id,
				auth: "login",
				policy: { ...DEFAULT_LOGIN_POLICY, require: "passkey" },
			})
			.then(
				() => null,
				(e: unknown) => e as Error,
			);
		expect(error?.message).toMatch(/could not load its configuration/);
		expect(error?.message).not.toMatch(/still open/);
		expect(lines()).toBe(before + 1);
	});

	test("an address marked as another neod says so, and is told no name", async () => {
		const id = await addressOf("app", "nas");
		await expect(api().get({ id })).resolves.not.toHaveProperty("otherNeod");
		const route = gateway.routes().find((r) => r.id === id) as GatewayRoute;
		markOtherNeod(db, T0, route.owner, "neo.lab2.example.com");
		await expect(api().get({ id })).resolves.toMatchObject({ otherNeod: true });
		await expect(
			api().set({ id, auth: "login", policy: policy({ tellApp: true }) }),
		).rejects.toThrow(/marked as another neod, which is told no name/);
		expect(authOf(id)).toBe("none");
	});

	test("without the feature nothing is set to it", async () => {
		const id = await addressOf("app", "nas");
		features = ["gateway"];
		await expect(api().set({ id, auth: "login" })).rejects.toThrow(
			/not switched on/,
		);
		expect(authOf(id)).toBe("none");
	});

	test("there is no setting for the panel's own, for VS Code or for an address that is not", async () => {
		await expect(api().get({ id: "nosuchroute1" })).rejects.toSatisfy(
			(e) => code(e) === "NOT_FOUND",
		);
	});
});

describe("opening to more", () => {
	const opening: [
		string,
		LoginPolicy,
		"none" | "neo" | "login",
		LoginPolicy?,
	][] = [
		["to everyone", policy(), "none"],
		["to desktop-only", policy(), "neo"],
		[
			"a passkey no longer asked",
			policy({ require: "passkey" }),
			"login",
			policy(),
		],
		["the home network passing", policy(), "login", policy({ skipLan: true })],
		["a new open path", policy(), "login", policy({ openPaths: ["/api/*"] })],
	];

	test.each(opening)(
		"%s takes `widen` and the password",
		async (_name, before, auth, after) => {
			const id = await addressOf("app", "nas");
			// the strictest start: nothing here opens anything compared to an open address
			await api().set({ id, auth: "login", policy: before });
			const change = { id, auth, ...(after ? { policy: after } : {}) };
			const stands = async () => {
				expect(authOf(id)).toBe("login");
				await expect(api().get({ id })).resolves.toMatchObject({
					policy: before,
				});
			};
			await expect(api().set(change)).rejects.toThrow(/widen: true/);
			await stands();
			await expect(api().set({ ...change, widen: true })).rejects.toThrow(
				/Confirm with your password/,
			);
			await stands();
			confirmed = true;
			await api().set({ ...change, widen: true });
			expect(authOf(id)).toBe(auth);
			expect(confirmed).toBe(false);
			expect(actions()).toContain(`gateway.route.sign-in ${auth} widened nas`);
		},
	);

	test("beside a public name for anyone, one password covers the switch and the public name", async () => {
		const id = await addressOf("machine", "vm");
		const owner = gateway.routes().find((r) => r.id === id)?.owner;
		if (owner?.kind !== "machine") throw new Error("not a machine's address");
		db.insert(publicHostname)
			.values({
				id: "p1",
				kind: "machine",
				machineId: owner.uuid,
				hostname: "vm.example.test",
				zone: "example.test",
				port: 3000,
				access: { mode: "public" },
				createdAt: 1,
			})
			.run();
		const change = {
			id,
			auth: "login" as const,
			policy: {
				require: "session" as const,
				tellApp: false,
				skipLan: false,
				openPaths: [],
			},
		};
		await expect(api().set(change)).rejects.toThrow(/vm\.example\.test/);
		confirmed = true;
		await api().set({ ...change, widen: true });
		expect(authOf(id)).toBe("login");
		expect(confirmed).toBe(false);
	});

	test("a refusal the panel's password step reads names the public name that stays open to anyone", async () => {
		const id = await addressOf("machine", "vm");
		const owner = gateway.routes().find((r) => r.id === id)?.owner;
		if (owner?.kind !== "machine") throw new Error("not a machine's address");
		await expect(api().get({ id })).resolves.not.toHaveProperty("publicName");
		db.insert(publicHostname)
			.values({
				id: "p1",
				kind: "machine",
				machineId: owner.uuid,
				hostname: "vm.example.test",
				zone: "example.test",
				// the port the address leads to: the claim can be flat
				port: 80,
				access: { mode: "public" },
				createdAt: 1,
			})
			.run();
		await expect(api().get({ id })).resolves.toMatchObject({
			publicName: "vm.example.test",
		});
		await expect(api().get({ id })).resolves.not.toHaveProperty(
			"publicNameBeside",
		);
		const stays =
			"the public address vm\\.example\\.test lets anyone in without this sign-in";
		const asks = "Send widen: true \\(your password is asked\\), or .+$";
		const refusal = (first: string) =>
			new RegExp(`^This opens .+ to more: ${first}${stays}\\. ${asks}`);
		// switching the sign-in on opens nothing: the question is only about the name that stays open
		await expect(api().set({ id, auth: "login" })).rejects.toThrow(
			new RegExp(
				`^vm\\.example\\.test stays open to anyone, without this sign-in\\. ${asks}`,
			),
		);
		confirmed = true;
		await api().set({ id, auth: "login", widen: true });
		// already with its sign-in: a later opening names it too
		await expect(
			api().set({
				id,
				auth: "login",
				policy: policy({ openPaths: ["/api/*"] }),
			}),
		).rejects.toThrow(refusal("these paths get in .+; "));
		// what opens nothing is not made an opening by it
		await api().set({
			id,
			auth: "login",
			policy: policy({ require: "passkey" }),
		});
		expect(authOf(id)).toBe("login");
	});

	test("claims nothing flat of a public name on another port of the machine", async () => {
		const id = await addressOf("machine", "vm");
		const owner = gateway.routes().find((r) => r.id === id)?.owner;
		if (owner?.kind !== "machine") throw new Error("not a machine's address");
		db.insert(publicHostname)
			.values({
				id: "p1",
				kind: "machine",
				machineId: owner.uuid,
				hostname: "vm.example.test",
				zone: "example.test",
				port: 3000,
				access: { mode: "public" },
				createdAt: 1,
			})
			.run();
		await expect(api().get({ id })).resolves.toMatchObject({
			publicName: "vm.example.test",
			publicNameBeside: true,
		});
		await expect(api().set({ id, auth: "login" })).rejects.toThrow(
			/^vm\.example\.test stays open to anyone, and reaches the same machine without this sign-in\. Send widen/,
		);
		confirmed = true;
		await api().set({ id, auth: "login", widen: true });
		await expect(
			api().set({
				id,
				auth: "login",
				policy: policy({ openPaths: ["/api/*"] }),
			}),
		).rejects.toThrow(
			/; the public address vm\.example\.test, open to anyone, reaches the same machine without this sign-in\. Send widen/,
		);
	});

	test("says where a public name behind Cloudflare Access leads to the same place", async () => {
		const id = await addressOf("machine", "vm");
		const owner = gateway.routes().find((r) => r.id === id)?.owner;
		if (owner?.kind !== "machine") throw new Error("not a machine's address");
		await expect(api().get({ id })).resolves.not.toHaveProperty("behindAccess");
		db.insert(publicHostname)
			.values({
				id: "p1",
				kind: "machine",
				machineId: owner.uuid,
				hostname: "vm.example.test",
				zone: "example.test",
				port: 3000,
				access: { mode: "access", emails: ["sam@example.com"] },
				createdAt: 1,
			})
			.run();
		await expect(api().get({ id })).resolves.toMatchObject({
			behindAccess: true,
		});
	});

	test("never by an API token or the Assistant, whatever they say", async () => {
		const id = await addressOf("app", "nas");
		await api().set({ id, auth: "login" });
		confirmed = true;
		for (const over of [{ apiToken: {} }, { assistant: {} }])
			await expect(
				api(over as Partial<Context>).set({ id, auth: "none", widen: true }),
			).rejects.toBeDefined();
		expect(authOf(id)).toBe("login");
		expect(confirmed).toBe(true);
	});

	test("a stack's name is opened by way of its stack too", async () => {
		const id = await addressOf("stack");
		await api().set({ id, auth: "login" });
		confirmed = true;
		await api().set({ id, auth: "none", widen: true });
		expect(stackCalls.at(-1)).toEqual([
			"paperless",
			"",
			"none",
			{ widen: true },
		]);
		expect(authOf(id)).toBe("none");
	});

	test("narrowing needs neither, and a password is not spent", async () => {
		const id = await addressOf("app", "nas");
		await api().set({ id, auth: "login" });
		confirmed = true;
		await api().set({
			id,
			auth: "login",
			policy: policy({ require: "passkey" }),
			widen: true,
		});
		expect(confirmed).toBe(true);
	});

	test("works without the feature too, as the way back", async () => {
		const id = await addressOf("app", "nas");
		await api().set({ id, auth: "login" });
		features = ["gateway"];
		confirmed = true;
		await api().set({ id, auth: "none", widen: true });
		expect(authOf(id)).toBe("none");
	});
});

describe("the Assistant switches a sign-in on", () => {
	const run = () => api({ assistant: { chatId: "c1" } } as Partial<Context>);

	test("for an open address, with the default rules and no password", async () => {
		const id = await addressOf("app", "nas");
		confirmed = true;
		await expect(run().signInOn({ id })).resolves.toMatchObject({
			auth: "login",
			policy: DEFAULT_LOGIN_POLICY,
		});
		expect(authOf(id)).toBe("login");
		expect(confirmed).toBe(true);
		expect(actions()).toContain("gateway.route.sign-in login nas");
		// again: nothing to do
		await run().signInOn({ id });
		expect(authOf(id)).toBe("login");
	});

	test("with the rules the address had, and never loosening them", async () => {
		const id = await addressOf("app", "nas");
		const strict = policy({ require: "passkey" });
		await api().set({ id, auth: "login", policy: strict });
		await expect(run().signInOn({ id })).resolves.toMatchObject({
			policy: strict,
		});
	});

	test("not where that lets more in: a desktop-only address that guests were given", async () => {
		const id = await addressOf("app", "nas");
		await api().set({ id, auth: "neo" });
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
		const route = gateway.routes().find((r) => r.id === id) as GatewayRoute;
		giveAccess(db, T0, "guest", route, {});
		confirmed = true;
		await expect(run().signInOn({ id })).rejects.toThrow(
			/needs your password in the panel/,
		);
		expect(authOf(id)).toBe("neo");
		expect(confirmed).toBe(true);
	});

	test("the owner switches a desktop-only stack address that guests were given, with widen and the password", async () => {
		const id = await addressOf("stack");
		await api().set({ id, auth: "neo" });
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
		const route = gateway.routes().find((r) => r.id === id) as GatewayRoute;
		giveAccess(db, T0, "guest", route, {});
		await expect(api().set({ id, auth: "login" })).rejects.toThrow(
			/the guests you gave this address get in/,
		);
		confirmed = true;
		stackCalls.length = 0;
		await api().set({ id, auth: "login", widen: true });
		expect(authOf(id)).toBe("login");
		expect(confirmed).toBe(false);
		expect(stackCalls).toMatchObject([
			["paperless", "", "login", { widen: true }],
		]);
		expect(mayOpen(db, "guest", route.owner)).toBe(true);
	});

	test("not beside a public name for anyone: that is the owner's password", async () => {
		const id = await addressOf("machine", "vm");
		const owner = gateway.routes().find((r) => r.id === id)?.owner;
		if (owner?.kind !== "machine") throw new Error("not a machine's address");
		db.insert(publicHostname)
			.values({
				id: "p1",
				kind: "machine",
				machineId: owner.uuid,
				hostname: "vm.example.test",
				zone: "example.test",
				port: 3000,
				access: { mode: "public" },
				createdAt: 1,
			})
			.run();
		confirmed = true;
		await expect(run().signInOn({ id })).rejects.toThrow(/vm\.example\.test/);
		expect(authOf(id)).toBe("none");
		expect(confirmed).toBe(true);
	});

	test("a stack's name is switched by way of its stack", async () => {
		const id = await addressOf("stack");
		await run().signInOn({ id });
		expect(authOf(id)).toBe("login");
		expect(stackCalls).toEqual([["paperless", "", "login", { widen: false }]]);
	});

	test("not without the feature", async () => {
		const id = await addressOf("app", "nas");
		features = ["gateway"];
		await expect(run().signInOn({ id })).rejects.toThrow(/app-login/);
		expect(authOf(id)).toBe("none");
	});

	test("and can set nothing else: not off, not looser, not the rules", async () => {
		const id = await addressOf("app", "nas");
		await api().set({ id, auth: "login" });
		const before = await api().get({ id });
		confirmed = true;
		for (const change of [
			{ id, auth: "none" as const, widen: true },
			{ id, auth: "neo" as const, widen: true },
			{ id, auth: "login" as const, policy: policy({ tellApp: true }) },
			{
				id,
				auth: "login" as const,
				policy: policy({ skipLan: true }),
				widen: true,
			},
			{ id, auth: "login" as const, policy: policy({ require: "passkey" }) },
		])
			await expect(run().set(change)).rejects.toSatisfy(
				(error) => code(error) === "FORBIDDEN",
			);
		await expect(api().get({ id })).resolves.toEqual(before);
		expect(confirmed).toBe(true);
	});
});

describe("telling the app", () => {
	const telling = policy({ tellApp: true });

	test("is refused with a direct port", async () => {
		const id = await addressOf("stack");
		addPort("paperless");
		await expect(
			api().set({ id, auth: "login", policy: telling }),
		).rejects.toThrow(/also has a direct port \(8000\)/);
		await expect(
			api().set({ id, auth: "login", policy: telling, confirmUnknown: true }),
		).rejects.toThrow(/direct port/);
		expect(authOf(id)).toBe("none");
	});

	test("a port added later is said at once", async () => {
		const id = await addressOf("stack");
		await api().set({ id, auth: "login", policy: telling });
		await expect(api().get({ id })).resolves.toMatchObject({
			identity: "told",
		});
		addPort("paperless");
		await expect(api().get({ id })).resolves.toMatchObject({
			ports: { seen: true, direct: [8000] },
			identity: "held-direct-port",
		});
	});

	test.each(["machine", "app"] as const)(
		"for a %s the owner's word is needed once, and kept",
		async (kind) => {
			const id = await addressOf(kind, "nas");
			await expect(
				api().set({ id, auth: "login", policy: telling }),
			).rejects.toThrow(/confirmUnknown/);
			await api().set({
				id,
				auth: "login",
				policy: telling,
				confirmUnknown: true,
			});
			await expect(api().get({ id })).resolves.toMatchObject({
				ports: { seen: false, direct: [] },
				portsConfirmed: true,
				identity: "told",
			});
			await api().set({
				id,
				auth: "login",
				policy: policy({ tellApp: true, require: "passkey" }),
			});
			const owner = gateway.routes().find((r) => r.id === id)?.owner;
			expect(owner && clientOf(db, owner)?.portsConfirmed).toBe(true);
		},
	);
});

describe("the owner's word about ports", () => {
	test("is taken from the panel alone, not from an API token or the Assistant", async () => {
		const id = await addressOf("app", "nas");
		const word = {
			id,
			auth: "login" as const,
			policy: policy({ tellApp: true }),
			confirmUnknown: true,
		};
		for (const over of [{ apiToken: {} }, { assistant: {} }])
			await expect(
				api(over as Partial<Context>).set(word),
			).rejects.toBeDefined();
		expect(authOf(id)).toBe("none");
		await api().set(word);
		expect(authOf(id)).toBe("login");
	});
});

describe("an app that is told who signed in", () => {
	const telling = policy({ tellApp: true });
	/** Never by a token or the Assistant, and by the owner only with `widen` and the password. */
	async function onlyTheOwner(change: SignInSet, why: RegExp) {
		await expect(api().set(change)).rejects.toThrow(why);
		await expect(api().set(change)).rejects.toThrow(/widen: true/);
		confirmed = true;
		for (const over of [{ apiToken: {} }, { assistant: {} }])
			await expect(
				api(over as Partial<Context>).set({ ...change, widen: true }),
			).rejects.toBeDefined();
		expect(confirmed).toBe(true);
		confirmed = false;
		await expect(api().set({ ...change, widen: true })).rejects.toThrow(
			/Confirm with your password/,
		);
		confirmed = true;
		await api().set({ ...change, widen: true });
		expect(confirmed).toBe(false);
	}

	/** A public name of the machine `vm`, to the port its address leads to. */
	function machineName(mode: "access" | "public", tellApp: boolean) {
		db.insert(publicHostname)
			.values({
				id: "p1",
				kind: "machine",
				machineId: MACHINE,
				hostname: "vm.example.test",
				zone: "example.test",
				port: 80,
				access:
					mode === "public" ? { mode } : { mode, emails: ["sam@example.com"] },
				createdAt: 1,
			})
			.run();
		if (tellApp)
			db.insert(appPublic)
				.values({
					hostnameId: "p1",
					tellApp,
					confirmedTarget: `machine:${MACHINE}:80`,
				})
				.run();
	}

	test("switching that off takes the owner's step, and the step says why", async () => {
		const id = await addressOf("app", "nas");
		await api().set({
			id,
			auth: "login",
			policy: telling,
			confirmUnknown: true,
		});
		await onlyTheOwner(
			{ id, auth: "login", policy: policy() },
			/no longer told who signed in, and may treat a visitor as its owner/,
		);
		await expect(api().get({ id })).resolves.toMatchObject({
			policy: { tellApp: false },
		});
	});

	test("a sign-in that tells nothing, beside a public name that tells, takes it too", async () => {
		const id = await addressOf("machine", "vm");
		await api().set({ id, auth: "neo" });
		machineName("access", true);
		await onlyTheOwner(
			{ id, auth: "login" },
			/At vm\.example\.test the app knows who is there\. At vm neod tells it no name/,
		);
		expect(authOf(id)).toBe("login");
	});

	test("it is not switched on beside a public address for anyone", async () => {
		const id = await addressOf("machine", "vm");
		machineName("public", false);
		confirmed = true;
		await api().set({ id, auth: "login", widen: true });
		await expect(
			api().set({ id, auth: "login", policy: telling, confirmUnknown: true }),
		).rejects.toThrow(/vm\.example\.test is a public address for anyone/);
		await expect(api().get({ id })).resolves.toMatchObject({
			policy: { tellApp: false },
		});
	});
});

describe("what a visitor who is not signed in gets", () => {
	test.each([
		[
			{
				status: 302,
				location: "https://login.lab.example.test/start?app=secret",
			},
			"sign-in",
			"https://login.lab.example.test/start",
		],
		[{ status: 200, location: null }, "app", null],
		[{ status: 302, location: "/login" }, "app", "/login"],
		[{ status: 401, location: null }, "refused", null],
		[{ status: 502, location: null }, "down", null],
		[null, "down", null],
	] as const)("%j", async (answer, outcome, to) => {
		const id = await addressOf("app", "nas");
		seen = answer;
		const got = await api().check({ id });
		expect(got).toMatchObject({ outcome, to, status: answer?.status ?? null });
		expect(JSON.stringify(got)).not.toContain("secret");
		expect(new Set(asked)).toEqual(new Set(["nas.lab.example.test"]));
	});

	test("a check asks each open path, from the home address and the Tailscale one", async () => {
		const id = await addressOf("app", "nas");
		await api().set({
			id,
			auth: "login",
			policy: policy({ openPaths: ["/api/*", "/status.php", "/"] }),
		});
		seen = {
			status: 302,
			location: "https://login.lab.example.test/start?app=secret",
		};
		byPath = { "/api/": { status: 200, location: null } };
		const got = await api().check({ id });
		const lan = "192.168.1.20";
		const tailnet = probed.map((p) => p.split(" ")[0]).find((a) => a !== lan);
		expect(tailnet).toBeDefined();
		// `/` once, though it is also an open path, and `/api/*` as what is below it
		expect([...probed].sort()).toEqual(
			[lan, tailnet]
				.flatMap((a) => [`${a} /`, `${a} /api/`, `${a} /status.php`])
				.sort(),
		);
		expect(got.probes).toEqual(
			(["lan", "tailscale"] as const).flatMap((from) => [
				{ from, path: "/", status: 302, outcome: "sign-in" },
				{ from, path: "/api/", status: 200, outcome: "app" },
				{ from, path: "/status.php", status: 302, outcome: "sign-in" },
			]),
		);
		// the answer as a whole stays that of the first question
		expect(got).toMatchObject({ outcome: "sign-in", status: 302 });
		expect(JSON.stringify(got)).not.toContain("secret");
	});

	test("an address without the sign-in is asked for `/` alone", async () => {
		const id = await addressOf("app", "nas");
		seen = { status: 200, location: null };
		const got = await api().check({ id });
		expect(got.probes.map((p) => `${p.from} ${p.path}`)).toEqual([
			"lan /",
			"tailscale /",
		]);
	});
});

describe("the addresses as the screens list them", () => {
	test("lists every address with host and sign-in, and no panel or VS Code", async () => {
		const stackId = await addressOf("stack");
		const appId = await addressOf("app", "nas");
		const machineId = await addressOf("machine", "vm");
		await gateway.putRoute({
			owner: { kind: "vscode", id: "host" },
			label: "code",
			upstream: {
				kind: "unix",
				path: "/var/lib/neo-gateway/vscode/host.sock",
				scheme: "http",
			},
		});
		await api().set({ id: appId, auth: "login" });

		const list = await api().list();
		expect(list.keysUrl).toBe(
			"https://login.lab.example.test/.well-known/jwks.json",
		);
		const kinds = list.addresses.map((a) => a.owner.kind);
		expect(kinds).not.toContain("panel");
		expect(kinds).not.toContain("vscode");
		expect(list.addresses.map((a) => a.id).sort()).toEqual(
			[stackId, appId, machineId].sort(),
		);
		const nas = list.addresses.find((a) => a.id === appId);
		expect(nas).toEqual(await api().get({ id: appId }));
		expect(nas).toMatchObject({
			host: "nas.lab.example.test",
			auth: "login",
			policy: DEFAULT_LOGIN_POLICY,
			live: true,
			runs: "login",
		});
		expect(nas?.clientId).toEqual(expect.any(String));
	});

	test("says when the gateway still runs the old choice", async () => {
		const id = await addressOf("app", "nas");
		caddy.load = async () => {
			throw new NeoError("UNAVAILABLE", "Caddy refused the configuration");
		};
		await expect(api().set({ id, auth: "login" })).rejects.toThrow(
			/still open/,
		);
		await expect(api().get({ id })).resolves.toMatchObject({
			auth: "login",
			live: false,
			runs: "none",
		});
	});

	test("without app-login the list is unavailable", async () => {
		await addressOf("app", "nas");
		features = ["gateway"];
		await expect(api().list()).rejects.toSatisfy(
			(e) => code(e) === "UNAVAILABLE",
		);
	});
});

describe("a guest at an app that is told a name", () => {
	const telling = policy({ tellApp: true });
	const ROBIN = "a".repeat(32);
	const routeOf = (id: string) =>
		gateway.routes().find((r) => r.id === id) as GatewayRoute;
	const give = (id: string) => giveAccess(db, T0, ROBIN, routeOf(id), {});
	const guestsAt = (id: string) => guestsOf(db, routeOf(id).owner);
	const switchOn = (id: string) =>
		api().set({ id, auth: "login", policy: telling, confirmUnknown: true });
	/** A custom app and a machine's address that lead to one app, both with sign-in. */
	async function twoWays() {
		const nas = await addressOf("app", "nas");
		const vm = await addressOf("machine", "vm");
		await api().set({ id: nas, auth: "login" });
		await api().set({ id: vm, auth: "login" });
		db.insert(appPerson)
			.values({
				id: ROBIN,
				kind: "guest",
				shortName: "robin",
				email: "robin@example.com",
				displayName: "Robin",
				state: "active",
				createdAt: 1,
				updatedAt: 1,
			})
			.run();
		return { nas, vm };
	}
	/** The machine's address moved to another port of the machine. */
	const movedTo = (port: number, label = "vm") =>
		gateway.putRoute({
			owner: { kind: "machine", uuid: MACHINE },
			label,
			upstream: {
				host: "172.30.1.2",
				port,
				scheme: "http",
				tlsInsecure: false,
			},
		});

	test("telling is not switched on while a guest has a second address that tells nothing", async () => {
		const { nas, vm } = await twoWays();
		give(vm);
		confirmed = true;
		await expect(
			api().set({
				id: nas,
				auth: "login",
				policy: telling,
				confirmUnknown: true,
				widen: true,
			}),
		).rejects.toThrow(
			/At vm neod tells the app no name, and a guest has that address.*Switch "Tell the app" on at vm first, or take vm from the guests/,
		);
		await expect(api().get({ id: nas })).resolves.toMatchObject({
			policy: { tellApp: false },
		});
		// the advice works
		await switchOn(vm);
		await switchOn(nas);
		await expect(api().get({ id: nas })).resolves.toMatchObject({
			policy: { tellApp: true },
		});
		expect(guestsAt(vm)).toEqual([ROBIN]);
	});

	test("with guests at both, the sentence gives an order that works", async () => {
		const { nas, vm } = await twoWays();
		give(nas);
		give(vm);
		await expect(switchOn(nas)).rejects.toThrow(
			/Take vm from the guests first, and give it to them again once "Tell the app" is on here and there/,
		);
		await expect(switchOn(vm)).rejects.toThrow(
			/Take nas from the guests first/,
		);
		await api().set({ id: vm, auth: "login", guests: [] });
		await switchOn(nas);
		await switchOn(vm);
		confirmed = true;
		await api().set({ id: vm, auth: "login", guests: [ROBIN], widen: true });
		expect([guestsAt(nas), guestsAt(vm)]).toEqual([[ROBIN], [ROBIN]]);
	});

	test("a sign-in that comes back to an address that tells is refused the same way", async () => {
		const { nas, vm } = await twoWays();
		await switchOn(vm);
		confirmed = true;
		await api().set({ id: vm, auth: "neo", widen: true });
		give(nas);
		await expect(
			gateway.setRouteAuth(vm, "login", { allow: () => {} }),
		).rejects.toThrow(/At nas neod tells the app no name, and a guest has/);
		expect(authOf(vm)).toBe("neo");
		await expect(
			api().set({ id: vm, auth: "login", widen: true }),
		).rejects.toThrow(/At nas neod tells the app no name/);
	});

	test("an address that tells is not moved to where a guest has one that does not", async () => {
		const { nas, vm } = await twoWays();
		await movedTo(81);
		await switchOn(vm);
		give(nas);
		await expect(movedTo(80)).rejects.toThrow(
			/At nas neod tells the app no name, and a guest has that address/,
		);
		expect(routeOf(vm).upstream).toMatchObject({ port: 81 });
		// with another name only, it stays where it is
		await movedTo(81, "vm2");
		expect(routeOf(vm).label).toBe("vm2");
	});

	test("an address that tells nothing, moved beside a told one, keeps no guest", async () => {
		const { nas, vm } = await twoWays();
		await movedTo(81);
		await switchOn(nas);
		give(vm);
		await movedTo(80);
		expect(guestsAt(vm)).toEqual([]);
	});

	/** The custom app leads somewhere else now, under the same origin. */
	const resolvedTo = (host: string) =>
		gateway.putRoute({
			owner: { kind: "app", id: "nasappnasapp" },
			label: "nas",
			upstream: { host, port: 80, scheme: "http", tlsInsecure: false },
		});

	test("an address that tells nothing and comes to lead to a told app keeps no guest", async () => {
		const { nas, vm } = await twoWays();
		await resolvedTo("172.30.1.3");
		await switchOn(vm);
		give(nas);
		// another address with no told app there: the guest stays
		await resolvedTo("172.30.1.9");
		expect(guestsAt(nas)).toEqual([ROBIN]);
		await resolvedTo("172.30.1.2");
		expect(guestsAt(nas)).toEqual([]);
		expect(routeOf(nas).upstream).toMatchObject({ host: "172.30.1.2" });
	});

	/** A public name for anyone of the machine, at `port`. */
	const openName = (port: number) =>
		db
			.insert(publicHostname)
			.values({
				id: "p1",
				kind: "machine",
				machineId: MACHINE,
				hostname: "vm.example.test",
				zone: "example.test",
				port,
				access: { mode: "public" },
				createdAt: 1,
			})
			.run();
	const BESIDE_ANYONE =
		/vm\.example\.test is a public address for anyone and leads to the same app.*do not tell the app/;

	test("a told address is not moved beside a public name for anyone", async () => {
		const { vm } = await twoWays();
		await switchOn(vm);
		openName(90);
		await expect(movedTo(90)).rejects.toThrow(BESIDE_ANYONE);
		expect(routeOf(vm).upstream).toMatchObject({ port: 80 });
	});

	test("the word about ports does not begin the telling beside a public name for anyone", async () => {
		const { vm } = await twoWays();
		// told on file and held: nobody has said yet that only neod reaches this address
		saveClient(db, T0, routeOf(vm).owner, {
			name: "vm",
			policy: telling,
			enabled: true,
		});
		openName(80);
		await expect(switchOn(vm)).rejects.toThrow(BESIDE_ANYONE);
		await expect(api().get({ id: vm })).resolves.toMatchObject({
			identity: "held-unconfirmed",
		});
		// the way out the sentence names
		confirmed = true;
		await api().set({
			id: vm,
			auth: "login",
			policy: policy(),
			confirmUnknown: true,
			widen: true,
		});
		await expect(api().get({ id: vm })).resolves.toMatchObject({
			policy: { tellApp: false },
		});
	});

	test("a second address of a machine is refused with the way that works", async () => {
		const { vm } = await twoWays();
		await switchOn(vm);
		const second = gateway.putRoute({
			owner: { kind: "machine", uuid: MACHINE, slot: "two" },
			label: "vmtwo",
			upstream: {
				host: "172.30.1.2",
				port: 80,
				scheme: "http",
				tlsInsecure: false,
			},
		});
		await expect(second).rejects.toThrow(
			/for the neod desktop only it can be added/,
		);
	});

	test("a sign-in does not come back to a told address beside a public name for anyone", async () => {
		const { vm } = await twoWays();
		await switchOn(vm);
		confirmed = true;
		await api().set({ id: vm, auth: "neo", widen: true });
		db.insert(publicHostname)
			.values({
				id: "p1",
				kind: "machine",
				machineId: MACHINE,
				hostname: "vm.example.test",
				zone: "example.test",
				port: 80,
				access: { mode: "public" },
				createdAt: 1,
			})
			.run();
		await expect(
			gateway.setRouteAuth(vm, "login", { allow: () => {} }),
		).rejects.toThrow(
			/vm\.example\.test is a public address for anyone and leads to the same app.*do not tell the app/,
		);
		expect(authOf(vm)).toBe("neo");
	});

	test("switched to open beside an address that tells, the step names it", async () => {
		const { nas, vm } = await twoWays();
		await switchOn(nas);
		await expect(api().set({ id: vm, auth: "none" })).rejects.toThrow(
			/At nas the app knows who is there\. At vm neod tells it no name/,
		);
	});
});

describe("an address's guests in the same Save", () => {
	const ROBIN = "a".repeat(32);
	const KIM = "b".repeat(32);
	const routeOf = (id: string) =>
		gateway.routes().find((r) => r.id === id) as GatewayRoute;
	const addGuest = (id: string, shortName: string, state = "active") =>
		db
			.insert(appPerson)
			.values({
				id,
				kind: "guest",
				shortName,
				email: `${shortName}@example.com`,
				displayName: shortName,
				state: state as "active",
				createdAt: 1,
				updatedAt: 1,
			})
			.run();
	const give = (guest: string, id: string) =>
		giveAccess(db, T0, guest, routeOf(id), {});
	const guestsAt = (id: string) => guestsOf(db, routeOf(id).owner).sort();
	async function nas(auth: "none" | "neo" | "login" = "login") {
		const id = await addressOf("app", "nas");
		if (auth !== "none") await api().set({ id, auth });
		addGuest(ROBIN, "robin");
		addGuest(KIM, "kim");
		return id;
	}

	test("adding a guest asks for the password, once, together with anything else that opens", async () => {
		const id = await nas();
		const change = {
			id,
			auth: "login" as const,
			policy: policy({ skipLan: true }),
			guests: [ROBIN],
		};
		await expect(api().set(change)).rejects.toThrow(
			/home network.*1 more guest gets in.*widen: true/,
		);
		await expect(api().set({ ...change, widen: true })).rejects.toThrow(
			/Confirm with your password/,
		);
		expect(guestsAt(id)).toEqual([]);
		await expect(api().get({ id })).resolves.toMatchObject({
			policy: DEFAULT_LOGIN_POLICY,
			guests: [],
		});

		confirmed = true;
		await api().set({ ...change, widen: true });
		expect(confirmed).toBe(false);
		expect(guestsAt(id)).toEqual([ROBIN]);
		await expect(api().get({ id })).resolves.toMatchObject({
			policy: policy({ skipLan: true }),
			guests: [ROBIN],
		});
		expect(actions()).toEqual(
			expect.arrayContaining([
				"gateway.route.sign-in login widened nas",
				`guest.app.given ${ROBIN}`,
			]),
		);
	});

	test("two new guests are counted in the words", async () => {
		const id = await nas();
		await expect(
			api().set({ id, auth: "login", guests: [ROBIN, KIM, ROBIN] }),
		).rejects.toThrow(/2 more guests get in/);
	});

	test("taking one away asks for none", async () => {
		const id = await nas();
		give(ROBIN, id);
		give(KIM, id);
		confirmed = true;
		await api().set({ id, auth: "login", guests: [KIM] });
		expect(confirmed).toBe(true);
		expect(guestsAt(id)).toEqual([KIM]);
		expect(actions()).toContain(`guest.app.taken ${ROBIN}`);
	});

	test("without widen nothing changes, neither guests nor rules", async () => {
		const id = await nas();
		give(ROBIN, id);
		await expect(
			api().set({
				id,
				auth: "login",
				policy: policy({ require: "passkey" }),
				guests: [KIM],
			}),
		).rejects.toThrow(/widen: true/);
		expect(guestsAt(id)).toEqual([ROBIN]);
		await expect(api().get({ id })).resolves.toMatchObject({
			policy: DEFAULT_LOGIN_POLICY,
		});
	});

	test("a wrong id changes nothing", async () => {
		const id = await nas();
		give(ROBIN, id);
		addGuest("c".repeat(32), "gone", "removed");
		for (const wrong of ["d".repeat(32), "c".repeat(32)]) {
			confirmed = true;
			await expect(
				api().set({
					id,
					auth: "login",
					policy: policy({ require: "passkey" }),
					guests: [KIM, wrong],
					widen: true,
				}),
			).rejects.toSatisfy((e) => code(e) === "NOT_FOUND");
			expect(confirmed).toBe(true);
		}
		expect(guestsAt(id)).toEqual([ROBIN]);
		await expect(api().get({ id })).resolves.toMatchObject({
			policy: DEFAULT_LOGIN_POLICY,
		});
	});

	test("a token and an Assistant run cannot set guests", async () => {
		const id = await nas();
		give(ROBIN, id);
		confirmed = true;
		for (const over of [{ apiToken: {} }, { assistant: {} }]) {
			const as = api(over as Partial<Context>);
			for (const guests of [[ROBIN, KIM], []])
				await expect(
					as.set({ id, auth: "login", guests, widen: true }),
				).rejects.toSatisfy((e) => code(e) === "FORBIDDEN");
		}
		expect(guestsAt(id)).toEqual([ROBIN]);
		expect(confirmed).toBe(true);
	});

	test("left out, the guests stay", async () => {
		const id = await nas();
		give(ROBIN, id);
		await api().set({
			id,
			auth: "login",
			policy: policy({ require: "passkey" }),
		});
		expect(guestsAt(id)).toEqual([ROBIN]);
	});

	test("a removed guest is not named, and what they had is not touched", async () => {
		const id = await nas();
		give(ROBIN, id);
		db.update(appPerson)
			.set({ state: "removed" })
			.where(eq(appPerson.id, ROBIN))
			.run();
		await expect(api().get({ id })).resolves.toMatchObject({ guests: [] });
		await api().set({ id, auth: "login", guests: [] });
		expect(accessOf(db, ROBIN, gateway.routes()).map((r) => r.id)).toEqual([
			id,
		]);
		expect(
			(await api().list()).addresses.find((a) => a.id === id)?.guests,
		).toEqual([]);
	});

	test("desktop-only to sign-in names the guests who get in with it, and new ones with them", async () => {
		const id = await nas("neo");
		give(ROBIN, id);
		await expect(
			api().set({ id, auth: "login", guests: [ROBIN, KIM] }),
		).rejects.toThrow(
			/the guests you gave this address get in; 1 more guest gets in/,
		);
		expect(authOf(id)).toBe("neo");
		confirmed = true;
		await api().set({ id, auth: "login", guests: [ROBIN, KIM], widen: true });
		expect(confirmed).toBe(false);
		expect(authOf(id)).toBe("login");
		expect(guestsAt(id)).toEqual([ROBIN, KIM]);
	});

	// `widen` alone is the owner's word nowhere: below this call it counts as their OK for the guests, so the call asks
	test.each(["app", "stack"] as const)(
		"`widen` for the guests of a desktop-only %s address always asks for the password",
		async (kind) => {
			const id = await addressOf(kind, "nas");
			await api().set({ id, auth: "neo" });
			addGuest(ROBIN, "robin");
			give(ROBIN, id);
			confirmed = false;
			for (const change of [
				{ id, auth: "login" as const, widen: true },
				{ id, auth: "login" as const, widen: true, guests: [ROBIN] },
			])
				await expect(api().set(change)).rejects.toThrow(
					/Confirm with your password/,
				);
			expect(authOf(id)).toBe("neo");
			confirmed = true;
			await api().set({ id, auth: "login", widen: true });
			expect(confirmed).toBe(false);
			expect(authOf(id)).toBe("login");
		},
	);

	test("desktop-only to sign-in with every guest taken lets nobody new in", async () => {
		const id = await nas("neo");
		give(ROBIN, id);
		confirmed = true;
		await api().set({ id, auth: "login", guests: [] });
		expect(confirmed).toBe(true);
		expect(authOf(id)).toBe("login");
		expect(guestsAt(id)).toEqual([]);
	});

	test("without the feature no guests are set", async () => {
		const id = await nas();
		features = ["gateway"];
		await expect(
			api().set({ id, auth: "login", guests: [] }),
		).rejects.toSatisfy((e) => code(e) === "UNAVAILABLE");
	});
});
