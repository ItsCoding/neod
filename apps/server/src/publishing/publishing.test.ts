import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import {
	createMockAddresses,
	createMockCaddy,
	createMockTailscale,
	createMockUnits,
	type DockerDriver,
} from "@neo/host";
import {
	DEFAULT_LOGIN_POLICY,
	type GatewayRoute,
	NeoError,
	ownerSlotOf,
	type TcpUpstream,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	type FakeCloudflare,
	startFakeCloudflare,
} from "../../../../tests/fakes/fake-cloudflare.js";
import { saveClient, storedClient } from "../app-login/clients.js";
import { giveAccess, mayOpen } from "../app-login/guest-access.js";
import { CloudflareService } from "../cloudflare/service.js";
import type { Context } from "../context.js";
import {
	appAccess,
	appPerson,
	appPublic,
	publicHostname,
	stackExposure,
} from "../db/schema.js";
import { reserveLabel } from "../gateway/routes.js";
import { Gateway } from "../gateway/service.js";
import { machineUpstreamCheck } from "../machines/web-address.js";
import { appRouter } from "../routers/index.js";
import { SecretStore } from "../secrets/store.js";
import { ProxyIpam } from "../stacks/ipam.js";
import {
	inlineInput,
	type StackHarness,
	stackHarness,
	waitFor,
} from "../stacks/test-support.js";
import { publishedServices, servedServices } from "./routes.js";
import { Publishing } from "./service.js";
import { machineUpstream, tunnelInput } from "./tunnel-input.js";

const TOKEN = "cf_token_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789";
const PROXY = "172.30.0.0/16";
const LAN = "172.29.0.0/16";
const MACHINE = "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a61";
const TWO =
	"services:\n  web:\n    image: busybox:1.36\n    command: sleep 3600\n  api:\n    image: busybox:1.36\n    command: sleep 3600\n";
const HOST_NET =
	"services:\n  web:\n    image: busybox:1.36\n    command: sleep 3600\n    network_mode: host\n";

let h: StackHarness;
let fake: FakeCloudflare;
let gateway: Gateway;
let publishing: Publishing;
let ipam: ProxyIpam;
let errors: unknown[];
let docker: DockerDriver;
/** The machine `MACHINE` as the machines service reports it; undefined: the machine is gone. */
let machine: { state: string; ip: string | null } | undefined;

beforeEach(async () => {
	machine = { state: "running", ip: "192.168.122.41" };
	h = stackHarness();
	// This test's own list: a deploy's hook (the route check, the tunnel) can still run after its test has closed the
	// database, and what it reports then must not land in the list of the test that runs by that time.
	const own: unknown[] = [];
	errors = own;
	fake = await startFakeCloudflare({
		zones: ["example.test"],
		tokens: { [TOKEN]: {} },
	});
	gateway = new Gateway({
		db: h.db,
		clock: () => h.now.value,
		caddy: createMockCaddy(),
		units: createMockUnits(["neo-caddy.service"]),
		addresses: createMockAddresses({ tailscale: createMockTailscale() }),
		panelPort: 8080,
		// the sign-in host is there: an internal name may ask for sign-in with neod
		appLoginSocket: "/run/neo/app-login.sock",
		issuer: "internal",
		acmeCa: "production",
		tokenFile: join(h.dirs.base, "caddy", "cf-dns-token"),
		cloudflare: { api: fake.api },
		debounceMs: 1,
		probe: async () => ({
			issuer: "Test CA",
			notAfter: h.now.value + 90 * 86_400_000,
			sans: ["*.lab.example.test"],
		}),
	});
	gateway.registerUpstreamPolicy("machine", machineUpstreamCheck);
	await gateway.configure({
		names: { base: "example.test", sub: "lab" },
		token: TOKEN,
	});
	ipam = new ProxyIpam(h.db, PROXY);
	docker = h.host.docker;
	publishing = new Publishing({
		db: h.db,
		stacks: h.service,
		gateway,
		ipam,
		docker,
		clock: () => h.now.value,
		proxySubnet: PROXY,
		lanSubnet: LAN,
		lanIp: () => "192.168.1.50",
		tunnel: { port: 8444, ingressPort: 8091 },
		machines: { byId: (id) => (id === MACHINE ? machine : undefined) },
		onError: (e) => own.push(e),
	});
	publishing.start();
});
afterEach(async () => {
	publishing.stop();
	gateway.stop();
	await fake.close();
	await h.close();
	rmSync(h.dirs.base, { recursive: true, force: true });
});

const stackRoutes = () =>
	gateway.routes().filter((r) => r.owner.kind === "stack");

async function make(name: string, compose = TWO) {
	await h.service.create(inlineInput(name, { compose }));
	return h.service.store.byName(name);
}

async function deployed(name: string) {
	const result = await h.service.deploy({
		name,
		opId: `00000000-0000-4000-8000-${Math.random().toString().slice(2, 14).padEnd(12, "0")}`,
		acknowledge: [],
	});
	await h.jobs.ended(result.jobId);
	await waitFor(
		() => h.service.store.byName(name)?.deployedRev !== null,
		"the deploy",
	);
	return result;
}

/** Adds an internal name (label = the stack's name, service `web`, port 8080 unless overridden). */
const addName = (name: string, over: Record<string, unknown> = {}) =>
	publishing.addInternal({
		name,
		label: name,
		service: "web",
		port: 8080,
		...over,
	} as never);

/** The row id of the stack's n-th internal name (creation order). */
const nameId = async (name: string, index = 0) =>
	(await publishing.get(name)).internal[index]?.id ?? "";

/** Changes the stack's n-th internal name; omitted fields keep their value. */
const editName = async (
	name: string,
	over: Record<string, unknown>,
	index = 0,
) =>
	publishing.updateInternal({
		name,
		id: await nameId(name, index),
		...over,
	} as never);

describe("publishing: the internal name", { timeout: 30_000 }, () => {
	test("a deploy puts a route with the fixed neo-proxy address as upstream", async () => {
		await make("blog");
		await addName("blog");
		// not deployed yet: the name is stored, no route, and the stack is not asked to deploy by itself
		expect(stackRoutes()).toEqual([]);
		await deployed("blog");
		await waitFor(() => stackRoutes().length === 1, "the route");
		const [route] = stackRoutes();
		const row = h.service.store.byName("blog");
		expect(route?.owner).toEqual({
			kind: "stack",
			id: row?.id,
			slot: await nameId("blog"),
		});
		expect(route?.upstream).toEqual({
			host: ipam.forStack(row?.id ?? "").find((a) => a.service === "web")?.ip,
			port: 8080,
			scheme: "http",
			tlsInsecure: false,
		});
		expect(
			(route?.upstream as TcpUpstream | undefined)?.host.startsWith(
				"172.30.1.",
			),
		).toBe(true);
		const view = await publishing.get("blog");
		expect(view).toMatchObject({
			gateway: true,
			internal: [
				{
					enabled: true,
					label: "blog",
					url: "https://blog.lab.example.test",
					routeId: route?.id,
				},
			],
		});
	});

	test("disabling the name removes the route and keeps the choice", async () => {
		await make("blog");
		await addName("blog");
		await deployed("blog");
		await waitFor(() => stackRoutes().length === 1, "the route");
		const off = await editName("blog", { enabled: false });
		expect(stackRoutes()).toEqual([]);
		expect(off.internal[0]).toMatchObject({
			enabled: false,
			label: "blog",
			port: 8080,
		});
		const on = await editName("blog", { enabled: true });
		expect(on.internal[0]?.enabled).toBe(true);
		expect(stackRoutes()).toHaveLength(1);
	});

	test("auth: a new name is open to anyone who reaches it (none), the choice is kept across edits, off and on, a redeploy and a sync", async () => {
		await make("blog");
		const first = await addName("blog");
		expect(first.internal[0]?.auth).toBe("none");
		await deployed("blog");
		await waitFor(() => stackRoutes().length === 1, "the route");
		const desktopOnly = await editName("blog", { auth: "neo" });
		expect(desktopOnly.internal[0]?.auth).toBe("neo");
		expect(stackRoutes()[0]?.auth).toBe("neo");
		// a later edit without `auth` keeps it, in the exposure row and on the route
		await editName("blog", { port: 9090 });
		expect(stackRoutes()[0]?.auth).toBe("neo");
		expect((await publishing.get("blog")).internal[0]?.auth).toBe("neo");
		// off removes the route; on again never widens
		await editName("blog", { enabled: false });
		expect(stackRoutes()).toEqual([]);
		expect((await publishing.get("blog")).internal[0]?.auth).toBe("neo");
		await editName("blog", { enabled: true });
		expect(stackRoutes()[0]?.auth).toBe("neo");
		// a sync of every stack (start, a gateway change) puts the same
		await publishing.routes.syncAll();
		expect(stackRoutes()[0]?.auth).toBe("neo");
		// an explicit `none` widens, and only that
		await editName("blog", { auth: "none" });
		expect(stackRoutes()[0]?.auth).toBe("none");
	});

	test("a refused update puts the row back with its auth, also an explicit one, and the route is put back too", async () => {
		await make("blog");
		await make("other");
		await addName("blog", { auth: "neo" });
		await addName("other", { label: "taken" });
		await deployed("blog");
		await waitFor(() => stackRoutes().length === 1, "the route");
		await expect(
			editName("blog", { label: "taken", auth: "none", port: 9999 }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect((await publishing.get("blog")).internal[0]).toMatchObject({
			label: "blog",
			port: 8080,
			auth: "neo",
		});
		expect(stackRoutes()[0]).toMatchObject({ label: "blog", auth: "neo" });
		// a gateway that refuses the put after the row changed: the row is as it was, auth included
		const put = gateway.putRoute.bind(gateway);
		let first = true;
		gateway.putRoute = async (input) => {
			if (first) {
				first = false;
				throw new NeoError("CONFLICT", "refused by the gateway");
			}
			return put(input);
		};
		await expect(
			editName("blog", { auth: "none", port: 7000 }),
		).rejects.toThrow("refused by the gateway");
		gateway.putRoute = put;
		expect((await publishing.get("blog")).internal[0]).toMatchObject({
			port: 8080,
			auth: "neo",
		});
		expect(stackRoutes()[0]?.auth).toBe("neo");
	});

	test("a refused update that did not touch auth does not restore a stale one (review minor 4)", async () => {
		await make("blog");
		await addName("blog", { auth: "none" });
		await deployed("blog");
		await waitFor(() => stackRoutes().length === 1, "the route");
		const id = h.service.store.byName("blog")?.id ?? "";
		const slot = await nameId("blog");
		const put = gateway.putRoute.bind(gateway);
		let first = true;
		gateway.putRoute = async (input) => {
			if (!first) return put(input);
			first = false;
			// a desktop setAuth narrows the name while the sync is in flight
			await publishing.setAuth(id, slot, "neo");
			throw new NeoError("CONFLICT", "refused by the gateway");
		};
		await expect(editName("blog", { port: 7000 })).rejects.toThrow(
			"refused by the gateway",
		);
		gateway.putRoute = put;
		expect(publishing.routes.exposure(id, slot)).toMatchObject({
			port: 8080,
			auth: "neo",
		});
		expect(stackRoutes()[0]?.auth).toBe("neo");
	});

	test("an update that omits auth does not widen a name that was narrowed while it waited on Docker (review N2)", async () => {
		await make("blog");
		await addName("blog", { auth: "none" });
		await deployed("blog");
		await waitFor(() => stackRoutes().length === 1, "the route");
		const id = h.service.store.byName("blog")?.id ?? "";
		const slot = await nameId("blog");
		const known = h.service.knownServices.bind(h.service);
		let narrowed = false;
		h.service.knownServices = async (name: string) => {
			const services = await known(name);
			if (!narrowed) {
				narrowed = true;
				// a desktop setAuth narrows the name while the update waits for the service list
				await publishing.setAuth(id, slot, "neo");
			}
			return services;
		};
		await editName("blog", { port: 7000 });
		h.service.knownServices = known;
		expect(narrowed).toBe(true);
		expect(publishing.routes.exposure(id, slot)).toMatchObject({
			port: 7000,
			auth: "neo",
		});
		expect(stackRoutes()[0]?.auth).toBe("neo");
	});

	test("setAuth changes the exposure row and the live route together; a failure puts the row back", async () => {
		await make("blog");
		await addName("blog");
		await deployed("blog");
		await waitFor(() => stackRoutes().length === 1, "the route");
		const id = h.service.store.byName("blog")?.id ?? "";
		const slot = await nameId("blog");
		await publishing.setAuth(id, slot, "neo");
		expect(stackRoutes()[0]?.auth).toBe("neo");
		expect(publishing.routes.exposure(id, slot)?.auth).toBe("neo");
		await publishing.routes.syncAll();
		expect(stackRoutes()[0]?.auth).toBe("neo");
		// the gateway refuses: the row is as it was
		const original = gateway.setRouteAuth.bind(gateway);
		gateway.setRouteAuth = async () => {
			throw new NeoError("INTERNAL", "caddy is down");
		};
		await expect(publishing.setAuth(id, slot, "none")).rejects.toThrow(
			"caddy is down",
		);
		gateway.setRouteAuth = original;
		expect(publishing.routes.exposure(id, slot)?.auth).toBe("neo");
		expect(stackRoutes()[0]?.auth).toBe("neo");
		await expect(publishing.setAuth("nope", slot, "neo")).rejects.toMatchObject(
			{
				code: "NOT_FOUND",
			},
		);
		await expect(
			publishing.setAuth(id, "nosuchslot", "neo"),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test("setAuth with a slot changes only that route and that row of the stack (review minor 12)", async () => {
		await make("blog");
		await addName("blog");
		await addName("blog", { label: "api", service: "api", port: 3000 });
		await deployed("blog");
		await waitFor(() => stackRoutes().length === 2, "both routes");
		const id = h.service.store.byName("blog")?.id ?? "";
		const first = await nameId("blog", 0);
		const second = await nameId("blog", 1);
		const apiBefore = stackRoutes().find((r) => r.label === "api");
		await publishing.setAuth(id, first, "neo");
		expect(stackRoutes().find((r) => r.label === "blog")?.auth).toBe("neo");
		expect(stackRoutes().find((r) => r.label === "api")).toEqual(apiBefore);
		expect(publishing.routes.exposure(id, first)?.auth).toBe("neo");
		expect(publishing.routes.exposure(id, second)?.auth).toBe("none");
		// the other name afterwards: the first keeps its choice
		await publishing.setAuth(id, second, "neo");
		await publishing.setAuth(id, second, "none");
		expect(stackRoutes().find((r) => r.label === "blog")?.auth).toBe("neo");
		expect(stackRoutes().find((r) => r.label === "api")?.auth).toBe("none");
	});

	test("setAuth refuses the slot of another stack's name, and changes nothing of either stack (review minor 12)", async () => {
		await make("blog");
		await make("wiki");
		await addName("blog");
		await addName("wiki");
		await deployed("blog");
		await deployed("wiki");
		await waitFor(() => stackRoutes().length === 2, "both routes");
		const blog = h.service.store.byName("blog")?.id ?? "";
		const wiki = h.service.store.byName("wiki")?.id ?? "";
		const wikiSlot = await nameId("wiki");
		await expect(
			publishing.setAuth(blog, wikiSlot, "neo"),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect(stackRoutes().map((r) => r.auth)).toEqual(["none", "none"]);
		expect(publishing.routes.exposure(wiki, wikiSlot)?.auth).toBe("none");
		expect(publishing.routes.exposure(blog, wikiSlot)).toBeUndefined();
	});

	test("setAuth to neod while Caddy cannot load it fails, but keeps the row, or the next sync would open the route again", async () => {
		await make("blog");
		await addName("blog", { auth: "none" });
		await deployed("blog");
		await waitFor(() => stackRoutes().length === 1, "the route");
		const id = h.service.store.byName("blog")?.id ?? "";
		const slot = await nameId("blog");
		const original = gateway.setRouteAuth.bind(gateway);
		gateway.setRouteAuth = async (routeId, auth) => {
			await original(routeId, auth);
			throw new NeoError("UNAVAILABLE", "Saved, but not applied yet");
		};
		await expect(publishing.setAuth(id, slot, "neo")).rejects.toThrow(
			"not applied",
		);
		gateway.setRouteAuth = original;
		expect(stackRoutes()[0]?.auth).toBe("neo");
		expect(publishing.routes.exposure(id, slot)?.auth).toBe("neo");
		await publishing.routes.syncAll();
		expect(stackRoutes()[0]?.auth).toBe("neo");
	});

	test("renaming a name behind the sign-in, and a deploy of its stack, keep it there", async () => {
		const id = (await make("blog"))?.id as string;
		await addName("blog", { auth: "login" });
		await deployed("blog");
		await waitFor(() => stackRoutes()[0]?.auth === "login", "the route");
		await editName("blog", { label: "journal" });
		await editName("blog", { port: 8081 });
		await deployed("blog");
		await publishing.routes.sync(id);
		await waitFor(() => stackRoutes()[0]?.label === "journal", "the route");
		expect(stackRoutes()).toMatchObject([{ auth: "login" }]);
		expect(publishing.routes.exposure(id, await nameId("blog"))?.auth).toBe(
			"login",
		);
	});

	test("a switch to sign-in that the gateway refuses with the edit stays on the name", async () => {
		const id = (await make("blog"))?.id as string;
		await addName("blog", { auth: "none" });
		await deployed("blog");
		await waitFor(() => stackRoutes()[0]?.auth === "none", "the route");
		const put = gateway.putRoute.bind(gateway);
		gateway.putRoute = async () => {
			throw new NeoError("UNAVAILABLE", "Caddy refused the configuration");
		};
		await expect(editName("blog", { auth: "login" })).rejects.toThrow(
			/refused/,
		);
		gateway.putRoute = put;
		expect(publishing.routes.exposure(id, await nameId("blog"))?.auth).toBe(
			"login",
		);
	});

	test("a name narrowed by an edit while Caddy does not load it keeps the choice and says the app is still open, each time", async () => {
		const id = (await make("blog"))?.id as string;
		await addName("blog");
		await deployed("blog");
		await waitFor(() => stackRoutes().length === 1, "the route");
		const { caddy } = (
			gateway as unknown as {
				deps: { caddy: { load(config: unknown): Promise<void> } };
			}
		).deps;
		const load = caddy.load.bind(caddy);
		caddy.load = async () => {
			throw new NeoError("UNAVAILABLE", "Caddy refused the configuration");
		};
		for (const attempt of [1, 2])
			await expect(
				editName("blog", { auth: "neo" }),
				`attempt ${attempt}`,
			).rejects.toThrow(/still open/);
		caddy.load = load;
		expect(publishing.routes.exposure(id, await nameId("blog"))?.auth).toBe(
			"neo",
		);
		expect(stackRoutes()).toMatchObject([{ auth: "neo" }]);
	});

	test("without the feature no name is newly set to sign-in, switched on or off, and nothing is stored", async () => {
		const id = (await make("blog"))?.id as string;
		await addName("blog");
		await addName("blog", { label: "docs", service: "api" });
		await deployed("blog");
		await waitFor(() => stackRoutes().length === 2, "the routes");
		await editName("blog", { enabled: false }, 1);
		// the sign-in host is there only with the feature
		delete (gateway as unknown as { deps: { appLoginSocket?: string } }).deps
			.appLoginSocket;
		const stored = () =>
			h.db
				.select()
				.from(stackExposure)
				.all()
				.filter((r) => r.stackId === id);
		const before = stored();
		for (const call of [
			() => editName("blog", { auth: "login" }),
			() => editName("blog", { auth: "login", label: "journal" }, 1),
			() => addName("blog", { label: "side", service: "api", auth: "login" }),
		])
			await expect(call()).rejects.toThrow(/not switched on/);
		expect(stored()).toEqual(before);
	});

	test("a name that asks for sign-in with neod is not opened by an edit, switched on or off", async () => {
		await make("blog");
		await addName("blog");
		await deployed("blog");
		await waitFor(() => stackRoutes().length === 1, "the route");
		const id = h.service.store.byName("blog")?.id ?? "";
		const slot = await nameId("blog");
		const stored = () => publishing.routes.exposure(id, slot)?.auth;
		await publishing.setAuth(id, slot, "login");

		// what the name dialog sends for an address it does not know
		await expect(editName("blog", { auth: "none" })).rejects.toThrow(
			/sign-in with neod/,
		);
		await expect(publishing.setAuth(id, slot, "none")).rejects.toThrow(
			/sign-in with neod/,
		);
		expect(stored()).toBe("login");
		expect(stackRoutes()[0]?.auth).toBe("login");

		await editName("blog", { enabled: false });
		await expect(
			editName("blog", { enabled: true, auth: "none" }),
		).rejects.toThrow(/sign-in with neod/);
		await editName("blog", { enabled: true });
		expect(stored()).toBe("login");
		await waitFor(() => stackRoutes()[0]?.auth === "login", "the route");
	});

	test("a stack created with an internal address (the wizard) has it as its first name, with the defaults, and it is put at the first deploy", async () => {
		await h.service.create(
			inlineInput("wizard", {
				compose: TWO,
				internal: { service: "web", port: 8080 },
			} as never),
		);
		const view = await publishing.get("wizard");
		expect(view.internal).toHaveLength(1);
		expect(view.internal[0]).toMatchObject({
			label: "wizard",
			service: "web",
			port: 8080,
			enabled: true,
			access: { kind: "any" },
			auth: "none",
			routeId: null,
		});
		await deployed("wizard");
		await waitFor(() => stackRoutes().length === 1, "the route");
		const id = h.service.store.byName("wizard")?.id ?? "";
		const slot = await nameId("wizard");
		await publishing.setAuth(id, slot, "neo");
		await publishing.routes.syncAll();
		expect(stackRoutes()[0]?.auth).toBe("neo");
	});

	test("the wizard's default label is refused when another stack's name has it, and nothing is left behind", async () => {
		await make("one");
		await addName("one", { label: "wiz" });
		await expect(
			h.service.create(
				inlineInput("wiz", {
					compose: TWO,
					internal: { service: "web", port: 8080 },
				} as never),
			),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(h.service.store.byName("wiz")).toBeNull();
	});

	test("the wizard's default label is refused when a machine route holds it (review minor 8), and a machine cannot take the label of a name that has no route yet (minor 7)", async () => {
		await gateway.putRoute({
			owner: { kind: "machine", uuid: MACHINE, slot: "aaaaaaaaaaaa" },
			label: "vm" as never,
			upstream: {
				host: "192.168.122.41",
				port: 80,
				scheme: "http",
				tlsInsecure: false,
			},
		});
		await expect(
			h.service.create(
				inlineInput("vm", {
					compose: TWO,
					internal: { service: "web", port: 8080 },
				} as never),
			),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(h.service.store.byName("vm")).toBeNull();
		// the other way round: an internal name that is not deployed yet holds its label against a machine's web address
		await make("blog");
		await addName("blog", { label: "mine" });
		await expect(
			gateway.putRoute({
				owner: { kind: "machine", uuid: MACHINE, slot: "bbbbbbbbbbbb" },
				label: "mine" as never,
				upstream: {
					host: "192.168.122.41",
					port: 81,
					scheme: "http",
					tlsInsecure: false,
				},
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	test("a stack can have several internal names: distinct labels and upstream hosts, listed in creation order", async () => {
		await make("blog");
		await addName("blog");
		await addName("blog", { label: "api", service: "api", port: 3000 });
		await deployed("blog");
		await waitFor(() => stackRoutes().length === 2, "both routes");
		const id = h.service.store.byName("blog")?.id ?? "";
		const [web, api] = (await publishing.get("blog")).internal;
		expect(web?.label).toBe("blog");
		expect(api?.label).toBe("api");
		expect(web?.id).not.toBe(api?.id);
		const routes = stackRoutes();
		expect(routes.map((r) => r.label).sort()).toEqual(["api", "blog"]);
		const hosts = routes.map((r) => (r.upstream as TcpUpstream).host);
		expect(new Set(hosts).size).toBe(2);
		for (const r of routes) {
			expect(r.owner).toMatchObject({ kind: "stack", id });
		}
		expect(routes.map((r) => ownerSlotOf(r.owner)).sort()).toEqual(
			[web?.id, api?.id].sort(),
		);
		expect(web?.routeId).toBe(routes.find((r) => r.label === "blog")?.id);
		expect(api?.routeId).toBe(routes.find((r) => r.label === "api")?.id);
		expect(api?.ip).toBe(
			ipam.forStack(id).find((a) => a.service === "api")?.ip,
		);
	});

	test("the same label twice for one stack, or one that another stack or a machine holds, is CONFLICT", async () => {
		await make("one");
		await make("two");
		await addName("one", { label: "dup" });
		await expect(
			addName("one", { label: "dup", service: "api" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(addName("two", { label: "dup" })).rejects.toMatchObject({
			code: "CONFLICT",
		});
		await addName("one", { label: "second", service: "api" });
		await expect(editName("one", { label: "dup" }, 1)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		// a switched-off name still holds its label
		await editName("one", { enabled: false });
		await expect(addName("two", { label: "dup" })).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect((await publishing.get("one")).internal.map((n) => n.label)).toEqual([
			"dup",
			"second",
		]);
		expect((await publishing.get("two")).internal).toEqual([]);
	});

	test("changing the port of one name leaves the other route untouched", async () => {
		await make("blog");
		await addName("blog");
		await addName("blog", { label: "api", service: "api", port: 3000 });
		await deployed("blog");
		await waitFor(() => stackRoutes().length === 2, "both routes");
		const before = stackRoutes().find((r) => r.label === "api");
		await editName("blog", { port: 9090 });
		const after = stackRoutes();
		expect(after).toHaveLength(2);
		expect(after.find((r) => r.label === "blog")?.upstream).toMatchObject({
			port: 9090,
		});
		expect(after.find((r) => r.label === "api")).toEqual(before);
	});

	test("switching one name off removes only its route and keeps the row", async () => {
		await make("blog");
		await addName("blog");
		await addName("blog", { label: "api", service: "api", port: 3000 });
		await deployed("blog");
		await waitFor(() => stackRoutes().length === 2, "both routes");
		const off = await editName("blog", { enabled: false });
		expect(stackRoutes().map((r) => r.label)).toEqual(["api"]);
		expect(off.internal).toHaveLength(2);
		expect(off.internal[0]).toMatchObject({ enabled: false, routeId: null });
		expect(off.internal[1]?.enabled).toBe(true);
	});

	test("removing a name deletes its row and route, keeps the other, and a deployed stack needs a deploy", async () => {
		await make("blog");
		await addName("blog");
		await addName("blog", { label: "api", service: "api", port: 3000 });
		await deployed("blog");
		await waitFor(() => stackRoutes().length === 2, "both routes");
		expect(publishing.attention().map((a) => a.id)).not.toContain(
			"stack-pending-change:blog",
		);
		const id = await nameId("blog");
		const view = await publishing.removeInternal({ name: "blog", id } as never);
		expect(view.internal.map((n) => n.label)).toEqual(["api"]);
		expect(stackRoutes().map((r) => r.label)).toEqual(["api"]);
		expect(publishing.attention().map((a) => a.id)).toContain(
			"stack-pending-change:blog",
		);
		// the id of a name that is gone, or of another stack's name, is NOT_FOUND
		await expect(
			publishing.removeInternal({ name: "blog", id } as never),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await make("other");
		await expect(
			publishing.removeInternal({
				name: "other",
				id: await nameId("blog"),
			} as never),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(editName("other", {})).rejects.toBeDefined();
	});

	test("removing a name whose service another name still publishes needs no deploy", async () => {
		await make("blog");
		await addName("blog");
		await addName("blog", { label: "blog-admin", port: 9000 });
		await deployed("blog");
		await waitFor(() => stackRoutes().length === 2, "both routes");
		await publishing.removeInternal({
			name: "blog",
			id: await nameId("blog"),
		} as never);
		expect(stackRoutes()).toHaveLength(1);
		expect(publishing.attention().map((a) => a.id)).not.toContain(
			"stack-pending-change:blog",
		);
	});

	test("a route the gateway refuses removes the half-added row and leaves the other names alone", async () => {
		await make("blog");
		await addName("blog");
		await deployed("blog");
		await waitFor(() => stackRoutes().length === 1, "the route");
		const put = gateway.putRoute.bind(gateway);
		gateway.putRoute = async (input) => {
			if (input.label === "api")
				throw new NeoError("CONFLICT", "refused by the gateway");
			return put(input);
		};
		// the service already has its address (the first name uses `web`; `api` was never deployed with one), so give it one
		ipam.ipFor(h.service.store.byName("blog")?.id ?? "", "api");
		await expect(
			addName("blog", { label: "api", service: "api", port: 3000 }),
		).rejects.toThrow("refused by the gateway");
		gateway.putRoute = put;
		expect((await publishing.get("blog")).internal.map((n) => n.label)).toEqual(
			["blog"],
		);
		expect(stackRoutes().map((r) => r.label)).toEqual(["blog"]);
	});

	describe("one broken name does not stop the others (review I1)", () => {
		/**
		 * Name `held` is enabled but its label is a machine route's: a row that an older version let through (it only checked
		 * routes). Both services have an address. New saves refuse such a label now (see the reserved-label tests).
		 */
		async function stackWithBrokenName() {
			await make("blog");
			const id = h.service.store.byName("blog")?.id ?? "";
			ipam.ipFor(id, "web");
			ipam.ipFor(id, "api");
			await gateway.putRoute({
				owner: { kind: "machine", uuid: MACHINE },
				label: "held" as never,
				upstream: {
					host: "192.168.122.41",
					port: 80,
					scheme: "http",
					tlsInsecure: false,
				},
			});
			h.db
				.insert(stackExposure)
				.values({
					id: "aaaaaaaaaaaa",
					stackId: id,
					label: "held",
					service: "web",
					port: 8080,
					enabled: true,
					access: { kind: "any" },
					auth: "none",
					updatedAt: 1,
				})
				.run();
			errors.length = 0;
			return id;
		}
		const second = { label: "second", service: "api", port: 3000 };

		test("adding a name succeeds and has its route, the broken one is reported", async () => {
			await stackWithBrokenName();
			const view = await addName("blog", second);
			expect(view.internal.map((n) => n.label)).toEqual(["held", "second"]);
			expect(stackRoutes().map((r) => r.label)).toEqual(["second"]);
			// reported (also by the settle run the gateway's change starts), and only for the broken name
			expect(errors.length).toBeGreaterThan(0);
			expect(errors.map((e) => (e as Error).message)).toEqual(
				errors.map(() => "The name held is already in use"),
			);
			expect(publishing.attention().map((a) => a.id)).toContain(
				"stack-route-refused:blog",
			);
			// the item opens the Publishing tab of the stack, where the names are (G3 I-1)
			expect(
				publishing.attention().find((a) => a.id === "stack-route-refused:blog")
					?.href,
			).toBe("/docker/blog/publishing");
		});

		test("changing a name succeeds and removing one succeeds, whatever another name of the stack suffers", async () => {
			await stackWithBrokenName();
			await addName("blog", second);
			await editName("blog", { port: 3001 }, 1);
			expect(
				stackRoutes().find((r) => r.label === "second")?.upstream,
			).toMatchObject({
				port: 3001,
			});
			const view = await publishing.removeInternal({
				name: "blog",
				id: await nameId("blog", 1),
			} as never);
			expect(view.internal.map((n) => n.label)).toEqual(["held"]);
			expect(stackRoutes()).toEqual([]);
		});

		test("the attention entry goes when the broken name is fixed", async () => {
			await stackWithBrokenName();
			await addName("blog", second);
			await editName("blog", { label: "fixed" }, 0);
			expect(publishing.attention().map((a) => a.id)).not.toContain(
				"stack-route-refused:blog",
			);
			expect(stackRoutes().map((r) => r.label)).toEqual(["fixed", "second"]);
		});

		test("the name being changed still fails and rolls back on its own refusal", async () => {
			await stackWithBrokenName();
			await expect(
				addName("blog", { ...second, label: "held" }),
			).rejects.toMatchObject({ code: "CONFLICT" });
			expect(
				(await publishing.get("blog")).internal.map((n) => n.label),
			).toEqual(["held"]);
		});

		test("a deploy still verifies, refreshes the tunnel and touches the stack when one name is refused", async () => {
			await stackWithBrokenName();
			await addName("blog", second);
			const verify = vi.spyOn(publishing.verifier, "verify");
			const refresh = vi.spyOn(publishing, "refreshTunnel");
			await deployed("blog");
			await waitFor(() => verify.mock.calls.length > 0, "the verify");
			expect(refresh).toHaveBeenCalled();
			expect(stackRoutes().map((r) => r.label)).toEqual(["second"]);
			expect(errors.length).toBeGreaterThan(0);
		});

		test("a deploy of a stack with nothing wanted still verifies and refreshes the tunnel when the bulk removal fails (review N3)", async () => {
			await make("blog");
			const remove = gateway.removeOwnerRoutes.bind(gateway);
			gateway.removeOwnerRoutes = async () => {
				throw new NeoError("INTERNAL", "caddy refused the load");
			};
			const verify = vi.spyOn(publishing.verifier, "verify");
			const refresh = vi.spyOn(publishing, "refreshTunnel");
			errors.length = 0;
			await deployed("blog");
			await waitFor(() => verify.mock.calls.length > 0, "the verify");
			gateway.removeOwnerRoutes = remove;
			expect(refresh).toHaveBeenCalled();
			expect(errors.map((e) => (e as Error).message)).toContain(
				"caddy refused the load",
			);
			expect(publishing.attention().map((a) => a.id)).toContain(
				"stack-route-refused:blog",
			);
		});
	});

	test("a stack route can only point at an address neod gave to that stack, whatever the slot", async () => {
		const ours = ipam.ipFor("abcdefabcdef", "web");
		const theirs = ipam.ipFor("fedcbafedcba", "web");
		const put = (host: string, slot: string) =>
			gateway.putRoute({
				owner: { kind: "stack", id: "abcdefabcdef", slot },
				label: `s-${slot}` as never,
				upstream: { host, port: 80, scheme: "http", tlsInsecure: false },
			});
		await expect(put(theirs, "aaaa")).rejects.toThrow(/this stack/);
		await expect(put(theirs, "bbbb")).rejects.toThrow(/this stack/);
		await expect(put(ours, "aaaa")).resolves.toMatchObject({
			owner: { kind: "stack", id: "abcdefabcdef", slot: "aaaa" },
		});
		await expect(put(ours, "bbbb")).resolves.toMatchObject({
			owner: { slot: "bbbb" },
		});
	});

	test("deleting a stack removes every one of its routes and rows", async () => {
		await make("blog");
		await addName("blog");
		await addName("blog", { label: "api", service: "api", port: 3000 });
		await deployed("blog");
		await waitFor(() => stackRoutes().length === 2, "both routes");
		const id = h.service.store.byName("blog")?.id ?? "";
		await h.service.finalizeDelete("blog");
		await waitFor(() => stackRoutes().length === 0, "the routes to go");
		expect(publishing.routes.exposures(id)).toEqual([]);
	});

	test("deleting a stack whose routes cannot be removed still cleans up Cloudflare and reports the failure (final review F4)", async () => {
		await make("blog");
		await addName("blog");
		const id = h.service.store.byName("blog")?.id ?? "";
		h.db
			.insert(publicHostname)
			.values({
				id: "h-f4",
				stackId: id,
				kind: "stack",
				hostname: "blog.example.test",
				zone: "example.test",
				service: "web",
				port: 80,
				access: { mode: "public" },
				createdAt: h.now.value,
			})
			.run();
		const cleanedUp: string[] = [];
		publishing.hostnameCleanup = async (stackId) => {
			cleanedUp.push(stackId);
		};
		const remove = gateway.removeOwnerRoutes.bind(gateway);
		gateway.removeOwnerRoutes = async () => {
			throw new NeoError("INTERNAL", "caddy refused the load");
		};
		errors.length = 0;
		try {
			await h.service.finalizeDelete("blog");
		} finally {
			gateway.removeOwnerRoutes = remove;
		}
		expect(cleanedUp).toEqual([id]);
		expect(errors.map((e) => (e as Error).message)).toContain(
			"caddy refused the load",
		);
		expect(h.db.select().from(publicHostname).all()).toEqual([]);
		expect(publishing.routes.exposures(id)).toEqual([]);
	});

	test("the deploy gives every enabled name's service and every public name's service an address; a switched-off name none", async () => {
		await make("blog");
		await addName("blog");
		await addName("blog", { label: "api", service: "api", port: 3000 });
		await deployed("blog");
		const id = h.service.store.byName("blog")?.id ?? "";
		expect(
			ipam
				.forStack(id)
				.map((a) => a.service)
				.sort(),
		).toEqual(["api", "web"]);
		expect(publishedServices(h.db, id)).toEqual(["web", "api"]);
		// a switched-off name is not published; the public names add their services to the served set
		await editName("blog", { enabled: false }, 1);
		expect(publishedServices(h.db, id)).toEqual(["web"]);
		h.db
			.insert(publicHostname)
			.values({
				id: "pub1",
				stackId: id,
				kind: "stack",
				hostname: "api.example.test",
				zone: "example.test",
				service: "api",
				port: 3000,
				access: { mode: "public" },
				createdAt: h.now.value,
			})
			.run();
		expect(servedServices(h.db, id)).toEqual(["web", "api"]);
	});

	test("the NEO listener ports (the panel, the terminal, the LAN panel) cannot be a direct port", async () => {
		await make("blog");
		await expect(
			publishing.setDirect({
				name: "blog",
				enabled: true,
				service: "web",
				containerPort: 80,
				hostPort: 8444,
			} as never),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("deleting a stack removes its routes and leaves machine routes alone", async () => {
		await make("blog");
		await addName("blog");
		await deployed("blog");
		await waitFor(() => stackRoutes().length === 1, "the route");
		await gateway.putRoute({
			owner: { kind: "machine", uuid: MACHINE },
			label: "dev-box" as never,
			upstream: {
				host: "192.168.122.41",
				port: 80,
				scheme: "http",
				tlsInsecure: false,
			},
		});
		const row = h.service.store.byName("blog");
		await h.service.finalizeDelete("blog");
		expect(row).not.toBeNull();
		await waitFor(() => stackRoutes().length === 0, "the route to go");
		expect(gateway.routes().map((r) => r.owner.kind)).toEqual(["machine"]);
	});

	test("at start the routes of stacks that no longer exist are removed, machine routes stay", async () => {
		await gateway.putRoute({
			owner: { kind: "machine", uuid: MACHINE },
			label: "dev-box" as never,
			upstream: {
				host: "192.168.122.41",
				port: 80,
				scheme: "http",
				tlsInsecure: false,
			},
		});
		ipam.ipFor("ghostghostgh", "web");
		await gateway.putRoute({
			owner: { kind: "stack", id: "ghostghostgh" },
			label: "ghost" as never,
			upstream: {
				host: ipam.forStack("ghostghostgh")[0]?.ip ?? "",
				port: 80,
				scheme: "http",
				tlsInsecure: false,
			},
		});
		await publishing.settle();
		expect(gateway.routes().map((r) => r.owner.kind)).toEqual(["machine"]);
	});

	test("the stack policy refuses an address outside neo-proxy and one nobody was given", async () => {
		const put = (host: string, scheme: "http" | "https" = "http") =>
			gateway.putRoute({
				owner: { kind: "stack", id: "abcdefabcdef" },
				label: "x" as never,
				upstream: { host, port: 80, scheme, tlsInsecure: false },
			});
		await expect(put("192.168.1.50")).rejects.toMatchObject({
			code: "INVALID",
		});
		await expect(put("172.30.1.9")).rejects.toMatchObject({ code: "INVALID" });
		ipam.ipFor("abcdefabcdef", "web");
		await expect(put("172.30.1.1", "https")).rejects.toMatchObject({
			code: "INVALID",
		});
		await expect(put("172.30.1.1")).resolves.toMatchObject({ label: "x" });
	});

	test("a stack's route cannot use the neo-proxy address of another stack", async () => {
		const ours = ipam.ipFor("abcdefabcdef", "web");
		const theirs = ipam.ipFor("fedcbafedcba", "web");
		const put = (host: string) =>
			gateway.putRoute({
				owner: { kind: "stack", id: "abcdefabcdef" },
				label: "mine" as never,
				upstream: { host, port: 80, scheme: "http", tlsInsecure: false },
			});
		await expect(put(theirs)).rejects.toThrow(/this stack/);
		await expect(put(ours)).resolves.toMatchObject({ label: "mine" });
	});

	test("the machine policy now refuses a neo-proxy address and a LAN-network address of Docker", async () => {
		const put = (host: string) =>
			gateway.putRoute({
				owner: { kind: "machine", uuid: MACHINE },
				label: "box" as never,
				upstream: { host, port: 80, scheme: "http", tlsInsecure: false },
			});
		await expect(put("172.30.1.4")).rejects.toThrow(/Docker networks/);
		await expect(put("172.29.3.4")).rejects.toThrow(/Docker networks/);
		await expect(put("192.168.122.41")).resolves.toBeDefined();
	});

	test("a label taken by a machine is CONFLICT and the stack stays as it was", async () => {
		await gateway.putRoute({
			owner: { kind: "machine", uuid: MACHINE },
			label: "taken" as never,
			upstream: {
				host: "192.168.122.41",
				port: 80,
				scheme: "http",
				tlsInsecure: false,
			},
		});
		await make("blog");
		await addName("blog", { label: "blog" });
		await deployed("blog");
		await waitFor(() => stackRoutes().length === 1, "the route");
		await expect(editName("blog", { label: "taken" })).rejects.toMatchObject({
			code: "CONFLICT",
		});
		await expect(
			addName("blog", { label: "taken", service: "api" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		const view = await publishing.get("blog");
		expect(view.internal).toHaveLength(1);
		expect(view.internal[0]).toMatchObject({ label: "blog", enabled: true });
		expect(stackRoutes()[0]?.label).toBe("blog");
	});

	test("two stacks cannot have the same label, and neod is reserved", async () => {
		await make("one");
		await make("two");
		await addName("one", { label: "shared" });
		await expect(addName("two", { label: "shared" })).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect((await publishing.get("two")).internal).toEqual([]);
		await deployed("two");
		await expect(addName("two", { label: "neo" })).rejects.toThrow();
		expect(stackRoutes()).toEqual([]);
	});

	test("with a compose file that cannot be read, that is said, not that the service is missing", async () => {
		await make("blog");
		const { sha256 } = await h.service.composeGet("blog");
		await h.service.composeSave({
			name: "blog" as never,
			text: "services: [",
			baseSha256: sha256,
		});
		await expect(addName("blog")).rejects.toThrow(
			/saved compose file of the stack cannot be read/,
		);
		// and what reads the stack is told, so that it does not take the empty list for the services
		expect((await h.service.get("blog"))?.servicesUnread).toBe(true);
	});

	test("a service that does not exist or uses network_mode cannot be published", async () => {
		await make("blog");
		await make("hostnet", HOST_NET);
		await expect(addName("blog", { service: "nope" })).rejects.toThrow(
			/no service named nope/,
		);
		await expect(addName("hostnet")).rejects.toThrow(/network_mode/);
		expect((await publishing.get("hostnet")).internal).toEqual([]);
		// a later update to such a service is refused too, and the name stays as it was
		await addName("blog");
		await expect(editName("blog", { service: "nope" })).rejects.toThrow(
			/no service named nope/,
		);
		expect((await publishing.get("blog")).internal[0]?.service).toBe("web");
	});

	test("a deployed stack whose service is not on neo-proxy yet needs a deploy: attention until it is deployed", async () => {
		await make("blog");
		await deployed("blog");
		await addName("blog");
		expect(stackRoutes()).toEqual([]);
		expect(publishing.attention().map((a) => a.id)).toContain(
			"stack-pending-change:blog",
		);
		// the item opens the page of the stack (its Deploy button is on the Overview), not the dead /stacks/<name> (G3 I-1)
		expect(
			publishing.attention().find((a) => a.id === "stack-pending-change:blog")
				?.href,
		).toBe("/docker/blog");
		await deployed("blog");
		await waitFor(
			() => stackRoutes().length === 1,
			"the route after the deploy",
		);
		expect(publishing.attention().map((a) => a.id)).not.toContain(
			"stack-pending-change:blog",
		);
	});

	test("the exposure carries the server's own pending change, which the next deploy clears", async () => {
		await make("blog");
		await deployed("blog");
		expect((await publishing.get("blog")).pendingDeploy).toBeNull();
		await addName("blog");
		expect((await publishing.get("blog")).pendingDeploy).toBe(
			"the internal address blog needs a deploy",
		);
		await deployed("blog");
		await waitFor(
			() => stackRoutes().length === 1,
			"the route after the deploy",
		);
		expect((await publishing.get("blog")).pendingDeploy).toBeNull();
	});

	test("a public name added after the deploy needs a deploy; the tunnel server has no route for it until then", async () => {
		await make("blog");
		await deployed("blog");
		const row = h.service.store.byName("blog");
		h.db
			.insert(publicHostname)
			.values({
				id: "late",
				stackId: row?.id,
				kind: "stack",
				hostname: "blog.example.test",
				zone: "example.test",
				service: "web",
				port: 8080,
				access: { mode: "public" },
				createdAt: h.now.value,
			})
			.run();
		await publishing.refreshTunnel();
		expect(publishing.attention().map((a) => a.id)).toContain(
			"stack-pending-change:blog",
		);
		expect(
			tunnelInput({
				db: h.db,
				store: h.service.store,
				ipam,
				port: 8444,
				ingressPort: 8091,
				machineRoute: () => null,
			})?.routes,
		).toEqual([]);
	});

	test("without a gateway the name is stored (and put later, when the gateway is configured)", async () => {
		const none = new Publishing({
			db: h.db,
			stacks: h.service,
			gateway: undefined,
			ipam,
			docker,
			clock: () => h.now.value,
			proxySubnet: PROXY,
			lanSubnet: LAN,
			lanIp: () => null,
			onError: (e) => errors.push(e),
		});
		await make("blog");
		const view = await none.addInternal({
			name: "blog",
			label: "blog",
			service: "web",
			port: 8080,
		} as never);
		expect(view.gateway).toBe(false);
		expect(view.internal).toHaveLength(1);
		expect(view.internal[0]).toMatchObject({
			enabled: true,
			url: "",
			service: "web",
			port: 8080,
		});
		expect(
			none.routes.exposures(h.service.store.byName("blog")?.id ?? ""),
		).toHaveLength(1);
	});

	test("verify reports a container that is not on neo-proxy as a mismatch and stores the route check", async () => {
		await make("blog");
		await addName("blog");
		await deployed("blog");
		await waitFor(() => stackRoutes().length === 1, "the route");
		const row = h.service.store.byName("blog");
		const fakeDocker = {
			containers: async () => [
				{
					id: "a".repeat(64),
					service: "web",
					networks: [{ name: "neo-proxy", ip: "172.30.9.9" }],
				},
			],
		} as unknown as DockerDriver;
		const verifier = new (await import("./verify.js")).RouteVerifier({
			db: h.db,
			store: h.service.store,
			gateway,
			ipam,
			docker: fakeDocker,
			onError: (e) => errors.push(e),
		});
		const result = await verifier.verify(row?.id ?? "");
		expect(result.mismatch).toMatch(/172\.30\.9\.9/);
		expect(verifier.problems().get(row?.id ?? "")).toBeDefined();
		expect(result.check).not.toBeNull();
		expect((await publishing.get("blog")).internal[0]?.check).not.toBeNull();
	});
});

describe("publishing: nothing opens beside a name that asks for sign-in", {
	timeout: 30_000,
}, () => {
	const BESIDE = /asks for sign-in with neod/;

	/** A deployed stack: `blog` asks for sign-in on `web`, `docs` is open on `api`. */
	async function guarded() {
		await make("blog");
		await addName("blog", { auth: "login" });
		await addName("blog", { label: "docs", service: "api" });
		await deployed("blog");
		await waitFor(() => stackRoutes().length === 2, "the routes");
		return { login: await nameId("blog", 0), open: await nameId("blog", 1) };
	}
	const names = async () =>
		(await publishing.get("blog")).internal.map((n) => [n.label, n.id]);
	const direct = {
		name: "blog",
		enabled: true,
		service: "web",
		containerPort: 8080,
		hostPort: 18_080,
	};

	test("each way beside it is refused, and nothing is stored", async () => {
		const { login, open } = await guarded();
		const before = await names();
		for (const call of [
			() => publishing.removeInternal({ name: "blog", id: login }),
			() => addName("blog", { label: "side" }),
			() =>
				publishing.updateInternal({ name: "blog", id: open, service: "web" }),
			() =>
				publishing.updateInternal({ name: "blog", id: login, service: "api" }),
			() => publishing.setDirect(direct),
		])
			await expect(call()).rejects.toThrow(BESIDE);
		expect(await names()).toEqual(before);
		expect(h.service.store.byName("blog")?.direct).toBeNull();
	});

	test("with the owner's step each goes through, and it is asked only when something opens", async () => {
		const { login, open } = await guarded();
		const asked: string[] = [];
		const allow = ({ label }: { label: string }) => {
			asked.push(label);
		};
		// another port of the other service, and a name for the desktop only: nothing beside `blog`
		await publishing.updateInternal(
			{ name: "blog", id: open, port: 8081 },
			{ allow },
		);
		await addName("blog", { label: "mine", auth: "neo" });
		expect(asked).toEqual([]);
		await publishing.addInternal(
			{ name: "blog", label: "side", service: "web", port: 8080 },
			{ allow },
		);
		await publishing.setDirect(direct, { allow });
		await publishing.removeInternal({ name: "blog", id: login }, { allow });
		expect(asked).toEqual(["blog", "blog", "blog"]);
	});

	/** A public name for anyone of the stack's service `api`. */
	const openName = () =>
		h.db
			.insert(publicHostname)
			.values({
				id: "p-api",
				stackId: h.service.store.byName("blog")?.id ?? "",
				kind: "stack",
				hostname: "api.example.test",
				zone: "example.test",
				service: "api",
				port: 8080,
				access: { mode: "public" },
				createdAt: h.now.value,
			})
			.run();

	test("a change that opens two things beside the sign-in asks once: a password counts once", async () => {
		const { login } = await guarded();
		openName();
		const change = { name: "blog", id: login, service: "api" };
		let asked = 0;
		const allow = () => {
			if (asked++ > 0)
				throw new NeoError("INVALID", "Confirm with your password");
		};
		await publishing.updateInternal(change, { allow });
		expect(asked).toBe(1);
		asked = 0;
		await publishing.addInternal(
			{
				name: "blog",
				label: "second",
				service: "api",
				port: 8080,
				auth: "login",
			},
			{ allow },
		);
		expect(asked).toBe(1);
	});

	const TOLD = /may treat a visitor as its owner/;
	/** `blog` tells its app who signed in. */
	const tells = (slot: string) =>
		saveClient(
			h.db,
			h.now.value,
			{
				kind: "stack",
				id: h.service.store.byName("blog")?.id ?? "",
				slot,
			},
			{
				name: "blog",
				policy: { ...DEFAULT_LOGIN_POLICY, tellApp: true },
				enabled: true,
				portsConfirmed: true,
			},
		);

	test("beside an address that tells, a name that tells nothing takes the step", async () => {
		const { login, open } = await guarded();
		tells(login);
		const before = await names();
		for (const call of [
			// with sign-in too: its visitors would arrive with no name
			() => addName("blog", { label: "second", auth: "login" }),
			() => publishing.updateInternal({ name: "blog", id: login, port: 8081 }),
		])
			await expect(call()).rejects.toThrow(TOLD);
		expect(await names()).toEqual(before);
		const asked: string[] = [];
		const allow = ({ what }: { what: string }) => {
			asked.push(what);
		};
		await publishing.addInternal(
			{
				name: "blog",
				label: "second",
				service: "web",
				port: 8080,
				auth: "login",
			},
			{ allow },
		);
		expect(asked).toEqual([
			"At blog the app knows who is there. At second neod tells it no name, and it may treat a visitor as its owner",
		]);
		// another port is another app
		asked.length = 0;
		await publishing.updateInternal(
			{ name: "blog", id: open, port: 8082 },
			{ allow },
		);
		expect(asked).toEqual([]);
	});

	test("one open beside an address that asks for sign-in and tells: the step says both", async () => {
		const { login } = await guarded();
		tells(login);
		const asked: string[] = [];
		await publishing.addInternal(
			{ name: "blog", label: "side", service: "web", port: 8080 },
			{ allow: ({ what }) => asked.push(what) },
		);
		expect(asked).toHaveLength(1);
		expect(asked[0]).toMatch(BESIDE);
		expect(asked[0]).toContain("At blog the app knows who is there");
	});

	test("another number for a direct port asks nothing, beside an address that tells", async () => {
		const { login } = await guarded();
		tells(login);
		await publishing.setDirect(direct, { allow: () => {} });
		await publishing.setDirect({ ...direct, hostPort: 18_081 });
		expect(h.service.store.byName("blog")?.direct?.hostPort).toBe(18_081);
	});

	/** Robin, who has the name `slot` of `blog`. */
	const guestHas = (slot: string) => {
		const id = "a".repeat(32);
		h.db
			.insert(appPerson)
			.values({
				id,
				kind: "guest",
				shortName: "robin",
				email: "robin@example.com",
				displayName: "Robin",
				state: "active",
				createdAt: 1,
				updatedAt: 1,
			})
			.run();
		h.db
			.insert(appAccess)
			.values({
				personId: id,
				ownerKind: "stack",
				ownerRef: h.service.store.byName("blog")?.id ?? "",
				ownerSlot: slot,
				createdAt: 1,
			})
			.run();
	};

	test("a told name is not pointed where a guest has a name that tells nothing", async () => {
		const { login, open } = await guarded();
		tells(login);
		guestHas(open);
		const before = await names();
		await expect(
			publishing.updateInternal(
				{ name: "blog", id: login, service: "api" },
				{ allow: () => {} },
			),
		).rejects.toThrow(
			/At docs neod tells the app no name, and a guest has that address/,
		);
		expect(await names()).toEqual(before);
		expect((await publishing.get("blog")).internal[0]?.service).toBe("web");
	});

	test("a told name is not pointed beside a public name for anyone", async () => {
		const { login } = await guarded();
		tells(login);
		openName();
		const move = (change: object) =>
			publishing.updateInternal(
				{ name: "blog", id: login, ...change },
				{ allow: () => {} },
			);
		// another service and, with it there, the port that the public name leads to
		await expect(move({ service: "api" })).rejects.toThrow(
			/api\.example\.test is a public address for anyone and leads to the same app/,
		);
		h.db.update(publicHostname).set({ service: "web", port: 8081 }).run();
		await expect(move({ port: 8081 })).rejects.toThrow(
			/api\.example\.test is a public address for anyone/,
		);
		expect((await publishing.get("blog")).internal[0]).toMatchObject({
			service: "web",
			port: 8080,
		});
	});

	test("a told name gets its sign-in back only where it may begin to tell", async () => {
		const { open } = await guarded();
		const id = h.service.store.byName("blog")?.id ?? "";
		const allow = () => {};
		const back = [
			() => publishing.setAuth(id, open, "login", { allow }),
			() =>
				publishing.updateInternal(
					{ name: "blog", id: open, auth: "login" },
					{ allow },
				),
		];
		tells(open);
		await publishing.setAuth(id, open, "neo");
		openName();
		for (const call of back)
			await expect(call()).rejects.toThrow(
				/api\.example\.test is a public address for anyone and leads to the same app.*do not tell the app/,
			);
		expect(publishing.routes.exposure(id, open)?.auth).toBe("neo");
	});

	test("beside a public name that tells, an open address or a direct port takes the step", async () => {
		await guarded();
		openName();
		h.db
			.update(publicHostname)
			.set({ access: { mode: "access", emails: ["sam@example.com"] } })
			.run();
		h.db.insert(appPublic).values({ hostnameId: "p-api", tellApp: true }).run();
		for (const call of [
			() => addName("blog", { label: "side", service: "api" }),
			() => publishing.setDirect({ ...direct, service: "api" }),
		])
			await expect(call()).rejects.toThrow(TOLD);
	});

	test("a direct port takes back the owner's word about what reaches a public name", async () => {
		await guarded();
		openName();
		h.db
			.insert(appPublic)
			.values({
				hostnameId: "p-api",
				tellApp: false,
				confirmedTarget: "stack:x:api:8080",
			})
			.run();
		const word = () => h.db.select().from(appPublic).get()?.confirmedTarget;
		await publishing.setDirect({ ...direct, enabled: false });
		expect(word()).toBe("stack:x:api:8080");
		await publishing.setDirect(direct, { allow: () => {} });
		expect(word()).toBeNull();
	});

	test("sign-in switched on beside a public name for anyone takes the owner's step", async () => {
		const { open } = await guarded();
		openName();
		const id = h.service.store.byName("blog")?.id ?? "";
		const stored = () => publishing.routes.exposure(id, open)?.auth;
		const before = stored();
		await expect(publishing.setAuth(id, open, "login")).rejects.toThrow(
			/api\.example\.test lets anyone in/,
		);
		expect(stored()).toBe(before);
		await publishing.setAuth(id, open, "login", { allow: () => {} });
		expect(stored()).toBe("login");
	});

	test("over the API the Assistant and a token are refused; the panel needs widen and the password", async () => {
		const { login } = await guarded();
		let confirmed = true;
		const caller = (over: object = {}) =>
			appRouter.createCaller({
				session: {
					id: "s1",
					ownerId: "owner",
					expiresAt: h.now.value + 3_600_000,
				},
				ip: "192.168.1.9",
				network: "lan",
				peer: "127.0.0.1",
				forwardedProto: "https",
				listener: "internal",
				origin: "https://neo.lab.example.test",
				policy: { transportMode: () => "gateway" },
				services: { gateway, publishing, stacks: h.service },
				deps: {
					db: h.db,
					clock: () => h.now.value,
					config: { features: ["gateway", "docker", "app-login"] },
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
			} as unknown as Context).stacks.publishing;
		const remove = { name: "blog", id: login, widen: true };

		await expect(
			caller({ assistant: { chatId: "c1" } }).removeInternal(remove),
		).rejects.toThrow();
		await expect(
			caller({ apiToken: { id: "t1" } }).removeInternal(remove),
		).rejects.toThrow();
		// neither of them spent the owner's confirmation
		expect(confirmed).toBe(true);
		await expect(
			caller().removeInternal({ name: "blog", id: login }),
		).rejects.toThrow(/widen: true/);
		confirmed = false;
		await expect(caller().removeInternal(remove)).rejects.toThrow(/Confirm/);
		expect(await nameId("blog", 0)).toBe(login);
		// and no other way of opening the app beside its sign-in works for them
		confirmed = true;
		const before = await names();
		const assistant = caller({ assistant: { chatId: "c1" } });
		for (const call of [
			() =>
				assistant.addInternal({
					name: "blog",
					label: "side",
					service: "web",
					port: 8080,
					widen: true,
				}),
			() => assistant.setDirect({ ...direct, widen: true }),
			() =>
				assistant.updateInternal({
					name: "blog",
					id: login,
					service: "api",
					widen: true,
				}),
		])
			await expect(call()).rejects.toThrow();
		expect(await names()).toEqual(before);
		expect(confirmed).toBe(true);
		await caller().removeInternal(remove);
		expect((await names()).map(([label]) => label)).toEqual(["docs"]);
	});
});

describe("publishing: direct port and LAN access", { timeout: 30_000 }, () => {
	test("switching a direct port on forgets the owner's word about ports neod could not see", async () => {
		const id = (await make("blog"))?.id as string;
		const owner = { kind: "stack", id } as const;
		saveClient(h.db, h.now.value, owner, {
			name: "blog",
			policy: DEFAULT_LOGIN_POLICY,
			enabled: true,
			portsConfirmed: true,
		});
		await publishing.setDirect({
			name: "blog",
			enabled: true,
			service: "web",
			containerPort: 8080,
			hostPort: 18_080,
		});
		expect(storedClient(h.db, owner)?.portsConfirmed).toBe(false);
	});

	test("a name that leads elsewhere gets a new id for its passes; a rename and a refused change keep it", async () => {
		await make("blog");
		await addName("blog", { label: "docs" });
		await deployed("blog");
		await waitFor(() => stackRoutes().length === 1, "the route");
		const owner = {
			kind: "stack",
			id: h.service.store.byName("blog")?.id ?? "",
			slot: await nameId("blog"),
		} as const;
		saveClient(h.db, h.now.value, owner, {
			name: "docs",
			policy: DEFAULT_LOGIN_POLICY,
			enabled: true,
		});
		const id = () => storedClient(h.db, owner)?.id;
		const first = id();
		await editName("blog", { label: "papers" });
		await editName("blog", { service: "web", port: 8080 });
		expect(id()).toBe(first);
		await editName("blog", { port: 8081 });
		const second = id();
		expect(second).not.toBe(first);

		// refused: the name stays where it was, and so does its id
		const put = gateway.putRoute.bind(gateway);
		// by what is put, not by which call comes first: a sync of everything may run beside the change
		gateway.putRoute = async (input) => {
			if (!("port" in input.upstream) || input.upstream.port !== 9000)
				return put(input);
			throw new NeoError("CONFLICT", "refused by the gateway");
		};
		await expect(editName("blog", { port: 9000 })).rejects.toThrow(
			"refused by the gateway",
		);
		gateway.putRoute = put;
		expect(id()).toBe(second);

		await editName("blog", { service: "api" });
		expect(id()).not.toBe(second);
	});

	test("a moved name with sign-in has no route under its new id until the new one is put", async () => {
		await make("blog");
		await addName("blog", { label: "docs" });
		await deployed("blog");
		await waitFor(() => stackRoutes().length === 1, "the route");
		const owner = {
			kind: "stack",
			id: h.service.store.byName("blog")?.id ?? "",
			slot: await nameId("blog"),
		} as const;
		saveClient(h.db, h.now.value, owner, {
			name: "docs",
			policy: DEFAULT_LOGIN_POLICY,
			enabled: true,
		});
		const before = stackRoutes()[0]?.id;
		const first = storedClient(h.db, owner)?.id;
		// whatever stands between the change and the new route sees no route for the address, so nothing can be told there
		const put = gateway.putRoute.bind(gateway);
		let between: unknown = "not asked";
		gateway.putRoute = async (input) => {
			// the first put after the change; a later sync of everything puts it again
			if (between === "not asked") between = stackRoutes().map((r) => r.id);
			return put(input);
		};
		await editName("blog", { port: 8081 });
		expect(between).toEqual([]);
		expect(storedClient(h.db, owner)?.id).not.toBe(first);
		expect(stackRoutes()[0]?.id).not.toBe(before);

		// refused: the old route stands again, with the id its passes had
		const kept = { route: stackRoutes()[0], id: storedClient(h.db, owner)?.id };
		// by what is put, not by which call comes first: a sync of everything may run beside the change
		gateway.putRoute = async (input) => {
			if (!("port" in input.upstream) || input.upstream.port !== 9000)
				return put(input);
			throw new NeoError("CONFLICT", "refused by the gateway");
		};
		await expect(editName("blog", { port: 9000 })).rejects.toThrow(
			"refused by the gateway",
		);
		gateway.putRoute = put;
		expect(stackRoutes()[0]?.id).toBe(kept.route?.id);
		expect(storedClient(h.db, owner)?.id).toBe(kept.id);
	});

	/** A deployed stack with one internal name, `docs` on web, with rules of a sign-in. */
	async function namedWithSignIn(over: Record<string, unknown> = {}) {
		await make("blog");
		await addName("blog", { label: "docs", ...over });
		await deployed("blog");
		await waitFor(() => stackRoutes().length === 1, "the route");
		const owner = {
			kind: "stack",
			id: h.service.store.byName("blog")?.id ?? "",
			slot: await nameId("blog"),
		} as const;
		if (over.auth !== "login")
			saveClient(h.db, h.now.value, owner, {
				name: "docs",
				policy: DEFAULT_LOGIN_POLICY,
				enabled: true,
			});
		const { caddy } = (
			gateway as unknown as {
				deps: {
					caddy: {
						load(config: unknown): Promise<void>;
						config(): Promise<unknown>;
					};
				};
			}
		).deps;
		return { owner, caddy, id: () => storedClient(h.db, owner)?.id };
	}

	test("a name moved to a service with no address yet leaves Caddy at once", async () => {
		const w = await namedWithSignIn();
		const served = async () => JSON.stringify(await w.caddy.config());
		expect(await served()).toContain("docs.lab.example.test");
		// `api` had no name at the deploy, so it has no address until the next one
		await editName("blog", { service: "api" });
		expect(stackRoutes()).toEqual([]);
		expect(await served()).not.toContain("docs.lab.example.test");
	});

	test("and the owner is told when Caddy does not take it down", async () => {
		const w = await namedWithSignIn();
		w.caddy.load = async () => {
			throw new NeoError("UNAVAILABLE", "Caddy refused the configuration");
		};
		await expect(editName("blog", { service: "api" })).rejects.toThrow(
			/docs may still lead where it led before.*Caddy refused/,
		);
	});

	test("a name with sign-in can be moved while there is no certificate, and with the feature off", async () => {
		await namedWithSignIn({ auth: "login" });
		const inner = gateway as unknown as {
			deps: { probe: () => Promise<null>; appLoginSocket?: string };
			lastProbe: unknown;
		};
		inner.deps.probe = async () => null;
		inner.lastProbe = null;
		await editName("blog", { port: 8081 });
		expect(stackRoutes()).toMatchObject([
			{ auth: "login", upstream: { port: 8081 } },
		]);
		delete inner.deps.appLoginSocket;
		await editName("blog", { port: 8082 });
		expect(stackRoutes()).toMatchObject([
			{ auth: "login", upstream: { port: 8082 } },
		]);
	});

	test("of two changes to a name made at once, the second is refused", async () => {
		const w = await namedWithSignIn();
		const first = w.id();
		const both = await Promise.allSettled([
			editName("blog", { port: 8081 }),
			editName("blog", { label: "papers" }),
		]);
		expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
		expect(both.find((r) => r.status === "rejected")).toMatchObject({
			reason: { code: "CONFLICT" },
		});
		const name = (await publishing.get("blog")).internal[0];
		// whichever came first, what moved has a new id and what did not move keeps its own
		if (name?.port === 8081) expect(w.id()).not.toBe(first);
		else expect([name?.label, w.id()]).toEqual(["papers", first]);
	});

	test("a refused change does not write its old values over one made meanwhile", async () => {
		const w = await namedWithSignIn();
		const id = await nameId("blog");
		const put = gateway.putRoute.bind(gateway);
		let other: string | undefined;
		gateway.putRoute = async (input) => {
			if (!("port" in input.upstream) || input.upstream.port !== 9000)
				return put(input);
			// another change of the same name lands while this one is at the gateway
			h.db
				.update(stackExposure)
				.set({ port: 9001, updatedAt: h.now.value + 1 })
				.where(eq(stackExposure.id, id))
				.run();
			other = w.id();
			throw new NeoError("CONFLICT", "The name is taken");
		};
		try {
			await expect(editName("blog", { port: 9000 })).rejects.toThrow(/taken/);
		} finally {
			gateway.putRoute = put;
		}
		expect((await publishing.get("blog")).internal[0]?.port).toBe(9001);
		// nor the id of the passes it had before
		expect(w.id()).toBe(other);
	});

	test("a move that cannot be written whole changes nothing", async () => {
		const w = await namedWithSignIn();
		const first = w.id();
		h.db.$client.exec(
			"create trigger crash before delete on gateway_route begin select raise(abort, 'crash'); end",
		);
		await expect(editName("blog", { port: 8081 })).rejects.toThrow("crash");
		h.db.$client.exec("drop trigger crash");
		expect((await publishing.get("blog")).internal[0]?.port).toBe(8080);
		expect(w.id()).toBe(first);
		expect(stackRoutes()).toHaveLength(1);
	});

	test("an edit does not switch on a sign-in that would let guests in, and stores nothing of it", async () => {
		const id = (await make("blog"))?.id as string;
		await addName("blog", { label: "docs", auth: "neo" });
		await deployed("blog");
		await waitFor(() => stackRoutes()[0]?.auth === "neo", "the route");
		h.db
			.insert(appPerson)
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
		giveAccess(
			h.db,
			h.now.value,
			"guest",
			stackRoutes()[0] as GatewayRoute,
			{},
		);
		const stored = () =>
			h.db
				.select()
				.from(stackExposure)
				.where(eq(stackExposure.stackId, id))
				.get();
		const before = stored();
		const refused = () =>
			expect(
				editName("blog", { auth: "login", label: "papers" }),
			).rejects.toThrow(/guests you gave this address get in/);

		await refused();
		expect(stored()).toEqual(before);
		expect(stackRoutes()).toMatchObject([{ auth: "neo" }]);
		// switched off there is no route that would refuse it, and switched on again it would be made with the sign-in
		await editName("blog", { enabled: false });
		await refused();
		await editName("blog", { enabled: true });
		await waitFor(() => stackRoutes().length === 1, "the route again");
		expect(stackRoutes()).toMatchObject([{ auth: "neo" }]);
		// after the owner's password step it is switched on, and the guest has it
		const route = stackRoutes()[0] as GatewayRoute;
		const slot = (route.owner.kind === "stack" && route.owner.slot) || "";
		await publishing.setAuth(id, slot, "login", { widen: true });
		expect(stored()?.auth).toBe("login");
		expect(stackRoutes()).toMatchObject([{ auth: "login" }]);
		expect(mayOpen(h.db, "guest", route.owner)).toBe(true);
	});

	test("with the owner's step a name with guests takes a sign-in, said and asked once", async () => {
		const id = (await make("blog"))?.id as string;
		await addName("blog", { label: "docs", auth: "neo" });
		await deployed("blog");
		await waitFor(() => stackRoutes()[0]?.auth === "neo", "the route");
		h.db
			.insert(appPerson)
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
		giveAccess(
			h.db,
			h.now.value,
			"guest",
			stackRoutes()[0] as GatewayRoute,
			{},
		);
		const slot = await nameId("blog");
		const stored = () =>
			h.db
				.select()
				.from(stackExposure)
				.where(eq(stackExposure.stackId, id))
				.get();
		const asked: string[] = [];
		const no = ({ what }: { what: string }) => {
			asked.push(what);
			throw new NeoError("FORBIDDEN", "Not confirmed");
		};
		const yes = ({ what }: { what: string }) => {
			asked.push(what);
		};
		const before = stored();
		for (const call of [
			() => publishing.setAuth(id, slot, "login", { allow: no }),
			() =>
				publishing.updateInternal(
					{ name: "blog", id: slot, auth: "login", label: "papers" },
					{ allow: no },
				),
		]) {
			await expect(call()).rejects.toThrow("Not confirmed");
			expect(stored()).toEqual(before);
			expect(stackRoutes()).toMatchObject([{ auth: "neo" }]);
		}
		await publishing.setAuth(id, slot, "login", { allow: yes });
		expect(stackRoutes()).toMatchObject([{ auth: "login" }]);
		expect(stored()?.auth).toBe("login");
		expect(asked).toHaveLength(3);
		expect(asked[2]).toMatch(/guests you gave this address get in/);
		// it has its sign-in now: a change of it asks no more
		await publishing.updateInternal(
			{ name: "blog", id: slot, auth: "login", label: "papers" },
			{ allow: yes },
		);
		expect(asked).toHaveLength(3);
	});

	test("a name that leads elsewhere is taken from its guests, a renamed one is not", async () => {
		await make("blog");
		await addName("blog", { label: "docs" });
		await deployed("blog");
		await waitFor(() => stackRoutes().length === 1, "the route");
		h.db
			.insert(appPerson)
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
		const route = () => stackRoutes()[0] as GatewayRoute;
		const owner = route().owner;
		const give = () => giveAccess(h.db, h.now.value, "guest", route(), {});
		const has = () => mayOpen(h.db, "guest", owner);
		give();
		await editName("blog", { label: "papers" });
		await editName("blog", { service: "web", port: 8080 });
		expect(has()).toBe(true);
		await editName("blog", { port: 8081 });
		expect(has()).toBe(false);
		await waitFor(() => stackRoutes().length === 1, "the route again");
		give();
		await editName("blog", { service: "api" });
		expect(has()).toBe(false);

		// with rules of a sign-in the old route goes in the same step, and the guests with it
		await editName("blog", { service: "web" });
		await waitFor(() => stackRoutes().length === 1, "the route back");
		saveClient(h.db, h.now.value, owner, {
			name: "papers",
			policy: DEFAULT_LOGIN_POLICY,
			enabled: true,
		});
		give();
		await editName("blog", { port: 8082 });
		expect(has()).toBe(false);
	});

	test("a direct port is stored, needs a deploy, conflicts with another stack and cannot be neod's own", async () => {
		await make("one");
		await make("two");
		const view = await publishing.setDirect({
			name: "one",
			enabled: true,
			service: "web",
			containerPort: 80,
			hostPort: 9000,
		});
		expect(view.direct).toMatchObject({
			hostPort: 9000,
			url: "http://192.168.1.50:9000",
		});
		expect(publishing.attention().map((a) => a.id)).toContain(
			"stack-pending-change:one",
		);
		await expect(
			publishing.setDirect({
				name: "two",
				enabled: true,
				service: "web",
				containerPort: 80,
				hostPort: 9000,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		for (const hostPort of [8080, 8091, 8444])
			await expect(
				publishing.setDirect({
					name: "two",
					enabled: true,
					service: "web",
					containerPort: 80,
					hostPort,
				}),
			).rejects.toThrow(/used by neo/);
		const off = await publishing.setDirect({
			name: "one",
			enabled: false,
			service: "web",
			containerPort: 80,
			hostPort: 9000,
		});
		expect(off.direct).toBeNull();
	});

	test("LAN access is stored and needs a deploy", async () => {
		await make("blog");
		const view = await publishing.setLanAccess({ name: "blog", enabled: true });
		expect(view.lanAccess).toBe(true);
		expect(publishing.attention().map((a) => a.id)).toContain(
			"stack-pending-change:blog",
		);
	});

	test("an unknown stack is NOT_FOUND", async () => {
		await expect(publishing.get("nope")).rejects.toBeInstanceOf(NeoError);
		await expect(publishing.get("nope")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});
});

describe("the name of the sign-in host", { timeout: 30_000 }, () => {
	test("is refused for a new internal name, for a rename and for a new install while it is reserved", async () => {
		await make("blog");
		await addName("blog");
		reserveLabel(h.db, "login");
		await expect(addName("blog", { label: "login" })).rejects.toMatchObject({
			code: "CONFLICT",
		});
		await expect(
			editName("blog", { label: "login" } as never),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(() => publishing.assertNewLabel("login")).toThrow(/already in use/);
		expect(h.service.store.labelTaken("login")).toBe(true);
		expect((await publishing.get("blog")).internal.map((n) => n.label)).toEqual(
			["blog"],
		);
	});
});

describe("tunnelInput", { timeout: 30_000 }, () => {
	test("is null without any public hostname (Cloudflare not set up)", () => {
		expect(
			tunnelInput({
				db: h.db,
				store: h.service.store,
				ipam,
				port: 8444,
				ingressPort: 8091,
				machineRoute: () => null,
			}),
		).toBeNull();
	});

	test("marks a name as behind Cloudflare Access only where neod's data says a policy protects it", async () => {
		await make("blog");
		await addName("blog");
		await deployed("blog");
		const row = h.service.store.byName("blog");
		const insert = (hostname: string, access: unknown, appId: string | null) =>
			h.db
				.insert(publicHostname)
				.values({
					id: hostname,
					kind: "stack",
					zone: "example.test",
					stackId: row?.id,
					service: "web",
					port: 8080,
					hostname,
					access,
					accessAppId: appId,
					createdAt: h.now.value,
				})
				.run();
		const policy = { mode: "access", emails: ["user@example.com"] };
		insert("protected.example.test", policy, "app-1");
		insert("open.example.test", { mode: "public" }, null);
		// asked for, but Cloudflare has no application for it
		insert("pending.example.test", policy, null);
		// switched to open, the application not yet removed
		insert("leftover.example.test", { mode: "public" }, "app-2");
		// a stored value neod cannot read
		insert("odd.example.test", { mode: "access" }, "app-3");
		const input = tunnelInput({
			db: h.db,
			store: h.service.store,
			ipam,
			port: 8444,
			ingressPort: 8091,
			machineRoute: () => null,
		});
		expect(
			Object.fromEntries(
				(input?.routes ?? []).map((r) => [
					r.host.split(".")[0],
					r.cloudflareAccess === true,
				]),
			),
		).toEqual({
			protected: true,
			open: false,
			pending: false,
			leftover: false,
			odd: false,
		});
		// what neod is asked about: every name with a policy behind Access, also one Cloudflare has no application for yet
		h.db
			.insert(appPublic)
			.values({ hostnameId: "pending.example.test", tellApp: true })
			.run();
		const again = tunnelInput({
			db: h.db,
			store: h.service.store,
			ipam,
			port: 8444,
			ingressPort: 8091,
			machineRoute: () => null,
		});
		expect(
			Object.fromEntries(
				(again?.routes ?? []).map((r) => [r.host.split(".")[0], r.check]),
			),
		).toEqual({
			protected: { tellApp: false },
			open: undefined,
			pending: { tellApp: true },
			leftover: undefined,
			odd: undefined,
		});
		// a told name whose stored policy neod cannot read is not served past neod: it is asked, and refuses
		h.db
			.insert(appPublic)
			.values({ hostnameId: "odd.example.test", tellApp: true })
			.run();
		const told = tunnelInput({
			db: h.db,
			store: h.service.store,
			ipam,
			port: 8444,
			ingressPort: 8091,
			machineRoute: () => null,
		});
		expect(
			told?.routes.find((r) => r.host === "odd.example.test")?.check,
		).toEqual({ tellApp: true });
	});

	test("is built from the enabled rows: a stack name to its address, the hooks and the panel to the ingress", async () => {
		await make("blog");
		await addName("blog");
		await deployed("blog");
		const row = h.service.store.byName("blog");
		const at = h.now.value;
		const insert = (v: Partial<typeof publicHostname.$inferInsert>) =>
			h.db
				.insert(publicHostname)
				.values({
					id: Math.random().toString(36).slice(2),
					kind: "stack",
					zone: "example.test",
					access: { mode: "public" },
					createdAt: at,
					hostname: "x.example.test",
					...v,
				})
				.run();
		insert({
			stackId: row?.id,
			hostname: "blog.example.test",
			service: "web",
			port: 8080,
		});
		insert({ kind: "hooks", hostname: "hooks.example.test" });
		insert({ kind: "panel", hostname: "neo.example.test" });
		insert({
			stackId: row?.id,
			hostname: "off.example.test",
			service: "web",
			port: 8080,
			enabled: false,
		});
		const input = tunnelInput({
			db: h.db,
			store: h.service.store,
			ipam,
			port: 8444,
			ingressPort: 8091,
			machineRoute: () => null,
		});
		expect(input?.hooksHostname).toBe("hooks.example.test");
		expect(input?.panelHostname).toBe("neo.example.test");
		expect(input?.routes.map((r) => r.host).sort()).toEqual([
			"blog.example.test",
			"hooks.example.test",
			"neo.example.test",
		]);
		const blog = input?.routes.find((r) => r.host === "blog.example.test");
		expect(blog?.to).toMatchObject({
			kind: "upstream",
			upstream: { host: ipam.forStack(row?.id ?? "")[0]?.ip, port: 8080 },
		});
		expect(
			input?.routes.find((r) => r.host === "hooks.example.test")?.pathPrefix,
		).toBe("/hooks/");
		// and it reaches Caddy's configuration through the gateway
		await publishing.refreshTunnel();
		const loaded = (await (
			gateway as unknown as { deps: { caddy: { config(): Promise<unknown> } } }
		).deps.caddy.config()) as {
			apps?: { http?: { servers?: Record<string, unknown> } };
		};
		expect(Object.keys(loaded.apps?.http?.servers ?? {})).toContain("tunnel");
	});
});

describe("tunnelInput for neod Drop's name", { timeout: 30_000 }, () => {
	const drop = (v: Partial<typeof publicHostname.$inferInsert> = {}) =>
		h.db
			.insert(publicHostname)
			.values({
				id: Math.random().toString(36).slice(2),
				kind: "drop",
				zone: "example.test",
				hostname: "drop.example.test",
				access: { mode: "public" },
				createdAt: h.now.value,
				...v,
			})
			.run();
	const input = (dropSocket?: string) =>
		tunnelInput({
			db: h.db,
			store: h.service.store,
			ipam,
			port: 8444,
			ingressPort: 8091,
			dropSocket,
			machineRoute: () => null,
		});

	test("the Drop name is a route to the Drop socket, and the hooks and panel hostnames stay as they were", () => {
		drop();
		h.db
			.insert(publicHostname)
			.values({
				id: "panel1",
				kind: "panel",
				zone: "example.test",
				hostname: "neo.example.test",
				access: { mode: "public" },
				createdAt: h.now.value,
			})
			.run();
		const built = input("/run/neo-drop-public.sock");
		expect(built?.dropHostname).toBe("drop.example.test");
		expect(built?.dropSocket).toBe("/run/neo-drop-public.sock");
		expect(built?.panelHostname).toBe("neo.example.test");
		expect(built?.routes).toContainEqual({
			host: "drop.example.test",
			to: { kind: "drop" },
			pathPrefix: null,
		});
	});

	test("without a Drop name the input has no Drop fields at all, and a Drop name that is off or has no socket is not served", () => {
		expect(input("/run/neo-drop-public.sock")).toBeNull();
		drop({ enabled: false });
		expect(input("/run/neo-drop-public.sock")).toBeNull();
		h.db.delete(publicHostname).run();
		drop();
		const noSocket = input(undefined);
		expect(noSocket?.routes).toEqual([]);
		expect(noSocket).not.toHaveProperty("dropHostname");
	});

	test("a Drop name whose DNS is a conflict is not served", () => {
		drop({ dnsState: "conflict" });
		expect(input("/run/neo-drop-public.sock")).toBeNull();
	});
});

describe("tunnelInput for the sign-in's name", { timeout: 30_000 }, () => {
	const SOCKET = "/run/neo-signin-public.sock";
	const signin = (v: Partial<typeof publicHostname.$inferInsert> = {}) =>
		h.db
			.insert(publicHostname)
			.values({
				id: "signin1",
				kind: "signin",
				zone: "example.test",
				hostname: "signin.example.test",
				access: { mode: "public" },
				createdAt: h.now.value,
				...v,
			})
			.run();
	const input = (signinSocket?: string) =>
		tunnelInput({
			db: h.db,
			store: h.service.store,
			ipam,
			port: 8444,
			ingressPort: 8091,
			signinSocket,
			machineRoute: () => null,
		});

	test("the name is a route to the sign-in's socket", () => {
		signin();
		const built = input(SOCKET);
		expect(built).toMatchObject({
			signinHostname: "signin.example.test",
			signinSocket: SOCKET,
		});
		expect(built?.routes).toEqual([
			{
				host: "signin.example.test",
				to: { kind: "signin" },
				pathPrefix: null,
			},
		]);
	});

	test("without the feature, which gives no socket, a stored name is not served", () => {
		signin();
		const built = input(undefined);
		expect(built?.routes).toEqual([]);
		expect(built).not.toHaveProperty("signinHostname");
	});

	test("a name that is off or whose DNS is a conflict is not served", () => {
		signin({ enabled: false });
		expect(input(SOCKET)).toBeNull();
		h.db.delete(publicHostname).run();
		signin({ dnsState: "conflict" });
		expect(input(SOCKET)).toBeNull();
	});
});

describe("tunnelInput for machine names", { timeout: 30_000 }, () => {
	const WEB = {
		host: "192.168.122.41",
		port: 8123,
		scheme: "http" as "http" | "https",
		tlsInsecure: false,
	};
	/** A machine name with its own pinned target (the default is `WEB`). */
	const addMachineName = (
		v: Partial<typeof publicHostname.$inferInsert> = {},
	) =>
		h.db
			.insert(publicHostname)
			.values({
				id: Math.random().toString(36).slice(2),
				kind: "machine",
				machineId: MACHINE,
				zone: "example.test",
				access: { mode: "public" },
				createdAt: h.now.value,
				hostname: "ha.example.test",
				machineHost: WEB.host,
				port: WEB.port,
				machineScheme: WEB.scheme,
				machineTlsInsecure: WEB.tlsInsecure,
				...v,
			})
			.run();
	const putWebAddress = (upstream: Partial<typeof WEB> = {}) =>
		gateway.putRoute({
			owner: { kind: "machine", uuid: MACHINE },
			label: "ha" as never,
			upstream: { ...WEB, ...upstream },
		});
	const fromGateway = (machineRoute: (row: never) => unknown) =>
		tunnelInput({
			db: h.db,
			store: h.service.store,
			ipam,
			port: 8444,
			ingressPort: 8091,
			machineRoute: machineRoute as never,
		});
	/** The route Caddy has loaded for a public host: the address it dials. */
	const loadedDial = async (host: string): Promise<string | undefined> => {
		const loaded = (await (
			gateway as unknown as { deps: { caddy: { config(): Promise<unknown> } } }
		).deps.caddy.config()) as {
			apps?: {
				http?: {
					servers?: Record<
						string,
						{
							routes?: {
								match?: { host?: string[] }[];
								handle?: { upstreams?: { dial: string }[] }[];
							}[];
						}
					>;
				};
			};
		};
		return loaded.apps?.http?.servers?.tunnel?.routes
			?.find((r) => r.match?.some((m) => m.host?.includes(host)))
			?.handle?.find((h) => h.upstreams)?.upstreams?.[0]?.dial;
	};

	/** What `Publishing.machineRoute` does: the pure function of the row, the machine and the gateway's policy. */
	const served = (row: never) => machineUpstream(gateway, machine, row);

	test("a machine row becomes a tunnel route to its own pinned target (host, port, scheme, tlsInsecure kept)", () => {
		addMachineName({
			port: 8443,
			machineScheme: "https",
			machineTlsInsecure: true,
		});
		const input = fromGateway(served);
		expect(input?.routes).toEqual([
			{
				host: "ha.example.test",
				to: {
					kind: "upstream",
					upstream: {
						...WEB,
						port: 8443,
						scheme: "https",
						tlsInsecure: true,
					},
				},
				pathPrefix: null,
			},
		]);
	});

	test("two names of one machine with different ports are two tunnel routes with their own upstreams, no web address needed", async () => {
		addMachineName({ id: "n1", hostname: "ha.example.test", port: 8123 });
		addMachineName({ id: "n2", hostname: "grafana.example.test", port: 3000 });
		expect(gateway.routes().filter((r) => r.owner.kind === "machine")).toEqual(
			[],
		);
		const input = fromGateway(served);
		expect(
			input?.routes.map((r) => [
				r.host,
				r.to.kind === "upstream" ? r.to.upstream : null,
			]),
		).toEqual([
			["ha.example.test", { ...WEB, port: 8123 }],
			["grafana.example.test", { ...WEB, port: 3000 }],
		]);
		await publishing.refreshTunnel();
		expect(await loadedDial("ha.example.test")).toBe("192.168.122.41:8123");
		expect(await loadedDial("grafana.example.test")).toBe(
			"192.168.122.41:3000",
		);
	});

	test("a machine row without a pinned target (a broken old name) is skipped, not an error", () => {
		addMachineName({
			machineHost: null,
			port: null,
			machineScheme: null,
			machineTlsInsecure: null,
		});
		addMachineName({
			id: "other",
			machineId: null,
			hostname: "x.example.test",
		});
		const input = fromGateway(served);
		expect(input?.routes).toEqual([]);
	});

	test("removing a web address, or every one, leaves the name served: it owns its target", async () => {
		addMachineName();
		await putWebAddress();
		await publishing.refreshTunnel();
		expect(await loadedDial("ha.example.test")).toBe("192.168.122.41:8123");
		await gateway.removeOwnerRoutes("machine", MACHINE);
		await publishing.refreshTunnel();
		expect(await loadedDial("ha.example.test")).toBe("192.168.122.41:8123");
	});

	test("a disabled machine row adds no route", () => {
		addMachineName({ enabled: false });
		expect(fromGateway(served)).toBeNull();
	});

	test("a machine row with a non-private or Docker upstream is refused (private RFC 1918 only)", () => {
		for (const host of ["8.8.8.8", "127.0.0.1", "100.64.0.9"]) {
			h.db.delete(publicHostname).run();
			machine = { state: "running", ip: host };
			addMachineName({ machineHost: host });
			expect(fromGateway(served)?.routes, host).toEqual([]);
		}
		// the Docker networks are refused by the gateway's policy for machines, whatever the row says
		for (const host of ["172.30.0.9", "172.29.0.9"]) {
			h.db.delete(publicHostname).run();
			machine = { state: "running", ip: host };
			addMachineName({ machineHost: host });
			expect(fromGateway(served)?.routes, host).toEqual([]);
		}
		// the private address of the same machine is served
		h.db.delete(publicHostname).run();
		machine = { state: "running", ip: "192.168.122.41" };
		addMachineName();
		expect(fromGateway(served)?.routes).toHaveLength(1);
	});

	describe("the machine must be running and report the pinned address (fail closed)", () => {
		const view = (over: Partial<{ state: string; ip: string | null }> = {}) =>
			({
				kind: "upsert",
				machine: {
					id: MACHINE,
					name: "ha",
					state: "running",
					ip: null,
					...over,
				},
			}) as never;

		test("a stopped machine is not served; running again serves it, with no change to the rows", async () => {
			addMachineName();
			await publishing.refreshTunnel();
			expect(await loadedDial("ha.example.test")).toBe("192.168.122.41:8123");
			machine = { state: "stopped", ip: "192.168.122.41" };
			await publishing.machinesChanged(view({ state: "stopped" }));
			expect(await loadedDial("ha.example.test")).toBeUndefined();
			machine = { state: "running", ip: "192.168.122.41" };
			await publishing.machinesChanged(view({ ip: "192.168.122.41" }));
			expect(await loadedDial("ha.example.test")).toBe("192.168.122.41:8123");
			expect(errors).toEqual([]);
		});

		test("a machine that now reports another address (a new lease) is not served at the old one", async () => {
			addMachineName();
			machine = { state: "running", ip: "192.168.122.77" };
			await publishing.machinesChanged(view({ ip: "192.168.122.77" }));
			expect(await loadedDial("ha.example.test")).toBeUndefined();
			// saving the name again pins the new address (the service does this, see the Cloudflare tests) and serves it
			h.db.update(publicHostname).set({ machineHost: "192.168.122.77" }).run();
			await publishing.refreshTunnel();
			expect(await loadedDial("ha.example.test")).toBe("192.168.122.77:8123");
		});

		test("a running machine that reports no address is not served", async () => {
			addMachineName();
			machine = { state: "running", ip: null };
			await publishing.machinesChanged(view());
			expect(await loadedDial("ha.example.test")).toBeUndefined();
		});

		test("a start followed quickly by a stop does not leave the served config loaded (N4)", async () => {
			addMachineName();
			machine = { state: "stopped", ip: "192.168.122.41" };
			await publishing.refreshTunnel();
			expect(await loadedDial("ha.example.test")).toBeUndefined();
			// the apply of the first rebuild is still pending when the machine stops again
			const real = gateway.setTunnel.bind(gateway);
			let release = () => {};
			const hold = new Promise<void>((resolve) => {
				release = resolve;
			});
			let calls = 0;
			vi.spyOn(gateway, "setTunnel").mockImplementation(async (input) => {
				const applied = real(input);
				if (calls++ === 0) await hold;
				return applied;
			});
			machine = { state: "running", ip: "192.168.122.41" };
			const starting = publishing.machinesChanged(
				view({ ip: "192.168.122.41" }),
			);
			machine = { state: "stopped", ip: "192.168.122.41" };
			const stopping = publishing.machinesChanged(view({ state: "stopped" }));
			release();
			await Promise.all([starting, stopping]);
			expect(await loadedDial("ha.example.test")).toBeUndefined();
			expect(errors).toEqual([]);
		});

		test("a failed hand-over to the gateway is tried again with the same input", async () => {
			addMachineName();
			const spy = vi
				.spyOn(gateway, "setTunnel")
				.mockRejectedValue(new Error("caddy"));
			await publishing.settle();
			await expect(publishing.refreshTunnel()).rejects.toThrow("caddy");
			spy.mockRestore();
			await publishing.refreshTunnel();
			expect(await loadedDial("ha.example.test")).toBe("192.168.122.41:8123");
		});

		test("two concurrent refreshes with the same input share one apply, and both see its failure (R3)", async () => {
			addMachineName();
			await publishing.settle();
			await publishing.refreshTunnel();
			expect(await loadedDial("ha.example.test")).toBe("192.168.122.41:8123");
			// a change of the input, applied by two callers at once while the apply is pending
			machine = { state: "stopped", ip: "192.168.122.41" };
			let fail = () => {};
			const hold = new Promise<void>((_, reject) => {
				fail = () => reject(new Error("caddy"));
			});
			const spy = vi.spyOn(gateway, "setTunnel").mockImplementation(() => hold);
			const first = publishing.refreshTunnel().catch((e) => e);
			const second = publishing.refreshTunnel().catch((e) => e);
			// one hand-over for both callers (a background settle may try again after the failure, which is not asserted here)
			expect(spy).toHaveBeenCalledTimes(1);
			fail();
			const [a, b] = await Promise.all([first, second]);
			expect(a).toBeInstanceOf(Error);
			expect(b).toBeInstanceOf(Error);
			// the failure cleared the key: the next call applies again
			spy.mockRestore();
			await publishing.refreshTunnel();
			expect(await loadedDial("ha.example.test")).toBeUndefined();
		});

		test("machine events before start() only note the state: no rebuild, no gateway call (N3)", async () => {
			const cold = new Publishing({
				db: h.db,
				stacks: h.service,
				gateway,
				ipam,
				docker,
				clock: () => h.now.value,
				proxySubnet: PROXY,
				lanSubnet: LAN,
				lanIp: () => "192.168.1.50",
				tunnel: { port: 8444, ingressPort: 8091 },
				machines: { byId: (id) => (id === MACHINE ? machine : undefined) },
				onError: (e) => errors.push(e),
			});
			const refresh = vi.spyOn(cold, "refreshTunnel");
			const setTunnel = vi.spyOn(gateway, "setTunnel");
			await cold.machinesChanged({
				kind: "snapshot",
				machines: [
					{ id: MACHINE, name: "ha", state: "running", ip: "192.168.122.41" },
				],
			} as never);
			await cold.machinesChanged(view({ state: "stopped" }));
			expect(refresh).not.toHaveBeenCalled();
			expect(setTunnel).not.toHaveBeenCalled();
		});

		test("a machine event that changes neither state nor address does not rebuild the tunnel", async () => {
			await publishing.machinesChanged(view({ ip: "192.168.122.41" }));
			await publishing.settle();
			const refresh = vi.spyOn(publishing, "refreshTunnel");
			await publishing.machinesChanged(view({ ip: "192.168.122.41" }));
			await publishing.machinesChanged(view({ ip: "192.168.122.41" }));
			expect(refresh).not.toHaveBeenCalled();
			await publishing.machinesChanged(view({ state: "stopped" }));
			expect(refresh).toHaveBeenCalledTimes(1);
		});
	});

	test("with the machines feature off (no machines wired in) a stored web address route is not published", async () => {
		addMachineName();
		await publishing.refreshTunnel();
		expect(await loadedDial("ha.example.test")).toBe("192.168.122.41:8123");
		const off = new Publishing({
			db: h.db,
			stacks: h.service,
			gateway,
			ipam,
			docker,
			clock: () => h.now.value,
			proxySubnet: PROXY,
			lanSubnet: LAN,
			lanIp: () => null,
			tunnel: { port: 8444, ingressPort: 8091 },
			onError: (e) => errors.push(e),
		});
		await off.refreshTunnel();
		expect(await loadedDial("ha.example.test")).toBeUndefined();
	});

	test("a machine that no longer exists is not published, whatever route is stored", async () => {
		addMachineName();
		machine = undefined;
		await publishing.refreshTunnel();
		expect(await loadedDial("ha.example.test")).toBeUndefined();
	});

	test("an address the gateway policy refuses (a rule added later) is not served either", async () => {
		addMachineName();
		// the route is stored; the policy changes later (a new rule for the kind): the name stops being served
		const off = gateway.registerUpstreamPolicy("machine", () => {
			throw new NeoError("INVALID", "no longer allowed");
		});
		await publishing.refreshTunnel();
		expect(await loadedDial("ha.example.test")).toBeUndefined();
		off();
		await publishing.refreshTunnel();
		expect(await loadedDial("ha.example.test")).toBe("192.168.122.41:8123");
	});
});

describe("the router", { timeout: 30_000 }, () => {
	const caller = (signedIn: boolean, csrf = true) =>
		appRouter.createCaller({
			session: signedIn ? { id: "s1", ownerId: "owner" } : null,
			ip: "127.0.0.1",
			network: "lan",
			peer: "127.0.0.1",
			services: { stacks: h.service, publishing },
			deps: {
				db: h.db,
				clock: () => h.now.value,
				auth: {
					isActive: () => signedIn,
				},
			},
			csrf: { valid: () => csrf },
			csrfHeader: "csrf",
		} as unknown as Context);

	test("a change that is stored while Caddy does not load it is in the log too", async () => {
		await make("blog");
		await addName("blog");
		await deployed("blog");
		await waitFor(() => stackRoutes().length === 1, "the route");
		const { caddy } = (
			gateway as unknown as {
				deps: { caddy: { load(config: unknown): Promise<void> } };
			}
		).deps;
		caddy.load = async () => {
			throw new NeoError("UNAVAILABLE", "Caddy refused the configuration");
		};
		const api = caller(true).stacks.publishing;
		await expect(
			api.addInternal({
				name: "blog",
				label: "docs",
				service: "web",
				port: 80,
				auth: "neo",
			}),
		).rejects.toThrow(/not live yet/);
		await expect(
			api.updateInternal({
				name: "blog",
				id: await nameId("blog"),
				auth: "neo",
			}),
		).rejects.toThrow(/still open/);
		expect(
			h.db.$client.prepare("select action, target from audit").all(),
		).toEqual([
			{ action: "stack.publishing.internal", target: "blog docs" },
			{ action: "stack.publishing.internal-update", target: "blog blog" },
		]);
	});

	test("needs a session and the CSRF token, audits the change, and refuses hostile input before any service runs", async () => {
		await make("blog");
		await expect(
			caller(false).stacks.publishing.get({ name: "blog" }),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		await expect(
			caller(true, false).stacks.publishing.setLanAccess({
				name: "blog",
				enabled: true,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			caller(true).stacks.publishing.addInternal({
				name: "blog",
				label: "neo",
				service: "web",
				port: 80,
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			caller(true).stacks.publishing.addInternal({
				name: "blog",
				label: "a.b",
				service: "web",
				port: 80,
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			caller(true).stacks.publishing.setDirect({
				name: "blog",
				enabled: true,
				service: "web",
				containerPort: 80,
				hostPort: 80,
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		const view = await caller(true).stacks.publishing.addInternal({
			name: "blog",
			label: "blog",
			service: "web",
			port: 80,
			access: { kind: "cidrs", cidrs: ["192.168.1.0/24"] },
		});
		expect(view.internal[0]?.access).toEqual({
			kind: "cidrs",
			cidrs: ["192.168.1.0/24"],
		});
		const id = view.internal[0]?.id ?? "";
		const updated = await caller(true).stacks.publishing.updateInternal({
			name: "blog",
			id,
			port: 81,
		});
		expect(updated.internal[0]).toMatchObject({ port: 81, auth: "none" });
		await caller(true).stacks.publishing.updateInternal({
			name: "blog",
			id,
			enabled: false,
		});
		const removed = await caller(true).stacks.publishing.removeInternal({
			name: "blog",
			id,
		});
		expect(removed.internal).toEqual([]);
		const audit = h.db.$client
			.prepare("select action, target from audit")
			.all() as { action: string; target: string }[];
		expect(audit).toEqual([
			{ action: "stack.publishing.internal", target: "blog blog" },
			{ action: "stack.publishing.internal-update", target: "blog blog" },
			{ action: "stack.publishing.internal-off", target: "blog blog" },
			{ action: "stack.publishing.internal-remove", target: "blog blog" },
		]);
	});
});

describe("publishing: a public address beside a name that asks for sign-in", {
	timeout: 60_000,
}, () => {
	const BASE = "example.test";
	const ANYONE = { mode: "public" as const };
	const NAMED = { mode: "access" as const, emails: ["sam@example.com"] };
	const spec = (access: object, label = "out") => ({
		label,
		zone: BASE,
		service: "web",
		port: 8080,
		access: access as never,
	});

	/** The owner's calls: the panel's session, and whether the password was just asked. */
	async function world(features = ["gateway", "docker", "app-login"]) {
		const cloudflare = new CloudflareService({
			db: h.db,
			secrets: new SecretStore(h.db, randomBytes(32), () => h.now.value),
			clock: () => h.now.value,
			gateway,
			refreshTunnel: () => publishing.refreshTunnel(),
			api: fake.api,
			certsUrl: fake.certs,
			caddyPort: 8444,
			stacks: h.service.store,
			services: async () => ["web", "api"],
			sleep: async () => {},
			log: () => {},
			audit: () => {},
			onError: (e) => errors.push(e),
		});
		await cloudflare.setToken(TOKEN);
		await cloudflare.accessDefaults({
			teamDomain: fake.team,
			sessionDuration: "24h",
			defaultEmails: ["sam@example.com"],
		});
		await cloudflare.createTunnel("neo-host");
		const step = { confirmed: true };
		const caller = (over: object = {}) =>
			appRouter.createCaller({
				session: {
					id: "s1",
					ownerId: "owner",
					expiresAt: h.now.value + 3_600_000,
				},
				ip: "192.168.1.9",
				network: "lan",
				peer: "127.0.0.1",
				forwardedProto: "https",
				listener: "internal",
				origin: "https://neo.lab.example.test",
				policy: { transportMode: () => "gateway" },
				services: { gateway, publishing, stacks: h.service, cloudflare },
				deps: {
					db: h.db,
					clock: () => h.now.value,
					config: { features },
					auth: {
						isActive: () => true,
						consumeCritical: () => {
							if (!step.confirmed)
								throw new NeoError("FORBIDDEN", "Confirm with your password");
							step.confirmed = false;
						},
					},
				},
				csrf: { valid: () => true },
				csrfHeader: "csrf",
				...over,
			} as unknown as Context).stacks.publishing;
		const names = () =>
			h.db
				.select()
				.from(publicHostname)
				.all()
				.map((r) => [r.hostname, (r.access as { mode: string }).mode]);
		return { cloudflare, caller, step, names };
	}

	/** A deployed stack whose name `blog` asks for sign-in with neod, on `web`. */
	async function guarded() {
		await make("blog");
		await addName("blog", { auth: "login" });
		await deployed("blog");
	}

	const add = (access: object, widen?: boolean) => ({
		name: "blog",
		spec: spec(access),
		...(widen ? { widen } : {}),
	});

	test("one for anyone needs widen and the password; a token and the Assistant are refused", async () => {
		await guarded();
		const { caller, step, names } = await world();
		await expect(
			caller({ assistant: { chatId: "c1" } }).hostnames.add(add(ANYONE, true)),
		).rejects.toThrow();
		await expect(
			caller({ apiToken: { id: "t1" } }).hostnames.add(add(ANYONE, true)),
		).rejects.toThrow();
		expect(step.confirmed).toBe(true);
		await expect(caller().hostnames.add(add(ANYONE))).rejects.toThrow(
			/asks for sign-in with neod.*Send widen: true/,
		);
		step.confirmed = false;
		await expect(caller().hostnames.add(add(ANYONE, true))).rejects.toThrow(
			/Confirm/,
		);
		expect(names()).toEqual([]);
		step.confirmed = true;
		await caller().hostnames.add(add(ANYONE, true));
		expect(names()).toEqual([["out.example.test", "public"]]);
	});

	test("one behind Access goes in as before, and changing it to anyone asks", async () => {
		await guarded();
		const { caller, step, names } = await world();
		step.confirmed = false;
		await caller().hostnames.add(add(NAMED));
		const id = h.db.select().from(publicHostname).get()?.id ?? "";
		await expect(
			caller({ apiToken: { id: "t1" } }).hostnames.update({
				id,
				access: ANYONE,
				widen: true,
			}),
		).rejects.toThrow();
		await expect(
			caller().hostnames.update({ id, access: ANYONE }),
		).rejects.toThrow(/widen: true/);
		expect(names()[0]?.[1]).toBe("access");
		step.confirmed = true;
		await caller().hostnames.update({ id, access: ANYONE, widen: true });
		expect(names()[0]?.[1]).toBe("public");
		expect(step.confirmed).toBe(false);
	});

	test("an app without a sign-in is as before", async () => {
		await make("blog");
		await addName("blog");
		await deployed("blog");
		const { caller, step, names } = await world();
		step.confirmed = false;
		await caller().hostnames.add(add(ANYONE));
		expect(names()).toEqual([["out.example.test", "public"]]);
	});

	test("the sign-in switched on second says so too", async () => {
		await make("blog");
		await addName("blog");
		await deployed("blog");
		await waitFor(() => stackRoutes().length === 1, "the route");
		const { caller, step } = await world();
		await caller().hostnames.add(add(ANYONE));
		const second = {
			name: "blog",
			label: "side",
			service: "web",
			port: 8080,
			auth: "login" as const,
		};
		await expect(caller().addInternal(second)).rejects.toThrow(
			/out\.example\.test is a public address for anyone.*Send widen: true/,
		);
		await expect(
			caller({ apiToken: { id: "t1" } }).addInternal({
				...second,
				widen: true,
			}),
		).rejects.toThrow();
		const blog = await nameId("blog", 0);
		await expect(
			caller().updateInternal({ name: "blog", id: blog, auth: "login" }),
		).rejects.toThrow(/is a public address for anyone/);
		step.confirmed = true;
		await caller().addInternal({ ...second, widen: true });
		expect(step.confirmed).toBe(false);
		// a name that has its sign-in already asks nothing for another change
		const side = await nameId("blog", 1);
		await caller().updateInternal({ name: "blog", id: side, label: "aside" });
	});

	test("switching Tell the app off asks for the password, also beside an opening with one", async () => {
		await guarded();
		const { caller, step } = await world();
		await caller().hostnames.add(add(NAMED));
		const id = h.db.select().from(publicHostname).get()?.id ?? "";
		const told = () =>
			h.db.select().from(appPublic).where(eq(appPublic.hostnameId, id)).get()
				?.tellApp;
		step.confirmed = false;
		const shown = await caller().hostnames.update({ id, tellApp: true });
		expect(shown.hostnames?.[0]?.tellApp).toBe(true);
		expect(told()).toBe(true);
		await expect(
			caller({ assistant: { chatId: "c1" } }).hostnames.update({
				id,
				tellApp: false,
			}),
		).rejects.toThrow();
		await expect(
			caller({ apiToken: { id: "t1" } }).hostnames.update({
				id,
				tellApp: false,
			}),
		).rejects.toThrow();
		await expect(
			caller().hostnames.update({ id, tellApp: false }),
		).rejects.toThrow(/Confirm/);
		await expect(
			caller().hostnames.update({ id, access: ANYONE, widen: true }),
		).rejects.toThrow(/cannot be a public address for anyone/);
		expect(told()).toBe(true);
		step.confirmed = true;
		await caller().hostnames.update({
			id,
			tellApp: false,
			access: ANYONE,
			widen: true,
		});
		expect(told()).toBe(false);
	});

	test("without the feature nothing can be told", async () => {
		await make("blog");
		await addName("blog");
		await deployed("blog");
		const { caller } = await world(["gateway", "docker"]);
		await caller().hostnames.add(add(NAMED));
		const id = h.db.select().from(publicHostname).get()?.id ?? "";
		await expect(
			caller().hostnames.update({ id, tellApp: true }),
		).rejects.toThrow(/app-login/);
	});
});
