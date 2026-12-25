import { DEFAULT_LOGIN_POLICY, type GatewayRoute } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { saveClient } from "../app-login/clients.js";
import { GUEST_COOKIE } from "../app-login/guest-sessions.js";
import { COPIED_HEADERS } from "../app-login/identity.js";
import {
	BINDING_COOKIE,
	HOP_COOKIE,
	ROUND_COOKIE,
	WAY_COOKIE,
} from "../app-login/request.js";
import { planSignIn } from "../app-login/settings.js";
import { DEVICE_COOKIE, INSECURE_DEVICE_COOKIE } from "../auth/devices.js";
import { INSECURE_SESSION_COOKIE, SESSION_COOKIE } from "../auth/sessions.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import {
	buildCaddyConfig,
	type CaddyInput,
	SVC_COOKIE,
} from "./caddy-config.js";
import { leadsTo } from "./leads-to.js";
import {
	forgetOtherNeod,
	markOtherNeod,
	otherNeodProblem,
	otherNeodsOf,
} from "./other-neod.js";
import {
	assertNoPlaceholders,
	caddyPlaceholders,
	DEFAULT_TOKEN_FILE,
} from "./placeholders.js";
import { RouteStore } from "./routes.js";

const HOST = "neo.lab2.example.com";
const ZONE = "lab.example.com";

const upstream = {
	host: "192.168.1.11",
	port: 443,
	scheme: "https" as const,
	tlsInsecure: false,
};

const route = (over: Partial<GatewayRoute> = {}): GatewayRoute => ({
	id: "secondsecond",
	label: "second",
	listener: "internal",
	owner: { kind: "app", id: "secondsecond" },
	upstream,
	access: { kind: "any" },
	auth: "none",
	createdAt: 1,
	updatedAt: 1,
	...over,
});

const input = (over: Partial<CaddyInput> = {}): CaddyInput => ({
	names: { base: "example.com", sub: "lab" },
	listen: { lan: "192.168.1.10", tailscale: null },
	panelPort: 8080,
	routes: [route()],
	issuer: "internal",
	acmeCa: "staging",
	tokenFile: DEFAULT_TOKEN_FILE,
	adminSocket: "unix//run/neo-caddy/admin.sock|0660",
	storageRoot: "/var/lib/neo-caddy/data",
	appLogin: { socket: "/run/neo/app-login.sock" },
	...over,
});

const marked = new Map([["secondsecond", HOST]]);

/** Every handler of a configuration's route for `host`, subroutes flattened, in the order Caddy runs them. */
function handlersOf(config: any, host: string): any[] {
	const found = config.apps.http.servers.internal.routes.find(
		(r: any) => r.match?.[0]?.host?.[0] === host,
	);
	const flat = (handlers: any[]): any[] =>
		handlers.flatMap((h) =>
			h.handler === "subroute"
				? h.routes.flatMap((r: any) => [
						...(r.match ? [{ handler: "match", match: r.match }] : []),
						...flat(r.handle),
					])
				: [h],
		);
	return flat(found.handle);
}

/** Caddy's header ops as far as these routes use them: add is not used; then set, delete, replace. */
function applyOps(headers: Record<string, string>, ops: any) {
	for (const [name, [value]] of Object.entries<any>(ops.set ?? {}))
		headers[name.toLowerCase()] = value;
	for (const pattern of ops.delete ?? []) {
		const want = pattern.toLowerCase();
		for (const name of Object.keys(headers))
			if (
				want.endsWith("*") ? name.startsWith(want.slice(0, -1)) : name === want
			)
				delete headers[name];
	}
	for (const [name, rules] of Object.entries<any>(ops.replace ?? {})) {
		const key = name.toLowerCase();
		let value = headers[key];
		if (value === undefined) continue;
		for (const r of rules)
			value = value.replace(new RegExp(r.search_regexp, "g"), r.replace);
		headers[key] = value;
	}
}

const APP_COOKIES = [
	GUEST_COOKIE,
	SVC_COOKIE,
	`${BINDING_COOKIE}_abc`,
	`${HOP_COOKIE}_abc`,
	WAY_COOKIE,
	ROUND_COOKIE,
	INSECURE_SESSION_COOKIE,
	INSECURE_DEVICE_COOKIE,
];
const PANEL_COOKIES = [SESSION_COOKIE, DEVICE_COOKIE];

const FORGED = {
	"remote-user": "forged",
	remote_groups: "owner",
	"x-forwarded-user": "forged",
	"x-neo-jwt-assertion": "forged",
	x_neo_jwt_assertion: "forged",
	"x-neo_listener": "forged",
	"cf-access-jwt-assertion": "forged",
};

/** What the app at `host` is sent for a visitor's request: every request-header operation up to the app's proxy. */
function arrives(config: any, host: string) {
	const headers: Record<string, string> = {
		host,
		cookie: [...APP_COOKIES, ...PANEL_COOKIES, "theme"]
			.map((n) => `${n}=1`)
			.join("; "),
		"x-neo-csrf": "token",
		"x-neo-listener": "forged",
		...FORGED,
	};
	const handlers = handlersOf(config, host);
	const proxy = handlers.filter((h) => h.handler === "reverse_proxy").at(-1);
	for (const h of handlers)
		if (h.handler === "headers" && h.request) applyOps(headers, h.request);
	applyOps(headers, proxy.headers.request);
	const cookies = (headers.cookie ?? "")
		.split(";")
		.map((c) => c.split("=")[0]?.trim());
	return { headers, cookies, proxy };
}

describe("the gateway configuration of a marked address", () => {
	for (const auth of ["none", "neo", "login"] as const) {
		test(`auth ${auth}: an unmarked route is byte for byte as before`, () => {
			const routes = [route({ auth })];
			const before = JSON.stringify(buildCaddyConfig(input({ routes })));
			expect(
				JSON.stringify(
					buildCaddyConfig(input({ routes, otherNeods: new Map() })),
				),
			).toBe(before);
			expect(
				JSON.stringify(
					buildCaddyConfig(
						input({ routes, otherNeods: new Map([["another", HOST]]) }),
					),
				),
			).toBe(before);
			const { headers, cookies } = arrives(
				buildCaddyConfig(input({ routes })),
				"second.lab.example.com",
			);
			expect(cookies).toEqual(["theme"]);
			expect(headers["x-neo-csrf"]).toBeUndefined();
			expect(headers.host).toBe("second.lab.example.com");
		});

		test(`auth ${auth}: a marked one passes the session and device cookie and the CSRF header, not this gateway's grant cookie, not a visitor's identity headers`, () => {
			const config = buildCaddyConfig(
				input({ routes: [route({ auth })], otherNeods: marked }),
			);
			const { headers, cookies, proxy } = arrives(
				config,
				"second.lab.example.com",
			);
			expect(cookies).toEqual([...PANEL_COOKIES, "theme"]);
			expect(headers["x-neo-csrf"]).toBe("token");
			expect(headers["x-neo-listener"]).toBe("internal");
			expect(headers.host).toBe(HOST);
			for (const name of Object.keys(FORGED))
				expect(headers[name], name).toBeUndefined();
			expect(proxy.transport).toEqual({
				protocol: "http",
				tls: { server_name: HOST },
			});
			assertNoPlaceholders(
				config,
				caddyPlaceholders(
					DEFAULT_TOKEN_FILE,
					undefined,
					"/run/neo/app-login.sock",
				),
			);
		});
	}

	test("this gateway's pass is not handed on: who signed in here is not copied to a marked address", () => {
		const routes = [route({ auth: "login" })];
		const text = (otherNeods?: Map<string, string>) =>
			JSON.stringify(
				handlersOf(
					buildCaddyConfig(input({ routes, otherNeods })),
					"second.lab.example.com",
				),
			);
		for (const name of COPIED_HEADERS)
			expect(text()).toContain(`http.reverse_proxy.header.${name}`);
		expect(text(marked)).not.toContain("http.reverse_proxy.header.");
	});

	test("a visitor's X-Neo-Uri does not reach this gateway's own listener on the paths it answers", () => {
		const handlers = handlersOf(
			buildCaddyConfig(
				input({ routes: [route({ auth: "login" })], otherNeods: marked }),
			),
			"second.lab.example.com",
		);
		const own = handlers.find((h) => h.handler === "reverse_proxy");
		expect(own.headers.request.delete).toEqual(["X-Neo-Uri"]);
	});

	test("only that address's own route differs: the panel, the refusal and the other routes stay", () => {
		const routes = [
			route({ access: { kind: "tailnet" } }),
			route({
				id: "otherotherot",
				label: "other",
				owner: { kind: "app", id: "otherotherot" },
			}),
		];
		const plain: any = buildCaddyConfig(input({ routes }));
		const with_: any = buildCaddyConfig(input({ routes, otherNeods: marked }));
		const list = (c: any): any[] => c.apps.http.servers.internal.routes;
		expect(list(with_)).toHaveLength(list(plain).length);
		const differing = list(with_).filter(
			(r, i) => JSON.stringify(r) !== JSON.stringify(list(plain)[i]),
		);
		expect(differing.map((r) => r.match[0].host)).toEqual([
			["second.lab.example.com"],
		]);
		expect(with_.apps.tls).toEqual(plain.apps.tls);
	});

	test("a public name keeps removing them", () => {
		const tunnel = {
			port: 8444,
			ingressPort: 8445,
			hooksHostname: null,
			panelHostname: null,
			routes: [
				{
					host: "second.example.com",
					to: { kind: "upstream" as const, upstream },
					pathPrefix: null,
				},
			],
		};
		const plain: any = buildCaddyConfig(input({ tunnel }));
		const with_: any = buildCaddyConfig(input({ tunnel, otherNeods: marked }));
		expect(with_.apps.http.servers.tunnel).toEqual(
			plain.apps.http.servers.tunnel,
		);
	});

	test.each([
		["a stack", { owner: { kind: "stack" as const, id: "blog" } }],
		["plain http", { upstream: { ...upstream, scheme: "http" as const } }],
		["no certificate check", { upstream: { ...upstream, tlsInsecure: true } }],
		[
			"VS Code",
			{
				owner: { kind: "vscode" as const, id: "host" },
				upstream: {
					kind: "unix" as const,
					path: "/var/lib/neo-gateway/vscode/host.sock",
					scheme: "http" as const,
				},
				auth: "neo" as const,
			},
		],
	])("a mark counts for nothing on %s", (_what, over) => {
		const routes = [route(over)];
		expect(
			JSON.stringify(buildCaddyConfig(input({ routes, otherNeods: marked }))),
		).toBe(JSON.stringify(buildCaddyConfig(input({ routes }))));
	});

	test.each([
		["a placeholder", "{env.HOME}.example.com"],
		["an address", "192.168.1.11"],
		["a port", "neo.lab2.example.com:8443"],
		["one word", "neod"],
		["this gateway's own panel", "neo.lab.example.com"],
		["this gateway's zone", ZONE],
		["capitals", "Neo.lab2.example.com"],
	])("a stored name that is %s counts for nothing", (_what, host) => {
		expect(otherNeodProblem(route(), host, ZONE)).toEqual(expect.any(String));
		expect(
			JSON.stringify(
				buildCaddyConfig(
					input({ otherNeods: new Map([["secondsecond", host]]) }),
				),
			),
		).toBe(JSON.stringify(buildCaddyConfig(input())));
	});

	test("a machine's web address and an app of your own can be marked", () => {
		expect(otherNeodProblem(route(), HOST, ZONE)).toBeNull();
		expect(
			otherNeodProblem(
				route({ owner: { kind: "machine", uuid: "u1", slot: "web2" } }),
				HOST,
				ZONE,
			),
		).toBeNull();
	});
});

describe("what a marked address says of itself", () => {
	const routes = [route({ auth: "login" })];
	/** The header operations of the question it asks this neod before it lets a request through. */
	const asked = (audienceOf?: CaddyInput["audienceOf"]) =>
		handlersOf(
			buildCaddyConfig(input({ routes, otherNeods: marked, audienceOf })),
			"second.lab.example.com",
		).find((h) => h.handler === "reverse_proxy" && h.rewrite).headers.request;

	test("with sign-in it writes its own X-Neo-Leads-To over a visitor's", () => {
		const said = asked(() => "audience");
		expect(said.set["X-Neo-Leads-To"]).toEqual([
			leadsTo("audience", routes[0] as GatewayRoute, HOST),
		]);
		expect(said.delete ?? []).not.toContain("X-Neo-Leads-To");
	});

	test("with nothing to say it takes a visitor's away", () => {
		for (const none of [() => null, undefined]) {
			const said = asked(none);
			expect(said.set["X-Neo-Leads-To"]).toBeUndefined();
			expect(said.delete).toContain("X-Neo-Leads-To");
		}
	});

	test("what it was built for changes with the mark and with the name", () => {
		const of = (name?: string) =>
			leadsTo("audience", routes[0] as GatewayRoute, name);
		expect(new Set([of(), of(HOST), of("neo.lab3.example.com")]).size).toBe(3);
	});

	test("it loses the cookies any app loses, but the panel's session and device", () => {
		const strip = (otherNeods?: Map<string, string>) =>
			arrives(buildCaddyConfig(input({ otherNeods })), "second.lab.example.com")
				.proxy.headers.request.replace.Cookie[0].search_regexp as string;
		expect(strip()).toContain("session|device|");
		expect(strip(marked)).toBe(strip().replace("session|device|", ""));
	});
});

describe("telling the app at a marked address who signed in", () => {
	const cleanup: Array<() => void> = [];
	afterEach(() => {
		for (const fn of cleanup.splice(0)) fn();
	});

	test("cannot be switched on; where it was on already, the rules can still be saved", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		const owner = { kind: "app" as const, id: "secondsecond" };
		const made = new RouteStore(db, () => 1000).put({
			owner,
			label: "second",
			upstream,
			access: { kind: "any" },
		});
		markOtherNeod(db, 1000, owner, HOST);
		const save = (tellApp: boolean) =>
			planSignIn(
				db,
				made,
				{
					id: made.id,
					auth: "login",
					policy: { ...DEFAULT_LOGIN_POLICY, tellApp },
					confirmUnknown: true,
				},
				[],
			);
		expect(() => save(true)).toThrow(/another neod/);
		expect(() => save(false)).not.toThrow();
		saveClient(db, 1000, owner, {
			name: "Second",
			policy: { ...DEFAULT_LOGIN_POLICY, tellApp: true },
			enabled: true,
		});
		expect(() => save(true)).not.toThrow();
	});
});

describe("the mark", () => {
	const cleanup: Array<() => void> = [];
	afterEach(() => {
		for (const fn of cleanup.splice(0)) fn();
	});

	function store() {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		const routes = new RouteStore(db, () => 1000);
		const owner = { kind: "app" as const, id: "secondsecond" };
		const put = (to: Partial<typeof upstream> = {}, label = "second") =>
			routes.put({
				owner,
				label,
				upstream: { ...upstream, ...to },
				access: { kind: "any" },
			});
		const made = put();
		markOtherNeod(db, 1000, owner, HOST);
		const marks = () => [...otherNeodsOf(db, routes.list())];
		return { db, routes, owner, put, made, marks };
	}

	test("is found by the route of its owner", () => {
		const { made, marks, db, owner, routes } = store();
		expect(marks()).toEqual([[made.id, HOST]]);
		markOtherNeod(db, 2000, owner, "neo.lab3.example.com");
		expect(marks()).toEqual([[made.id, "neo.lab3.example.com"]]);
		expect(otherNeodsOf(db, routes.list()).size).toBe(1);
	});

	test("a renamed address keeps it, the same place again too", () => {
		const { put, marks, made } = store();
		put();
		put({}, "other");
		expect(marks()).toEqual([[made.id, HOST]]);
	});

	test.each([
		["another device", { host: "192.168.1.12" }],
		["another port", { port: 8443 }],
		["another scheme", { scheme: "http" as const }],
	])("a moved address loses the mark: %s", (_what, to) => {
		const { put, marks } = store();
		put(to as Partial<typeof upstream>);
		expect(marks()).toEqual([]);
		// and does not get it back by going back
		put();
		expect(marks()).toEqual([]);
	});

	test("a removed address loses it, and one made after it starts without", () => {
		const { routes, owner, put, marks } = store();
		routes.remove(owner);
		put();
		expect(marks()).toEqual([]);
	});

	test("removing all of an owner's addresses removes it", () => {
		const { routes, put, marks } = store();
		routes.removeAll("app", "secondsecond");
		put();
		expect(marks()).toEqual([]);
	});

	test("forgetting is of that owner and slot only", () => {
		const { db, marks } = store();
		expect(forgetOtherNeod(db, "app", "somebodyelse")).toBe(false);
		expect(forgetOtherNeod(db, "app", "secondsecond", "web2")).toBe(false);
		expect(marks()).toHaveLength(1);
		expect(forgetOtherNeod(db, "app", "secondsecond", "")).toBe(true);
		expect(marks()).toEqual([]);
	});
});
