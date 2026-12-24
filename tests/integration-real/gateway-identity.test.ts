import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildCaddyConfig } from "../../apps/server/src/gateway/caddy-config.js";
import { DEFAULT_TOKEN_FILE } from "../../apps/server/src/gateway/placeholders.js";
import { container, releaseTarball, run, sh, skipRealHost } from "./helpers.js";

// The removal of a visitor's identity headers on a real Caddy: every spelling and case, doubled, over HTTP/1.1 and HTTP/2, on
// home names and through the tunnel. The app behind is a shell script that answers with the header lines exactly as it got
// them. Only Caddy is needed in the target: it is taken out of the release, or from NEO_TEST_CADDY (a Linux binary of the
// target's architecture, for a run without a release: `go build` of install/release/caddy, or an upstream 2.11.8).

const DIR = "/var/tmp/neo-identity-test";
const UNITS = ["neo-identity-app", "neo-identity-auth", "neo-identity-caddy"];
const APP_PORT = 3000;
const TUNNEL_PORT = 8444;

const IDENTITY = [
	"Remote-User",
	"Remote-Email",
	"Remote-Name",
	"Remote-Groups",
	"X-Forwarded-User",
	"X-Forwarded-Email",
	"X-Forwarded-Preferred-Username",
	"X-Forwarded-Groups",
	"X-Webauth-User",
	"X-Neo-Jwt-Assertion",
	"X-Remote-User",
	"X-Auth-Request-User",
	"X-Authentik-Username",
	"X-Authentik-Jwt",
	"X-Authentik-Meta-App",
	"X-Webauth-Email",
	"Tailscale-User-Login",
	"X-Authenticated-User",
	"X-Forwarded-Access-Token",
	"Tailscale-App-Capabilities",
];
/** authentik's own page sends it to its own server: it is no identity and has to arrive. */
const AUTHENTIK_CSRF = "X-authentik-CSRF";
/** Names an app may take the request's address from: gone before an app, not before the panel. */
const ADDRESS = ["X-Original-URL", "X-Rewrite-URL"];
const CF_ACCESS = [
	"Cf-Access-Authenticated-User-Email",
	"Cf-Access-Jwt-Assertion",
];

/** Every way to write a name with `-` or `_` between its words. */
function spellings(name: string): string[] {
	const [first = "", ...words] = name.split("-");
	return words.reduce(
		(done, word) => done.flatMap((s) => [`${s}-${word}`, `${s}_${word}`]),
		[first],
	);
}

const oddCase = (name: string) =>
	[...name].map((c, i) => (i % 2 ? c.toUpperCase() : c.toLowerCase())).join("");

/**
 * The header lines a visitor sends: each spelling three times, so every name arrives more than once. All in capitals is
 * a test of its own: Caddy sees the same name whatever the case, and a fourth writing is too many lines for one request.
 */
const FORGED: string[] = [...IDENTITY, ...ADDRESS, ...CF_ACCESS]
	.flatMap(spellings)
	.flatMap((name) => [name, name.toLowerCase(), oddCase(name)])
	.concat(["X-Neo-Listener", "x_neo_listener", "X-Neo-Anything", "X_Neo-Thing"])
	.map((name) => `${name}: forged`);

/** The other characters a header name may hold. Some servers read each of them like `-` or `_`. */
const OTHER_CHARACTERS = [..."!#$%&'*+.^`|~"];
/** Names such a server reads as one of the identity names. */
const otherwiseWritten = [
	...OTHER_CHARACTERS.map((c) => `Remote${c}User`),
	"rEMOTE.uSER",
	"REMOTE~EMAIL",
	"X.Forwarded~User",
	"X_Forwarded.Preferred-Username",
	"X_Forwarded~User",
	"X-Authentik.Jwt",
	"X-Auth.Request-Email",
	"X-Neo.Jwt~Assertion",
	"Tailscale.User.Login",
	"Cf-Access.Jwt-Assertion",
].map((name) => `${name}: forged`);
/** Names with such a character that are nobody's identity: they arrive. */
const otherNames = OTHER_CHARACTERS.filter((c) => c !== ".").map(
	(c) => `Anything${c}Else: kept`,
);
/** Caddy's own rule, not neod's: it passes on no name that holds a `.` or a `_`, whoever it would name. */
const droppedByCaddy = ["google.rpc.debuginfo-bin", "X.Custom", "X_Custom"].map(
	(name) => `${name}: kept`,
);
const ending = (lines: string[], value: string) =>
	lines.filter((l) => l.endsWith(`: ${value}`));

/** How a CGI-like app reads a header name: no case, and `_` is `-`. */
const read = (line: string) =>
	line.slice(0, line.indexOf(":")).toLowerCase().replaceAll("_", "-");

const APP_SCRIPT = `#!/bin/sh
cr=$(printf '\\r')
read -r request
body=$(while IFS= read -r line; do
	line=\${line%"$cr"}
	[ -z "$line" ] && break
	printf '%s\\n' "$line"
done)
printf 'HTTP/1.1 200 OK\\r\\nContent-Type: text/plain\\r\\nConnection: close\\r\\nContent-Length: %s\\r\\n\\r\\n%s' "\${#body}" "$body"
`;

// neod's listener of a desktop-only route: keeps what it was asked with, and lets everything through
const AUTH_SCRIPT = `#!/bin/sh
cr=$(printf '\\r')
while IFS= read -r line; do
	line=\${line%"$cr"}
	[ -z "$line" ] && break
	printf '%s\\n' "$line" >> ${DIR}/auth.log
done
printf 'HTTP/1.1 204 No Content\\r\\nConnection: close\\r\\n\\r\\n'
`;

const route = (label: string, auth: "none" | "neo", id: string) => ({
	id,
	label,
	listener: "internal" as const,
	owner: { kind: "stack" as const, id: label },
	upstream: {
		host: "127.0.0.1",
		port: APP_PORT,
		scheme: "http" as const,
		tlsInsecure: false,
	},
	access: { kind: "any" as const },
	auth,
	createdAt: 1,
	updatedAt: 1,
});

const config = () =>
	buildCaddyConfig({
		names: { base: "example.test", sub: "lab" },
		listen: { lan: "127.0.0.1", tailscale: null },
		panelPort: APP_PORT,
		routes: [
			route("open", "none", "openopenopen"),
			route("locked", "neo", "lockedlocked"),
		],
		issuer: "internal",
		acmeCa: "staging",
		tokenFile: DEFAULT_TOKEN_FILE,
		adminSocket: `unix/${DIR}/admin.sock|0660`,
		storageRoot: `${DIR}/data`,
		svcAuthSocket: `${DIR}/auth.sock`,
		// with sign-in to apps: the private listener takes large headers
		appLogin: { socket: `${DIR}/signin.sock` },
		tunnel: {
			port: TUNNEL_PORT,
			ingressPort: APP_PORT,
			hooksHostname: null,
			panelHostname: "neo.example.com",
			routes: [
				{
					host: "open.example.com",
					to: {
						kind: "upstream",
						upstream: {
							host: "127.0.0.1",
							port: APP_PORT,
							scheme: "http",
							tlsInsecure: false,
						},
					},
					pathPrefix: null,
				},
				{
					cloudflareAccess: true,
					host: "app.example.com",
					to: {
						kind: "upstream",
						upstream: {
							host: "127.0.0.1",
							port: APP_PORT,
							scheme: "http",
							tlsInsecure: false,
						},
					},
					pathPrefix: null,
				},
				{
					cloudflareAccess: true,
					host: "neo.example.com",
					to: { kind: "ingress" },
					pathPrefix: null,
				},
			],
		},
	});

/** A request from inside the target; the header lines the app got. */
function get(url: string, headers: string[], extra: string[] = []): string[] {
	// Caddy (Go's HTTP server) answers 431 to a request with more than 500 header lines, curl's own among them, so a name
	// added to the lists above must fail here with that reason and not as a refused request.
	expect(headers.length, "too many header lines for Caddy").toBeLessThan(450);
	const r = run([
		"curl",
		"-sk",
		"--max-time",
		"20",
		"--noproxy",
		"*",
		...extra,
		...headers.flatMap((h) => ["-H", h]),
		"-w",
		"\n%{http_code}",
		url,
	]);
	const lines = r.out.trim().split("\n");
	expect(lines.pop(), `${url}: ${r.err}${r.out}`).toBe("200");
	return lines;
}

/** The token cookie of Cloudflare Access, also as PHP reads it, between cookies that must stay. */
const COOKIE =
	"Cookie: CF_Authorization=a; keep=1; CF_Authorization=b; CF.Authorization=c; XCF_Authorization=2";
const cookiesIn = (lines: string[]) =>
	lines
		.filter((l) => read(l) === "cookie")
		.flatMap((l) => l.slice(l.indexOf(":") + 1).split(";"))
		.map((p) => p.trim())
		.filter((p) => p !== "");

const home = (name: string, version: "--http1.1" | "--http2") =>
	get(
		`https://${name}.lab.example.test/`,
		[
			...FORGED,
			COOKIE,
			"X-Harmless: yes",
			"X-Neo-Csrf: token",
			`${AUTHENTIK_CSRF}: token`,
		],
		[version, "--resolve", `${name}.lab.example.test:443:127.0.0.1`],
	);

const tunnel = (host: string) =>
	get(`http://127.0.0.1:${TUNNEL_PORT}/`, [
		`Host: ${host}`,
		...FORGED,
		COOKIE,
		"X-Harmless: yes",
		"X-Neo-Csrf: token",
		`${AUTHENTIK_CSRF}: token`,
	]);

const forbidden = new Set(IDENTITY.map((n) => n.toLowerCase()));
const identityIn = (lines: string[]) =>
	lines.filter((l) => forbidden.has(read(l)));
const addressIn = (lines: string[]) =>
	lines.filter((l) => ADDRESS.some((n) => n.toLowerCase() === read(l)));
const cloudflareIn = (lines: string[]) =>
	lines.filter((l) => read(l).startsWith("cf-access-"));
const has = (lines: string[], name: string) =>
	lines.some((l) => l.toLowerCase().startsWith(`${name.toLowerCase()}:`));
/** What an app may get of neod's namespace: only the listener name Caddy writes itself, once. */
const neoIn = (lines: string[]) =>
	lines.filter((l) => read(l).startsWith("x-neo-"));

const stopUnits = () =>
	sh(
		UNITS.map(
			(u) =>
				`systemctl stop ${u}.service 2>/dev/null; systemctl reset-failed ${u}.service 2>/dev/null;`,
		).join(" ") + " true",
	);

describe.skipIf(skipRealHost)(
	"a visitor's identity headers on a real Caddy",
	() => {
		beforeAll(() => {
			const work = mkdtempSync(join(tmpdir(), "neo-identity-"));
			try {
				let caddy = process.env.NEO_TEST_CADDY;
				if (!caddy) {
					execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);
					caddy = join(work, "neo/caddy/caddy");
				}
				writeFileSync(join(work, "app.sh"), APP_SCRIPT, { mode: 0o755 });
				writeFileSync(join(work, "auth.sh"), AUTH_SCRIPT, { mode: 0o755 });
				writeFileSync(join(work, "caddy.json"), JSON.stringify(config()));
				stopUnits();
				sh(`rm -rf ${DIR} && mkdir -p ${DIR}`);
				for (const [from, to] of [
					[caddy, "caddy"],
					[join(work, "app.sh"), "app.sh"],
					[join(work, "auth.sh"), "auth.sh"],
					[join(work, "caddy.json"), "caddy.json"],
				] as const)
					execFileSync("docker", ["cp", from, `${container}:${DIR}/${to}`]);
			} finally {
				rmSync(work, { recursive: true, force: true });
			}
			sh(`chmod 755 ${DIR}/caddy ${DIR}/app.sh ${DIR}/auth.sh`);
			sh(
				`systemd-run --unit=neo-identity-app socat TCP-LISTEN:${APP_PORT},bind=127.0.0.1,fork,reuseaddr EXEC:${DIR}/app.sh`,
			);
			sh(
				`systemd-run --unit=neo-identity-auth socat UNIX-LISTEN:${DIR}/auth.sock,fork EXEC:${DIR}/auth.sh`,
			);
			sh(
				`systemd-run --unit=neo-identity-caddy --setenv=XDG_CONFIG_HOME=${DIR}/config --setenv=HOME=${DIR} ${DIR}/caddy run --config ${DIR}/caddy.json`,
			);
			// the internal CA needs a moment for the wildcard certificate
			sh(
				`for i in $(seq 1 60); do curl -sk --noproxy '*' --resolve open.lab.example.test:443:127.0.0.1 -o /dev/null https://open.lab.example.test/ && exit 0; sleep 1; done; journalctl -u neo-identity-caddy --no-pager | tail -30; exit 1`,
			);
		}, 180_000);

		afterAll(() => {
			if (process.env.NEO_TEST_KEEP === "1") return;
			stopUnits();
			sh(`rm -rf ${DIR}`);
		}, 60_000);

		it("the app behind shows them when nothing stands in between (so the checks below can fail)", () => {
			const lines = get(`http://127.0.0.1:${APP_PORT}/`, FORGED);
			expect(identityIn(lines).length).toBeGreaterThan(100);
			expect(cloudflareIn(lines).length).toBeGreaterThan(10);
		});

		for (const version of ["--http1.1", "--http2"] as const)
			for (const name of ["open", "locked"])
				it(`home, ${name} app, ${version}: none of them arrives`, () => {
					const lines = home(name, version);
					expect(has(lines, "X-Harmless")).toBe(true);
					expect(has(lines, AUTHENTIK_CSRF)).toBe(true);
					expect(identityIn(lines)).toEqual([]);
					expect(cloudflareIn(lines)).toEqual([]);
					expect(cookiesIn(lines)).toEqual(["keep=1", "XCF_Authorization=2"]);
					expect(neoIn(lines)).toEqual(["X-Neo-Listener: internal"]);
					expect(addressIn(lines)).toEqual([]);
				});

		it("an identity name written with other characters is taken away, other names arrive", () => {
			const sent = [...otherwiseWritten, ...otherNames, ...droppedByCaddy];
			// without the gateway they all arrive, so that what follows can fail
			const direct = get(`http://127.0.0.1:${APP_PORT}/`, sent);
			expect(ending(direct, "forged")).toHaveLength(otherwiseWritten.length);
			expect(ending(direct, "kept")).toHaveLength(
				otherNames.length + droppedByCaddy.length,
			);
			for (const version of ["--http1.1", "--http2"])
				for (const name of ["open", "locked"]) {
					const lines = get(`https://${name}.lab.example.test/`, sent, [
						version,
						"--resolve",
						`${name}.lab.example.test:443:127.0.0.1`,
					]);
					expect(ending(lines, "forged"), `${name} ${version}`).toEqual([]);
					// (compared by name without case: the gateway writes capitals its own way)
					expect(
						ending(lines, "kept")
							.map((l) => l.toLowerCase())
							.sort(),
						`${name} ${version}`,
					).toEqual(otherNames.map((l) => l.toLowerCase()).sort());
				}
		});

		// HTTP/1.1 only: HTTP/2 has no capitals in a header name
		it("home, names in capitals: none of them arrives", () => {
			const lines = get(
				"https://open.lab.example.test/",
				[
					...[...IDENTITY, ...ADDRESS, ...CF_ACCESS].map(
						(n) => `${n.toUpperCase()}: forged`,
					),
					"X-Harmless: yes",
				],
				["--http1.1", "--resolve", "open.lab.example.test:443:127.0.0.1"],
			);
			expect(has(lines, "X-Harmless")).toBe(true);
			expect(identityIn(lines)).toEqual([]);
			expect(cloudflareIn(lines)).toEqual([]);
			expect(addressIn(lines)).toEqual([]);
		});

		it("neod's own listener is not asked with them either", () => {
			sh(`rm -f ${DIR}/auth.log`);
			home("locked", "--http2");
			const asked = sh(`cat ${DIR}/auth.log`).split("\n");
			expect(has(asked, "X-Harmless")).toBe(true);
			expect(identityIn(asked)).toEqual([]);
			expect(cloudflareIn(asked)).toEqual([]);
			expect(neoIn(asked)).toEqual([
				"X-Neo-Listener: svc-auth",
				"X-Neo-Uri: /",
			]);
		});

		it("the panel gets what its page sends and no identity", () => {
			const lines = home("neo", "--http2");
			expect(has(lines, "X-Neo-Csrf")).toBe(true);
			expect(identityIn(lines)).toEqual([]);
			expect(cloudflareIn(lines)).toEqual([]);
		});

		it("tunnel, an app without a Cloudflare Access policy: none of Cloudflare's arrives, nor its cookie", () => {
			const lines = tunnel("open.example.com");
			expect(has(lines, "X-Harmless")).toBe(true);
			expect(has(lines, AUTHENTIK_CSRF)).toBe(true);
			expect(identityIn(lines)).toEqual([]);
			expect(cloudflareIn(lines)).toEqual([]);
			expect(cookiesIn(lines)).toEqual(["keep=1", "XCF_Authorization=2"]);
			expect(neoIn(lines)).toEqual(["X-Neo-Listener: tunnel"]);
		});

		it("tunnel, a protected app: only Cloudflare's own spelling of its headers is left, and its cookie", () => {
			const lines = tunnel("app.example.com");
			expect(has(lines, "X-Harmless")).toBe(true);
			expect(has(lines, AUTHENTIK_CSRF)).toBe(true);
			expect(identityIn(lines)).toEqual([]);
			expect(neoIn(lines)).toEqual(["X-Neo-Listener: tunnel"]);
			const left = cloudflareIn(lines).map((l) => l.slice(0, l.indexOf(":")));
			expect([...new Set(left)].sort()).toEqual([...CF_ACCESS].sort());
			expect(cookiesIn(lines)).toContain("CF_Authorization=a");
		});

		it("large headers: the private listener takes them, the tunnel's server keeps Caddy's own limit", () => {
			const cookie = ["-H", `Cookie: c=${"x".repeat(40_000)}`, "--http1.1"];
			const status = (url: string, extra: string[]) =>
				run([
					"curl",
					"-sk",
					"--noproxy",
					"*",
					"-o",
					"/dev/null",
					"-w",
					"%{http_code}",
					...cookie,
					...extra,
					url,
				]).out.trim();
			expect(
				status("https://open.lab.example.test/", [
					"--resolve",
					"open.lab.example.test:443:127.0.0.1",
				]),
			).toBe("200");
			expect(
				status(`http://127.0.0.1:${TUNNEL_PORT}/`, [
					"-H",
					"Host: open.example.com",
				]),
			).toBe("431");
		});

		it("tunnel, the panel: the same, and its page's headers stay", () => {
			const lines = tunnel("neo.example.com");
			expect(has(lines, "X-Neo-Csrf")).toBe(true);
			expect(identityIn(lines)).toEqual([]);
			expect(cloudflareIn(lines).some((l) => l.includes("_"))).toBe(false);
		});
	},
);
