import { GatewayNames } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { COPIED_HEADERS } from "../app-login/identity.js";
import {
	buildCaddyConfig,
	type CaddyInput,
	type TunnelRoute,
} from "./caddy-config.js";
import type { SleepInput } from "./caddy-sleep.js";
import {
	assertNoPlaceholders,
	caddyPlaceholders,
	DEFAULT_TOKEN_FILE,
} from "./placeholders.js";

// A public address behind Cloudflare Access, with sign-in to apps: neod is asked before the app, and the app gets
// Cloudflare's two headers and neod's only as neod answered them.

type Json = Record<string, any>;

const names = GatewayNames.parse({ base: "example.net", sub: "lab" });
const SOCKET = "/run/neo/svc-auth.sock";
const ALLOWED = caddyPlaceholders(
	DEFAULT_TOKEN_FILE,
	SOCKET,
	"/run/neo/app-login.sock",
);
/** What the check answers and Caddy copies to the app. */
const ANSWERED = [
	...COPIED_HEADERS,
	"Cf-Access-Jwt-Assertion",
	"Cf-Access-Authenticated-User-Email",
];

const route = (host: string, over: Partial<TunnelRoute> = {}): TunnelRoute => ({
	host,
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
	...over,
});

const others: TunnelRoute[] = [
	route("blog.example.net"),
	{
		host: "hooks.example.net",
		to: { kind: "ingress" },
		pathPrefix: "/hooks/",
		cloudflareAccess: true,
	},
	{
		host: "neo.example.net",
		to: { kind: "ingress" },
		pathPrefix: null,
		cloudflareAccess: true,
	},
];
const music = route("music.example.net", {
	cloudflareAccess: true,
	check: { tellApp: false },
});

const input = (
	routes: TunnelRoute[],
	over: Partial<CaddyInput> = {},
): CaddyInput => ({
	names,
	listen: { lan: "192.168.1.20", tailscale: null },
	lanCidr: "192.168.1.0/24",
	panelPort: 8080,
	routes: [],
	issuer: "acme",
	acmeCa: "production",
	tokenFile: "/var/lib/neo-gateway/caddy/cf-dns-token",
	adminSocket: "unix//run/neo-caddy/admin.sock|0660",
	storageRoot: "/var/lib/neo-caddy/data",
	svcAuthSocket: SOCKET,
	appLogin: { socket: "/run/neo/app-login.sock" },
	tunnel: {
		port: 8444,
		ingressPort: 8091,
		hooksHostname: "hooks.example.net",
		panelHostname: "neo.example.net",
		routes,
	},
	...over,
});

const tunnelOf = (config: unknown) =>
	(config as Json).apps.http.servers.tunnel as Json;
const at = (config: unknown, host: string) =>
	(tunnelOf(config).routes as Json[]).find(
		(r) => r.match?.[0]?.host?.[0] === host,
	) as Json;
const checked = (routes: TunnelRoute[] = [...others, music]) =>
	at(buildCaddyConfig(input(routes)), "music.example.net");

/** The subrequest of a checked route and what stands before and after it. */
function parts(r: Json) {
	const handle = r.handle as Json[];
	const ask = handle.findIndex((h) => h.rewrite?.uri === "/check/public");
	return {
		before: handle.slice(0, ask),
		ask: handle[ask] as Json,
		after: handle.slice(ask + 1),
	};
}

describe("a checked public address", () => {
	test("asks neod before anything is proxied to the app", () => {
		const { before, ask, after } = parts(checked());
		expect(before.map((h) => h.handler)).toEqual([
			"headers",
			"headers",
			"headers",
		]);
		expect(ask.handler).toBe("reverse_proxy");
		expect(ask.upstreams).toEqual([{ dial: `unix/${SOCKET}` }]);
		expect(ask.rewrite).toEqual({ method: "GET", uri: "/check/public" });
		expect(ask.headers.request.set).toEqual({
			"X-Neo-Listener": ["svc-auth"],
			"X-Forwarded-For": ["{http.vars.client_ip}"],
			"X-Forwarded-Host": ["{http.request.host}"],
			"X-Forwarded-Method": ["{http.request.method}"],
			"X-Neo-Uri": ["{http.request.uri}"],
		});
		expect(after.at(-1)?.upstreams).toEqual([{ dial: "172.30.1.2:8080" }]);
		expect(checked().terminal).toBe(true);
	});

	test("takes the e-mail Cloudflare named off the request before it asks: the check reads the pass alone", () => {
		const { before } = parts(checked());
		const gone = before.flatMap((h) => h.request.delete ?? []);
		expect(gone).toContain("Cf-Access-Authenticated-User-Email");
		expect(gone).not.toContain("Cf-Access-Jwt-Assertion");
	});

	test("goes on for a 2xx answer alone; every other answer is the visitor's", () => {
		const { ask } = parts(checked());
		expect(ask.handle_response).toHaveLength(1);
		expect(ask.handle_response[0].match).toEqual({ status_code: [2] });
	});

	test("takes everything of Cloudflare's off after the answer and then writes what neod answered", () => {
		const { ask } = parts(checked());
		const [first, ...copies] = (ask.handle_response[0].routes as Json[]).slice(
			1,
		);
		const removal = first?.handle[0] as Json;
		expect(removal.request.delete).toContain("Cf-Access-*");
		expect(removal.request.replace.Cookie).not.toEqual([]);
		expect(copies.map((c) => Object.keys(c.handle[0].request.set)[0])).toEqual(
			ANSWERED,
		);
		for (const [i, name] of ANSWERED.entries())
			expect(copies[i]?.match).toEqual([
				{ not: [{ vars: { [`{http.reverse_proxy.header.${name}}`]: [""] } }] },
			]);
	});

	test("lets no name neod writes stay listed in the visitor's Connection header", () => {
		const { before } = parts(checked());
		const rule = before.flatMap((h) => h.request.replace?.Connection ?? [])[0];
		const listed = `keep-alive, ${ANSWERED.join(", ").toLowerCase()}, x-other`;
		const pattern = new RegExp(
			(rule.search_regexp as string).replace("(?i)", ""),
			"gi",
		);
		const left = listed.replace(pattern, rule.replace);
		expect(
			left
				.split(",")
				.map((s) => s.trim())
				.filter(Boolean),
		).toEqual(["keep-alive", "x-other"]);
	});

	test("wakes a sleeping stack only for who passed, and asks the waker without what is written for the app", () => {
		const sleep: SleepInput = {
			wakerSocket: "/var/lib/neo-gateway/caddy/stack-wake.sock",
			logPort: 8097,
			heartbeatSocket: "/run/neo-caddy/heartbeat.sock",
			markerDir: "/var/lib/neo-gateway/caddy/sleep",
			routes: new Map([
				[
					"public:music.example.net",
					{ slot: "public:m", tier: "public", ignore: [] },
				],
			]),
		};
		const r = at(
			buildCaddyConfig(input([music], { sleep })),
			"music.example.net",
		);
		const { after } = parts(r);
		expect(after.length).toBeGreaterThan(1);
		const waker = JSON.stringify(after.slice(0, -1));
		expect(waker).toContain("stack-wake.sock");
		for (const name of ANSWERED) expect(waker).toContain(`"${name}"`);
	});

	test("says that neod cannot check the sign-in when its listener is down", () => {
		const errors = JSON.stringify(
			tunnelOf(buildCaddyConfig(input([music]))).errors,
		);
		expect(errors).toContain(`== '${SOCKET}'`);
		expect(errors).toContain("could not check whether you may open");
	});

	test("its logs hold neither header of Cloudflare's", () => {
		const config = buildCaddyConfig(input([music])) as Json;
		const fields = Object.keys(config.logging.logs.default.encoder.fields);
		// no header of a request or an answer is written at all
		for (const name of ["request>headers", "resp_headers", "headers"])
			expect(fields).toContain(name);
	});

	test("passes the placeholder allow-list", () => {
		expect(() =>
			assertNoPlaceholders(
				buildCaddyConfig(input([...others, music])),
				ALLOWED,
			),
		).not.toThrow();
	});
});

describe("every other public address", () => {
	const without = () => buildCaddyConfig(input(others));

	test("is served as before beside a checked one", () => {
		const config = buildCaddyConfig(input([...others, music]));
		for (const r of others)
			expect(at(config, r.host)).toEqual(at(without(), r.host));
	});

	test("with no checked name the configuration is the same as ever", () => {
		const plain = others.map((r) => ({ ...r }));
		expect(
			JSON.stringify(
				buildCaddyConfig(input([...plain, route("a.example.net")])),
			),
		).not.toContain("/check/public");
		expect(JSON.stringify(tunnelOf(without()).errors)).not.toContain(SOCKET);
		// and the list of allowed placeholders still refuses what is no checked route's
		const config = buildCaddyConfig(input([music])) as Json;
		config.apps.http.servers.tunnel.routes[0].handle.at(-1).headers.request.set[
			"X-Neo-Uri"
		] = ["{http.request.uri}x"];
		expect(() => assertNoPlaceholders(config, ALLOWED)).toThrow();
	});

	test("without the feature a name that is not told is served as before", () => {
		const off = { appLogin: undefined };
		const plain: TunnelRoute = { ...music, check: undefined };
		expect(buildCaddyConfig(input([music], off))).toEqual(
			buildCaddyConfig(input([plain], off)),
		);
	});

	test("without the feature a told name is closed", () => {
		const config = buildCaddyConfig(
			input([{ ...music, check: { tellApp: true } }], { appLogin: undefined }),
		);
		const r = at(config, "music.example.net");
		expect(r.handle).toEqual([
			{
				handler: "static_response",
				status_code: "403",
				body: "neod does not serve this address right now.",
			},
		]);
		expect(r.terminal).toBe(true);
		expect(JSON.stringify(config)).not.toContain("172.30.1.2");
	});
});
