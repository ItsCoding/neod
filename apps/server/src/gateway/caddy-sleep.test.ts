import { GatewayNames, type GatewayRoute } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { buildCaddyConfig, type CaddyInput } from "./caddy-config.js";
import type { SleepInput, SleepRoute } from "./caddy-sleep.js";
import {
	assertNoPlaceholders,
	caddyPlaceholders,
	DEFAULT_TOKEN_FILE,
} from "./placeholders.js";

const names = GatewayNames.parse({ base: "example.net", sub: "lab" });

const route = (
	label: string,
	over: Partial<GatewayRoute> = {},
): GatewayRoute => ({
	id: label.padEnd(12, "0").slice(0, 12),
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
	auth: "none",
	createdAt: 1,
	updatedAt: 1,
	...over,
});

const secure = route("secure", { auth: "neo", access: { kind: "lan" } });
const open = route("open", { access: { kind: "tailnet" } });
const plain = route("plain");

const input: CaddyInput = {
	names,
	listen: { lan: "192.168.1.20", tailscale: "100.64.0.7" },
	lanCidr: "192.168.1.0/24",
	panelPort: 8080,
	routes: [secure, open, plain],
	issuer: "acme",
	acmeCa: "production",
	tokenFile: DEFAULT_TOKEN_FILE,
	adminSocket: "unix//run/neo-caddy/admin.sock|0660",
	storageRoot: "/var/lib/neo-caddy/data",
	tunnel: {
		port: 8444,
		ingressPort: 8445,
		hooksHostname: null,
		panelHostname: null,
		routes: [
			{
				host: "app.example.com",
				to: {
					kind: "upstream",
					upstream: {
						host: "172.30.0.5",
						port: 80,
						scheme: "http",
						tlsInsecure: false,
					},
				},
				pathPrefix: null,
			},
		],
	},
};

const sleep = (over: Partial<SleepRoute> = {}): SleepInput => ({
	wakerSocket: "/var/lib/neo-gateway/caddy/stack-wake.sock",
	logPort: 8097,
	heartbeatSocket: "/run/neo-caddy/heartbeat.sock",
	markerDir: "/var/lib/neo-gateway/caddy/sleep",
	routes: new Map<string, SleepRoute>([
		[
			`private:${secure.id}`,
			{ slot: "private:s", tier: "internal", ignore: [], ...over },
		],
		[
			`private:${open.id}`,
			{ slot: "private:o", tier: "internal", ignore: [], ...over },
		],
		[
			"public:app.example.com",
			{ slot: "public:1", tier: "public", ignore: ["/health"], ...over },
		],
	]),
});

type Json = Record<string, any>;
const servers = (config: unknown): Json => (config as Json).apps.http.servers;
const kinds = (handlers: Json[]) => handlers.map((h) => h.handler);
const gates = (config: unknown) =>
	JSON.stringify(config).match(/X-Neo-Proceed/g)?.length ?? 0;

describe("stack sleep in the gateway configuration", () => {
	test("nothing changes without sleeping routes, byte for byte", () => {
		const none = JSON.stringify(buildCaddyConfig(input));
		expect(
			JSON.stringify(
				buildCaddyConfig({
					...input,
					sleep: { ...sleep(), routes: new Map() },
				}),
			),
		).toBe(none);
	});

	test("the gate is always in the configuration and only a marker file of the stack's route switches it on", () => {
		const config = buildCaddyConfig({ ...input, sleep: sleep() });
		const { internal } = servers(config);
		const gate = internal.routes[1].handle[3];
		expect(gate.handler).toBe("subroute");
		expect(gate.routes).toHaveLength(1);
		expect(gate.routes[0].match).toEqual([
			{
				file: {
					root: "/var/lib/neo-gateway/caddy/sleep",
					try_files: ["private-o"],
				},
			},
		]);
		expect(gates(config)).toBe(3);
	});

	test("the gate does not touch the routes: without it and the not-activity marks they are the routes of a configuration without sleep", () => {
		const plain = servers(buildCaddyConfig(input));
		const withSleep = servers(buildCaddyConfig({ ...input, sleep: sleep() }));
		const stripped = JSON.parse(
			JSON.stringify(withSleep, (_key, value) =>
				Array.isArray(value)
					? value.filter(
							(v) =>
								!(
									v?.handler === "subroute" &&
									v.routes.every(
										(r: Json) => r.match?.[0]?.file || r.handle?.[0]?.log_skip,
									)
								),
						)
					: value,
			),
		);
		expect(stripped.internal.routes).toEqual(plain.internal.routes);
		expect(stripped.tunnel.routes).toEqual(plain.tunnel.routes);
	});

	test("the gate sits after the access checks, only on opted-in routes, and never on neod's own paths", () => {
		const config = buildCaddyConfig({ ...input, sleep: sleep() });
		const { internal, tunnel } = servers(config);
		const [, openRoute, plainRoute, secureRoute] = internal.routes;
		expect(openRoute.match[0].remote_ip.ranges).toEqual(["100.64.0.0/10"]);
		expect(kinds(openRoute.handle)).toEqual([
			"headers",
			"headers",
			"subroute",
			"subroute",
			"reverse_proxy",
		]);
		expect(JSON.stringify(plainRoute)).not.toContain("neo_sleep");
		expect(kinds(plainRoute.handle)).toEqual([
			"headers",
			"headers",
			"reverse_proxy",
		]);
		const [wellKnown, app] = secureRoute.handle[1].routes;
		expect(JSON.stringify(wellKnown)).not.toContain("X-Neo-Wake");
		// auth check, neo's framing header, the not-activity marks, the gate, the app
		expect(kinds(app.handle)).toEqual([
			"reverse_proxy",
			"headers",
			"subroute",
			"subroute",
			"reverse_proxy",
		]);
		expect(app.handle[0].rewrite.uri).toBe("/check/address");
		expect(kinds(tunnel.routes[0].handle)).toEqual([
			"headers",
			"subroute",
			"subroute",
			"reverse_proxy",
		]);
		expect(gates(config)).toBe(3);
	});

	test("the gate asks neod with no body and no credentials, and overwrites what the client sent", () => {
		const gate = servers(buildCaddyConfig({ ...input, sleep: sleep() }))
			.internal.routes[1].handle[3].routes[0].handle[0];
		expect(gate.upstreams).toEqual([
			{ dial: "unix//var/lib/neo-gateway/caddy/stack-wake.sock" },
		]);
		expect(gate.rewrite.method).toBe("GET");
		expect(gate.headers.request.set["X-Neo-Wake"]).toEqual(["private:o"]);
		expect(gate.headers.request.set["X-Neo-Wake-Tier"]).toEqual(["internal"]);
		expect(gate.headers.request.delete).toEqual(
			expect.arrayContaining(["Cookie", "Authorization", "Upgrade"]),
		);
		// only an explicit 200 with neo's header continues to the app
		expect(gate.handle_response).toEqual([
			{
				match: { status_code: [200], headers: { "X-Neo-Proceed": ["1"] } },
				routes: [{ handle: [{ handler: "vars" }] }],
			},
		]);
	});

	test("opted-in names are logged to neod with time, host and status only; robots and ignored paths are skipped", () => {
		const config = buildCaddyConfig({
			...input,
			sleep: sleep(),
		}) as Json;
		const log = config.logging.logs.neo_sleep;
		expect(log.writer).toEqual({
			output: "net",
			address: "udp/127.0.0.1:8097",
			soft_start: true,
			dial_timeout: "1s",
		});
		for (const field of [
			"request>headers",
			"request>uri",
			"request>remote_ip",
			"request>remote_port",
			"request>client_ip",
			"resp_headers",
			"user_id",
		])
			expect(log.encoder.fields[field]).toEqual({ filter: "delete" });
		expect(config.logging.logs.default.exclude).toEqual([
			"http.log.access.neo_sleep",
		]);
		const { internal, tunnel, sleep_heartbeat } = servers(config);
		expect(internal.logs).toEqual({
			logger_names: {
				"open.lab.example.net": ["neo_sleep"],
				"secure.lab.example.net": ["neo_sleep"],
			},
			skip_unmapped_hosts: true,
		});
		expect(tunnel.logs.logger_names).toEqual({
			"app.example.com": ["neo_sleep"],
		});
		expect(sleep_heartbeat.listen).toEqual([
			"unix//run/neo-caddy/heartbeat.sock|0660",
		]);
		const skip = tunnel.routes[0].handle[1];
		expect(skip.routes[0].match).toEqual([
			{ path: ["/robots.txt", "/favicon.ico", "/.well-known/*", "/health"] },
		]);
		expect(skip.routes[0].handle).toEqual([
			{ handler: "vars", log_skip: true },
		]);
	});

	test("every placeholder of a sleeping configuration is allowed where the builder writes it", () => {
		expect(() =>
			assertNoPlaceholders(
				buildCaddyConfig({ ...input, sleep: sleep() }),
				caddyPlaceholders(DEFAULT_TOKEN_FILE),
			),
		).not.toThrow();
	});

	test("a marker directory or a slot that could leave its folder is refused", () => {
		for (const markerDir of ["relative", "/a/../b", "/x y"])
			expect(() =>
				buildCaddyConfig({ ...input, sleep: { ...sleep(), markerDir } }),
			).toThrow();
		expect(() =>
			buildCaddyConfig({
				...input,
				sleep: sleep({ slot: "private:../x" }),
			}),
		).toThrow();
	});

	test("an ignore path that could carry a placeholder or a matcher wildcard is refused", () => {
		for (const bad of ["/{env.HOME}", "/a*", "no-slash"])
			expect(() =>
				buildCaddyConfig({
					...input,
					sleep: sleep({ ignore: [bad] }),
				}),
			).toThrow();
	});
});
