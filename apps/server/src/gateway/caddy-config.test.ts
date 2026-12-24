import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
	GatewayNames,
	type GatewayRoute,
	RouteAccess,
	type RouteUpstream,
} from "@neo/shared";
import { describe, expect, test } from "vitest";
import {
	buildCaddyConfig,
	type CaddyInput,
	FRAME_ANCESTORS_STRIP,
} from "./caddy-config.js";
import { OTHER_SPELLINGS, stripIdentity } from "./identity-headers.js";
import {
	assertNoPlaceholders,
	CADDY_PLACEHOLDERS,
	caddyPlaceholders,
	DEFAULT_TOKEN_FILE,
} from "./placeholders.js";

/** The long run every route's removals begin with stands in the golden files as one entry. */
const folded = (_: string, value: unknown) =>
	Array.isArray(value) && OTHER_SPELLINGS.every((name, i) => value[i] === name)
		? ["<OTHER_SPELLINGS>", ...value.slice(OTHER_SPELLINGS.length)]
		: value;

/** Compares with a golden file; `NEO_UPDATE_GOLDEN=1` rewrites it. */
function golden(name: string, value: unknown): void {
	const file = fileURLToPath(new URL(`./__golden__/${name}`, import.meta.url));
	const text = `${JSON.stringify(value, folded, "\t")}\n`;
	if (process.env.NEO_UPDATE_GOLDEN === "1" || !existsSync(file)) {
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, text);
	}
	expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(JSON.parse(text));
}

const names = GatewayNames.parse({ base: "example.net", sub: "lab" });

const upstream = (over: Partial<RouteUpstream> = {}): RouteUpstream => ({
	host: "192.168.1.50",
	port: 3000,
	scheme: "http",
	tlsInsecure: false,
	...over,
});

const route = (
	label: string,
	over: Partial<GatewayRoute> = {},
): GatewayRoute => ({
	id: `${label}`.padEnd(12, "0").slice(0, 12),
	label,
	listener: "internal",
	owner: { kind: "stack", id: label },
	upstream: upstream(),
	access: { kind: "any" },
	auth: "none",
	createdAt: 1,
	updatedAt: 1,
	...over,
});

const base: CaddyInput = {
	names,
	listen: { lan: "192.168.1.20", tailscale: "100.64.0.7" },
	lanCidr: "192.168.1.0/24",
	panelPort: 8080,
	routes: [],
	issuer: "acme",
	acmeCa: "production",
	tokenFile: DEFAULT_TOKEN_FILE,
	adminSocket: "unix//run/neo-caddy/admin.sock|0660",
	storageRoot: "/var/lib/neo-caddy/data",
};

const servers = (config: unknown) =>
	(config as { apps: { http: { servers: Record<string, any> } } }).apps.http
		.servers;

describe("buildCaddyConfig", () => {
	test("golden: acme issuer, LAN and Tailscale, only the panel", () => {
		golden("acme.json", buildCaddyConfig(base));
	});

	test("golden: internal issuer", () => {
		golden("internal.json", buildCaddyConfig({ ...base, issuer: "internal" }));
	});

	test("the state lock's unlock certificate is off by default and then changes nothing (byte for byte)", () => {
		const plain = JSON.stringify(buildCaddyConfig(base));
		expect(
			JSON.stringify(buildCaddyConfig({ ...base, unlockCertificate: false })),
		).toBe(plain);
		expect(
			JSON.stringify(
				buildCaddyConfig({ ...base, unlockCertificate: undefined }),
			),
		).toBe(plain);
		const tls = (buildCaddyConfig(base) as { apps: { tls: any } }).apps.tls;
		expect(tls.certificates.automate).toEqual(["*.lab.example.net"]);
		expect(tls.automation.policies).toHaveLength(1);
	});

	test("golden: with the state lock, Caddy also automates the panel name with the same DNS issuer", () => {
		const config = buildCaddyConfig({ ...base, unlockCertificate: true });
		golden("acme-unlock.json", config);
		const tls = (config as { apps: { tls: any } }).apps.tls;
		expect(tls.certificates.automate).toEqual([
			"*.lab.example.net",
			"neo.lab.example.net",
		]);
		const [panel, wildcard] = tls.automation.policies;
		expect(panel.subjects).toEqual(["neo.lab.example.net"]);
		expect(wildcard.subjects).toEqual(["*.lab.example.net"]);
		// the same issuer (the same DNS token file), not a second configuration of it
		expect(panel.issuers).toEqual(wildcard.issuers);
		// only the tls app differs from the plain configuration: servers, routes and the strict SNI are the same
		const plainApps = (
			buildCaddyConfig(base) as { apps: Record<string, unknown> }
		).apps;
		expect({ ...(config as any).apps, tls: null }).toEqual({
			...plainApps,
			tls: null,
		});
	});

	test("the unlock certificate follows the issuer: the internal CA gets the panel name too", () => {
		const tls = (
			buildCaddyConfig({
				...base,
				issuer: "internal",
				unlockCertificate: true,
			}) as { apps: { tls: any } }
		).apps.tls;
		expect(tls.certificates.automate).toContain("neo.lab.example.net");
		expect(tls.automation.policies[0].issuers).toEqual([
			{ module: "internal" },
		]);
	});

	test("only the panel's route has an @id, so the uninstaller can remove just that route", () => {
		const config = buildCaddyConfig({ ...base, routes: [route("a")] });
		const ids = Object.values(servers(config)).flatMap((server) =>
			(server.routes as Array<Record<string, unknown>>).map((r) => r["@id"]),
		);
		expect(new Set(ids.filter(Boolean))).toEqual(new Set(["neo-panel"]));
		expect(ids.filter(Boolean)).toHaveLength(
			Object.keys(servers(config)).length,
		);
	});

	test("Caddy's own CA never installs its root into the system trust stores, the acme issuer has no pki app", () => {
		const internal = buildCaddyConfig({ ...base, issuer: "internal" }) as {
			apps: { pki?: unknown };
		};
		expect(internal.apps.pki).toEqual({
			certificate_authorities: { local: { install_trust: false } },
		});
		expect(
			(buildCaddyConfig(base) as { apps: { pki?: unknown } }).apps.pki,
		).toBeUndefined();
	});

	test("golden: routes of every kind of access, an https upstream and the staging CA", () => {
		golden(
			"routes.json",
			buildCaddyConfig({
				...base,
				acmeCa: "staging",
				routes: [
					route("zeta"),
					route("alpha", { access: { kind: "lan" } }),
					route("tail", { access: { kind: "tailnet" } }),
					route("office", {
						access: { kind: "cidrs", cidrs: ["10.1.0.0/16", "192.168.5.0/24"] },
					}),
					route("secure", {
						upstream: upstream({
							scheme: "https",
							tlsInsecure: false,
							port: 8443,
						}),
					}),
					route("selfsigned", {
						upstream: upstream({
							scheme: "https",
							tlsInsecure: true,
							port: 9443,
						}),
					}),
				],
			}),
		);
	});

	test("no listener on a wildcard address, only the two addresses on 443", () => {
		const server = servers(buildCaddyConfig(base)).internal;
		expect(server.listen).toEqual(["192.168.1.20:443", "100.64.0.7:443"]);
		const text = JSON.stringify(buildCaddyConfig(base));
		expect(text).not.toMatch(/0\.0\.0\.0|"::"|"\[::\]|":443"|"listen":\["[:*]/);
	});

	test("admin is the unix socket with 0660 and the config is persisted", () => {
		const admin = (buildCaddyConfig(base) as { admin: unknown }).admin;
		expect(admin).toEqual({
			listen: "unix//run/neo-caddy/admin.sock|0660",
			config: { persist: true },
		});
		expect(JSON.stringify(buildCaddyConfig(base))).not.toContain(
			"localhost:2019",
		);
	});

	test("a missing tailscale address leaves only the LAN listener", () => {
		const config = buildCaddyConfig({
			...base,
			listen: { lan: "192.168.1.20", tailscale: null },
		});
		expect(servers(config).internal.listen).toEqual(["192.168.1.20:443"]);
		const none = buildCaddyConfig({
			...base,
			listen: { lan: null, tailscale: null },
		});
		expect(
			(none as { apps: Record<string, unknown> }).apps.http,
		).toBeUndefined();
	});

	test("the token never appears in the config, only the file placeholder", () => {
		const text = JSON.stringify(buildCaddyConfig(base));
		expect(text).toContain("{file./var/lib/neo-gateway/caddy/cf-dns-token}");
		expect(text).not.toMatch(/Bearer/);
		// The provider has exactly the two fields: its name and the file reference.
		const policy = (
			buildCaddyConfig(base) as {
				apps: { tls: { automation: { policies: Array<{ issuers: any[] }> } } };
			}
		).apps.tls.automation.policies[0];
		expect(policy?.issuers[0].challenges.dns.provider).toEqual({
			name: "cloudflare",
			api_token: "{file./var/lib/neo-gateway/caddy/cf-dns-token}",
		});
	});

	test("the wildcard certificate is managed once and no per-name certificates are made", () => {
		const config = buildCaddyConfig(base) as any;
		expect(config.apps.tls.certificates.automate).toEqual([
			"*.lab.example.net",
		]);
		expect(config.apps.tls.automation.policies[0].subjects).toEqual([
			"*.lab.example.net",
		]);
		expect(servers(config).internal.automatic_https).toEqual({
			disable_certificates: true,
		});
		expect(servers(config).internal.tls_connection_policies).toEqual([
			{ match: { sni: ["*.lab.example.net"] } },
		]);
	});

	test("the proxied route sets the listener header and the client address itself", () => {
		// ahead of it: the removal of the visitor's identity headers, and the panel's https rule
		const handle = servers(buildCaddyConfig(base)).internal.routes[0].handle.at(
			-1,
		);
		expect(handle.headers.request.set).toEqual({
			"X-Neo-Listener": ["internal"],
			"X-Forwarded-For": ["{http.vars.client_ip}"],
		});
		expect(handle.stream_close_delay).toBe("5m");
		expect(handle.upstreams).toEqual([{ dial: "127.0.0.1:8080" }]);
	});

	test("every route is host-matched and the last two are the 404: a page for a browser, then the plain text", () => {
		const config = buildCaddyConfig({ ...base, routes: [route("grafana")] });
		const routes = servers(config).internal.routes;
		expect(routes[0].match[0].host).toEqual(["neo.lab.example.net"]);
		expect(routes[1].match[0].host).toEqual(["grafana.lab.example.net"]);
		const [page, text] = routes.slice(-2);
		expect(page.match).toEqual([
			{
				expression: "{http.request.host}.matches('^[a-z0-9.-]+$')",
				// any case of text/html (Caddy's plain header matcher is case-sensitive)
				header_regexp: { Accept: { pattern: "(?i)text/html" } },
			},
		]);
		expect(page.handle[0]).toMatchObject({
			handler: "static_response",
			status_code: 404,
		});
		expect(page.handle[0].headers["Content-Type"]).toEqual([
			"text/html; charset=utf-8",
		]);
		expect(page.handle[0].body).toContain("No app at this name");
		// the host of the request, filled in by Caddy
		expect(page.handle[0].body).toContain("{http.request.host}");
		// the plain text is what every other client (curl, an API) always got, and matches whatever is left
		expect(text.match).toBeUndefined();
		expect(text.handle).toEqual([
			{
				handler: "static_response",
				status_code: 404,
				headers: expect.objectContaining({
					"Content-Type": ["text/plain; charset=utf-8"],
				}),
				body: "No app at this name",
			},
		]);
		// nothing before the pages matches without a host
		for (const r of routes.slice(0, -2))
			expect(r.match[0].host).toHaveLength(1);
	});

	test("the https upstream verifies unless tlsInsecure", () => {
		const config = buildCaddyConfig({
			...base,
			routes: [
				route("a", { upstream: upstream({ scheme: "https" }) }),
				route("b", {
					upstream: upstream({ scheme: "https", tlsInsecure: true }),
				}),
				route("c"),
			],
		});
		const [, a, b, c] = servers(config).internal.routes;
		expect(a.handle[2].transport).toEqual({ protocol: "http", tls: {} });
		expect(b.handle[2].transport).toEqual({
			protocol: "http",
			tls: { insecure_skip_verify: true },
		});
		expect(c.handle[2].transport).toBeUndefined();
	});

	test("an https upstream with a server name verifies the certificate for that name (the dial stays the pinned IP)", () => {
		const config = buildCaddyConfig({
			...base,
			routes: [
				route("a", {
					upstream: upstream({
						scheme: "https",
						serverName: "nas.example.com",
					}),
				}),
				// the self-signed option is unchanged: no verification, no server name
				route("b", {
					upstream: upstream({
						scheme: "https",
						tlsInsecure: true,
						serverName: "nas.example.com",
					}),
				}),
				// an address typed as an IP has no name: verified against the IP as before
				route("c", { upstream: upstream({ scheme: "https" }) }),
			],
		});
		const [, a, b, c] = servers(config).internal.routes;
		expect(a.handle[2].upstreams).toEqual([{ dial: "192.168.1.50:3000" }]);
		expect(a.handle[2].transport).toEqual({
			protocol: "http",
			tls: { server_name: "nas.example.com" },
		});
		expect(b.handle[2].transport).toEqual({
			protocol: "http",
			tls: { insecure_skip_verify: true },
		});
		expect(c.handle[2].transport).toEqual({ protocol: "http", tls: {} });
		golden("https-server-name.json", servers(config).internal.routes[1]);
	});

	test("a server name that is not a plain host name is never written into the configuration", () => {
		for (const serverName of [
			"192.168.1.50",
			"{env.HOME}",
			"a b",
			"nas/x",
			"",
		]) {
			expect(() =>
				buildCaddyConfig({
					...base,
					routes: [
						route("a", {
							upstream: upstream({ scheme: "https", serverName }),
						}),
					],
				}),
			).toThrow(/not built/);
		}
	});

	test("no tunnel input means no tunnel server", () => {
		const config = buildCaddyConfig({ ...base, tunnel: undefined });
		expect(Object.keys(servers(config))).toEqual(["internal"]);
		// phase 3 defined the fields (caddy-tunnel.test.ts); an input without them is refused, not ignored
		expect(() => buildCaddyConfig({ ...base, tunnel: {} as never })).toThrow();
	});

	test("there is no access log", () => {
		const config = buildCaddyConfig(base) as Record<string, any>;
		expect(Object.keys(config.logging.logs)).toEqual(["default"]);
		expect(Object.keys(config.logging.logs.default)).toEqual(["encoder"]);
		expect(servers(config).internal.logs).toBeUndefined();
	});

	test("Caddy's default log has its own encoder", () => {
		const config = buildCaddyConfig(base) as Record<string, any>;
		expect(config.logging.logs.default.encoder).toEqual({
			format: "filter",
			wrap: { format: "json" },
			fields: {
				"request>headers": { filter: "delete" },
				"request>uri": { filter: "delete" },
				resp_headers: { filter: "delete" },
				headers: { filter: "delete" },
			},
		});
	});

	test("a path or address that is not what the builder expects is refused, not written", () => {
		for (const over of [
			{ tokenFile: "relative/token" },
			{ tokenFile: "/x/{env.HOME}" },
			{ storageRoot: "/a b" },
			{ adminSocket: "localhost:2019" },
			{ adminSocket: "unix//run/x{env.A}.sock|0660" },
			{ panelPort: 0 },
			{ listen: { lan: "0.0.0.0 ", tailscale: null } },
			{ listen: { lan: "{env.A}", tailscale: null } },
		] as Array<Partial<CaddyInput>>) {
			expect(() => buildCaddyConfig({ ...base, ...over })).toThrow(/not built/);
		}
	});

	test("an unknown access kind never reaches the builder (schema)", () => {
		expect(RouteAccess.safeParse({ kind: "all" }).success).toBe(false);
	});

	test("the built configs pass the placeholder guard with exactly the two allowed placeholders", () => {
		for (const config of [
			buildCaddyConfig(base),
			buildCaddyConfig({
				...base,
				issuer: "internal",
				routes: [route("a"), route("b")],
			}),
		]) {
			expect(() =>
				assertNoPlaceholders(config, CADDY_PLACEHOLDERS),
			).not.toThrow();
		}
		expect(() =>
			assertNoPlaceholders(
				buildCaddyConfig({ ...base, tokenFile: "/tmp/other-token" }),
				caddyPlaceholders("/tmp/other-token"),
			),
		).not.toThrow();
		// but not with the wrong token path in the allow-list
		expect(() =>
			assertNoPlaceholders(
				buildCaddyConfig({ ...base, tokenFile: "/tmp/other-token" }),
				CADDY_PLACEHOLDERS,
			),
		).toThrow();
	});

	describe("desktop-only routes (auth: neod)", () => {
		const draft = JSON.parse(
			readFileSync(
				fileURLToPath(
					new URL(
						"./__golden__/desktop-forward-auth.draft.json",
						import.meta.url,
					),
				),
				"utf8",
			),
		);
		const neoRoute = (label: string, over: Partial<GatewayRoute> = {}) =>
			route(label, { auth: "neo", ...over });
		const lab = GatewayNames.parse({ base: "example.test", sub: "lab" });
		const labBase: CaddyInput = { ...base, names: lab };
		// The `handle` list of the second route of the internal server (the first is the panel).
		const routesOf = (config: unknown) =>
			servers(config).internal.routes as Array<Record<string, any>>;
		/** The three parts of the first desktop-only route: the subroute's two routes, and its auth and app handlers. */
		const parts = (config: unknown) => {
			const route = routesOf(config)[1] as Record<string, any>;
			const sub = route.handle[1].routes as Array<Record<string, any>>;
			const handlers = (sub[1] as Record<string, any>).handle as Array<
				Record<string, any>
			>;
			return {
				route,
				sub,
				auth: handlers[0] as Record<string, any>,
				frame: handlers[1] as Record<string, any>,
				app: handlers[2] as Record<string, any>,
				handlers,
			};
		};

		test("golden: desktop-only routes next to ordinary ones, every kind of access", () => {
			golden(
				"desktop-neo.json",
				buildCaddyConfig({
					...base,
					panelOrigins: ["https://neo.lab.example.net"],
					routes: [
						route("plain"),
						neoRoute("notes"),
						neoRoute("nas", {
							access: { kind: "lan" },
							upstream: upstream({ host: "192.168.1.60", port: 5001 }),
						}),
						neoRoute("secure", {
							upstream: upstream({
								scheme: "https",
								tlsInsecure: true,
								port: 8443,
							}),
						}),
					],
				}),
			);
		});

		test("the route of the M0 spike is built as the draft golden says, except for what review R1 and milestone FA changed", () => {
			// R1: neo's listener is a Unix socket (a loopback port can be squatted), and X-Forwarded-Uri is gone (the request
			// line already carries the URI; the header only doubled what the listener has to accept).
			// FA: the app's own framing policy is replaced by neo's (the draft only added to it): the app's response drops
			// `X-Frame-Options` and the `frame-ancestors` of its policy, and a `headers` handler in front of it adds neo's.
			const expected = JSON.parse(JSON.stringify(draft));
			const authProxy = expected.handle[0].routes[1].handle[0];
			const wellKnown = expected.handle[0].routes[0].handle[0];
			for (const proxy of [authProxy, wellKnown])
				proxy.upstreams = [{ dial: "unix//run/neo/svc-auth.sock" }];
			delete authProxy.headers.request.set["X-Forwarded-Uri"];
			// the address travels under a name no visitor can send, and only this path reads it
			authProxy.headers.request.set["X-Neo-Uri"] = ["{http.request.uri}"];
			authProxy.rewrite.uri = "/check/address";
			const appHandlers = expected.handle[0].routes[1].handle;
			const draftApp = appHandlers[1];
			// and the policy neo adds also names the app itself (`'self'`), which the draft did not
			const added = {
				"Content-Security-Policy": [
					draftApp.headers.response.add["Content-Security-Policy"][0].replace(
						"frame-ancestors ",
						"frame-ancestors 'self' ",
					),
				],
			};
			draftApp.headers.response = {
				delete: ["X-Frame-Options"],
				replace: {
					"Content-Security-Policy": FRAME_ANCESTORS_STRIP,
					"Content-Security-Policy-Report-Only": FRAME_ANCESTORS_STRIP,
				},
			};
			appHandlers.splice(1, 0, {
				handler: "headers",
				response: { deferred: true, add: added },
			});
			// app-login: every route starts by removing the visitor's identity headers, and every cookie of neod's is kept
			// from the app, also a second one of the same name
			expected.handle.unshift(stripIdentity());
			draftApp.headers.request.replace.Cookie = [
				{
					search_regexp:
						"(^|;)\\s*(__Host-neo_(svc|session|device|round|way|guest|(login|hop)_[A-Za-z0-9_-]*)|neo_session|neo_device)\\s*=[^;]*",
					replace: "",
				},
				{ search_regexp: "^\\s*;\\s*", replace: "" },
			];
			const config = buildCaddyConfig({
				...labBase,
				routes: [neoRoute("app")],
			});
			expect(routesOf(config)[1]).toEqual(expected);
		});

		test("the listener is dialled on its Unix socket, never on a TCP port", () => {
			const config = buildCaddyConfig({
				...base,
				svcAuthSocket: "/run/neo/other.sock",
				routes: [neoRoute("x")],
			});
			const { auth, sub } = parts(config);
			expect(auth.upstreams).toEqual([{ dial: "unix//run/neo/other.sock" }]);
			expect(sub[0]?.handle[0].upstreams).toEqual([
				{ dial: "unix//run/neo/other.sock" },
			]);
			const text = JSON.stringify(config);
			expect(text).not.toContain("127.0.0.1:84");
			expect(
				parts(buildCaddyConfig({ ...base, routes: [neoRoute("x")] })).auth
					.upstreams,
			).toEqual([{ dial: "unix//run/neo/svc-auth.sock" }]);
		});

		test("an auth value that is not exactly none is never served openly (fail closed)", () => {
			for (const auth of ["neo", "NONE", "", "none ", undefined, "all"]) {
				const config = buildCaddyConfig({
					...base,
					routes: [route("x", { auth: auth as never })],
				});
				expect(JSON.stringify(config), String(auth)).toContain(
					"handle_response",
				);
			}
			expect(
				JSON.stringify(
					buildCaddyConfig({ ...base, routes: [route("x", { auth: "none" })] }),
				),
			).not.toContain("handle_response");
		});

		test("routes with auth none have no listener and no cookie strip; they only get the framing policy (FA)", () => {
			const config = buildCaddyConfig({
				...base,
				routes: [route("a"), route("b", { access: { kind: "lan" } })],
			});
			// the panel and the two apps; what follows them (the refusal of `b`, the 404) is neo's own and has a subroute
			const text = JSON.stringify(routesOf(config).slice(0, 3));
			for (const never of [
				"svc-auth",
				"svc-auth.sock",
				"__Host-neo_svc",
				"subroute",
				"handle_response",
				"neo-desktop",
			])
				expect(text, never).not.toContain(never);
			for (const r of routesOf(config).slice(1, 3)) {
				expect(r.handle.map((h: any) => h.handler)).toEqual([
					"headers",
					"headers",
					"reverse_proxy",
				]);
				// an open address keeps neod's cookies from its app too
				expect(r.handle[2].headers.request.replace.Cookie).toHaveLength(2);
			}
			expect(buildCaddyConfig({ ...base, routes: [route("a")] })).toEqual(
				buildCaddyConfig({ ...base, routes: [route("a", { auth: "none" })] }),
			);
		});

		test("only a 2xx continues to the app: the handle_response matches the 2xx class and nothing else", () => {
			const { auth, app, sub } = parts(
				buildCaddyConfig({ ...base, routes: [neoRoute("x")] }),
			);
			expect(auth.handle_response).toHaveLength(1);
			expect(auth.handle_response[0].match).toEqual({ status_code: [2] });
			// the auth proxy fails closed: a dead or hung listener is a 502/504 and the app is never asked
			expect(auth.transport).toEqual({
				protocol: "http",
				dial_timeout: "2s",
				response_header_timeout: "5s",
			});
			// the app handler is behind it, in the same terminal route, and nothing else can reach the app
			expect(app.upstreams).toEqual([{ dial: "192.168.1.50:3000" }]);
			expect(sub).toHaveLength(2);
			expect(sub[0]?.match).toEqual([{ path: ["/.well-known/neo-desktop/*"] }]);
			expect(sub[0]?.terminal).toBe(true);
			expect(sub[1]?.match).toBeUndefined();
			expect(sub[1]?.terminal).toBe(true);
		});

		test("the auth subrequest sets every forwarded header (set, never add) and rewrites to GET /check/address", () => {
			const { auth } = parts(
				buildCaddyConfig({ ...base, routes: [neoRoute("x")] }),
			);
			expect(auth.rewrite).toEqual({ method: "GET", uri: "/check/address" });
			expect(Object.keys(auth.headers.request)).toEqual(["set"]);
			expect(auth.headers.request.set).toEqual({
				"X-Neo-Listener": ["svc-auth"],
				"X-Forwarded-For": ["{http.vars.client_ip}"],
				"X-Forwarded-Host": ["{http.request.host}"],
				"X-Forwarded-Method": ["{http.request.method}"],
				"X-Forwarded-Upgrade": ["{http.request.header.Upgrade}"],
				"X-Neo-Uri": ["{http.request.uri}"],
			});
		});

		test("the app never sees the grant cookie; its framing policy is replaced by neod's (FA reverses Q3)", () => {
			const { app, frame } = parts(
				buildCaddyConfig({ ...base, routes: [neoRoute("x")] }),
			);
			expect(app.headers.request.replace.Cookie).toHaveLength(2);
			expect(frame).toEqual({
				handler: "headers",
				response: {
					deferred: true,
					add: {
						"Content-Security-Policy": [
							"frame-ancestors 'self' https://neo.lab.example.net",
						],
					},
				},
			});
			expect(Object.keys(app.headers.response).sort()).toEqual([
				"delete",
				"replace",
			]);
		});

		test("the cookie regexes remove the grant in every position and keep look-alikes", () => {
			const { app } = parts(
				buildCaddyConfig({ ...base, routes: [neoRoute("x")] }),
			);
			const rules = app.headers.request.replace.Cookie as Array<{
				search_regexp: string;
				replace: string;
			}>;
			// Caddy applies the rules in order to every Cookie line (Go regexp; these patterns are RE2/JS compatible)
			const strip = (line: string) =>
				rules.reduce(
					(text, r) => text.replace(new RegExp(r.search_regexp), r.replace),
					line,
				);
			const G = "__Host-neo_svc=abc123";
			expect(strip(G)).toBe("");
			expect(strip(`${G}; a=1`)).toBe("a=1");
			expect(strip(`a=1; ${G}`)).toBe("a=1");
			expect(strip(`a=1; ${G}; b=2`)).toBe("a=1; b=2");
			expect(strip(`a=1;${G};b=2`)).toBe("a=1;b=2");
			expect(strip(` ${G}`.trim())).toBe("");
			expect(strip(`a=1; __Host-neo_svc_x=1; ${G}`)).toBe(
				"a=1; __Host-neo_svc_x=1",
			);
			expect(strip("x__Host-neo_svc=1; a=2")).toBe("x__Host-neo_svc=1; a=2");
			expect(strip("a=__Host-neo_svc=1; b=2")).toBe("a=__Host-neo_svc=1; b=2");
		});

		test("the remote_ip ranges guard the well-known path too, and sit on the route's own match", () => {
			const route0 = routesOf(
				buildCaddyConfig({
					...base,
					routes: [neoRoute("x", { access: { kind: "tailnet" } })],
				}),
			)[1];
			expect(route0?.match).toEqual([
				{
					host: ["x.lab.example.net"],
					remote_ip: { ranges: ["100.64.0.0/10"] },
				},
			]);
		});

		test("the guard accepts the placeholders at their positions and no others", () => {
			const config = buildCaddyConfig({
				...base,
				routes: [neoRoute("x"), route("y")],
			});
			expect(() =>
				assertNoPlaceholders(config, CADDY_PLACEHOLDERS),
			).not.toThrow();
			// the same placeholder at a fourth place (the app handler's Host) is refused
			const moved = JSON.parse(JSON.stringify(config));
			parts(moved).app.headers.request.set["X-Forwarded-Host"] = [
				"{http.request.host}",
			];
			expect(() => assertNoPlaceholders(moved, CADDY_PLACEHOLDERS)).toThrow();
			// and so is a placeholder in a value nobody expected
			const poisoned = JSON.parse(JSON.stringify(config));
			parts(poisoned).frame.response.add["Content-Security-Policy"] = [
				"frame-ancestors {env.HOME}",
			];
			expect(() =>
				assertNoPlaceholders(poisoned, CADDY_PLACEHOLDERS),
			).toThrow();
		});

		test("frame-ancestors lists the given panel origins and refuses anything else", () => {
			const app = (panelOrigins: string[]) =>
				parts(
					buildCaddyConfig({ ...base, panelOrigins, routes: [neoRoute("x")] }),
				).frame.response.add["Content-Security-Policy"][0];
			expect(
				app(["https://neo.lab.example.net", "https://neo.example.net"]),
			).toBe(
				"frame-ancestors 'self' https://neo.lab.example.net https://neo.example.net",
			);
			for (const bad of [
				["http://neo.lab.example.net"],
				["https://neo.lab.example.net; script-src *"],
				["https://*.example.net"],
				["https://x{env.A}.zone"],
				["'none'"],
				[],
			])
				expect(() =>
					buildCaddyConfig({ ...base, panelOrigins: bad, routes: [] }),
				).toThrow(/not built/);
		});

		test("a service-auth socket that is not an absolute .sock path is refused", () => {
			for (const svcAuthSocket of [
				"",
				"relative.sock",
				"/run/neo/svc-auth",
				"/run/neo/{env.HOME}.sock",
				"/run/neo/a b.sock",
				"127.0.0.1:8445",
			])
				expect(() => buildCaddyConfig({ ...base, svcAuthSocket })).toThrow(
					/not built/,
				);
		});
	});

	describe("framing policy of internal apps (FA)", () => {
		type Fields = Record<string, string[]>;
		const PANEL = "https://neo.lab.example.net";

		/** The same pattern in JS: Go's `(?i)` is the `i` flag; the rest of these patterns is RE2 and JS alike. */
		const toJs = (source: string) =>
			source.startsWith("(?i)")
				? new RegExp(source.slice(4), "gi")
				: new RegExp(source, "g");

		/** The CSP value after the rules (what Caddy's `replace` does to one header line). */
		const strip = (value: string) =>
			FRAME_ANCESTORS_STRIP.reduce(
				(text, r) => text.replace(toJs(r.search_regexp), r.replace),
				value,
			);

		/** The handlers of the app part of a route: neo's `headers` handler and the reverse proxy behind it. */
		const handlersOf = (r: Record<string, any>) => {
			const list: Array<Record<string, any>> =
				r.handle[1]?.handler === "subroute"
					? r.handle[1].routes[1].handle
					: r.handle;
			return {
				frame: list.find(
					(h) => h.handler === "headers" && h.response,
				) as Record<string, any>,
				// the last one: on a desktop-only route the auth subrequest is a reverse_proxy too
				proxy: list.findLast((h) => h.handler === "reverse_proxy") as Record<
					string,
					any
				>,
			};
		};

		/**
		 * What a browser receives for an app response: Caddy's order is the reverse proxy's header operations on the app's
		 * own headers (`delete`, then `replace`), then the deferred `headers` handler's `add` when the response is written.
		 */
		const answer = (r: Record<string, any>, upstream: Fields): Fields => {
			const { frame, proxy } = handlersOf(r);
			const out: Fields = {};
			for (const [k, v] of Object.entries(upstream))
				out[k.toLowerCase()] = [...v];
			for (const name of proxy.headers.response.delete as string[])
				delete out[name.toLowerCase()];
			const replace = proxy.headers.response.replace as Record<
				string,
				Array<{ search_regexp: string; replace: string }>
			>;
			for (const [name, rules] of Object.entries(replace)) {
				const lines = out[name.toLowerCase()];
				if (!lines) continue;
				out[name.toLowerCase()] = lines.map((line) =>
					rules.reduce(
						(text, rule) =>
							text.replace(toJs(rule.search_regexp), rule.replace),
						line,
					),
				);
			}
			const add = frame.response.add as Fields;
			for (const [name, values] of Object.entries(add))
				out[name.toLowerCase()] = [
					...(out[name.toLowerCase()] ?? []),
					...values,
				];
			return out;
		};

		/** The origin of the app in these tests: what `'self'` means in its response. */
		const APP = "https://plain.lab.example.net";

		/** Whether a page of `origin` may frame the response: `X-Frame-Options` and every `frame-ancestors` must allow it. */
		const framable = (fields: Fields, origin: string): boolean => {
			const xfo = (fields["x-frame-options"] ?? []).join(",").trim();
			if (/^(deny|sameorigin)/i.test(xfo)) return false;
			for (const line of fields["content-security-policy"] ?? []) {
				for (const policy of line.split(",")) {
					for (const directive of policy.split(";")) {
						const [name, ...sources] = directive.trim().split(/\s+/);
						if (name?.toLowerCase() !== "frame-ancestors") continue;
						const allowed = sources.some(
							(s) =>
								s === origin || s === "*" || (s === "'self'" && origin === APP),
						);
						if (!allowed) return false;
					}
				}
			}
			return true;
		};

		const internalRoutes = (panelOrigins?: string[]) => {
			const config = buildCaddyConfig({
				...base,
				...(panelOrigins ? { panelOrigins } : {}),
				routes: [route("plain"), route("secure", { auth: "neo" })],
			});
			const rs = servers(config).internal.routes as Array<Record<string, any>>;
			return {
				config,
				plain: rs[1] as Record<string, any>,
				neo: rs[2] as Record<string, any>,
				panel: rs[0] as Record<string, any>,
			};
		};

		describe("the rules cut out frame-ancestors and nothing else", () => {
			const table: Array<[string, string, string]> = [
				["only a frame-ancestors", "frame-ancestors 'self'", ""],
				["only 'none'", "frame-ancestors 'none'", ""],
				["a trailing semicolon", "frame-ancestors 'self';", ""],
				["upper case", "FRAME-ANCESTORS 'SELF'", ""],
				[
					"mixed case in the middle",
					"default-src 'self'; Frame-Ancestors https://a.example; img-src *",
					"default-src 'self'; img-src *",
				],
				[
					"last, no semicolon",
					"default-src 'self'; frame-ancestors 'self'",
					"default-src 'self'",
				],
				[
					"last, trailing semicolon",
					"default-src 'self'; frame-ancestors 'self';",
					"default-src 'self';",
				],
				[
					"first",
					"frame-ancestors 'self'; default-src 'self'",
					"default-src 'self'",
				],
				[
					"in the middle",
					"default-src 'self'; frame-ancestors 'self' https://x.example; script-src 'none'",
					"default-src 'self'; script-src 'none'",
				],
				[
					"no space after the semicolon",
					"a b;frame-ancestors x;c d",
					"a b;c d",
				],
				[
					"a directive without sources",
					"a b; frame-ancestors; c d",
					"a b; c d",
				],
				[
					"Jellyfin",
					"default-src https: data: blob: ; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline' https://www.youtube.com blob:; worker-src 'self' blob:; connect-src 'self'; object-src 'none'; frame-ancestors 'self'",
					"default-src https: data: blob: ; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline' https://www.youtube.com blob:; worker-src 'self' blob:; connect-src 'self'; object-src 'none'",
				],
				[
					"two policies in one line, the second only a frame-ancestors",
					"default-src 'self', frame-ancestors 'none'",
					"default-src 'self'",
				],
				[
					"two policies in one line, the first only a frame-ancestors",
					"frame-ancestors 'none', default-src 'self'",
					"default-src 'self'",
				],
				[
					"the same directive twice",
					"frame-ancestors 'self'; frame-ancestors *",
					"",
				],
				[
					"the same directive four times",
					"a; frame-ancestors 1; frame-ancestors 2; frame-ancestors 3; frame-ancestors 4; b",
					"a; b",
				],
				[
					"nothing to cut",
					"default-src 'self'; img-src *",
					"default-src 'self'; img-src *",
				],
				["an empty value", "", ""],
				[
					"a longer name that only starts with it",
					"default-src 'self'; frame-ancestors-x 'self'",
					"default-src 'self'; frame-ancestors-x 'self'",
				],
				[
					"a name that ends with it",
					"default-src 'self'; my-frame-ancestors 'self'",
					"default-src 'self'; my-frame-ancestors 'self'",
				],
				[
					"the word in a source",
					"report-uri https://x.example/frame-ancestors; default-src 'self'",
					"report-uri https://x.example/frame-ancestors; default-src 'self'",
				],
				[
					"the word in a query",
					"connect-src https://x.example/?a=frame-ancestors",
					"connect-src https://x.example/?a=frame-ancestors",
				],
			];
			for (const [what, input, expected] of table)
				test(what, () => expect(strip(input)).toBe(expected));

			test("no rule has a brace (Caddy reads one as a placeholder)", () => {
				for (const r of FRAME_ANCESTORS_STRIP)
					expect(r.search_regexp + r.replace).not.toMatch(/[{}]/);
			});

			test("every pattern compiles", () => {
				for (const r of FRAME_ANCESTORS_STRIP)
					expect(() => toJs(r.search_regexp)).not.toThrow();
			});
		});

		for (const kind of ["plain", "neo"] as const) {
			describe(`a route with auth ${kind === "plain" ? "none" : "neo"}`, () => {
				const r = () => internalRoutes()[kind];
				const evil = "https://evil.example";
				const sibling = "https://evil.lab.example.net";
				const apps: Array<[string, Fields]> = [
					[
						"Home Assistant (SAMEORIGIN)",
						{ "X-Frame-Options": ["SAMEORIGIN"] },
					],
					["DENY", { "x-frame-options": ["DENY"] }],
					[
						"a policy with frame-ancestors 'none'",
						{ "Content-Security-Policy": ["frame-ancestors 'none'"] },
					],
					[
						"a policy with frame-ancestors *",
						{
							"Content-Security-Policy": [
								"default-src 'self'; frame-ancestors *",
							],
						},
					],
					[
						"both headers and several policy lines",
						{
							"X-Frame-Options": ["DENY"],
							"Content-Security-Policy": [
								"frame-ancestors 'self'",
								"default-src 'self'; frame-ancestors https://app.example",
							],
						},
					],
					[
						"a report-only policy",
						{
							"Content-Security-Policy-Report-Only": [
								"default-src 'self'; frame-ancestors 'none'",
							],
						},
					],
					["no framing header at all", { "Content-Type": ["text/html"] }],
				];
				for (const [what, headers] of apps) {
					test(`${what}: the panel may frame it, no other origin may`, () => {
						const out = answer(r(), headers);
						expect(framable(out, PANEL)).toBe(true);
						expect(framable(out, evil)).toBe(false);
						expect(framable(out, sibling)).toBe(false);
						expect(framable(out, "null")).toBe(false);
						// the app may frame its own pages (HA add-on panels, Proxmox consoles, Grafana embeds)
						expect(framable(out, APP)).toBe(true);
						expect(out["x-frame-options"]).toBeUndefined();
						// neo's policy is the last one and names only the app itself and the panel: no wildcard, no scheme
						expect(out["content-security-policy"]?.at(-1)).toBe(
							`frame-ancestors 'self' ${PANEL}`,
						);
						// and the app's own policy keeps every directive but frame-ancestors
						for (const line of [
							...(out["content-security-policy"] ?? []).slice(0, -1),
							...(out["content-security-policy-report-only"] ?? []),
						])
							expect(line).not.toMatch(/frame-ancestors/i);
					});
				}

				test("the app's other directives and headers survive", () => {
					const out = answer(r(), {
						"Content-Type": ["text/html"],
						"Set-Cookie": ["a=1; SameSite=Lax"],
						"Content-Security-Policy": [
							"default-src 'self'; frame-ancestors 'self'; img-src *",
						],
						"Content-Security-Policy-Report-Only": [
							"frame-ancestors 'none'; script-src 'self'",
						],
					});
					expect(out["content-type"]).toEqual(["text/html"]);
					expect(out["set-cookie"]).toEqual(["a=1; SameSite=Lax"]);
					expect(out["content-security-policy"]).toEqual([
						"default-src 'self'; img-src *",
						`frame-ancestors 'self' ${PANEL}`,
					]);
					expect(out["content-security-policy-report-only"]).toEqual([
						"script-src 'self'",
					]);
				});

				test("a published panel name of the same site may frame it as well, a look-alike may not", () => {
					const second = "https://neo.example.net";
					const out = answer(internalRoutes([PANEL, second])[kind], {
						"X-Frame-Options": ["DENY"],
					});
					expect(framable(out, PANEL)).toBe(true);
					expect(framable(out, second)).toBe(true);
					expect(framable(out, "https://neo.example.net.evil.example")).toBe(
						false,
					);
					expect(framable(out, "http://neo.example.net")).toBe(false);
					// the policy is exactly 'self' and the two panel origins: no wildcard, nothing else
					expect(out["content-security-policy"]).toEqual([
						`frame-ancestors 'self' ${PANEL} ${second}`,
					]);
				});

				test("the deferred add is in front of the proxy and the rules replace both policy headers", () => {
					const { frame, proxy } = handlersOf(r());
					expect(frame.response.deferred).toBe(true);
					expect(Object.keys(frame.response)).toEqual(["deferred", "add"]);
					expect(proxy.headers.response.delete).toEqual(["X-Frame-Options"]);
					expect(Object.keys(proxy.headers.response.replace)).toEqual([
						"Content-Security-Policy",
						"Content-Security-Policy-Report-Only",
					]);
					expect(JSON.stringify(proxy.headers.response)).not.toContain(PANEL);
				});
			});
		}

		test("the panel's own route keeps its policy, and the tunnel's routes keep the apps'", () => {
			const { panel, config } = internalRoutes();
			// the removal of identity headers and the proxy: nothing that touches the framing policy
			expect(panel.handle).toHaveLength(2);
			expect(panel.handle[0].response).toBeUndefined();
			expect(panel.handle[1].handler).toBe("reverse_proxy");
			expect(panel.handle[1].headers.response).toBeUndefined();
			const tunnel = buildCaddyConfig({
				...base,
				routes: [route("plain"), route("secure", { auth: "neo" })],
				tunnel: {
					port: 8444,
					ingressPort: 8445,
					hooksHostname: "hooks.example.com",
					panelHostname: "neo.example.com",
					routes: [
						{
							host: "app.example.com",
							to: { kind: "upstream", upstream: upstream() },
							pathPrefix: null,
						},
						{
							host: "neo.example.com",
							to: { kind: "ingress" },
							pathPrefix: null,
						},
					],
				},
			});
			// the two proxied routes (the fallback pages after them have a policy of their own), without the handler in front
			// that removes the visitor's identity headers
			const text = JSON.stringify(
				servers(tunnel)
					.tunnel.routes.slice(0, 2)
					.map((r: { handle: unknown[] }) => r.handle.slice(1)),
			);
			for (const never of [
				"frame-ancestors",
				"Frame-Options",
				"Content-Security-Policy",
				'"replace"',
				'"delete"',
				'"response"',
			])
				expect(text, never).not.toContain(never);
			expect(JSON.stringify(config)).toContain("frame-ancestors");
		});

		test("the response ops of the app are the same on every access kind", () => {
			const config = buildCaddyConfig({
				...base,
				routes: [
					route("a", { access: { kind: "lan" } }),
					route("b", { access: { kind: "tailnet" } }),
					route("c", { access: { kind: "cidrs", cidrs: ["10.1.0.0/16"] } }),
					route("d", { auth: "neo", access: { kind: "lan" } }),
				],
			});
			const rs = (
				servers(config).internal.routes as Array<Record<string, any>>
			).slice(1, 5);
			const seen = rs.map((x) => {
				const { frame, proxy } = handlersOf(x);
				return JSON.stringify([frame, proxy.headers.response]);
			});
			expect(new Set(seen).size).toBe(1);
		});
	});
});

describe("the fallback pages of the gateway", () => {
	type Route = Record<string, any>;
	const internal = (config: unknown) =>
		servers(config).internal as {
			routes: Route[];
			errors: { routes: Route[] };
		};
	/** Every `body` string of a piece of configuration. */
	const bodiesOf = (node: unknown): string[] => {
		if (Array.isArray(node)) return node.flatMap(bodiesOf);
		if (typeof node !== "object" || node === null) return [];
		return Object.entries(node).flatMap(([key, value]) =>
			key === "body" && typeof value === "string" ? [value] : bodiesOf(value),
		);
	};
	const text = (page: Route) =>
		(page.handle[0].body as string).replace(/<[^>]*>/g, " ");

	describe("a name that exists but whose access does not admit the client is a 403, not the 404", () => {
		const build = (routes: GatewayRoute[]) =>
			buildCaddyConfig({ ...base, routes });
		/** The refusal route of one host, or undefined. */
		const refusalOf = (config: unknown, label: string) =>
			internal(config).routes.find(
				(r) =>
					r.match?.[0]?.host?.[0] === `${label}.lab.example.net` &&
					r.handle[0].handler === "subroute" &&
					r.handle[0].routes[0].handle[0].status_code === 403,
			);

		test("a name open to anyone has no refusal; every other access has one, after all the app routes and before the 404", () => {
			const config = build([
				route("open"),
				route("lan", { access: { kind: "lan" } }),
				route("tn", { access: { kind: "tailnet" } }),
				route("net", { access: { kind: "cidrs", cidrs: ["10.1.0.0/16"] } }),
			]);
			expect(refusalOf(config, "open")).toBeUndefined();
			for (const label of ["lan", "tn", "net"])
				expect(refusalOf(config, label), label).toBeDefined();
			const routes = internal(config).routes;
			const first = routes.findIndex((r) => r.handle[0].handler === "subroute");
			// panel + four app routes first; then the three refusals; then the two 404 routes
			expect(first).toBe(5);
			expect(routes).toHaveLength(5 + 3 + 2);
			// a refusal matches the host only: it is reached when the app route above it (host + remote_ip) did not match
			expect(refusalOf(config, "lan")?.match).toEqual([
				{ host: ["lan.lab.example.net"] },
			]);
			const appRoute = (label: string) =>
				routes.find(
					(r) => r.match?.[0]?.host?.[0] === `${label}.lab.example.net`,
				);
			expect(appRoute("open")?.match[0].remote_ip).toBeUndefined();
			expect(appRoute("lan")?.match[0].remote_ip).toEqual({
				ranges: ["192.168.1.0/24"],
			});
		});

		test("inside a refusal: Tailscale, the LAN, another private network, any other network; each a page for a browser and a plain text", () => {
			const config = build([route("lan", { access: { kind: "lan" } })]);
			const sub = refusalOf(config, "lan")?.handle[0].routes as Route[];
			expect(sub).toHaveLength(8);
			const ranges = (i: number) => sub[i]?.match?.[0]?.remote_ip?.ranges;
			expect([0, 2, 4, 6].map(ranges)).toEqual([
				["100.64.0.0/10"],
				["192.168.1.0/24"],
				["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"],
				undefined,
			]);
			// the text of a client comes right after its page and matches the same network
			for (const i of [1, 3, 5, 7]) expect(ranges(i)).toEqual(ranges(i - 1));
			// the HTML one first: it needs the Accept header (in any case); the text one after it does not
			expect(
				sub.map((r) => Boolean(r.match?.[0]?.header_regexp?.Accept)),
			).toEqual([true, false, true, false, true, false, true, false]);
			for (const r of sub) {
				expect(r.handle[0].status_code).toBe(403);
				expect(r.terminal).toBe(true);
			}
			expect(text(sub[0] as Route)).toContain(
				"This request came over Tailscale",
			);
			expect(text(sub[2] as Route)).toContain("This request came from the LAN");
			expect(text(sub[4] as Route)).toContain("from another private network");
			expect(text(sub[6] as Route)).toContain("from another network");
			// the plain text of the Tailscale client says what to do, first
			const plain = sub[1]?.handle[0].body as string;
			expect(plain).toContain("lan.lab.example.net");
			expect(plain).toContain("only open to certain networks");
			expect(plain).toContain("came over Tailscale");
			expect(plain).toContain("Change this name's access in neod.");
			expect(plain).toContain("Or connect from a network the name allows.");
			expect(plain).toContain("DNS points at the NUC's Tailscale address");
			expect(sub[1]?.handle[0].headers["Content-Type"]).toEqual([
				"text/plain; charset=utf-8",
			]);
		});

		test("a client on the LAN that a Tailscale-only name refuses is told it came from the LAN", () => {
			const config = build([route("tn", { access: { kind: "tailnet" } })]);
			const sub = refusalOf(config, "tn")?.handle[0].routes as Route[];
			const lan = sub.find(
				(r) =>
					r.match?.[0]?.remote_ip?.ranges?.[0] === "192.168.1.0/24" &&
					r.match[0].header_regexp,
			);
			expect(text(lan as Route)).toContain("This request came from the LAN");
			expect(text(lan as Route)).not.toContain("another private network");
		});

		test("without a known LAN network there is no LAN kind: such a client is another private network", () => {
			const config = buildCaddyConfig({
				...base,
				lanCidr: null,
				routes: [route("tn", { access: { kind: "tailnet" } })],
			});
			const sub = refusalOf(config, "tn")?.handle[0].routes as Route[];
			expect(sub).toHaveLength(6);
			expect(JSON.stringify(sub)).not.toContain("from the LAN");
		});

		test("every access kind and every kind of owner gets the same page: neither says who may open it nor what is behind it", () => {
			const config = build([
				route("lan", { access: { kind: "lan" } }),
				route("tn", { access: { kind: "tailnet" } }),
				route("vm", {
					access: { kind: "lan" },
					owner: {
						kind: "machine",
						uuid: "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a61",
					},
				}),
				route("net", { access: { kind: "cidrs", cidrs: ["10.1.0.0/16"] } }),
			]);
			const page = (label: string) =>
				text((refusalOf(config, label)?.handle[0].routes ?? [])[0] as Route)
					.replace(`${label}.lab.example.net`, "HOST")
					.replace(/\s+/g, " ");
			const first = page("lan");
			for (const label of ["tn", "vm", "net"])
				expect(page(label), label).toBe(first);
			expect(first).not.toMatch(
				/LAN devices|devices on Tailscale|allowed|stack|machine|VM/i,
			);
		});

		test("a refusal never shows an upstream address, the LAN's network or a client address", () => {
			const config = build([
				route("lan", {
					access: { kind: "lan" },
					upstream: upstream({ host: "192.168.1.77", port: 4321 }),
				}),
			]);
			// what the client reads: the bodies (the matchers name the LAN's network, for Caddy, not for the client)
			const bodies = bodiesOf(refusalOf(config, "lan")).join("\n");
			for (const never of [
				"192.168.1.77",
				"4321",
				"192.168.1.0/24",
				"client_ip",
			])
				expect(bodies, never).not.toContain(never);
		});

		test("the page is escaped, small and self-contained: no braces, no script, no external asset", () => {
			const config = build([route("lan", { access: { kind: "lan" } })]);
			const bodies = bodiesOf(refusalOf(config, "lan"));
			expect(bodies).toHaveLength(8);
			for (const body of bodies) {
				expect(body).not.toMatch(/[{}]/);
				expect(body).not.toContain("<script");
				expect(body).not.toContain("<style");
				expect(body).not.toMatch(/(src|href)=|https?:\/\/|@import|url\(/i);
				expect(body.length).toBeLessThan(4000);
			}
			const html = bodies.filter((b) => b.startsWith("<!doctype html>"));
			expect(html).toHaveLength(4);
			for (const body of html) {
				expect(body).toContain("light-dark(");
				expect(body).toContain('<html lang="en"');
			}
			// the CSP of the HTML answer: styles by attribute only, framed by the panel only
			const sub = refusalOf(config, "lan")?.handle[0].routes as Route[];
			expect(sub[0]?.handle[0].headers["Content-Security-Policy"]).toEqual([
				"default-src 'none'; style-src-attr 'unsafe-inline'; frame-ancestors https://neo.lab.example.net",
			]);
		});
	});

	describe("the 404 and the page for an app that does not answer", () => {
		test("the HTML variant of the 404 is served only for a host that needs no escaping; any other host gets the plain text", () => {
			const config = buildCaddyConfig(base);
			const routes = internal(config).routes;
			const page = routes.at(-2) as Route;
			expect(page.match[0].expression).toBe(
				"{http.request.host}.matches('^[a-z0-9.-]+$')",
			);
			expect(routes.at(-1)?.match).toBeUndefined();
		});

		test("both servers answer 502, 503 and 504 with a page that keeps the status, and never name the upstream", () => {
			const config = buildCaddyConfig({
				...base,
				routes: [route("a", { upstream: upstream({ host: "192.168.1.77" }) })],
				tunnel: {
					port: 8444,
					ingressPort: 8091,
					hooksHostname: null,
					panelHostname: null,
					routes: [],
				},
			});
			for (const server of [
				servers(config).internal,
				servers(config).tunnel,
			] as Array<{ errors: { routes: Route[] } }>) {
				// the app's page is the last pair
				const [page, plain] = server.errors.routes.slice(-2) as [Route, Route];
				expect(page.match[0].expression).toBe(
					"{http.error.status_code} in [502, 503, 504] && {http.request.host}.matches('^[a-z0-9.-]+$')",
				);
				expect(plain.match[0].expression).toBe(
					"{http.error.status_code} in [502, 503, 504]",
				);
				expect(page.match[0].header_regexp.Accept.pattern).toBe(
					"(?i)text/html",
				);
				expect(plain.match[0].header_regexp).toBeUndefined();
				for (const r of [page, plain])
					expect(r.handle[0].status_code).toBe("{http.error.status_code}");
				expect(page.handle[0].body).toContain("The app is not answering");
				expect(plain.handle[0].body).toBe(
					"The app behind this name is not answering",
				);
				expect(JSON.stringify(server.errors)).not.toContain("192.168.1.77");
			}
		});

		test("a failure of neod's sign-in check is its own page, before the app's, on the internal server only", () => {
			const socket = "/run/neo/svc-auth.sock";
			const config = buildCaddyConfig({
				...base,
				routes: [route("a")],
				tunnel: {
					port: 8444,
					ingressPort: 8091,
					hooksHostname: null,
					panelHostname: null,
					routes: [],
				},
			});
			const errors = internal(config).errors.routes;
			expect(errors).toHaveLength(4);
			const [page, plain] = errors as [Route, Route];
			expect(page.match[0].expression).toBe(
				`{http.error.status_code} in [502, 503, 504] && {http.reverse_proxy.upstream.hostport} == '${socket}' && {http.request.host}.matches('^[a-z0-9.-]+$')`,
			);
			expect(plain.match[0].expression).toBe(
				`{http.error.status_code} in [502, 503, 504] && {http.reverse_proxy.upstream.hostport} == '${socket}'`,
			);
			expect(page.handle[0].status_code).toBe("{http.error.status_code}");
			expect(text(page)).toContain("neod&#39;s sign-in is unavailable");
			expect(text(page)).not.toContain("not answering");
			expect(plain.handle[0].body).toBe("neod's sign-in is unavailable");
			// the tunnel has no sign-in check: only the app's pair
			expect(servers(config).tunnel.errors.routes).toHaveLength(2);
			// the socket is the one the gateway was given
			const other = buildCaddyConfig({
				...base,
				svcAuthSocket: "/run/other/auth.sock",
			});
			expect(JSON.stringify(internal(other).errors)).toContain(
				"== '/run/other/auth.sock'",
			);
			expect(() =>
				assertNoPlaceholders(
					other,
					caddyPlaceholders(DEFAULT_TOKEN_FILE, "/run/other/auth.sock"),
				),
			).not.toThrow();
			// and the guard of another socket refuses it
			expect(() => assertNoPlaceholders(other, CADDY_PLACEHOLDERS)).toThrow();
		});

		test("the tunnel's pages are framed by nobody, the internal ones by the panel", () => {
			const config = buildCaddyConfig({
				...base,
				tunnel: {
					port: 8444,
					ingressPort: 8091,
					hooksHostname: null,
					panelHostname: null,
					routes: [],
				},
			});
			const csp = (routes: Route[]) =>
				routes[0]?.handle[0].headers["Content-Security-Policy"][0];
			expect(csp(servers(config).tunnel.routes)).toContain(
				"frame-ancestors 'none'",
			);
			expect(csp(internal(config).routes.slice(-2))).toContain(
				"frame-ancestors https://neo.lab.example.net",
			);
		});
	});

	describe("the placeholder guard", () => {
		const withTunnel = (over: Partial<CaddyInput> = {}) =>
			buildCaddyConfig({
				...base,
				routes: [route("lan", { access: { kind: "lan" } })],
				tunnel: {
					port: 8444,
					ingressPort: 8091,
					hooksHostname: null,
					panelHostname: null,
					routes: [],
				},
				...over,
			});

		test("lets the pages through at their places: the host and the status in the fixed bodies", () => {
			expect(() =>
				assertNoPlaceholders(withTunnel(), CADDY_PLACEHOLDERS),
			).not.toThrow();
		});

		test("refuses any other brace or placeholder in a page, and a page body moved to another place", () => {
			const evil = (mutate: (config: any) => void) => {
				const config = withTunnel();
				mutate(config);
				return () => assertNoPlaceholders(config, CADDY_PLACEHOLDERS);
			};
			// a placeholder added to a body
			expect(
				evil((c) => {
					const page = servers(c).internal.routes.at(-2);
					page.handle[0].body += "{env.HOME}";
				}),
			).toThrow();
			// a body that is not one of the pages, with the allowed placeholder in it
			expect(
				evil((c) => {
					const page = servers(c).internal.routes.at(-2);
					page.handle[0].body = "<p>{http.request.host}</p>";
				}),
			).toThrow();
			// the 404 page body on a reverse proxy's header, or in a place that is no response body
			expect(
				evil((c) => {
					const page = servers(c).internal.routes.at(-2);
					servers(c).internal.routes[0].handle.at(-1).headers.response = {
						set: { "X-Test": [page.handle[0].body] },
					};
				}),
			).toThrow();
			// a refusal (a literal host, no placeholder) with a brace
			expect(
				evil((c) => {
					const sub = servers(c).internal.routes.find(
						(r: Route) => r.handle[0].handler === "subroute",
					);
					sub.handle[0].routes[1].handle[0].body += "{file./etc/passwd}";
				}),
			).toThrow();
			// the status placeholder anywhere but the status of an error route
			expect(
				evil((c) => {
					servers(c).internal.routes.at(-1).handle[0].status_code =
						"{http.error.status_code}";
				}),
			).toThrow();
		});
	});
});
