import { GatewayNames, type GatewayRoute, type RouteAuth } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { COPIED_HEADERS } from "../app-login/identity.js";
import { buildCaddyConfig, type CaddyInput } from "./caddy-config.js";
import {
	assertNoPlaceholders,
	caddyPlaceholders,
	DEFAULT_TOKEN_FILE,
} from "./placeholders.js";

// What the gateway does for signing in to apps: the check of a `login` address, the headers copied from its answer, neod's
// cookies kept from the app, the route of the sign-in host and `Strict-Transport-Security`.

type Json = Record<string, any>;

const SIGN_IN = "/run/neo/app-login.sock";
const CHECK = "/run/neo/svc-auth.sock";
const names = GatewayNames.parse({ base: "example.net", sub: "lab" });
/** One day: how long a browser keeps to https, also after the feature is switched off (docs/app-login.md). */
const HSTS = "max-age=86400";

const route = (id: string, label: string, auth: RouteAuth): GatewayRoute => ({
	id,
	label,
	listener: "internal",
	owner: { kind: "stack", id: label },
	upstream: {
		host: "192.168.1.50",
		port: 3000,
		scheme: "http",
		tlsInsecure: false,
	},
	access: { kind: "any" },
	auth,
	createdAt: 1,
	updatedAt: 1,
});

const input: CaddyInput = {
	names,
	listen: { lan: "192.168.1.20", tailscale: "100.64.0.7" },
	lanCidr: "192.168.1.0/24",
	panelPort: 8080,
	routes: [
		route("loginroute00", "immich", "login"),
		route("neoroute0000", "grafana", "neo"),
		route("openroute000", "wiki", "none"),
	],
	issuer: "acme",
	acmeCa: "production",
	tokenFile: DEFAULT_TOKEN_FILE,
	adminSocket: "unix//run/neo-caddy/admin.sock|0660",
	storageRoot: "/var/lib/neo-caddy/data",
	appLogin: { socket: SIGN_IN },
	tunnel: {
		port: 8444,
		ingressPort: 8091,
		hooksHostname: null,
		panelHostname: "neo.example.net",
		routes: [
			{ host: "neo.example.net", to: { kind: "ingress" }, pathPrefix: null },
			{
				host: "blog.example.net",
				to: {
					kind: "upstream",
					upstream: {
						host: "192.168.1.50",
						port: 3000,
						scheme: "http",
						tlsInsecure: false,
					},
				},
				pathPrefix: null,
			},
		],
	},
};

const servers = (config = buildCaddyConfig(input)) =>
	(config as Json).apps.http.servers as Json;
const routeFor = (host: string, server = "internal", config?: Json) =>
	(servers(config)[server].routes as Json[]).find(
		(r) => r.match?.[0]?.host?.[0] === host,
	) as Json;
const appRoutes = (host: string) =>
	(routeFor(host).handle as Json[]).find((h) => h.handler === "subroute")
		?.routes as Json[];
const check = (host: string) => (appRoutes(host)[1] as Json).handle[0] as Json;
const appProxy = (host: string) =>
	((appRoutes(host)[1] as Json).handle as Json[]).at(-1) as Json;

describe("a login address", () => {
	const host = "immich.lab.example.net";

	// Caddy's `reverse_proxy` takes off a request whatever its `Connection` header lists, also what was set on it just before
	test("leaves none of the names neod writes listed in the visitor's Connection header", () => {
		const rules = (name: string) =>
			(routeFor(name).handle as Json[]).flatMap(
				(h) => (h.request?.replace?.Connection ?? []) as Json[],
			);
		/** Go's `ReplaceAllString`; its leading `(?i)` is the flag `i` here. */
		const after = (value: string) =>
			rules(host).reduce(
				(v, r) =>
					v.replace(
						new RegExp(r.search_regexp.replace("(?i)", ""), "gi"),
						r.replace,
					),
				value,
			);
		/** What Caddy makes of the value: the entries, trimmed, the empty ones skipped. */
		const listed = (value: string) =>
			after(value)
				.split(",")
				.map((v) => v.trim())
				.filter((v) => v !== "");
		expect(listed(COPIED_HEADERS.join(", "))).toEqual([]);
		expect(listed("keep-alive, remote-GROUPS,x-neo-jwt-assertion")).toEqual([
			"keep-alive",
		]);
		expect(listed("Upgrade")).toEqual(["Upgrade"]);
		// nothing is left that becomes such a name once its middle is taken out
		expect(listed("Remote-Remote-UserUser, X-Other")).toEqual(["X-Other"]);
		// only where neod writes names onto the request
		expect(rules("grafana.lab.example.net")).toEqual([]);
	});

	test("sends neod's own paths to neod, the desktop's and those of the sign-in", () => {
		expect((appRoutes(host)[0] as Json).match).toEqual([
			{ path: ["/.well-known/neo-desktop/*", "/.well-known/neo-login/*"] },
		]);
		expect((appRoutes("grafana.lab.example.net")[0] as Json).match).toEqual([
			{ path: ["/.well-known/neo-desktop/*"] },
		]);
	});

	test("hands every check the address that was asked for, written by Caddy", () => {
		for (const name of [host, "grafana.lab.example.net"]) {
			expect(check(name).rewrite, name).toEqual({
				method: "GET",
				uri: "/check/address",
			});
			expect(check(name).headers.request.set["X-Neo-Uri"], name).toEqual([
				"{http.request.uri}",
			]);
		}
	});

	test("copies who signed in from a 2xx answer only, each header only when the answer has it", () => {
		const [response, ...more] = check(host).handle_response as Json[];
		expect(more).toEqual([]);
		expect((response as Json).match).toEqual({ status_code: [2] });
		const copies = ((response as Json).routes as Json[]).slice(1);
		expect(copies.map((r) => Object.keys(r.handle[0].request.set)[0])).toEqual([
			"Remote-User",
			"Remote-Email",
			"Remote-Name",
			"Remote-Groups",
			"X-Neo-Jwt-Assertion",
		]);
		for (const copy of copies) {
			const name = Object.keys(copy.handle[0].request.set)[0] as string;
			const value = `{http.reverse_proxy.header.${name}}`;
			expect(copy.handle).toEqual([
				{ handler: "headers", request: { set: { [name]: [value] } } },
			]);
			expect(copy.match).toEqual([{ not: [{ vars: { [value]: [""] } }] }]);
		}
		// a desktop-only address copies nothing
		expect(
			(check("grafana.lab.example.net").handle_response[0].routes as Json[])
				.length,
		).toBe(1);
	});

	test("an open address hands its app none of neod's cookies either", () => {
		const open = routeFor("wiki.lab.example.net").handle as Json[];
		expect((open.at(-1) as Json).headers.request.replace).toEqual(
			appProxy("grafana.lab.example.net").headers.request.replace,
		);
	});

	test.each(["immich.lab.example.net", "grafana.lab.example.net"])(
		"keeps every cookie of neod from the app of %s",
		(name) => {
			const rules = appProxy(name).headers.request.replace.Cookie as Array<{
				search_regexp: string;
				replace: string;
			}>;
			const stripped = (cookie: string) =>
				rules.reduce(
					(v, r) => v.replace(new RegExp(r.search_regexp, "g"), r.replace),
					cookie,
				);
			for (const sent of [
				"__Host-neo_svc=a",
				"__Host-neo_svc=a; __Host-neo_svc=b",
				"__Host-neo_svc=a;__Host-neo_svc=b;__Host-neo_svc=c",
				"__Host-neo_svc =a; __Host-neo_round=1; __Host-neo_login_AbC-_09=s",
				"__Host-neo_session=1; __Host-neo_device=2; neo_session=3; neo_device=4",
				"__Host-neo_hop_x=1; __Host-neo_way=owner",
			])
				expect(stripped(sent), sent).toBe("");
			expect(stripped("__Host-neo_svc=a; theme=dark")).toBe("theme=dark");
			expect(
				stripped(
					"a=1; __Host-neo_svc=a; b=2; __Host-neo_svc=b; c=__Host-neo_svc=3",
				),
			).toBe("a=1; b=2; c=__Host-neo_svc=3");
			for (const own of [
				"neo4j_session=1",
				"neo_theme=2",
				"x__Host-neo_svc=3",
				"__Host-neo_svcx=4",
			])
				expect(stripped(own), own).toBe(own);
		},
	);

	test("passes the guard of placeholders, and the same ones are refused elsewhere", () => {
		const allowed = caddyPlaceholders(DEFAULT_TOKEN_FILE, CHECK, SIGN_IN);
		const config = buildCaddyConfig(input);
		expect(() => assertNoPlaceholders(config, allowed)).not.toThrow();
		const elsewhere = structuredClone(config) as Json;
		const copy = (check(host).handle_response[0].routes as Json[])[1] as Json;
		servers(elsewhere).internal.routes[0].match[0] = copy.match[0];
		expect(() => assertNoPlaceholders(elsewhere, allowed)).toThrow();
		const uri = structuredClone(config) as Json;
		servers(uri).internal.routes[0].handle.at(-1).headers.request.set[
			"X-Neo-Uri"
		] = ["{http.request.uri}"];
		expect(() => assertNoPlaceholders(uri, allowed)).toThrow();
	});
});

describe("a login address whose app is down", () => {
	const errors = (config?: Json) =>
		servers(config).internal.errors.routes as Json[];
	const ofHost = (host: string) =>
		errors().filter((r) => r.match?.[0]?.host?.includes(host));

	test("answers with a page of its own, also when it is neod that is down", () => {
		const own = ofHost("immich.lab.example.net");
		expect(own).toHaveLength(2);
		const [html, text] = own as [Json, Json];
		for (const r of own) {
			expect(r.match[0].expression).toBe(
				"{http.error.status_code} in [502, 503, 504]",
			);
			expect(r.handle[0].status_code).toBe(502);
			expect(r.terminal).toBe(true);
		}
		expect(html.match[0].header_regexp).toBeDefined();
		expect(html.handle[0].body).toContain("immich can’t be reached");
		expect(html.handle[0].headers["Content-Security-Policy"]).toEqual([
			"default-src 'none'; style-src-attr 'unsafe-inline'; frame-ancestors https://neo.lab.example.net",
		]);
		expect(text.handle[0].body).toBe("immich cannot be reached");
		// before the page that says neod's check did not answer
		const authDown = errors().findIndex((r) =>
			String(r.match?.[0]?.expression).includes(CHECK),
		);
		expect(errors().indexOf(html)).toBeLessThan(authDown);
		// no other address says it
		for (const other of ["grafana", "wiki"])
			expect(ofHost(`${other}.lab.example.net`)).toEqual([]);
	});

	test("without the feature the pages are those of a desktop-only address", () => {
		const { appLogin: _, ...without } = input;
		const desktopOnly = {
			...without,
			routes: without.routes.map((r) =>
				r.auth === "login" ? { ...r, auth: "neo" as const } : r,
			),
		};
		expect(errors(buildCaddyConfig(without))).toEqual(
			errors(buildCaddyConfig(desktopOnly)),
		);
		expect(JSON.stringify(buildCaddyConfig(without))).not.toContain(
			"be reached",
		);
	});
});

describe("the sign-in host", () => {
	const host = "login.lab.example.net";

	test("leads to neod's sign-in socket, after the visitor's headers are gone", () => {
		const found = routeFor(host);
		expect(found.terminal).toBe(true);
		const handlers = found.handle as Json[];
		expect(handlers[0]?.request?.delete).toContain("Remote-User");
		const proxy = handlers.at(-1) as Json;
		expect(proxy.handler).toBe("reverse_proxy");
		expect(proxy.upstreams).toEqual([{ dial: `unix/${SIGN_IN}` }]);
		expect(proxy.headers.request.set).toEqual({
			"X-Neo-Listener": ["app-login"],
			"X-Forwarded-For": ["{http.vars.client_ip}"],
		});
	});

	test("is not there without the feature", () => {
		const { appLogin: _, ...without } = input;
		expect(
			routeFor(host, "internal", buildCaddyConfig(without)),
		).toBeUndefined();
	});

	test("says so when neod does not answer", () => {
		const errors = servers().internal.errors.routes as Json[];
		const own = errors.filter((r) =>
			String(r.match?.[0]?.expression).includes(SIGN_IN),
		);
		expect(own).toHaveLength(2);
		const [html] = own as [Json];
		expect(html.handle[0].body).toContain("The sign-in can’t be reached");
		expect(html.handle[0].body).toContain('http-equiv="refresh"');
		// before the page about an app that does not answer
		expect(errors.indexOf(html)).toBe(0);
	});
});

describe("Strict-Transport-Security", () => {
	const hsts = (found: Json) =>
		(found.handle as Json[]).flatMap(
			(h) => h.response?.set?.["Strict-Transport-Security"] ?? [],
		);

	test("on the panel and the sign-in host, this host only", () => {
		expect(hsts(routeFor("neo.lab.example.net"))).toEqual([HSTS]);
		expect(hsts(routeFor("login.lab.example.net"))).toEqual([HSTS]);
		expect(hsts(routeFor("neo.example.net", "tunnel"))).toEqual([HSTS]);
	});

	// an owner without the feature keeps what the released version answers: no name is held to https
	test("on no answer without the feature", () => {
		const { appLogin: _, ...without } = input;
		expect(JSON.stringify(buildCaddyConfig(without))).not.toContain(
			"Strict-Transport-Security",
		);
	});

	test("not on an app", () => {
		for (const name of ["immich", "grafana", "wiki"])
			expect(JSON.stringify(routeFor(`${name}.lab.example.net`))).not.toContain(
				"Strict-Transport-Security",
			);
		expect(
			JSON.stringify(routeFor("blog.example.net", "tunnel")),
		).not.toContain("Strict-Transport-Security");
		const text = JSON.stringify(buildCaddyConfig(input));
		expect(text).not.toMatch(/includeSubDomains|preload/i);
	});
});

describe("large headers", () => {
	test("with sign-in to apps the private listener hands large headers on; without it Caddy's limit stays", () => {
		const { appLogin: _, ...without } = input;
		expect(
			servers(buildCaddyConfig(input)).internal.max_header_bytes,
		).toBeGreaterThanOrEqual(180 * 4096);
		expect(servers(buildCaddyConfig(without)).internal).not.toHaveProperty(
			"max_header_bytes",
		);
	});

	test("every other server of Caddy, the tunnel's above all, keeps its own limit", () => {
		const config = buildCaddyConfig({
			...input,
			sleep: {
				wakerSocket: "/run/neo/waker.sock",
				logPort: 8093,
				markerDir: "/run/neo-caddy/sleep",
				heartbeatSocket: "/run/neo-caddy/heartbeat.sock",
				routes: new Map(),
			},
		});
		const built = servers(config);
		const others = Object.keys(built).filter((name) => name !== "internal");
		expect(others).toContain("tunnel");
		for (const name of others)
			expect(built[name], name).not.toHaveProperty("max_header_bytes");
		expect(JSON.stringify(config).match(/max_header_bytes/g)).toHaveLength(1);
	});
});

describe("the gate of a sleeping app", () => {
	const gateOf = (route: string, config: unknown) => {
		const found: Json[] = [];
		const walk = (node: unknown) => {
			if (typeof node !== "object" || node === null) return;
			const own = node as Json;
			if (own.headers?.request?.set?.["X-Neo-Wake"]) found.push(own);
			Object.values(own).forEach(walk);
		};
		walk(routeFor(route, "internal", config as Json));
		return found[0]?.headers.request.delete as string[];
	};
	const sleep: CaddyInput["sleep"] = {
		wakerSocket: "/var/lib/neo-gateway/caddy/stack-wake.sock",
		heartbeatSocket: "/run/neo-caddy/heartbeat.sock",
		markerDir: "/var/lib/neo-gateway/caddy/sleep",
		logPort: 8097,
		routes: new Map(
			["loginroute00", "neoroute0000"].map((id) => [
				`private:${id}`,
				{ slot: "private:s", tier: "internal" as const, ignore: [] },
			]),
		),
	};

	test("is asked without the names and the pass neod writes for the app", () => {
		const made = buildCaddyConfig({ ...input, sleep });
		const gone = gateOf("immich.lab.example.net", made);
		for (const name of COPIED_HEADERS) expect(gone).toContain(name);
		// where nothing is written for the app, the gate is as it was
		expect(gateOf("grafana.lab.example.net", made)).not.toContain(
			"Remote-User",
		);
	});
});
