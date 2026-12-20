import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type Browser,
	type BrowserContext,
	chromium,
	type Frame,
	firefox,
	type Page,
	webkit,
} from "@playwright/test";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildCaddyConfig } from "../../apps/server/src/gateway/caddy-config.js";
import {
	type AllowedPlaceholder,
	assertNoPlaceholders,
	caddyPlaceholders,
} from "../../apps/server/src/gateway/placeholders.js";
import { container, releaseTarball, root, skipRealHost } from "./helpers.js";

// Desktop view, milestone M0: the gateway forward-auth spike on the REAL Caddy of the release (spec 5.2, 5.4, 7.2 M0).
// Nothing of neo is installed. The test runs the release's Caddy, a small upstream (echoes what it received, serves a
// WebSocket, counts every request) and a stub of neo's service-auth listener (the same inputs and answers as 5.4) inside
// the dev target, loads the exact JSON of the draft golden file `apps/server/src/gateway/__golden__/desktop-forward-auth.
// draft.json` into the server shape the real builder produces, and asks through TLS. Findings:
// docs/superpowers/specs/desktop-forward-auth-spike.md.

const DIR = "/var/tmp/neo-m0";
const NODE = `${DIR}/node/bin/node`;
const CADDY = `${DIR}/caddy`;
const SCRIPTS = `${DIR}/scripts`;
const ROOT_CRT = `${DIR}/caddy-data/pki/authorities/local/root.crt`;
const ADMIN_SOCKET = `${DIR}/admin.sock`;
const UNITS = ["m0-caddy", "m0-auth", "m0-upstream"] as const;

const APP = "app.lab.example.test";
const OTHER = "other.lab.example.test";
const PLAIN = "plain.lab.example.test";
const PANEL = "https://neo.lab.example.test";
const COOKIE = "__Host-neo_svc";

const fixture = (name: string) =>
	JSON.parse(
		readFileSync(
			join(root, "apps/server/src/gateway/__golden__", name),
			"utf8",
		),
	) as Json;

// ---- running things in the dev target ---------------------------------------------------------------------------

interface Out {
	status: number;
	out: string;
	err: string;
}

function inTarget(args: string[], input?: string, timeoutMs = 60_000): Out {
	const r = spawnSync("docker", ["exec", "-i", container, ...args], {
		encoding: "utf8",
		input,
		timeout: timeoutMs,
		maxBuffer: 64 * 1024 * 1024,
	});
	return { status: r.status ?? -1, out: r.stdout, err: r.stderr };
}

function mustRun(args: string[], input?: string): string {
	const r = inTarget(args, input);
	if (r.status !== 0)
		throw new Error(`${args.join(" ")} failed (${r.status}): ${r.err}${r.out}`);
	return r.out;
}

const sh = (script: string) => mustRun(["bash", "-c", script]);

/** Copies a local file into the target. */
const copyIn = (from: string, to: string) =>
	execFileSync("docker", ["cp", from, `${container}:${to}`]);

// ---- the Caddy configuration under test -------------------------------------------------------------------------

// biome-ignore lint/suspicious/noExplicitAny: Caddy's JSON is walked and edited by hand in this spike
type Json = Record<string, any>;
type RouteInput = Parameters<typeof buildCaddyConfig>[0]["routes"][number];

const plainRoute: RouteInput = {
	id: "plain0000000",
	label: "plain",
	listener: "internal",
	owner: { kind: "stack", id: "plain" },
	upstream: {
		host: "192.168.1.50",
		port: 3000,
		scheme: "http",
		tlsInsecure: false,
	},
	access: { kind: "any" },
	// the ordinary route: no sign-in check at the gateway (a route without `auth` is `neo`'s since the Desktop view)
	auth: "none",
	createdAt: 1,
	updatedAt: 1,
};

/** The same route JSON for another host name (the second desktop-only app of the matrix). */
const withHost = (route: Json, host: string): Json => {
	const copy = structuredClone(route);
	copy.match[0].host = [host];
	return copy;
};

/**
 * The real builder's output (TLS from Caddy's own CA, strict SNI, the 404 route last) with the route(s) under test put
 * in front of the 404. Only the listen address (`127.0.0.1:443`) and the paths are the test's own.
 */
function gatewayConfig(authRoutes: Json[]): Json {
	const config = buildCaddyConfig({
		names: { base: "example.test", sub: "lab" },
		listen: { lan: "127.0.0.1", tailscale: null },
		panelPort: 8080,
		routes: [plainRoute],
		issuer: "internal",
		acmeCa: "staging",
		tokenFile: "/var/lib/neo-gateway/caddy/cf-dns-token",
		adminSocket: `unix/${ADMIN_SOCKET}`,
		storageRoot: `${DIR}/caddy-data`,
	}) as Json;
	const routes = config.apps.http.servers.internal.routes as Json[];
	// the 404 is a pair (a page for a browser, then the plain text): the routes under test go in front of both, or a request
	// that accepts text/html (every real browser) would hit the first 404 before them
	routes.splice(routes.length - 2, 0, ...authRoutes);
	return config;
}

const standardRoutes = () => {
	const draft = fixture("desktop-forward-auth.draft.json");
	return [draft, withHost(draft, OTHER)];
};

/**
 * The placeholders the draft needs beyond today's (M5 adds exactly these to placeholders.ts), each at the one place it
 * stands: routes.0 of the subroute is the well-known proxy, routes.1.handle.0 the auth subrequest, routes.1.handle.1 the app.
 */
const SUBROUTE =
	"apps.http.servers.*.routes.*.handle.*[handler=subroute].routes";
const FORWARDED = {
	"X-Forwarded-For": "{http.vars.client_ip}",
	"X-Forwarded-Host": "{http.request.host}",
	"X-Forwarded-Method": "{http.request.method}",
	"X-Forwarded-Uri": "{http.request.orig_uri}",
	"X-Forwarded-Upgrade": "{http.request.header.Upgrade}",
} as const;
const placeholdersAt = (
	where: string,
	names: (keyof typeof FORWARDED)[],
): AllowedPlaceholder[] =>
	names.map((name) => ({
		path: `${where}.headers.request.set.${name}.*`,
		value: FORWARDED[name],
	}));
const FORWARD_AUTH_PLACEHOLDERS: readonly AllowedPlaceholder[] = [
	...placeholdersAt(`${SUBROUTE}.0.handle.*[handler=reverse_proxy]`, [
		"X-Forwarded-For",
		"X-Forwarded-Host",
	]),
	...placeholdersAt(`${SUBROUTE}.1.handle.0`, [
		"X-Forwarded-For",
		"X-Forwarded-Host",
		"X-Forwarded-Method",
		"X-Forwarded-Uri",
		"X-Forwarded-Upgrade",
	]),
	...placeholdersAt(`${SUBROUTE}.1.handle.1`, ["X-Forwarded-For"]),
];

// ---- talking to the stub, the upstream and the gateway ---------------------------------------------------------

const control = (path: string) =>
	mustRun(["curl", "-sS", "-X", "POST", `http://127.0.0.1:8446${path}`]);
const authLog = (): Json[] =>
	JSON.parse(
		mustRun(["curl", "-sS", "http://127.0.0.1:8446/log"]) || "[]",
	) as Json[];
const upstreamStats = (): Json =>
	JSON.parse(mustRun(["curl", "-sS", "http://127.0.0.1:3001/stats"])) as Json;

interface Spec {
	id?: string;
	kind?: "http" | "ws" | "perf";
	host: string;
	servername?: string;
	path?: string;
	method?: string;
	headers?: [string, string][];
	body?: { text: string } | { bytes: number };
	chunked?: boolean;
	timeoutMs?: number;
	ws?: {
		messages?: { text: string; afterMs: number }[];
		waitMs?: number;
		after?: { ms: number; url: string; method?: string }[];
	};
	perf?: { n: number };
}

interface Res {
	id?: string;
	status?: number;
	error?: string;
	rawHeaders?: string[];
	headers: Record<string, string[]>;
	body: string;
	bodyLength: number;
	bodySha256: string;
	ms: number;
	frames?: string[];
	accept?: string;
	expectedAccept?: string;
	closedByPeer?: boolean;
	p50?: number;
	p95?: number;
	mean?: number;
}

function send(specs: Spec[]): Res[] {
	const r = inTarget(
		[NODE, `${SCRIPTS}/client.mjs`],
		JSON.stringify({ ca: ROOT_CRT, specs }),
		180_000,
	);
	if (r.status !== 0) throw new Error(`client failed: ${r.err}${r.out}`);
	return JSON.parse(r.out) as Res[];
}
const one = (spec: Spec): Res => send([spec])[0] as Res;

const header = (r: Res, name: string): string | undefined =>
	r.headers[name.toLowerCase()]?.join(", ");

function resetAll() {
	control("/reset");
	mustRun(["curl", "-sS", "-X", "POST", "http://127.0.0.1:3001/reset"]);
}

/** A grant for `host`, made the way the desktop does: a ticket, then the enter URL. */
function grant(host = APP, session = "s1"): string {
	const { ticket } = JSON.parse(
		control(`/ticket?host=${host}&session=${session}`),
	) as { ticket: string };
	const r = one({
		host,
		path: `/.well-known/neo-desktop/enter?t=${ticket}&next=%2F`,
	});
	expect(r.status, r.body).toBe(302);
	const cookie = header(r, "set-cookie") ?? "";
	const m = new RegExp(`^${COOKIE}=([A-Za-z0-9_-]+);`).exec(cookie);
	if (!m) throw new Error(`no grant in ${cookie}`);
	return m[1] as string;
}

/** The headers of a same-origin fetch from the framed app itself, the way a browser sends them. */
const SAME_ORIGIN: [string, string][] = [
	["Sec-Fetch-Site", "same-origin"],
	["Sec-Fetch-Mode", "cors"],
];

// ---- set up and tear down ---------------------------------------------------------------------------------------

function loadConfig(config: Json): void {
	const dir = mkdtempSync(join(tmpdir(), "neo-m0-"));
	try {
		writeFileSync(join(dir, "caddy.json"), JSON.stringify(config));
		copyIn(join(dir, "caddy.json"), `${DIR}/caddy.json`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	const r = inTarget([
		"curl",
		"-sS",
		"--unix-socket",
		ADMIN_SOCKET,
		"-X",
		"POST",
		"-H",
		"Content-Type: application/json",
		"--data-binary",
		`@${DIR}/caddy.json`,
		"-w",
		"%{http_code}",
		"http://localhost/load",
	]);
	if (!r.out.endsWith("200"))
		throw new Error(`Caddy refused the configuration: ${r.out} ${r.err}`);
}

function startUnit(unit: string, env: string[], args: string[]) {
	inTarget(["systemctl", "stop", `${unit}.service`]);
	inTarget(["systemctl", "reset-failed", `${unit}.service`]);
	mustRun([
		"systemd-run",
		"--quiet",
		"--collect",
		`--unit=${unit}`,
		...env.map((e) => `--setenv=${e}`),
		...args,
	]);
}

/**
 * An HTTP proxy for the browsers under test: every CONNECT is tunnelled to the gateway's port 443 inside the dev target
 * (`socat` over `docker exec`), whatever name the browser asked for. Names under the zone then need no DNS and no port forward.
 */
function startTunnel(): Promise<{ port: number; close: () => void }> {
	return new Promise((resolve) => {
		const server = createHttpServer();
		server.on("connect", (_req, client, head) => {
			const child = spawn("docker", [
				"exec",
				"-i",
				container,
				"socat",
				"-",
				"TCP:127.0.0.1:443",
			]);
			const end = () => {
				client.destroy();
				child.kill();
			};
			client.on("error", end);
			client.on("close", end);
			child.on("exit", end);
			child.stdin.on("error", () => {});
			client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
			if (head.length > 0) child.stdin.write(head);
			client.pipe(child.stdin);
			child.stdout.pipe(client);
		});
		server.listen(0, "127.0.0.1", () =>
			resolve({
				port: (server.address() as AddressInfo).port,
				close: () => {
					server.close();
					server.closeAllConnections();
				},
			}),
		);
	});
}

function waitFor(what: string, probe: () => boolean, seconds = 60) {
	const until = Date.now() + seconds * 1000;
	while (Date.now() < until) {
		if (probe()) return;
		spawnSync("sleep", ["0.5"]);
	}
	throw new Error(`timed out waiting for ${what}`);
}

describe.skipIf(skipRealHost)(
	"gateway forward-auth for desktop-only apps (M0 spike, real Caddy)",
	{ timeout: 10 * 60_000 },
	() => {
		beforeAll(() => {
			// Caddy and Node come out of the release; nothing of neo is installed.
			const work = mkdtempSync(join(tmpdir(), "neo-m0-release-"));
			try {
				mustRun(["mkdir", "-p", `${DIR}/home`, SCRIPTS]);
				if (inTarget(["test", "-x", CADDY]).status !== 0) {
					execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);
					copyIn(join(work, "neo/caddy/caddy"), CADDY);
					const node = execFileSync("ls", [join(work, "neo/node")], {
						encoding: "utf8",
					})
						.split("\n")
						.find((f) => f.endsWith(".tar.xz"));
					copyIn(join(work, "neo/node", node as string), `${DIR}/node.tar.xz`);
					sh(
						`chmod 755 ${CADDY} && mkdir -p ${DIR}/node && tar -xJf ${DIR}/node.tar.xz -C ${DIR}/node --strip-components=1`,
					);
				}
			} finally {
				rmSync(work, { recursive: true, force: true });
			}
			copyIn(`${root}/tests/integration-real/desktop-spike/.`, SCRIPTS);
			// The app lives at 192.168.1.50:3000, the address of the draft fixture, so the fixture is used byte for byte.
			sh(
				"ip addr show dev lo | grep -q 192.168.1.50 || ip addr add 192.168.1.50/32 dev lo",
			);
			startUnit(
				"m0-upstream",
				[],
				[NODE, `${SCRIPTS}/upstream.mjs`, "192.168.1.50", "3000", "3001"],
			);
			startUnit(
				"m0-auth",
				[],
				[NODE, `${SCRIPTS}/auth-stub.mjs`, "8445", "8446"],
			);
			sh(
				`rm -rf ${DIR}/caddy-data; printf '%s' '{"admin":{"listen":"unix/${ADMIN_SOCKET}"}}' > ${DIR}/bootstrap.json`,
			);
			startUnit(
				"m0-caddy",
				[`HOME=${DIR}/home`, `XDG_CONFIG_HOME=${DIR}/home`],
				[CADDY, "run", "--config", `${DIR}/bootstrap.json`],
			);
			waitFor(
				"Caddy's admin socket",
				() => inTarget(["test", "-S", ADMIN_SOCKET]).status === 0,
			);
			loadConfig(gatewayConfig(standardRoutes()));
			// the wildcard certificate from Caddy's own CA is issued asynchronously
			waitFor(
				"the first answer through TLS",
				() => {
					try {
						return (
							(send([{ host: APP, path: "/" }])[0] as Res).status !== undefined
						);
					} catch {
						return false;
					}
				},
				90,
			);
			resetAll();
		}, 5 * 60_000);

		afterAll(() => {
			for (const unit of UNITS)
				inTarget(["systemctl", "stop", `${unit}.service`]);
			inTarget(["ip", "addr", "del", "192.168.1.50/32", "dev", "lo"]);
			inTarget(["rm", "-rf", DIR]);
		});

		beforeEach(() => {
			resetAll();
		});

		const upstreamUntouched = () => {
			const s = upstreamStats();
			expect(s.requests, "the app was asked").toBe(0);
			expect(s.upgrades, "the app was asked for a socket").toBe(0);
		};
		const echo = (r: Res) =>
			JSON.parse(r.body) as {
				method: string;
				url: string;
				headers: Record<string, string>;
				rawHeaders: string[];
				body: { length: number; sha256: string };
			};
		const cookieLines = (rawHeaders: string[]) =>
			rawHeaders.flatMap((v, i) =>
				i % 2 === 0 && v.toLowerCase() === "cookie"
					? [rawHeaders[i + 1] as string]
					: [],
			);
		const lastAuth = () => authLog().at(-1) as Json;
		const cookie = (g: string, rest = ""): [string, string] => [
			"Cookie",
			`${rest}${COOKIE}=${g}`,
		];

		// ---- the configuration itself --------------------------------------------------------------------------

		describe("the configuration", () => {
			it("passes assertNoPlaceholders with exactly the placeholders this draft adds, and not without them", () => {
				const config = gatewayConfig(standardRoutes());
				const today = caddyPlaceholders(
					"/var/lib/neo-gateway/caddy/cf-dns-token",
				);
				expect(() =>
					assertNoPlaceholders(config, [
						...today,
						...FORWARD_AUTH_PLACEHOLDERS,
					]),
				).not.toThrow();
				expect(() => assertNoPlaceholders(config, today)).toThrow(
					/placeholder or a brace at apps\.http\.servers\.internal\.routes\.\d+\.handle\.0\.routes\.\d+\.handle\.0\.headers\.request\.set\./,
				);
				// a placeholder at a place the draft does not use stays refused (the upstream's request headers)
				const moved = structuredClone(config);
				const routes = moved.apps.http.servers.internal.routes as Json[];
				const proxy = routes
					.flatMap((r) => (r.handle ?? []) as Json[])
					.find((h) => h.handler === "subroute")?.routes[1].handle[1];
				proxy.headers.request.set["X-Forwarded-Uri"] = [
					"{http.request.orig_uri}",
				];
				expect(() =>
					assertNoPlaceholders(moved, [...today, ...FORWARD_AUTH_PLACEHOLDERS]),
				).toThrow(/X-Forwarded-Uri/);
			});

			it("a route with auth none is the builder's ordinary route: no listener, no grant, only the panel's frame-ancestors", () => {
				const r = one({ host: PLAIN, path: "/anything?x=1" });
				expect(r.status).toBe(200);
				expect(header(r, "content-security-policy")).toBe(
					`frame-ancestors 'self' ${PANEL}`,
				);
				expect(authLog()).toEqual([]);
				expect(echo(r).headers["x-neo-listener"]).toBe("internal");
				// the well-known path of such a host is the app's own path, never the listener's
				const wk = one({
					host: PLAIN,
					path: "/.well-known/neo-desktop/enter?t=x",
				});
				expect(wk.status).toBe(200);
				expect(echo(wk).url).toBe("/.well-known/neo-desktop/enter?t=x");
				expect(authLog()).toEqual([]);
			});
		});

		// ---- the grant flow ------------------------------------------------------------------------------------

		describe("ticket, enter, grant", () => {
			it("enter answers 302 with the grant cookie and never reaches the app", () => {
				const { ticket } = JSON.parse(
					control(`/ticket?host=${APP}&session=s1`),
				) as { ticket: string };
				const r = one({
					host: APP,
					path: `/.well-known/neo-desktop/enter?t=${ticket}&next=%2Fhello%3Fa%3D1`,
				});
				expect(r.status).toBe(302);
				expect(header(r, "location")).toBe("/hello?a=1");
				expect(header(r, "set-cookie")).toMatch(
					new RegExp(
						`^${COOKIE}=[A-Za-z0-9_-]{43}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=43200$`,
					),
				);
				expect(header(r, "referrer-policy")).toBe("no-referrer");
				expect(header(r, "cache-control")).toBe("no-store");
				// nothing of the app, and no CSP of the app route on the listener's answer
				expect(header(r, "content-security-policy")).toBeUndefined();
				upstreamUntouched();
				const seen = lastAuth();
				expect(seen.headers["x-neo-listener"]).toBe("svc-auth");
				expect(seen.headers["x-forwarded-host"]).toBe(APP);
				expect(seen.headers["x-forwarded-proto"]).toBe("https");
			});

			it("a ticket works once, only on its own host, and `next` must stay on the host", () => {
				const mint = (host: string) =>
					(
						JSON.parse(control(`/ticket?host=${host}&session=s1`)) as {
							ticket: string;
						}
					).ticket;
				const enter = (host: string, t: string, next = "%2F") =>
					one({
						host,
						path: `/.well-known/neo-desktop/enter?t=${t}&next=${next}`,
					});
				const t1 = mint(APP);
				expect(enter(APP, t1).status).toBe(302);
				expect(enter(APP, t1).status).toBe(403);
				expect(enter(OTHER, mint(APP)).status).toBe(403);
				for (const next of [
					"%2F%2Fevil.example",
					"%2F%5Cevil.example",
					"https%3A%2F%2Fevil.example",
				]) {
					const r = enter(APP, mint(APP), next);
					expect(r.status, next).toBe(403);
					expect(header(r, "set-cookie")).toBeUndefined();
				}
				upstreamUntouched();
			});

			it("anything else under the well-known prefix is answered by the listener, never by the app", () => {
				const paths = [
					"/.well-known/neo-desktop/",
					"/.well-known/neo-desktop/check",
					"/.well-known/neo-desktop/%2e%2e/check",
					"/.well-known/neo-desktop/../anything",
					"/.WELL-KNOWN/NEO-DESKTOP/enter",
					"/.well-known/neo-desktop/enter/",
				];
				for (const path of paths) {
					const r = one({ host: APP, path });
					expect([401, 403, 404], `${path} -> ${r.status}`).toContain(r.status);
				}
				upstreamUntouched();
				// the listener only serves its two paths: /check through the prefix is 404 for it
				const ok = grant();
				const r = one({
					host: APP,
					path: "/.well-known/neo-desktop/check",
					headers: [cookie(ok), ...SAME_ORIGIN],
				});
				expect(r.status).toBe(404);
				upstreamUntouched();
			});
		});

		// ---- continue only on a 2xx ---------------------------------------------------------------------------

		describe("a granted request reaches the app, exactly as the client sent it", () => {
			it("method, URI, host and body arrive unchanged; the grant does not; Caddy's own headers do", () => {
				const g = grant();
				const uri =
					"/a%2Fb/c d?q=a%20b&x=%7Bhttp.request.host%7D&n=%7Benv.HOME%7D";
				const r = one({
					host: APP,
					path: uri.replace(" ", "%20"),
					method: "PUT",
					headers: [cookie(g, "a=1; "), ...SAME_ORIGIN, ["X-Custom", "kept"]],
					body: { text: "payload" },
				});
				expect(r.status).toBe(200);
				const seen = echo(r);
				expect(seen.method).toBe("PUT");
				expect(seen.url).toBe(uri.replace(" ", "%20"));
				expect(seen.headers.host).toBe(APP);
				expect(seen.headers["x-custom"]).toBe("kept");
				expect(seen.body.length).toBe(7);
				expect(seen.headers["x-neo-listener"]).toBe("internal");
				expect(seen.headers["x-forwarded-proto"]).toBe("https");
				expect(seen.headers["x-forwarded-for"]).toBe("127.0.0.1");
				expect(cookieLines(seen.rawHeaders)).toEqual(["a=1"]);
				expect(JSON.stringify(seen)).not.toContain(g);
				// what the listener was told, from Caddy only
				const asked = lastAuth();
				expect(asked.method).toBe("GET");
				expect(asked.url.startsWith("/check")).toBe(true);
				expect(asked.headers["x-forwarded-method"]).toBe("PUT");
				expect(asked.headers["x-forwarded-uri"]).toBe(uri.replace(" ", "%20"));
				expect(asked.headers["x-forwarded-host"]).toBe(APP);
				expect(asked.headers["x-forwarded-proto"]).toBe("https");
				expect(asked.headers["x-forwarded-upgrade"]).toBe("");
				expect(asked.headers["x-neo-listener"]).toBe("svc-auth");
				// the body is not sent to the listener
				expect(asked.headers["content-length"]).toBeUndefined();
				expect(asked.headers["transfer-encoding"]).toBeUndefined();
				// every placeholder text stays literal: nothing expanded a value from the URI
				expect(asked.headers["x-forwarded-uri"]).toContain(
					"%7Bhttp.request.host%7D",
				);
			});

			it("values the client sent for the headers the listener trusts are replaced, not forwarded", () => {
				const g = grant();
				const r = one({
					host: APP,
					path: "/spoof",
					method: "POST",
					headers: [
						cookie(g),
						...SAME_ORIGIN,
						["X-Forwarded-Method", "GET"],
						["X-Forwarded-Uri", "/harmless"],
						["X-Forwarded-Host", "other.lab.example.test"],
						["X-Forwarded-Proto", "http"],
						["X-Forwarded-For", "10.9.9.9"],
						["X-Forwarded-Upgrade", "websocket"],
						["X-Neo-Listener", "svc-auth"],
					],
					body: { text: "x" },
				});
				expect(r.status).toBe(200);
				const asked = lastAuth();
				expect(asked.headers["x-forwarded-method"]).toBe("POST");
				expect(asked.headers["x-forwarded-uri"]).toBe("/spoof");
				expect(asked.headers["x-forwarded-host"]).toBe(APP);
				expect(asked.headers["x-forwarded-proto"]).toBe("https");
				expect(asked.headers["x-forwarded-for"]).toBe("127.0.0.1");
				expect(asked.headers["x-forwarded-upgrade"]).toBe("");
				expect(asked.headers["x-neo-listener"]).toBe("svc-auth");
				expect(echo(r).headers["x-neo-listener"]).toBe("internal");
				expect(echo(r).headers["x-forwarded-for"]).toBe("127.0.0.1");
			});

			it("a Host header with a port is the same host for the check and the grant", () => {
				const g = grant();
				const r = one({
					host: `${APP}:443`,
					servername: APP,
					path: "/",
					headers: [cookie(g), ...SAME_ORIGIN],
				});
				expect(r.status).toBe(200);
				expect(lastAuth().headers["x-forwarded-host"]).toBe(APP);
			});

			it("a request whose Host and TLS server name differ is checked against the Host (the route's name)", () => {
				const g = grant(OTHER);
				const r = one({
					host: APP,
					servername: OTHER,
					path: "/",
					headers: [cookie(g), ...SAME_ORIGIN],
				});
				expect(r.status).toBe(401);
				expect(header(r, "x-neo-deny-reason")).toBe("wrong-host");
				upstreamUntouched();
			});

			it("2xx classes all continue to the app; the listener's headers and body never reach the client", () => {
				const g = grant();
				for (const code of [200, 201, 202, 203, 204, 205, 206, 226, 299]) {
					resetAll();
					control(`/mode?mode=status&code=${code}`);
					const r = one({ host: APP, path: "/continue", headers: [cookie(g)] });
					expect(r.status, `listener ${code}`).toBe(200);
					expect(echo(r).url).toBe("/continue");
					expect(header(r, "set-cookie")).toBeUndefined();
					expect(header(r, "x-neo-deny-reason")).toBeUndefined();
					expect(upstreamStats().requests).toBe(1);
				}
			});
		});

		// ---- every denial: the listener's answer goes out, the app is never asked -------------------------------

		describe("denied: the listener's answer, never the app", () => {
			const deny = (
				name: string,
				spec: (g: string) => Spec,
				status: number,
				reason: string,
				prepare: (g: string) => void = () => {},
			) =>
				it(`${name} -> ${status} ${reason}`, () => {
					const g = grant();
					prepare(g);
					const r = one(spec(g));
					expect(r.status, r.body).toBe(status);
					expect(header(r, "x-neo-deny-reason")).toBe(reason);
					expect(r.body).toContain(
						status === 401 ? "neo-svc-auth" : `refused: ${reason}`,
					);
					upstreamUntouched();
				});

			deny(
				"no cookie at all",
				() => ({ host: APP, path: "/" }),
				401,
				"no-grant",
			);
			deny(
				"other cookies only",
				() => ({ host: APP, headers: [["Cookie", "a=1; b=2"]] }),
				401,
				"no-grant",
			);
			deny(
				"a grant that was never issued",
				() => ({ host: APP, headers: [cookie("A".repeat(43))] }),
				401,
				"unknown-grant",
			);
			deny(
				"an empty grant",
				() => ({ host: APP, headers: [["Cookie", `${COOKIE}=`]] }),
				401,
				"no-grant",
			);
			deny(
				"the grant twice (ambiguous)",
				(g) => ({
					host: APP,
					headers: [cookie(g), cookie(g)],
				}),
				401,
				"duplicate-grant",
			);
			deny(
				"an expired grant",
				(g) => ({ host: APP, headers: [cookie(g), ...SAME_ORIGIN] }),
				401,
				"expired",
				() => control(`/clock?plus=${13 * 3600}`),
			);
			deny(
				"a grant of another host",
				() => ({ host: APP, headers: [cookie(grant(OTHER)), ...SAME_ORIGIN] }),
				401,
				"wrong-host",
			);
			deny(
				"the route switched to auth none",
				(g) => ({ host: APP, headers: [cookie(g), ...SAME_ORIGIN] }),
				401,
				"route-not-neo",
				() => control(`/route?host=${APP}&auth=none`),
			);
			deny(
				"the route deleted",
				(g) => ({ host: APP, headers: [cookie(g), ...SAME_ORIGIN] }),
				401,
				"route-gone",
				() => control(`/route?host=${APP}&auth=gone`),
			);
			deny(
				"the session ended (logout, revoked, expired)",
				(g) => ({ host: APP, headers: [cookie(g), ...SAME_ORIGIN] }),
				401,
				"session-ended",
				() => control("/session?id=s1&live=0"),
			);
			deny(
				"a cross-site fetch with the cookie (a sibling app)",
				(g) => ({
					host: APP,
					headers: [
						cookie(g),
						["Sec-Fetch-Site", "same-site"],
						["Sec-Fetch-Mode", "cors"],
					],
				}),
				403,
				"fetch-metadata",
			);
			deny(
				"a GET without any fetch metadata",
				(g) => ({ host: APP, headers: [cookie(g)] }),
				403,
				"fetch-metadata",
			);
			deny(
				"a POST from a sibling (same-site)",
				(g) => ({
					host: APP,
					method: "POST",
					headers: [
						cookie(g),
						["Sec-Fetch-Site", "same-site"],
						["Sec-Fetch-Mode", "cors"],
					],
					body: { text: "x" },
				}),
				403,
				"fetch-metadata-unsafe",
			);
			for (const method of ["PUT", "PATCH", "DELETE"])
				deny(
					`a ${method} from a sibling (same-site)`,
					(g) => ({
						host: APP,
						method,
						headers: [cookie(g), ["Sec-Fetch-Site", "same-site"]],
						body: { text: "x" },
					}),
					403,
					"fetch-metadata-unsafe",
				);
			deny(
				"a POST without fetch metadata and with a sibling Origin",
				(g) => ({
					host: APP,
					method: "POST",
					headers: [cookie(g), ["Origin", `https://${OTHER}`]],
					body: { text: "x" },
				}),
				403,
				"fetch-metadata-unsafe",
			);
			deny(
				"a POST without fetch metadata and without Origin",
				(g) => ({
					host: APP,
					method: "POST",
					headers: [cookie(g)],
					body: { text: "x" },
				}),
				403,
				"fetch-metadata-unsafe",
			);
			deny(
				"a credential-less preflight",
				() => ({
					host: APP,
					method: "OPTIONS",
					headers: [
						["Origin", `https://${OTHER}`],
						["Access-Control-Request-Method", "GET"],
					],
				}),
				401,
				"no-grant",
			);

			it("the safe requests the gate lets through: a navigation from a sibling, a same-origin POST, a POST with the service Origin", () => {
				const g = grant();
				const navigate = one({
					host: APP,
					headers: [
						cookie(g),
						["Sec-Fetch-Site", "same-site"],
						["Sec-Fetch-Mode", "navigate"],
					],
				});
				expect(navigate.status).toBe(200);
				const post = one({
					host: APP,
					method: "POST",
					headers: [cookie(g), ...SAME_ORIGIN],
					body: { text: "x" },
				});
				expect(post.status).toBe(200);
				const old = one({
					host: APP,
					method: "POST",
					headers: [cookie(g), ["Origin", `https://${APP}`]],
					body: { text: "x" },
				});
				expect(old.status).toBe(200);
				const head = one({
					host: APP,
					method: "HEAD",
					headers: [cookie(g), ["Sec-Fetch-Site", "none"]],
				});
				expect(head.status).toBe(200);
				expect(lastAuth().headers["x-forwarded-method"]).toBe("HEAD");
			});

			it("a session that comes back is allowed again (the check is per request, nothing is cached in Caddy)", () => {
				const g = grant();
				const spec = {
					host: APP,
					headers: [cookie(g), ...SAME_ORIGIN],
				} satisfies Spec;
				expect(one(spec).status).toBe(200);
				control("/session?id=s1&live=0");
				expect(one(spec).status).toBe(401);
				control("/session?id=s1&live=1");
				expect(one(spec).status).toBe(200);
			});

			// the listener's own status codes: whatever it answers outside 2xx is what the client gets
			it.each([
				301, 302, 303, 307, 308, 400, 401, 403, 404, 405, 409, 418, 429, 500,
				501, 502, 503, 504, 599,
			])(
				"a listener answer of %i goes to the client with its body, the app is not asked",
				(code) => {
					control(`/mode?mode=status&code=${code}`);
					const r = one({
						host: APP,
						path: "/secret",
						headers: [cookie(grant())],
					});
					expect(r.status).toBe(code);
					expect(r.body).toBe(`listener answered ${code}`);
					expect(header(r, "x-neo-deny-reason")).toBe(`status-${code}`);
					if (code < 400)
						expect(header(r, "location")).toBe("https://login.invalid/");
					upstreamUntouched();
				},
			);

			it("a 3xx is not followed by Caddy", () => {
				control("/mode?mode=status&code=302");
				const r = one({ host: APP, path: "/", headers: [cookie(grant())] });
				expect(r.status).toBe(302);
				expect(
					authLog().filter((e) => e.url.startsWith("/check")),
				).toHaveLength(1);
			});
		});

		// ---- failures of the listener itself ------------------------------------------------------------------

		describe("the listener fails: closed, with a 502", () => {
			it("a connection reset in the answer", () => {
				const g = grant();
				control("/mode?mode=reset");
				const r = one({ host: APP, headers: [cookie(g), ...SAME_ORIGIN] });
				expect(r.status).toBe(502);
				upstreamUntouched();
			});

			it("an answer that is not HTTP", () => {
				const g = grant();
				control("/mode?mode=garbage");
				const r = one({ host: APP, headers: [cookie(g), ...SAME_ORIGIN] });
				expect(r.status).toBe(502);
				upstreamUntouched();
			});

			it("a listener that answers slowly (1 s) still decides", () => {
				const g = grant();
				control("/mode?mode=slow&ms=1000");
				const r = one({ host: APP, headers: [cookie(g), ...SAME_ORIGIN] });
				expect(r.status).toBe(200);
				expect(r.ms).toBeGreaterThan(900);
				const denied = one({ host: APP });
				expect(denied.status).toBe(401);
			});

			it("a listener that never answers: the 5 s response_header_timeout ends it with a 504", () => {
				const g = grant();
				control("/mode?mode=hang");
				const r = one({ host: APP, headers: [cookie(g), ...SAME_ORIGIN] });
				expect(r.status).toBe(504);
				expect(r.ms).toBeGreaterThan(4_500);
				expect(r.ms).toBeLessThan(9_000);
				upstreamUntouched();
			});
		});

		// ---- the grant in the Cookie header --------------------------------------------------------------------

		describe("the grant cookie is stripped from what the app sees", () => {
			const G = "GRANT";
			// [name, Cookie header lines with GRANT in place, what the app must see in its Cookie header lines]
			const cases: [string, string[], string[]][] = [
				["only the grant", [`${COOKIE}=${G}`], [""]],
				["grant last", [`a=1; ${COOKIE}=${G}`], ["a=1"]],
				["grant first", [`${COOKIE}=${G}; a=1`], ["a=1"]],
				["grant in the middle", [`a=1; ${COOKIE}=${G}; b=2`], ["a=1; b=2"]],
				["no spaces", [`a=1;${COOKIE}=${G};b=2`], ["a=1;b=2"]],
				["wide spaces", [`a=1;   ${COOKIE}=${G};    b=2`], ["a=1;    b=2"]],
				["a tab", [`a=1;\t${COOKIE}=${G}`], ["a=1"]],
				[
					"look-alike names stay",
					[
						`${COOKIE}_x=1; x${COOKIE}=2; ${COOKIE}=${G}; ${COOKIE.toLowerCase()}=3`,
					],
					[`${COOKIE}_x=1; x${COOKIE}=2; ${COOKIE.toLowerCase()}=3`],
				],
				[
					"a value that contains the name",
					[`a=${COOKIE}=1; ${COOKIE}=${G}`],
					[`a=${COOKIE}=1`],
				],
				[
					"two Cookie lines (HTTP/2 style)",
					["a=1", `${COOKIE}=${G}; b=2`],
					["a=1", "b=2"],
				],
				[
					"grant alone on the first line",
					[`${COOKIE}=${G}`, "a=1"],
					["", "a=1"],
				],
			];
			it.each(cases)("%s", (_name, lines, expected) => {
				const g = grant();
				const r = one({
					host: APP,
					headers: [
						...lines.map(
							(l) => ["Cookie", l.replaceAll(G, g)] as [string, string],
						),
						...SAME_ORIGIN,
					],
				});
				expect(r.status, r.body).toBe(200);
				const seen = echo(r);
				expect(JSON.stringify(seen)).not.toContain(g);
				expect(cookieLines(seen.rawHeaders)).toEqual(expected);
			});

			// odd shapes: either the listener does not recognise the grant (401, nothing of the app) or it does and the strip
			// removed it (200 and the grant is gone); the one forbidden outcome is a 200 that still shows the grant
			it("odd shapes of the header: denied, or stripped; never forwarded", () => {
				const g = grant();
				const shapes: [string, number, string | null][] = [
					[`${COOKIE} =G`, 401, null],
					[` ${COOKIE}=G`, 200, ""],
					["a=1;__Host-neo_svc=G;", 200, "a=1;"],
					["a=1; __Host-neo_svc=Gxx", 401, null],
					['"__Host-neo_svc=G"', 401, null],
					["__Host-neo_svc=G\t", 200, ""],
					["a=1 ; __Host-neo_svc=G ; b=2", 200, "a=1 ; b=2"],
				];
				for (const [shape, status, seenByApp] of shapes) {
					resetAll();
					const r = one({
						host: APP,
						headers: [["Cookie", shape.replaceAll("G", g)], ...SAME_ORIGIN],
					});
					expect(r.status, shape).toBe(status);
					if (status === 200) {
						expect(JSON.stringify(echo(r)), shape).not.toContain(g);
						expect(cookieLines(echo(r).rawHeaders), shape).toEqual([seenByApp]);
					}
				}
			});
		});

		// ---- response headers ---------------------------------------------------------------------------------

		describe("response: frame-ancestors for the panel is added, the app's own headers stay", () => {
			const ADDED = `frame-ancestors ${PANEL}`;
			const get = (path: string) =>
				one({ host: APP, path, headers: [cookie(grant()), ...SAME_ORIGIN] });

			it("an app that sends X-Frame-Options: DENY gets the CSP in addition; the browser then ignores X-Frame-Options", () => {
				const r = get("/frame/xfo-deny");
				expect(header(r, "x-frame-options")).toBe("DENY");
				expect(r.headers["content-security-policy"]).toEqual([ADDED]);
			});

			it("SAMEORIGIN is treated the same", () => {
				const r = get("/frame/xfo-same");
				expect(header(r, "x-frame-options")).toBe("SAMEORIGIN");
				expect(r.headers["content-security-policy"]).toEqual([ADDED]);
			});

			it("the app's own CSP is a separate header and stays untouched", () => {
				const r = get("/frame/csp-own");
				expect(r.headers["content-security-policy"]).toEqual([
					"default-src 'self'",
					ADDED,
				]);
			});

			it("an app's own frame-ancestors is kept (the intersection decides; the probe marks it blocked)", () => {
				expect(
					get("/frame/csp-none").headers["content-security-policy"],
				).toEqual(["frame-ancestors 'none'", ADDED]);
				expect(
					get("/frame/csp-panel").headers["content-security-policy"],
				).toEqual([`frame-ancestors ${PANEL}`, ADDED]);
			});

			it("the app's Set-Cookie headers pass untouched", () => {
				const r = get("/set-cookie");
				expect(r.headers["set-cookie"]).toEqual([
					"app=1; Path=/",
					"theme=dark; Path=/",
				]);
			});

			it("the frame probe (5.7): an unprivileged host process reaches the app directly and reads its framing headers", () => {
				// neo-server and Caddy are both host processes without address restrictions (neo.service allows AF_INET); the
				// probe asks the app itself, so it sees the app's headers, not the CSP the gateway adds
				const probe = (path: string) =>
					mustRun([
						"runuser",
						"-u",
						"nobody",
						"--",
						"curl",
						"-sS",
						"-D",
						"-",
						"-o",
						"/dev/null",
						`http://192.168.1.50:3000${path}`,
					]).toLowerCase();
				expect(probe("/frame/xfo-deny")).toContain("x-frame-options: deny");
				expect(probe("/frame/csp-none")).toContain(
					"content-security-policy: frame-ancestors 'none'",
				);
				expect(probe("/frame/xfo-deny")).not.toContain(
					"content-security-policy",
				);
			});

			it("a denial carries the listener's CSP only: no added header, nothing of the app", () => {
				const r = one({ host: APP, path: "/frame/xfo-deny" });
				expect(r.status).toBe(401);
				expect(r.headers["content-security-policy"]).toHaveLength(1);
				expect(r.headers["content-security-policy"]?.[0]).toContain(
					"script-src",
				);
				expect(header(r, "x-frame-options")).toBeUndefined();
			});
		});

		// ---- websockets ----------------------------------------------------------------------------------------

		describe("websocket upgrades take the same check", () => {
			const wsSpec = (
				headers: [string, string][],
				extra: Partial<Spec> = {},
			): Spec => ({
				kind: "ws",
				host: APP,
				path: "/socket?room=1",
				headers,
				ws: { messages: [{ text: "ping", afterMs: 100 }], waitMs: 600 },
				...extra,
			});

			it("granted, same-origin: 101, frames both ways, the app sees no grant", () => {
				const g = grant();
				const r = one(
					wsSpec([cookie(g, "a=1; "), ["Sec-Fetch-Site", "same-origin"]]),
				);
				expect(r.status).toBe(101);
				expect(r.accept).toBe(r.expectedAccept);
				expect(r.frames?.at(-1)).toBe("echo:ping");
				const first = JSON.parse(r.frames?.[0] as string) as {
					headers: Record<string, string>;
					url: string;
				};
				expect(first.url).toBe("/socket?room=1");
				expect(first.headers.cookie).toBe("a=1");
				expect(first.headers["x-neo-listener"]).toBe("internal");
				expect(first.headers.upgrade).toBe("websocket");
				expect(JSON.stringify(first)).not.toContain(g);
				expect(upstreamStats().upgrades).toBe(1);
				const asked = lastAuth();
				expect(asked.headers["x-forwarded-upgrade"]).toBe("websocket");
				expect(asked.headers["x-forwarded-method"]).toBe("GET");
				expect(asked.headers["x-forwarded-uri"]).toBe("/socket?room=1");
			});

			it("no cookie: the client gets the listener's 401, not a 101; the app is not asked", () => {
				const r = one(wsSpec([["Sec-Fetch-Site", "same-origin"]]));
				expect(r.status).toBe(401);
				expect(r.frames).toBeUndefined();
				upstreamUntouched();
			});

			for (const [name, headers, status] of [
				[
					"a sibling's upgrade (same-site)",
					[["Sec-Fetch-Site", "same-site"]],
					403,
				],
				["a cross-site upgrade", [["Sec-Fetch-Site", "cross-site"]], 403],
				[
					"no fetch metadata and a sibling Origin",
					[["Origin", `https://${OTHER}`]],
					403,
				],
				["no fetch metadata and no Origin", [], 403],
			] as [string, [string, string][], number][])
				it(`${name} -> ${status}, the app is not asked`, () => {
					const r = one(wsSpec([cookie(grant()), ...headers]));
					expect(r.status).toBe(status);
					upstreamUntouched();
				});

			it("no fetch metadata but the service's own Origin (an older browser): upgraded", () => {
				const r = one(wsSpec([cookie(grant()), ["Origin", `https://${APP}`]]));
				expect(r.status).toBe(101);
			});

			it("a revoked session refuses the next upgrade at once; a socket that is already open keeps running (the residual of 5.8)", () => {
				const g = grant();
				const open = one(
					wsSpec([cookie(g), ["Sec-Fetch-Site", "same-origin"]], {
						ws: {
							messages: [
								{ text: "before", afterMs: 100 },
								{ text: "after", afterMs: 1800 },
							],
							after: [
								{ ms: 800, url: "http://127.0.0.1:8446/session?id=s1&live=0" },
							],
							waitMs: 2500,
						},
					}),
				);
				expect(open.status).toBe(101);
				expect(open.frames).toContain("echo:before");
				expect(open.frames).toContain("echo:after");
				const again = one(
					wsSpec([cookie(g), ["Sec-Fetch-Site", "same-origin"]]),
				);
				expect(again.status).toBe(401);
				expect(header(again, "x-neo-deny-reason")).toBe("session-ended");
			});

			it("a client-sent X-Forwarded-Upgrade on a plain request does not make the listener believe it is an upgrade", () => {
				const g = grant();
				const r = one({
					host: APP,
					headers: [
						cookie(g),
						["Sec-Fetch-Site", "same-site"],
						["Sec-Fetch-Mode", "navigate"],
						["X-Forwarded-Upgrade", "websocket"],
					],
				});
				expect(r.status).toBe(200);
				expect(lastAuth().headers["x-forwarded-upgrade"]).toBe("");
			});
		});

		// ---- bodies and streaming ------------------------------------------------------------------------------

		describe("bodies are not consumed by the check", () => {
			it("an 8 MiB upload arrives complete; a chunked one too", () => {
				const g = grant();
				const bytes = 8 * 1024 * 1024;
				const sha = createHash("sha256")
					.update(Buffer.alloc(bytes, 0x62))
					.digest("hex");
				const sized = one({
					host: APP,
					path: "/upload",
					method: "POST",
					headers: [cookie(g), ...SAME_ORIGIN],
					body: { bytes },
				});
				expect(sized.status).toBe(200);
				expect(echo(sized).body).toEqual({ length: bytes, sha256: sha });
				const chunked = one({
					host: APP,
					path: "/upload",
					method: "POST",
					headers: [cookie(g), ...SAME_ORIGIN],
					body: { bytes },
					chunked: true,
				});
				expect(chunked.status).toBe(200);
				expect(echo(chunked).body).toEqual({ length: bytes, sha256: sha });
				for (const entry of authLog().filter((e) =>
					e.url.startsWith("/check"),
				)) {
					expect(entry.headers["content-length"]).toBeUndefined();
					expect(entry.headers["transfer-encoding"]).toBeUndefined();
				}
			});

			it("a denied upload is refused before the body is read", () => {
				const r = one({
					host: APP,
					path: "/upload",
					method: "POST",
					headers: [["Sec-Fetch-Site", "same-origin"]],
					body: { bytes: 4 * 1024 * 1024 },
				});
				expect([401, undefined]).toContain(r.status);
				upstreamUntouched();
			});

			it("a 64 MiB download streams through unchanged", () => {
				const g = grant();
				const r = one({
					host: APP,
					path: "/big?mb=64",
					headers: [cookie(g), ...SAME_ORIGIN],
				});
				expect(r.status).toBe(200);
				expect(r.bodyLength).toBe(64 * 1024 * 1024);
				expect(r.bodySha256).toBe(
					createHash("sha256")
						.update(Buffer.alloc(64 * 1024 * 1024, 0x61))
						.digest("hex"),
				);
			});
		});

		// ---- HTTP/2, what browsers speak --------------------------------------------------------------------------

		describe("HTTP/2 (curl)", () => {
			const curl = (path: string, headers: string[], extra: string[] = []) => {
				const r = inTarget([
					"curl",
					"-sS",
					"--http2",
					"--max-time",
					"20",
					"--resolve",
					`${APP}:443:127.0.0.1`,
					"--cacert",
					ROOT_CRT,
					"-w",
					"\n%{http_version} %{http_code}",
					...headers.flatMap((h) => ["-H", h]),
					...extra,
					`https://${APP}${path}`,
				]);
				const lines = r.out.split("\n");
				const [version, code] = (lines.pop() ?? "").split(" ");
				return { version, code: Number(code), body: lines.join("\n") };
			};

			it("denied without the cookie, allowed with it; the cookie lines of h2 are stripped too", () => {
				const g = grant();
				const denied = curl("/", []);
				expect(denied).toMatchObject({ version: "2", code: 401 });
				upstreamUntouched();
				const ok = curl("/h2", [
					`Cookie: a=1`,
					`Cookie: ${COOKIE}=${g}; b=2`,
					"Sec-Fetch-Site: same-origin",
				]);
				expect(ok).toMatchObject({ version: "2", code: 200 });
				const seen = JSON.parse(ok.body) as { rawHeaders: string[] };
				expect(JSON.stringify(seen)).not.toContain(g);
				expect(cookieLines(seen.rawHeaders).join(" | ")).toMatch(/a=1/);
				expect(cookieLines(seen.rawHeaders).join(" | ")).toMatch(/b=2/);
			});

			it("a cross-site h2 fetch is refused", () => {
				const g = grant();
				const r = curl("/", [
					`Cookie: ${COOKIE}=${g}`,
					"Sec-Fetch-Site: cross-site",
				]);
				expect(r).toMatchObject({ version: "2", code: 403 });
				upstreamUntouched();
			});
		});

		// ---- what a browser really does with it ---------------------------------------------------------------------
		//
		// Real engines (NEO_SPIKE_BROWSERS=chromium,firefox,webkit; default chromium) drive the same Caddy through a CONNECT
		// tunnel into the dev target. The "panel" (https://neo.lab.example.test) and a "sibling app" (other.lab.example.test)
		// are blank pages Playwright answers itself; everything under app.lab.example.test is the real route.

		describe.each((process.env.NEO_SPIKE_BROWSERS ?? "chromium").split(","))(
			"in a real browser: %s",
			(engine) => {
				const SANDBOX =
					"allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals";
				const BLANK =
					'<!doctype html><title>blank</title><script>window.__m=[];addEventListener("message",e=>window.__m.push({origin:e.origin,data:e.data,fromFrame:Array.from(document.querySelectorAll("iframe")).some(f=>f.contentWindow===e.source)}))</script>';
				let tunnel: { port: number; close: () => void };
				let browser: Browser;

				const newContext = async (): Promise<BrowserContext> => {
					const context = await browser.newContext({ ignoreHTTPSErrors: true });
					for (const host of ["neo", "other"])
						await context.route(
							`https://${host}.lab.example.test/**`,
							(route) =>
								route.fulfill({
									status: 200,
									contentType: "text/html",
									body: BLANK,
								}),
						);
					return context;
				};
				const enterUrl = (path: string) => {
					const { ticket } = JSON.parse(
						control(`/ticket?host=${APP}&session=s1`),
					) as { ticket: string };
					return `https://${APP}/.well-known/neo-desktop/enter?t=${ticket}&next=${encodeURIComponent(path)}`;
				};
				/** Puts an iframe with the desktop's sandbox into the page and waits for its load event. */
				const frameIn = async (page: Page, src: string): Promise<Frame> => {
					await page.evaluate(
						({ src, sandbox }) =>
							new Promise<void>((resolve) => {
								for (const old of document.querySelectorAll("iframe"))
									old.remove();
								const f = document.createElement("iframe");
								f.setAttribute("sandbox", sandbox);
								f.setAttribute("referrerpolicy", "no-referrer");
								f.onload = () => resolve();
								setTimeout(resolve, 8000);
								f.src = src;
								document.body.append(f);
							}),
						{ src, sandbox: SANDBOX },
					);
					await page.waitForTimeout(300);
					const frame = page.frames().find((f) => f !== page.mainFrame());
					if (!frame) throw new Error("the iframe has no frame");
					return frame;
				};
				// a frame the browser refused to show can be an error document that never answers an evaluate
				const bodyOf = (frame: Frame) =>
					Promise.race([
						frame
							.evaluate(() => document.body?.textContent ?? "")
							.catch(() => "(not readable)"),
						new Promise<string>((resolve) =>
							setTimeout(() => resolve("(no answer)"), 3000),
						),
					]);
				const framed = async (page: Page, path: string) => {
					const frame = await frameIn(page, enterUrl(path));
					const text = await bodyOf(frame);
					return {
						url: frame.url(),
						text,
						loaded: text.includes(`"url":"${path}"`),
					};
				};

				beforeAll(async () => {
					tunnel = await startTunnel();
					const launcher = { chromium, firefox, webkit }[
						engine as "chromium" | "firefox" | "webkit"
					];
					browser = await launcher.launch({
						proxy: { server: `http://127.0.0.1:${tunnel.port}` },
					});
					console.info(`[M0 browser] ${engine} ${browser.version()}`);
				}, 120_000);
				afterAll(async () => {
					await browser?.close();
					tunnel?.close();
				});

				it("the panel frames the app whatever its own X-Frame-Options or CSP say, except an app's own frame-ancestors 'none'", async () => {
					const context = await newContext();
					const page = await context.newPage();
					await page.goto("https://neo.lab.example.test/");
					const results: Record<string, boolean> = {};
					for (const path of [
						"/frame/xfo-deny",
						"/frame/xfo-same",
						"/frame/xfo-and-csp",
						"/frame/csp-own",
						"/frame/csp-panel",
						"/frame/csp-none",
						"/plain",
					])
						results[path] = (await framed(page, path)).loaded;
					console.info(`[M0 browser ${engine}] framed by the panel:`, results);
					expect(results).toEqual({
						"/frame/xfo-deny": true,
						"/frame/xfo-same": true,
						"/frame/xfo-and-csp": true,
						"/frame/csp-own": true,
						"/frame/csp-panel": true,
						"/frame/csp-none": false,
						"/plain": true,
					});
					await context.close();
				}, 120_000);

				it("the grant cookie is Secure, HttpOnly, SameSite=Strict, host-only and invisible to the app's script", async () => {
					const context = await newContext();
					const page = await context.newPage();
					await page.goto("https://neo.lab.example.test/");
					const frame = await frameIn(page, enterUrl("/frame/xfo-deny"));
					const cookies = (await context.cookies(`https://${APP}`)).filter(
						(c) => c.name === COOKIE,
					);
					expect(cookies).toHaveLength(1);
					expect(cookies[0]).toMatchObject({
						domain: APP,
						path: "/",
						secure: true,
						httpOnly: true,
						sameSite: "Strict",
					});
					expect(await frame.evaluate(() => document.cookie)).not.toContain(
						COOKIE,
					);
					// and the app (the echo) never saw it
					expect(JSON.stringify(upstreamStats().last)).not.toContain(COOKIE);
					await context.close();
				}, 60_000);

				it("a sibling app cannot frame a desktop-only app, although its navigation passes the check (the CSP stops it)", async () => {
					const context = await newContext();
					const panel = await context.newPage();
					await panel.goto("https://neo.lab.example.test/");
					await framed(panel, "/plain"); // the panel's frame gets the grant
					resetAll();
					const sibling = await context.newPage();
					await sibling.goto("https://other.lab.example.test/");
					const frame = await frameIn(sibling, `https://${APP}/plain`);
					expect(await bodyOf(frame)).not.toContain('"url":"/plain"');
					const checks = authLog().filter((e) => e.url.startsWith("/check"));
					expect(checks.at(-1)?.decision).toBe("ok");
					await context.close();
				}, 60_000);

				it("without a grant the frame shows the neod page and tells the panel, and only the panel, to issue a ticket", async () => {
					const context = await newContext();
					const page = await context.newPage();
					await page.goto("https://neo.lab.example.test/");
					const frame = await frameIn(page, `https://${APP}/plain`);
					expect(await bodyOf(frame)).toContain(
						"Sign in through the neod desktop",
					);
					const messages = await page.evaluate(
						() => (window as unknown as { __m: unknown[] }).__m,
					);
					expect(messages).toEqual([
						{
							origin: `https://${APP}`,
							data: { type: "neo-svc-auth" },
							fromFrame: true,
						},
					]);
					// the same page framed by a sibling does not deliver the message to the sibling (targetOrigin is the panel)
					const sibling = await context.newPage();
					await sibling.goto("https://other.lab.example.test/");
					await frameIn(sibling, `https://${APP}/plain`);
					expect(
						await sibling.evaluate(
							() => (window as unknown as { __m: unknown[] }).__m,
						),
					).toEqual([]);
					await context.close();
				}, 60_000);

				it("a websocket opened by the framed app is authorised; one opened by a sibling is refused", async () => {
					const context = await newContext();
					const panel = await context.newPage();
					await panel.goto("https://neo.lab.example.test/");
					const frame = await frameIn(panel, enterUrl("/plain"));
					const open = (url: string) =>
						new Promise<string>((resolve) => {
							const ws = new WebSocket(url);
							ws.onmessage = (e) => {
								if (String(e.data).startsWith("echo:")) {
									resolve(String(e.data));
									ws.close();
								}
							};
							ws.onopen = () => ws.send("hello");
							ws.onerror = () => resolve("error");
							setTimeout(() => resolve("timeout"), 6000);
						});
					const wsUrl = `wss://${APP}/socket`;
					expect(await frame.evaluate(open, wsUrl)).toBe("echo:hello");
					resetAll();
					const sibling = await context.newPage();
					await sibling.goto("https://other.lab.example.test/");
					expect(await sibling.evaluate(open, wsUrl)).not.toBe("echo:hello");
					const checks = authLog().filter((e) => e.url.startsWith("/check"));
					// the browser sent the Strict cookie (same site), so the denial is the gate's, not a missing grant
					expect(checks.at(-1)?.headers.cookie).toContain(COOKIE);
					expect(checks.at(-1)?.decision).toBe("fetch-metadata-unsafe");
					expect(upstreamStats().upgrades).toBe(0);
					await context.close();
				}, 60_000);

				it("a sibling's credentialed requests carry the Strict cookie (same site) and are refused by the fetch-metadata gate", async () => {
					const context = await newContext();
					const panel = await context.newPage();
					await panel.goto("https://neo.lab.example.test/");
					await framed(panel, "/plain");
					resetAll();
					const sibling = await context.newPage();
					await sibling.goto("https://other.lab.example.test/");
					await sibling.evaluate(async (app) => {
						await fetch(`https://${app}/via-fetch`, {
							mode: "no-cors",
							credentials: "include",
						}).catch(() => {});
						await fetch(`https://${app}/via-post`, {
							method: "POST",
							mode: "no-cors",
							credentials: "include",
							body: "x",
						}).catch(() => {});
						await new Promise<void>((resolve) => {
							const img = new Image();
							img.onload = img.onerror = () => resolve();
							img.src = `https://${app}/via-img`;
						});
						await new Promise<void>((resolve) => {
							const f = document.createElement("iframe");
							f.name = "sink";
							document.body.append(f);
							const form = document.createElement("form");
							form.method = "POST";
							form.action = `https://${app}/via-form`;
							form.target = "sink";
							document.body.append(form);
							form.submit();
							setTimeout(resolve, 3000);
						});
					}, APP);
					const seen = Object.fromEntries(
						authLog()
							.filter((e) => e.url.startsWith("/check"))
							.map((e) => [e.headers["x-forwarded-uri"], e]),
					);
					expect(Object.keys(seen).sort()).toEqual([
						"/via-fetch",
						"/via-form",
						"/via-img",
						"/via-post",
					]);
					for (const entry of Object.values(seen)) {
						expect(
							entry.headers.cookie,
							entry.headers["x-forwarded-uri"],
						).toContain(COOKIE);
					}
					expect(seen["/via-fetch"].decision).toBe("fetch-metadata");
					expect(seen["/via-img"].decision).toBe("fetch-metadata");
					expect(seen["/via-post"].decision).toBe("fetch-metadata-unsafe");
					expect(seen["/via-form"].decision).toBe("fetch-metadata-unsafe");
					upstreamUntouched();
					await context.close();
				}, 60_000);
			},
		);

		// ---- access ranges --------------------------------------------------------------------------------------------

		describe("the route's access ranges stay in front of everything, the well-known path included", () => {
			afterAll(() => {
				loadConfig(gatewayConfig(standardRoutes()));
			});
			const withRanges = (ranges: string[]) => {
				const routes = standardRoutes();
				for (const route of routes) route.match[0].remote_ip = { ranges };
				loadConfig(gatewayConfig(routes));
			};

			// the routes here are spliced in, not built by the gateway, so no refusal route follows them: the client gets the
			// 404 pair. In production the same client gets the 403 of the name (gateway-routes and desktop-services check it).
			it("a client outside the ranges reaches neither the app nor the listener: the gateway's 404 for every path", () => {
				withRanges(["10.0.0.0/8"]);
				for (const path of ["/", "/.well-known/neo-desktop/enter?t=x"]) {
					const r = one({ host: APP, path });
					expect(r.status, path).toBe(404);
					expect(r.body).toBe("No app at this name");
				}
				expect(authLog()).toEqual([]);
				upstreamUntouched();
			});

			it("a client inside the ranges takes the normal flow", () => {
				withRanges(["127.0.0.0/8"]);
				const g = grant();
				expect(
					one({ host: APP, headers: [cookie(g), ...SAME_ORIGIN] }).status,
				).toBe(200);
			});
		});

		// ---- the denial tests can see a bypass: three wrong configurations ----------------------------------------

		describe("a wrong handle_response is an auth bypass or a dead app, and the matrix above would catch it", () => {
			// what Caddy's own adapter writes into a 2xx handle_response of forward_auth: a route that does nothing
			const NOOP = [{ handle: [{ handler: "vars" }] }];
			const mutated = (change: (proxy: Json) => void): Json[] => {
				const routes = standardRoutes();
				for (const route of routes) {
					const proxy = route.handle[0].routes[1].handle[0] as Json;
					change(proxy);
				}
				return routes;
			};
			afterAll(() => {
				loadConfig(gatewayConfig(standardRoutes()));
			});

			const probe = () => {
				resetAll();
				const denied = one({ host: APP, path: "/no-cookie" });
				const stats = upstreamStats();
				resetAll();
				const granted = one({
					host: APP,
					path: "/with-cookie",
					headers: [cookie(grant()), ...SAME_ORIGIN],
				});
				return { denied, granted, appAskedForDenied: stats.requests };
			};

			it("(observation, Caddy 2.11.8) a 2xx handle_response with no routes at all also continues; the draft ships the adapter's no-op route instead of relying on it", () => {
				loadConfig(
					gatewayConfig(
						mutated((p) => {
							p.handle_response = [{ match: { status_code: [2] } }];
						}),
					),
				);
				const { denied, granted, appAskedForDenied } = probe();
				expect(denied.status).toBe(401);
				expect(appAskedForDenied).toBe(0);
				expect(granted.status).toBe(200);
			});

			it("without handle_response the listener's 204 is the answer to everyone: nothing reaches the app (dead, but closed)", () => {
				loadConfig(gatewayConfig(mutated((p) => delete p.handle_response)));
				const { denied, granted, appAskedForDenied } = probe();
				expect(denied.status).toBe(401);
				expect(appAskedForDenied).toBe(0);
				expect(granted.status).toBe(204);
			});

			it("a handle_response that also matches 4xx lets a request without a cookie through: THE BYPASS", () => {
				loadConfig(
					gatewayConfig(
						mutated((p) => {
							p.handle_response = [
								{ match: { status_code: [2, 4] }, routes: NOOP },
							];
						}),
					),
				);
				const { denied, appAskedForDenied } = probe();
				expect(denied.status).toBe(200);
				expect(appAskedForDenied).toBe(1);
			});

			it("a handle_response without a match is the same bypass", () => {
				loadConfig(
					gatewayConfig(
						mutated((p) => {
							p.handle_response = [{ routes: NOOP }];
						}),
					),
				);
				const { denied, appAskedForDenied } = probe();
				expect(denied.status).toBe(200);
				expect(appAskedForDenied).toBe(1);
			});

			it("matching only 200 breaks the listener's 204 (dead, but closed): the status class [2] is the right matcher", () => {
				loadConfig(
					gatewayConfig(
						mutated((p) => {
							p.handle_response = [
								{ match: { status_code: [200] }, routes: NOOP },
							];
						}),
					),
				);
				const { granted } = probe();
				expect(granted.status).toBe(204);
			});
		});

		// ---- the listener is down -----------------------------------------------------------------------------

		describe("the listener is down", () => {
			afterAll(() => {
				startUnit(
					"m0-auth",
					[],
					[NODE, `${SCRIPTS}/auth-stub.mjs`, "8445", "8446"],
				);
				waitFor(
					"the stub",
					() =>
						inTarget(["curl", "-sS", "http://127.0.0.1:8446/log"]).status === 0,
				);
			});

			it("a request, an upgrade and the well-known path all get a 502, nothing of the app", () => {
				const g = grant();
				inTarget(["systemctl", "stop", "m0-auth.service"]);
				const [req, upgrade, enter] = send([
					{ host: APP, path: "/", headers: [cookie(g), ...SAME_ORIGIN] },
					{
						kind: "ws",
						host: APP,
						path: "/socket",
						headers: [cookie(g), ["Sec-Fetch-Site", "same-origin"]],
					},
					{ host: APP, path: "/.well-known/neo-desktop/enter?t=x" },
				]) as [Res, Res, Res];
				expect(req.status).toBe(502);
				expect(upgrade.status).toBe(502);
				expect(enter.status).toBe(502);
				expect(upstreamStats().requests).toBe(0);
				expect(upstreamStats().upgrades).toBe(0);
			});
		});

		// ---- numbers -----------------------------------------------------------------------------------------------

		describe("cost of the check (indicative: Docker on a laptop)", () => {
			it("a request through the forward-auth route against the ordinary route, keep-alive, sequential", () => {
				const g = grant();
				const plain = one({
					kind: "perf",
					host: PLAIN,
					path: "/",
					perf: { n: 300 },
				});
				const auth = one({
					kind: "perf",
					host: APP,
					path: "/",
					headers: [cookie(g), ...SAME_ORIGIN],
					perf: { n: 300 },
				});
				expect(plain.error).toBeUndefined();
				expect(auth.error).toBeUndefined();
				console.info(
					`[M0 perf] plain p50 ${plain.p50?.toFixed(2)} ms p95 ${plain.p95?.toFixed(2)} ms | forward-auth p50 ${auth.p50?.toFixed(2)} ms p95 ${auth.p95?.toFixed(2)} ms | added p50 ${((auth.p50 ?? 0) - (plain.p50 ?? 0)).toFixed(2)} ms`,
				);
				// a loose sanity bound, not a benchmark
				expect(auth.p50 ?? 0).toBeLessThan((plain.p50 ?? 0) + 25);
			});

			it("a 256 MiB download costs the same with and without the check (the body does not pass the listener)", () => {
				const g = grant();
				const plain = one({
					host: PLAIN,
					path: "/big?mb=256",
					timeoutMs: 120_000,
				});
				const auth = one({
					host: APP,
					path: "/big?mb=256",
					headers: [cookie(g), ...SAME_ORIGIN],
					timeoutMs: 120_000,
				});
				expect(plain.bodyLength).toBe(256 * 1024 * 1024);
				expect(auth.bodyLength).toBe(256 * 1024 * 1024);
				console.info(
					`[M0 perf] 256 MiB: plain ${plain.ms.toFixed(0)} ms, forward-auth ${auth.ms.toFixed(0)} ms`,
				);
			});
		});
	},
);
