import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { GatewayNames } from "@neo/shared";
import { describe, expect, test } from "vitest";
import {
	buildCaddyConfig,
	type CaddyInput,
	type CaddyTunnelInput,
	type TunnelRoute,
} from "./caddy-config.js";
import { OTHER_SPELLINGS } from "./identity-headers.js";
import { publicLeadsTo } from "./leads-to.js";
import { assertNoPlaceholders, CADDY_PLACEHOLDERS } from "./placeholders.js";

// 3.8: the `tunnel` server of the Caddy configuration. The golden file pins the whole output.

/** The long run every route's removals begin with stands in the golden files as one entry. */
const folded = (_: string, value: unknown) =>
	Array.isArray(value) && OTHER_SPELLINGS.every((name, i) => value[i] === name)
		? ["<OTHER_SPELLINGS>", ...value.slice(OTHER_SPELLINGS.length)]
		: value;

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

const tunnel: CaddyTunnelInput = {
	port: 8444,
	ingressPort: 8091,
	hooksHostname: "hooks.example.net",
	panelHostname: "neo.example.net",
	routes: [
		{
			host: "blog.example.net",
			to: {
				kind: "upstream",
				upstream: {
					host: "172.30.1.2",
					port: 8080,
					scheme: "http",
					tlsInsecure: false,
				},
			},
			pathPrefix: null,
		},
		{
			host: "hooks.example.net",
			to: { kind: "ingress" },
			pathPrefix: "/hooks/",
		},
		{ host: "neo.example.net", to: { kind: "ingress" }, pathPrefix: null },
	],
};

const base: CaddyInput = {
	names,
	listen: { lan: "192.168.1.20", tailscale: "100.64.0.7" },
	lanCidr: "192.168.1.0/24",
	panelPort: 8080,
	routes: [],
	issuer: "acme",
	acmeCa: "production",
	tokenFile: "/var/lib/neo-gateway/caddy/cf-dns-token",
	adminSocket: "unix//run/neo-caddy/admin.sock|0660",
	storageRoot: "/var/lib/neo-caddy/data",
	tunnel,
};

type Servers = Record<string, Record<string, unknown>>;
const serversOf = (config: unknown): Servers =>
	(config as { apps: { http: { servers: Servers } } }).apps.http.servers;

const routesOf = <R>(servers: Servers, name: string): R[] =>
	(servers[name]?.routes ?? []) as R[];

describe("the tunnel server", () => {
	test("golden: public routes, the hooks path, the panel and the 404", () => {
		golden("tunnel.json", buildCaddyConfig(base));
	});

	test("it listens on 127.0.0.1 only and trusts Cf-Connecting-Ip there and nowhere else", () => {
		const servers = serversOf(buildCaddyConfig(base));
		expect(servers.tunnel?.listen).toEqual(["127.0.0.1:8444"]);
		expect(servers.tunnel?.trusted_proxies).toEqual({
			source: "static",
			ranges: ["127.0.0.1/32", "::1/128"],
		});
		expect(servers.tunnel?.client_ip_headers).toEqual(["Cf-Connecting-Ip"]);
		expect(servers.tunnel?.automatic_https).toEqual({ disable: true });
		expect(servers.internal?.trusted_proxies).toBeUndefined();
		expect(servers.internal?.client_ip_headers).toBeUndefined();
		expect(JSON.stringify(servers.internal)).not.toContain("127.0.0.1:8444");
	});

	test("every tunnel route sets X-Neo-Listener tunnel and the client address itself", () => {
		const routes = (serversOf(buildCaddyConfig(base)).tunnel?.routes ?? []) as {
			handle: { handler: string; headers?: { request: { set: unknown } } }[];
		}[];
		// ahead of the proxy: the removal of the visitor's identity headers, and on the panel the https rule
		const proxied = routes.filter(
			(r) => r.handle.at(-1)?.handler === "reverse_proxy",
		);
		expect(proxied).toHaveLength(3);
		// a client-sent X-Forwarded-Host or -Proto is never passed on to the app (cloudflared is a trusted proxy for Caddy)
		for (const r of proxied)
			expect(r.handle.at(-1)?.headers?.request.set).toEqual({
				"X-Neo-Listener": ["tunnel"],
				"X-Forwarded-For": ["{http.vars.client_ip}"],
				"X-Forwarded-Proto": ["https"],
				"X-Forwarded-Host": ["{http.request.host}"],
			});
		// the last route is the 404
		expect(routes.at(-1)?.handle[0]).toMatchObject({
			handler: "static_response",
			status_code: 404,
		});
	});

	test("a checked public name says to neod what its route was built for", () => {
		const upstream = {
			host: "172.30.1.2",
			port: 8080,
			scheme: "http" as const,
			tlsInsecure: false,
		};
		const checked: CaddyInput = {
			...base,
			appLogin: { socket: "/run/neo/app-login.sock" },
			tunnel: {
				...tunnel,
				routes: [
					{
						host: "blog.example.net",
						to: { kind: "upstream", upstream },
						pathPrefix: null,
						cloudflareAccess: true,
						check: { tellApp: false },
					},
				],
			},
		};
		const config = (input: CaddyInput) =>
			JSON.stringify(serversOf(buildCaddyConfig(input)).tunnel);
		expect(
			config({ ...checked, publicIdOf: (host) => `id-of-${host}` }),
		).toContain(
			`"X-Neo-Leads-To":["${publicLeadsTo("id-of-blog.example.net", upstream)}"]`,
		);
		// without an id to say, whatever a visitor sent under the name is taken off the question
		const without = config(checked);
		expect(without).not.toContain('"X-Neo-Leads-To":[');
		expect(without).toContain('"delete":["X-Neo-Leads-To"]');
	});

	test("the internal server never serves a public name and the tunnel never an internal one", () => {
		const config = buildCaddyConfig({
			...base,
			routes: [
				{
					id: "abcdefghijkl",
					label: "blog",
					listener: "internal",
					owner: { kind: "stack", id: "abc" },
					upstream: {
						host: "172.30.1.2",
						port: 8080,
						scheme: "http",
						tlsInsecure: false,
					},
					access: { kind: "any" },
					auth: "none",
					createdAt: 1,
					updatedAt: 1,
				},
			],
		});
		const servers = serversOf(config);
		expect(JSON.stringify(servers.internal)).toContain("blog.lab.example.net");
		expect(JSON.stringify(servers.internal)).not.toContain("blog.example.net");
		expect(JSON.stringify(servers.tunnel)).not.toContain("lab.example.net");
	});

	test("without a tunnel input there is no tunnel server, also without a listen address", () => {
		const { tunnel: _gone, ...none } = base;
		expect(serversOf(buildCaddyConfig(none)).tunnel).toBeUndefined();
		const only = buildCaddyConfig({
			...none,
			listen: { lan: null, tailscale: null },
			tunnel,
		});
		expect(Object.keys(serversOf(only))).toEqual(["tunnel"]);
	});

	test("an internal name or the zone itself as a tunnel host throws", () => {
		for (const host of [
			"blog.lab.example.net",
			"lab.example.net",
			"a.b.lab.example.net",
		])
			expect(() =>
				buildCaddyConfig({
					...base,
					tunnel: {
						...tunnel,
						routes: [
							{
								host,
								to: { kind: "ingress" },
								pathPrefix: null,
							},
						],
						panelHostname: host,
					},
				}),
			).toThrow(/below the internal zone/);
	});

	test("an ingress route on a stack hostname throws", () => {
		expect(() =>
			buildCaddyConfig({
				...base,
				tunnel: {
					...tunnel,
					routes: [
						{
							host: "blog.example.net",
							to: { kind: "ingress" },
							pathPrefix: null,
						},
					],
				},
			}),
		).toThrow(/neither the hooks nor the panel/);
	});

	test("hostile names, ports and duplicates throw", () => {
		const route = (host: string) => ({
			host,
			to: { kind: "ingress" as const },
			pathPrefix: null,
		});
		for (const host of [
			"BLOG.example.net",
			"a b.example.net",
			"blog.example.net/x",
			"x{http.vars.host}.example.net",
			"trash",
		])
			expect(() =>
				buildCaddyConfig({
					...base,
					tunnel: { ...tunnel, panelHostname: host, routes: [route(host)] },
				}),
			).toThrow(/tunnel host name/);
		expect(() =>
			buildCaddyConfig({ ...base, tunnel: { ...tunnel, port: 0 } }),
		).toThrow(/tunnel port/);
		expect(() =>
			buildCaddyConfig({ ...base, tunnel: { ...tunnel, ingressPort: 70000 } }),
		).toThrow(/ingress port/);
		expect(() =>
			buildCaddyConfig({
				...base,
				tunnel: {
					...tunnel,
					routes: [route("neo.example.net"), route("neo.example.net")],
				},
			}),
		).toThrow(/twice/);
	});

	test("an https upstream on the tunnel gets the same transport as on the internal server (strict with a server name, or tlsInsecure)", () => {
		const cases = [
			{ scheme: "https" as const, tlsInsecure: false, serverName: undefined },
			{
				scheme: "https" as const,
				tlsInsecure: false,
				serverName: "nas.example.com",
			},
			{
				scheme: "https" as const,
				tlsInsecure: true,
				serverName: "nas.example.com",
			},
		];
		type Route = { handle: { transport?: unknown }[] };
		for (const c of cases) {
			const upstream = { host: "192.168.1.50", port: 8006, ...c };
			const config = buildCaddyConfig({
				...base,
				routes: [
					{
						id: "abcdefghijkl",
						label: "pve",
						listener: "internal",
						owner: { kind: "stack", id: "pve" },
						upstream,
						access: { kind: "any" },
						auth: "none",
						createdAt: 1,
						updatedAt: 1,
					},
				],
				tunnel: {
					...tunnel,
					routes: [
						{
							host: "pve.example.net",
							to: { kind: "upstream", upstream },
							pathPrefix: null,
						},
					],
				},
			});
			const servers = serversOf(config);
			const inner = routesOf<Route>(servers, "internal")
				.find((r) => JSON.stringify(r).includes("pve.lab.example.net"))
				?.handle.find((h) => h.transport !== undefined)?.transport;
			const outer = routesOf<Route>(servers, "tunnel")[0]?.handle[1]?.transport;
			expect(outer).toBeDefined();
			expect(outer).toEqual(inner);
			expect(outer).toEqual({
				protocol: "http",
				tls: c.tlsInsecure
					? { insecure_skip_verify: true }
					: c.serverName
						? { server_name: c.serverName }
						: {},
			});
		}
	});

	test("an http upstream on the tunnel has no transport, and a bad server name is refused there too", () => {
		const route = (upstream: object) => ({
			host: "pve.example.net",
			to: { kind: "upstream" as const, upstream: upstream as never },
			pathPrefix: null,
		});
		const http = buildCaddyConfig({
			...base,
			tunnel: {
				...tunnel,
				routes: [
					route({
						host: "172.30.1.2",
						port: 80,
						scheme: "http",
						tlsInsecure: false,
					}),
				],
			},
		});
		expect(
			routesOf<{ handle: object[] }>(serversOf(http), "tunnel")[0]?.handle[1],
		).not.toHaveProperty("transport");
		expect(() =>
			buildCaddyConfig({
				...base,
				tunnel: {
					...tunnel,
					routes: [
						route({
							host: "172.30.1.2",
							port: 443,
							scheme: "https",
							tlsInsecure: false,
							serverName: "{env.HOME}",
						}),
					],
				},
			}),
		).toThrow(/not built/);
	});

	test("{http.request.host} is allowed as X-Forwarded-Host on the tunnel server only", () => {
		const config = JSON.parse(JSON.stringify(buildCaddyConfig(base)));
		expect(() =>
			assertNoPlaceholders(config, CADDY_PLACEHOLDERS),
		).not.toThrow();
		const other = JSON.parse(JSON.stringify(config));
		other.apps.http.servers.tunnel.routes[0].handle[1].headers.request.set[
			"X-Forwarded-Server"
		] = ["{http.request.host}"];
		expect(() => assertNoPlaceholders(other, CADDY_PLACEHOLDERS)).toThrow();
		const moved = JSON.parse(JSON.stringify(config));
		moved.apps.http.servers.internal = {
			routes: [
				{ handle: [moved.apps.http.servers.tunnel.routes[0].handle[1]] },
			],
		};
		expect(() => assertNoPlaceholders(moved, CADDY_PLACEHOLDERS)).toThrow();
	});

	test("the placeholder allow-list still passes with the tunnel server, and a foreign placeholder in a tunnel header does not", () => {
		const config = buildCaddyConfig(base);
		expect(() =>
			assertNoPlaceholders(config, CADDY_PLACEHOLDERS),
		).not.toThrow();
		const tampered = JSON.parse(JSON.stringify(config));
		tampered.apps.http.servers.tunnel.routes[0].handle[1].headers.request.set[
			"X-Evil"
		] = ["{env.NEO_SECRET}"];
		expect(() => assertNoPlaceholders(tampered, CADDY_PLACEHOLDERS)).toThrow();
	});
});

describe("the public name of the sign-in", () => {
	const HOST = "signin.example.net";
	const SOCKET = "/run/neo-signin-public.sock";
	const route: TunnelRoute = {
		host: HOST,
		to: { kind: "signin" },
		pathPrefix: null,
	};
	const withSignIn: CaddyTunnelInput = {
		...tunnel,
		signinHostname: HOST,
		signinSocket: SOCKET,
		routes: [...tunnel.routes, route],
	};
	const input: CaddyInput = { ...base, tunnel: withSignIn };

	type Route = {
		match?: { host?: string[]; path?: string[] }[];
		handle: {
			handler: string;
			upstreams?: { dial: string }[];
			headers?: { request: { set: unknown } };
			request?: { delete?: string[] };
		}[];
	};
	const routes = (config: unknown) =>
		(serversOf(config).tunnel?.routes ?? []) as Route[];
	const own = () =>
		routes(buildCaddyConfig(input)).find(
			(r) => r.match?.[0]?.host?.[0] === HOST,
		);
	const build = (over: Partial<CaddyTunnelInput>) => () =>
		buildCaddyConfig({ ...base, tunnel: { ...withSignIn, ...over } });

	test("golden: the sign-in name next to the others", () => {
		golden("tunnel-signin.json", buildCaddyConfig(input));
	});

	test("the route reaches the sign-in socket and nothing else, and only that name does", () => {
		const toSocket = routes(buildCaddyConfig(input)).filter((r) =>
			r.handle.some((h) => h.upstreams?.[0]?.dial === `unix/${SOCKET}`),
		);
		expect(toSocket.map((r) => r.match?.[0]?.host?.[0])).toEqual([HOST]);
		expect(own()?.match).toEqual([{ host: [HOST] }]);
		expect(own()?.handle.flatMap((h) => h.upstreams ?? [])).toEqual([
			{ dial: `unix/${SOCKET}` },
		]);
		expect(own()?.handle.at(-1)?.headers?.request.set).toEqual({
			"X-Neo-Listener": ["tunnel"],
			"X-Forwarded-For": ["{http.vars.client_ip}"],
			"X-Forwarded-Proto": ["https"],
			"X-Forwarded-Host": ["{http.request.host}"],
		});
	});

	test("what a visitor says about who they are is taken off", () => {
		const taken = own()?.handle.flatMap((h) => h.request?.delete ?? []);
		expect(taken).toEqual(
			expect.arrayContaining(["Remote-User", "X-Neo-*", "Cf-Access-*"]),
		);
		// an app sends its secret there
		expect(taken).not.toContain("Authorization");
	});

	test("without the name there is no such route and no socket in the configuration", () => {
		const text = JSON.stringify(buildCaddyConfig(base));
		expect(text).not.toContain("neo-signin");
		expect(text).not.toContain("signin.");
	});

	test("the name on another route, or another name on this socket, is refused", () => {
		for (const to of [
			{ kind: "ingress" },
			{ kind: "drop" },
			{
				kind: "upstream",
				upstream: {
					host: "172.30.1.2",
					port: 80,
					scheme: "http",
					tlsInsecure: false,
				},
			},
		] as TunnelRoute["to"][])
			expect(
				build({ routes: [{ host: HOST, to, pathPrefix: null }] }),
			).toThrow();
		expect(build({ routes: [{ ...route, host: "blog.example.net" }] })).toThrow(
			/not the sign-in hostname/,
		);
		expect(build({ signinHostname: null })).toThrow(/not the sign-in hostname/);
	});

	test("a bad socket, a path limit and a name below the internal zone throw", () => {
		for (const signinSocket of [
			undefined,
			"127.0.0.1:8460",
			"run/neo-signin-public.sock",
			"/run/../etc/neo.sock",
			"/run/{env.X}.sock",
		])
			expect(build({ signinSocket })).toThrow(/sign-in socket/);
		expect(build({ routes: [{ ...route, pathPrefix: "/hooks/" }] })).toThrow(
			/sign-in socket/,
		);
		const zone = `signin.${base.names?.sub}.${base.names?.base}`;
		expect(
			build({ signinHostname: zone, routes: [{ ...route, host: zone }] }),
		).toThrow(/below the internal zone/);
	});
});

describe("neod Drop's public name", () => {
	const withDrop: CaddyTunnelInput = {
		...tunnel,
		dropHostname: "drop.example.net",
		dropSocket: "/run/neo-drop-public.sock",
		routes: [
			...tunnel.routes,
			{ host: "drop.example.net", to: { kind: "drop" }, pathPrefix: null },
		],
	};
	const input: CaddyInput = { ...base, tunnel: withDrop };

	type Route = {
		match?: { host?: string[]; path?: string[] }[];
		handle: {
			handler: string;
			upstreams?: { dial: string }[];
			headers?: { request: { set: unknown } };
		}[];
	};
	const routes = (config: unknown) =>
		(serversOf(config).tunnel?.routes ?? []) as Route[];

	test("golden: the Drop name next to the others", () => {
		golden("tunnel-drop.json", buildCaddyConfig(input));
	});

	test("the Drop host goes to neo-drop-public's socket, and only that host does", () => {
		const dials = (host: string) =>
			routes(buildCaddyConfig(input))
				.filter((r) => r.match?.[0]?.host?.[0] === host)
				.flatMap((r) => r.handle.flatMap((h) => h.upstreams?.[0]?.dial ?? []));
		expect(dials("drop.example.net")).toEqual([
			"unix//run/neo-drop-public.sock",
		]);
		expect(dials("neo.example.net")).toEqual(["127.0.0.1:8091"]);
		expect(dials("hooks.example.net")).toEqual(["127.0.0.1:8091"]);
		expect(dials("blog.example.net")).toEqual(["172.30.1.2:8080"]);
		// nothing but the Drop host reaches the Drop socket
		const toDrop = routes(buildCaddyConfig(input)).filter((r) =>
			r.handle.some(
				(h) => h.upstreams?.[0]?.dial === "unix//run/neo-drop-public.sock",
			),
		);
		expect(toDrop.map((r) => r.match?.[0]?.host?.[0])).toEqual([
			"drop.example.net",
		]);
	});

	test("the Drop route sets the listener and the client address itself, with no path limit", () => {
		const route = routes(buildCaddyConfig(input)).find(
			(r) => r.match?.[0]?.host?.[0] === "drop.example.net",
		);
		expect(route?.match?.[0]?.path).toBeUndefined();
		expect(route?.handle[1]?.headers?.request.set).toEqual({
			"X-Neo-Listener": ["tunnel"],
			"X-Forwarded-For": ["{http.vars.client_ip}"],
			"X-Forwarded-Proto": ["https"],
			"X-Forwarded-Host": ["{http.request.host}"],
		});
	});

	test("without a Drop name there is no Drop route and no Drop socket in the configuration", () => {
		const text = JSON.stringify(buildCaddyConfig(base));
		expect(text).not.toContain("neo-drop-public");
		expect(text).not.toContain("drop.");
	});

	test("the Drop name never goes to the ingress or a stack, and the Drop route needs the Drop name", () => {
		const drop = { host: "drop.example.net", pathPrefix: null } as const;
		// the Drop hostname on an ingress route (the panel's listener)
		expect(() =>
			buildCaddyConfig({
				...base,
				tunnel: {
					...withDrop,
					routes: [{ ...drop, to: { kind: "ingress" } }],
				},
			}),
		).toThrow();
		// on a stack's upstream
		expect(() =>
			buildCaddyConfig({
				...base,
				tunnel: {
					...withDrop,
					routes: [
						{
							...drop,
							to: {
								kind: "upstream",
								upstream: {
									host: "172.30.1.2",
									port: 80,
									scheme: "http",
									tlsInsecure: false,
								},
							},
						},
					],
				},
			}),
		).toThrow();
		// a Drop route for another name than the Drop hostname
		expect(() =>
			buildCaddyConfig({
				...base,
				tunnel: {
					...withDrop,
					routes: [
						{
							host: "blog.example.net",
							to: { kind: "drop" },
							pathPrefix: null,
						},
					],
				},
			}),
		).toThrow(/not the Drop hostname/);
	});

	test("a bad Drop socket (a port, a relative path, a dot-dot, another file name) and a path limit throw", () => {
		for (const dropSocket of [
			undefined,
			"8460",
			"127.0.0.1:8460",
			"run/neo-drop-public.sock",
			"/run/../etc/neo.sock",
			"/run/neo-drop-public.txt",
			"/run/neo drop.sock",
			"/run/{env.X}.sock",
		]) {
			expect(() =>
				buildCaddyConfig({ ...base, tunnel: { ...withDrop, dropSocket } }),
			).toThrow(/Drop socket/);
		}
		expect(() =>
			buildCaddyConfig({
				...base,
				tunnel: {
					...withDrop,
					routes: [
						{
							host: "drop.example.net",
							to: { kind: "drop" },
							pathPrefix: "/hooks/",
						},
					],
				},
			}),
		).toThrow(/Drop socket/);
	});

	test("a Drop name below the internal zone throws like every public name", () => {
		expect(() =>
			buildCaddyConfig({
				...base,
				tunnel: {
					...withDrop,
					dropHostname: "drop.lab.example.net",
					routes: [
						{
							host: "drop.lab.example.net",
							to: { kind: "drop" },
							pathPrefix: null,
						},
					],
				},
			}),
		).toThrow(/below the internal zone/);
	});

	test("the placeholder allow-list passes with the Drop route", () => {
		expect(() =>
			assertNoPlaceholders(buildCaddyConfig(input), CADDY_PLACEHOLDERS),
		).not.toThrow();
	});
});
