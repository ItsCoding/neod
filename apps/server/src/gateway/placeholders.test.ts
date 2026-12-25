import { GatewayNames } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { buildCaddyConfig } from "./caddy-config.js";
import {
	assertNoPlaceholders,
	CADDY_PLACEHOLDERS,
	caddyPlaceholders,
	DEFAULT_TOKEN_FILE,
} from "./placeholders.js";

const proxy = (extra: Record<string, unknown> = {}) => ({
	handler: "reverse_proxy",
	upstreams: [{ dial: "127.0.0.1:8080" }],
	headers: {
		request: {
			set: {
				"X-Neo-Listener": ["internal"],
				"X-Forwarded-For": ["{http.vars.client_ip}"],
			},
		},
	},
	...extra,
});

const config = (handle: unknown[] = [proxy()]) => ({
	apps: {
		tls: {
			automation: {
				policies: [
					{
						issuers: [
							{
								module: "acme",
								challenges: {
									dns: {
										provider: {
											name: "cloudflare",
											api_token: `{file.${DEFAULT_TOKEN_FILE}}`,
										},
									},
								},
							},
						],
					},
				],
			},
		},
		http: { servers: { internal: { routes: [{ handle }] } } },
	},
});

describe("assertNoPlaceholders", () => {
	test("the two placeholders of the builder at their paths pass", () => {
		expect(() =>
			assertNoPlaceholders(config(), CADDY_PLACEHOLDERS),
		).not.toThrow();
	});

	test("a placeholder outside the allowed path throws, naming the path and not the value", () => {
		const bad = config([proxy({ upstreams: [{ dial: "{env.HOME}:80" }] })]);
		expect(() => assertNoPlaceholders(bad, CADDY_PLACEHOLDERS)).toThrow(
			/apps\.http\.servers\.internal\.routes\.0\.handle\.0\.upstreams\.0\.dial/,
		);
		try {
			assertNoPlaceholders(bad, CADDY_PLACEHOLDERS);
		} catch (error) {
			expect((error as Error).message).not.toContain("HOME");
		}
	});

	test("{http.vars.client_ip} is allowed only as X-Forwarded-For of a reverse_proxy", () => {
		const elsewhere = [
			// another header
			proxy({
				headers: {
					request: { set: { "X-Real-IP": ["{http.vars.client_ip}"] } },
				},
			}),
			// X-Forwarded-For of a handler that is not a reverse_proxy
			{
				handler: "headers",
				headers: {
					request: { set: { "X-Forwarded-For": ["{http.vars.client_ip}"] } },
				},
			},
			// the response side
			proxy({
				headers: {
					response: { set: { "X-Forwarded-For": ["{http.vars.client_ip}"] } },
				},
			}),
			// inside a longer string
			proxy({
				headers: {
					request: { set: { "X-Forwarded-For": ["a{http.vars.client_ip}"] } },
				},
			}),
			// the wrong placeholder at the right place
			proxy({
				headers: {
					request: {
						set: { "X-Forwarded-For": ["{http.request.header.Cookie}"] },
					},
				},
			}),
		];
		for (const handle of elsewhere) {
			expect(() =>
				assertNoPlaceholders(config([handle]), CADDY_PLACEHOLDERS),
			).toThrow();
		}
	});

	test("{file.*} is allowed only at the dns provider token, and only for the token file", () => {
		const tokenElsewhere = config();
		(
			tokenElsewhere.apps.http.servers.internal.routes[0] as { body?: string }
		).body = `{file.${DEFAULT_TOKEN_FILE}}`;
		expect(() =>
			assertNoPlaceholders(tokenElsewhere, CADDY_PLACEHOLDERS),
		).toThrow();

		const other = config();
		other.apps.tls.automation.policies[0]!
			.issuers[0]!.challenges.dns.provider.api_token = "{file./etc/shadow}";
		expect(() => assertNoPlaceholders(other, CADDY_PLACEHOLDERS)).toThrow();

		expect(() =>
			assertNoPlaceholders(config(), caddyPlaceholders("/tmp/else")),
		).toThrow();
	});

	test.each([
		["env", "{env.CF_API_TOKEN}"],
		["file", "{file./etc/passwd}"],
		["system", "{system.hostname}"],
		["a lone brace", "a { b"],
		["a closing brace", "a } b"],
		["escaped", "\\{env.X}"],
	])("%s in a value is refused anywhere", (_name, value) => {
		for (const place of [
			{ listen: value },
			{ a: [{ b: [value] }] },
			{ match: [{ host: [value] }] },
		]) {
			expect(() => assertNoPlaceholders(place, CADDY_PLACEHOLDERS)).toThrow();
		}
	});

	test("a brace in a key is refused", () => {
		expect(() =>
			assertNoPlaceholders({ "x{env.A}": 1 }, CADDY_PLACEHOLDERS),
		).toThrow();
		expect(() =>
			assertNoPlaceholders({ a: { "}": 1 } }, CADDY_PLACEHOLDERS),
		).toThrow();
	});

	test("numbers, booleans, null and plain strings pass", () => {
		expect(() =>
			assertNoPlaceholders(
				{
					a: 1,
					b: true,
					c: null,
					d: "plain",
					e: ["*.lab.example.test", "1.1.1.1"],
				},
				[],
			),
		).not.toThrow();
	});
});

describe("the copy of the signed pass", () => {
	const value = "{http.reverse_proxy.header.X-Neo-Jwt-Assertion}";
	const built = () =>
		buildCaddyConfig({
			names: GatewayNames.parse({ base: "example.net", sub: "lab" }),
			listen: { lan: "192.168.1.20", tailscale: null },
			panelPort: 8080,
			routes: [
				{
					id: "loginroute00",
					label: "immich",
					listener: "internal",
					owner: { kind: "stack", id: "immich" },
					upstream: {
						host: "192.168.1.50",
						port: 3000,
						scheme: "http",
						tlsInsecure: false,
					},
					access: { kind: "any" },
					auth: "login",
					createdAt: 1,
					updatedAt: 1,
				},
			],
			issuer: "internal",
			acmeCa: "staging",
			tokenFile: DEFAULT_TOKEN_FILE,
			adminSocket: "unix//run/neo-caddy/admin.sock|0660",
			storageRoot: "/var/lib/neo-caddy/data",
			appLogin: { socket: "/run/neo/app-login.sock" },
		});

	/** As the gateway service asks for them: the sign-in host's error page names its socket. */
	const allowed = caddyPlaceholders(
		DEFAULT_TOKEN_FILE,
		undefined,
		"/run/neo/app-login.sock",
	);

	test("is allowed where the check's answer is copied", () => {
		const made = built();
		expect(JSON.stringify(made)).toContain(value);
		expect(() => assertNoPlaceholders(made, allowed)).not.toThrow();
	});

	test("is refused anywhere else", () => {
		for (const handle of [
			proxy({
				headers: {
					request: { set: { "X-Neo-Jwt-Assertion": [value] } },
				},
			}),
			{
				handler: "headers",
				request: { set: { "X-Neo-Jwt-Assertion": [value] } },
			},
		])
			expect(() => assertNoPlaceholders(config([handle]), allowed)).toThrow();
	});
});
