import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { COPIED_HEADERS } from "../../apps/server/src/app-login/identity.js";
import { buildCaddyConfig } from "../../apps/server/src/gateway/caddy-config.js";
import { leadsTo } from "../../apps/server/src/gateway/leads-to.js";
import { DEFAULT_TOKEN_FILE } from "../../apps/server/src/gateway/placeholders.js";
import { container, releaseTarball, run, sh, skipRealHost } from "./helpers.js";

// A `login` app on a real Caddy: who signed in reaches the app from neod's answer to the check and from nowhere else.
// The app and neod are shell scripts: the app answers with the header lines exactly as it got them, neod answers the
// check by a cookie the test sends. Only Caddy is needed in the target (from the release, or NEO_TEST_CADDY).
// The same Caddy also publishes a second neod, a stand-in behind https with a certificate of a test authority.

const DIR = "/var/tmp/neo-login-test";
const UNITS = [
	"neo-login-app",
	"neo-login-auth",
	"neo-login-signin",
	"neo-login-neod",
	"neo-login-caddy",
];
const APP_PORT = 3000;
const APP = "immich.lab.example.test";
/** A desktop-only address and an open one, in front of the same app. */
const DESKTOP = "grafana.lab.example.test";
const OPEN = "wiki.lab.example.test";
/** What the scripted check hands out as the signed pass; Caddy does not look into it. */
const PASS = "eyJhbGciOiJFUzI1NiJ9.eyJhdWQiOlsiYXBwIl19.c2lnbmF0dXJl";
const NEOD_PORT = 3443;
/** The name the second neod answers to, and the two addresses it is published under: one marked, one not. */
const NEOD_HOST = "neo.lab2.example.test";
const MARKED = "second.lab.example.test";
const UNMARKED = "plain.lab.example.test";
/** Marked with a name the second neod's certificate does not carry. */
const WRONG = "third.lab.example.test";

// The second neod: it takes a request only with its session cookie, under its own name and from the origin it was told
// about (`neo gateway also-at`), and a change also only with its anti-forgery header. A websocket, as its terminals use,
// carries no such header: its origin is what counts. The answer is the header lines it got; after a websocket upgrade it
// sends them and then every byte back.
const NEOD_SCRIPT = `#!/bin/sh
cr=$(printf '\\r')
read -r method path version
head=$(while IFS= read -r line; do
	line=\${line%"$cr"}
	[ -z "$line" ] && break
	printf '%s\\n' "$line"
done)
has() { printf '%s\\n' "$head" | grep -qiE "$1"; }
ok=yes
has '^cookie:.*__Host-neo_session=s1' || ok=no
has '^host: ${NEOD_HOST}$' || ok=no
has '^origin: https://${MARKED}$' || ok=no
if [ "$method" = POST ]; then has '^x-neo-csrf: c1$' || ok=no; fi
answer() { printf 'HTTP/1.1 %s\\r\\nContent-Type: text/plain\\r\\nConnection: close\\r\\nContent-Length: %s\\r\\n\\r\\n%s' "$1" "\${#head}" "$head"; }
if [ "$ok" = no ]; then answer '403 Forbidden'
elif has '^upgrade: websocket$'; then
	printf 'HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\n\\r\\n'
	printf '%s\\nend-of-head\\n' "$head"
	exec cat
else answer '200 OK'
fi
`;

const APP_SCRIPT = `#!/bin/sh
cr=$(printf '\\r')
read -r request
echo reached >> ${DIR}/app.log
body=$(while IFS= read -r line; do
	line=\${line%"$cr"}
	[ -z "$line" ] && break
	printf '%s\\n' "$line"
done)
# an answer that stops before its length
case "$request" in
	*' /broken'*) printf 'HTTP/1.1 200 OK\\r\\nContent-Type: text/plain\\r\\nConnection: close\\r\\nContent-Length: 4096\\r\\n\\r\\nhalf'; exit 0 ;;
esac
printf 'HTTP/1.1 200 OK\\r\\nContent-Type: text/plain\\r\\nConnection: close\\r\\nContent-Length: %s\\r\\n\\r\\n%s' "\${#body}" "$body"
`;

// neod's service-auth listener, scripted by the visitor's `test=` cookie
const AUTH_SCRIPT = `#!/bin/sh
cr=$(printf '\\r')
read -r method path version
case=none
while IFS= read -r line; do
	line=\${line%"$cr"}
	[ -z "$line" ] && break
	printf '%s\\n' "$line" >> ${DIR}/auth.log
	case "$line" in
		*test=full*) case=full ;;
		*test=partial*) case=partial ;;
		*test=silent*) case=silent ;;
		*test=refused*) case=refused ;;
	esac
done
answer() { printf 'HTTP/1.1 %s\\r\\n%bConnection: close\\r\\nContent-Length: 0\\r\\n\\r\\n' "$1" "$2"; }
who='Remote-User: owner\\r\\nRemote-Email: owner@example.test\\r\\nRemote-Name: Ren%C3%A9\\r\\nRemote-Groups: owner\\r\\nX-Neo-Jwt-Assertion: ${PASS}\\r\\n'
forged='Remote-User: from-a-refusal\\r\\nRemote-Groups: owner\\r\\n'
case "$path" in
	/.well-known/neo-login/*) answer '204 No Content' 'X-Answered-By: neod\\r\\n' ;;
	*)
		case $case in
			full) answer '200 OK' "$who" ;;
			partial) answer '200 OK' 'Remote-User: owner\\r\\n' ;;
			silent) answer '200 OK' '' ;;
			refused) answer '401 Unauthorized' "$forged" ;;
			*) answer '302 Found' 'Location: https://login.lab.example.test/start\\r\\nSet-Cookie: __Host-neo_login_a=1; Path=/; Secure\\r\\nRemote-User: from-a-redirect\\r\\n' ;;
		esac ;;
esac
`;

const SIGN_IN_SCRIPT = `#!/bin/sh
cr=$(printf '\\r')
while IFS= read -r line; do
	line=\${line%"$cr"}
	[ -z "$line" ] && break
	printf '%s\\n' "$line" >> ${DIR}/signin.log
done
printf 'HTTP/1.1 200 OK\\r\\nContent-Type: text/plain\\r\\nConnection: close\\r\\nContent-Length: 7\\r\\n\\r\\nsign-in'
`;

const toNeod = (
	id: string,
	label: string,
	auth: "none" | "login",
	serverName?: string,
) => ({
	id,
	label,
	listener: "internal" as const,
	owner: { kind: "app" as const, id },
	upstream: {
		host: "127.0.0.1",
		port: NEOD_PORT,
		scheme: "https" as const,
		tlsInsecure: false,
		...(serverName ? { serverName } : {}),
	},
	access: { kind: "any" as const },
	auth,
	createdAt: 1,
	updatedAt: 1,
});

const MARKED_ROUTE = toNeod("secondsecond", "second", "login");
const AUDIENCE = "audience-of-the-second";

const config = () =>
	buildCaddyConfig({
		names: { base: "example.test", sub: "lab" },
		listen: { lan: "127.0.0.1", tailscale: null },
		panelPort: APP_PORT,
		routes: [
			...(
				[
					["immichimmich", "immich", "login"],
					["grafanagrafa", "grafana", "neo"],
					["wikiwikiwiki", "wiki", "none"],
				] as const
			).map(([id, label, auth]) => ({
				id,
				label,
				listener: "internal",
				owner: { kind: "stack", id: label },
				upstream: {
					host: "127.0.0.1",
					port: APP_PORT,
					scheme: "http",
					tlsInsecure: false,
				},
				access: { kind: "any" },
				auth,
				createdAt: 1,
				updatedAt: 1,
			})),
			MARKED_ROUTE,
			// an address whose owner typed the name, so its certificate is checked for it, and marked nothing
			toNeod("plainplainpl", "plain", "none", NEOD_HOST),
			toNeod("thirdthirdth", "third", "none"),
		],
		otherNeods: new Map([
			["secondsecond", NEOD_HOST],
			["thirdthirdth", "neo.lab3.example.test"],
		]),
		audienceOf: (route) => (route.id === MARKED_ROUTE.id ? AUDIENCE : null),
		issuer: "internal",
		acmeCa: "staging",
		tokenFile: DEFAULT_TOKEN_FILE,
		adminSocket: `unix/${DIR}/admin.sock|0660`,
		storageRoot: `${DIR}/data`,
		svcAuthSocket: `${DIR}/auth.sock`,
		appLogin: { socket: `${DIR}/signin.sock` },
	});

const curl = (host: string, path: string, args: string[]) =>
	run([
		"curl",
		"-sk",
		"--max-time",
		"20",
		"--noproxy",
		"*",
		"--resolve",
		`${host}:443:127.0.0.1`,
		...args,
		`https://${host}${path}`,
	]);

/** The status, the response head and the body of one request. */
function ask(
	host: string,
	path: string,
	headers: string[],
	args: string[] = [],
) {
	const r = curl(host, path, [
		...args,
		...headers.flatMap((h) => ["-H", h]),
		"-D",
		"-",
		"-w",
		"\n%{http_code}",
	]);
	const out = r.out.replaceAll("\r", "").trim();
	const status = Number(out.slice(out.lastIndexOf("\n") + 1));
	const split = out.indexOf("\n\n");
	return {
		status,
		head: out.slice(0, split).toLowerCase(),
		body: out.slice(split + 2, out.lastIndexOf("\n")).split("\n"),
	};
}

/** How a CGI-like app reads a header name: no case, and `_` is `-`. */
const read = (line: string) =>
	line.slice(0, line.indexOf(":")).toLowerCase().replaceAll("_", "-");
const copied = new Set(COPIED_HEADERS.map((n) => n.toLowerCase()));
/** Every line of the app's request that names who is signed in, as it arrived. */
const identityIn = (lines: string[]) =>
	lines.filter((l) => copied.has(read(l))).sort();

/** The same names as a visitor can write them himself. */
const FORGED = COPIED_HEADERS.flatMap((name) => [
	`${name}: forged`,
	`${name.toLowerCase()}: forged`,
	`${name.toUpperCase().replaceAll("-", "_")}: forged`,
]);

const WHO = [
	"Remote-Email: owner@example.test",
	"Remote-Groups: owner",
	"Remote-Name: Ren%C3%A9",
	"Remote-User: owner",
	`X-Neo-Jwt-Assertion: ${PASS}`,
];

/** The pass under any spelling a visitor can send it in, and twice. */
const FORGED_PASS = [
	"X-Neo-Jwt-Assertion: forged",
	"X_Neo_Jwt_Assertion: forged",
	"x-nEO-jWT-aSSERTION: forged",
	"X-Neo-Jwt_Assertion: forged",
	"X-Neo-Jwt-Assertion: forged-twice",
];
const passIn = (lines: string[]) =>
	lines.filter((l) => read(l) === "x-neo-jwt-assertion");

const visit = (test: string, headers: string[] = [], version = "--http2") =>
	ask(APP, "/photos", [`Cookie: test=${test}`, ...headers], [version]);

const reached = () => sh(`cat ${DIR}/app.log 2>/dev/null | wc -l`).trim();

const startApp = () =>
	sh(
		`systemctl reset-failed neo-login-app.service 2>/dev/null; systemd-run --unit=neo-login-app socat TCP-LISTEN:${APP_PORT},bind=127.0.0.1,fork,reuseaddr EXEC:${DIR}/app.sh`,
	);

const stopUnits = () =>
	sh(
		`${UNITS.map(
			(u) =>
				`systemctl stop ${u}.service 2>/dev/null; systemctl reset-failed ${u}.service 2>/dev/null;`,
		).join(" ")} true`,
	);

describe.skipIf(skipRealHost)("who signed in, on a real Caddy", () => {
	beforeAll(() => {
		const work = mkdtempSync(join(tmpdir(), "neo-login-"));
		try {
			let caddy = process.env.NEO_TEST_CADDY;
			if (!caddy) {
				execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);
				caddy = join(work, "neo/caddy/caddy");
			}
			const files = {
				"app.sh": APP_SCRIPT,
				"auth.sh": AUTH_SCRIPT,
				"signin.sh": SIGN_IN_SCRIPT,
				"neod.sh": NEOD_SCRIPT,
				"caddy.json": JSON.stringify(config()),
			};
			for (const [name, text] of Object.entries(files))
				writeFileSync(join(work, name), text, { mode: 0o755 });
			stopUnits();
			sh(`rm -rf ${DIR} && mkdir -p ${DIR}`);
			execFileSync("docker", ["cp", caddy, `${container}:${DIR}/caddy`]);
			for (const name of Object.keys(files))
				execFileSync("docker", [
					"cp",
					join(work, name),
					`${container}:${DIR}/${name}`,
				]);
		} finally {
			rmSync(work, { recursive: true, force: true });
		}
		sh(`chmod 755 ${DIR}/caddy ${DIR}/*.sh`);
		const key = "-newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes";
		sh(
			[
				`openssl req -x509 ${key} -days 2 -subj /CN=neo-test-ca -keyout ${DIR}/ca.key -out ${DIR}/ca.pem`,
				`openssl req ${key} -subj /CN=${NEOD_HOST} -keyout ${DIR}/neod.key -out ${DIR}/neod.csr`,
				// the name alone: a check against the address instead of the name would fail
				`printf 'subjectAltName=DNS:${NEOD_HOST}\\n' > ${DIR}/neod.ext`,
				`openssl x509 -req -days 2 -in ${DIR}/neod.csr -CA ${DIR}/ca.pem -CAkey ${DIR}/ca.key -CAcreateserial -extfile ${DIR}/neod.ext -out ${DIR}/neod.pem`,
			].join(" && "),
		);
		sh(
			`systemd-run --unit=neo-login-neod socat OPENSSL-LISTEN:${NEOD_PORT},bind=127.0.0.1,fork,reuseaddr,cert=${DIR}/neod.pem,key=${DIR}/neod.key,verify=0 EXEC:${DIR}/neod.sh`,
		);
		startApp();
		sh(
			`systemd-run --unit=neo-login-auth socat UNIX-LISTEN:${DIR}/auth.sock,fork EXEC:${DIR}/auth.sh`,
		);
		sh(
			`systemd-run --unit=neo-login-signin socat UNIX-LISTEN:${DIR}/signin.sock,fork EXEC:${DIR}/signin.sh`,
		);
		sh(
			`systemd-run --unit=neo-login-caddy --setenv=XDG_CONFIG_HOME=${DIR}/config --setenv=HOME=${DIR} --setenv=SSL_CERT_FILE=${DIR}/ca.pem ${DIR}/caddy run --config ${DIR}/caddy.json`,
		);
		sh(
			`for i in $(seq 1 60); do curl -sk --noproxy '*' --resolve ${APP}:443:127.0.0.1 -o /dev/null https://${APP}/ && exit 0; sleep 1; done; journalctl -u neo-login-caddy --no-pager | tail -30; exit 1`,
		);
	}, 180_000);

	afterAll(() => {
		if (process.env.NEO_TEST_KEEP === "1") return;
		stopUnits();
		sh(`rm -rf ${DIR}`);
	}, 60_000);

	for (const version of ["--http1.1", "--http2"] as const) {
		it(`${version}: a signed-in visitor arrives as neod says, whatever he sent himself`, () => {
			const got = visit("full", FORGED, version);
			expect(got.status).toBe(200);
			expect(identityIn(got.body)).toEqual(WHO);
		});

		it(`${version}: a name neod does not answer does not reach the app from the visitor either`, () => {
			const got = visit("partial", FORGED, version);
			expect(identityIn(got.body)).toEqual(["Remote-User: owner"]);
		});

		it(`${version}: an open path or the home network: the app is reached with no name at all`, () => {
			const got = visit("silent", FORGED, version);
			expect(got.status).toBe(200);
			expect(identityIn(got.body)).toEqual([]);
		});
	}

	it("what neod says arrives whole, whatever the visitor lists in Connection", () => {
		const trick = `Connection: ${COPIED_HEADERS.join(", ")}`;
		const got = visit("full", [...FORGED, trick], "--http1.1");
		expect(got.status).toBe(200);
		expect(identityIn(got.body)).toEqual(WHO);
		const silent = visit("silent", [...FORGED, trick], "--http1.1");
		expect(identityIn(silent.body)).toEqual([]);
	});

	it("neod is not asked with what the visitor claims", () => {
		sh(`rm -f ${DIR}/auth.log`);
		visit("full", FORGED);
		const asked = sh(`cat ${DIR}/auth.log`).split("\n");
		expect(asked.some((l) => l.startsWith("X-Neo-Uri: /photos"))).toBe(true);
		expect(identityIn(asked)).toEqual([]);
	});

	it("a redirect or a refusal of the check reaches the visitor and nothing reaches the app", () => {
		const before = reached();
		const redirect = visit("none");
		expect(redirect.status).toBe(302);
		expect(redirect.head).toContain(
			"location: https://login.lab.example.test/start",
		);
		expect(redirect.head).toContain("set-cookie: __host-neo_login_a=1");
		const refused = visit("refused");
		expect(refused.status).toBe(401);
		expect(reached()).toBe(before);
	});

	it("neod's cookies stay with neod, also a second one of the same name", () => {
		const got = ask(APP, "/", [
			"Cookie: __Host-neo_svc=a; keep=1; test=full; __Host-neo_svc=b; __Host-neo_round=1; __Host-neo_login_x=2",
			"Cookie: neo_session=c; __Host-neo_way=owner; __Host-neo_session=d; more=2; __Host-neo_guest=g",
		]);
		const cookies = got.body
			.filter((l) => read(l) === "cookie")
			.flatMap((l) => l.slice(l.indexOf(":") + 1).split(";"))
			.map((p) => p.trim())
			.filter((p) => p !== "");
		expect(cookies.sort()).toEqual(["keep=1", "more=2", "test=full"]);
	});

	it("the paths of a sign-in are neod's, not the app's", () => {
		const before = reached();
		const got = ask(APP, "/.well-known/neo-login/callback?code=x", []);
		expect(got.head).toContain("x-answered-by: neod");
		expect(reached()).toBe(before);
	});

	it("the sign-in host is neod's, and both it and the panel send HSTS for their own name only", () => {
		const hsts = "strict-transport-security: max-age=86400";
		const signIn = ask("login.lab.example.test", "/start", FORGED);
		expect(signIn.body.join("")).toBe("sign-in");
		expect(signIn.head.split("\n")).toContain(hsts);
		expect(identityIn(sh(`cat ${DIR}/signin.log`).split("\n"))).toEqual([]);
		expect(ask("neo.lab.example.test", "/", []).head.split("\n")).toContain(
			hsts,
		);
		expect(visit("full").head).not.toContain("strict-transport-security");
	});

	it("the pass reaches the app as the check wrote it", () => {
		expect(passIn(visit("full").body)).toEqual([
			`X-Neo-Jwt-Assertion: ${PASS}`,
		]);
	});

	it("a pass a visitor sends never reaches an app", () => {
		const cases = [
			[APP, "full", [`X-Neo-Jwt-Assertion: ${PASS}`]],
			[APP, "silent", []],
			// neither the desktop-only address nor the open one copies anything from a check
			[DESKTOP, "full", []],
			[OPEN, "full", []],
		] as const;
		for (const [host, test, passes] of cases) {
			const got = ask(host, "/", [`Cookie: test=${test}`, ...FORGED_PASS]);
			expect(got.status, host).toBe(200);
			expect(passIn(got.body), `${host} ${test}`).toEqual(passes);
		}
	});

	it("the log of an answer that stops early holds neither the names nor the pass", () => {
		const since = sh("date +%s").trim();
		const journal = `journalctl -u neo-login-caddy --no-pager --since=@${since}`;
		for (const version of ["--http1.1", "--http2"])
			curl(APP, "/broken", [version, "-H", "Cookie: test=full"]);
		sh(
			`for i in $(seq 1 20); do ${journal} | grep -q 'aborting with incomplete response' && break; sleep 0.5; done`,
		);
		const written = sh(journal);
		// the line is there, or this proves nothing
		expect(written).toContain("aborting with incomplete response");
		for (const value of [PASS, "owner@example.test", "Ren%C3%A9"])
			expect(written).not.toContain(value);
		expect(written.toLowerCase()).not.toMatch(
			/"(remote[-_](user|email|name|groups)|x[-_]neo[-_]jwt[-_]assertion)"/,
		);
	});

	// What neod's hosts refuse they refuse with a page of their own, so Caddy must hand all of it to them.
	// curl sends no more than 64 KB of headers over HTTP/2, so only HTTP/1.1 takes the whole jar of one browser.
	for (const [version, cookies] of [
		["--http1.1", 180],
		["--http2", 15],
	] as const)
		it(`${version}: ${cookies} cookies of 4 KB go through Caddy to the sign-in host`, () => {
			// One header line a cookie: curl reads no line of 720 KB, and the server joins them.
			sh(
				`x=$(head -c 4000 /dev/zero | tr '\\0' x); for i in $(seq 1 ${cookies}); do printf 'Cookie: junk%s=%s\\n' $i "$x"; done > ${DIR}/jar`,
			);
			sh(`rm -f ${DIR}/signin.log`);
			const got = ask(
				"login.lab.example.test",
				"/start",
				[],
				[version, "-H", `@${DIR}/jar`],
			);
			expect(got.status).toBe(200);
			expect(Number(sh(`wc -c < ${DIR}/signin.log`))).toBeGreaterThan(
				cookies * 4000,
			);
		});

	/** A sign-in as the second neod's page posts it, with what this gateway and a stranger add. */
	const signInAt = (host: string, headers: string[]) =>
		ask(
			host,
			"/trpc/auth.login",
			[
				...headers,
				`Origin: https://${MARKED}`,
				"X-Neo-Leads-To: forged",
				...FORGED,
			],
			["-X", "POST"],
		);
	const SESSION =
		"Cookie: __Host-neo_session=s1; __Host-neo_svc=grant; test=full";
	const CSRF = "x-neo-csrf: c1";

	it("a marked address reaches the second neod with its cookie, its header, its name and its origin", () => {
		const got = signInAt(MARKED, [SESSION, CSRF]);
		expect(got.status).toBe(200);
		const lines = got.body.join("\n");
		expect(lines).toContain("__Host-neo_session=s1");
		expect(lines.toLowerCase()).toContain(`host: ${NEOD_HOST}`);
		// this gateway's own grant and what it or the visitor says about who signed in stay here
		expect(lines).not.toContain("__Host-neo_svc");
		expect(identityIn(got.body)).toEqual([]);
		// what the second neod asks for is the visitor's to bring: the gateway adds none of it
		expect(signInAt(MARKED, [SESSION]).status).toBe(403);
		expect(signInAt(MARKED, ["Cookie: test=full", CSRF]).status).toBe(403);
	});

	it("an address that is not marked loses the cookie, the header and the name", () => {
		const got = signInAt(UNMARKED, [SESSION, CSRF]);
		expect(got.status).toBe(403);
		const lines = got.body.join("\n").toLowerCase();
		expect(lines).not.toContain("__host-neo_session");
		expect(lines).not.toContain("x-neo-csrf");
		expect(lines).not.toContain(`host: ${NEOD_HOST}`);
	});

	it("a marked address whose certificate does not carry the name is not reached", () => {
		expect(signInAt(WRONG, [SESSION, CSRF]).status).toBe(502);
	});

	it("the marked address says of itself what it was built for, over what a visitor says", () => {
		sh(`: > ${DIR}/auth.log`);
		signInAt(MARKED, [SESSION, CSRF]);
		const said = sh(`cat ${DIR}/auth.log`)
			.split("\n")
			.filter((line) => line.toLowerCase().startsWith("x-neo-leads-to:"));
		expect(said).toEqual([
			`X-Neo-Leads-To: ${leadsTo(AUDIENCE, MARKED_ROUTE, NEOD_HOST)}`,
		]);
	});

	/** A websocket as a terminal opens it: the upgrade, then what is typed. */
	const terminal = (host: string) => {
		const request = [
			"GET /ws/terminal/one HTTP/1.1",
			`Host: ${host}`,
			"Upgrade: websocket",
			"Connection: Upgrade",
			"Sec-WebSocket-Version: 13",
			"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
			`Origin: https://${MARKED}`,
			SESSION,
		]
			.map((line) => `${line}\\r\\n`)
			.join("");
		return sh(
			`(printf '${request}\\r\\n'; sleep 2; printf 'typed-into-it\\n'; sleep 2) | timeout 10 openssl s_client -quiet -servername ${host} -connect 127.0.0.1:443 2>/dev/null; true`,
		);
	};

	it("a terminal's websocket goes through the marked address, both ways", () => {
		const got = terminal(MARKED);
		expect(got).toContain("101 Switching Protocols");
		const [head = "", after = ""] = got.split("end-of-head");
		expect(head).toContain("__Host-neo_session=s1");
		expect(head).not.toContain("__Host-neo_svc");
		expect(after).toContain("typed-into-it");
	});

	it("and through no other address", () => {
		const got = terminal(UNMARKED);
		expect(got).toContain("403 Forbidden");
		expect(got).not.toContain("101 Switching Protocols");
	});

	it("a dead app behind the sign-in: the visitor gets a page that says so, under a policy of its own", () => {
		sh("systemctl stop neo-login-app.service");
		try {
			const got = visit("full", ["Accept: text/html"]);
			expect(got.status).toBe(502);
			expect(got.head).toContain("content-type: text/html");
			expect(got.head).toContain("content-security-policy:");
			// the app's page, not the one about neod's check
			expect(got.body.join("\n")).toContain("immich can’t be reached");
		} finally {
			startApp();
		}
		sh(
			`for i in $(seq 1 20); do curl -sk --noproxy '*' --resolve ${APP}:443:127.0.0.1 -H 'Cookie: test=full' -f -o /dev/null https://${APP}/ && exit 0; sleep 0.5; done; exit 1`,
		);
	});

	it("neod down: the app is not reached and the visitor gets a page", () => {
		const before = reached();
		sh("systemctl stop neo-login-auth.service");
		const got = visit("full", ["Accept: text/html"]);
		expect(got.status).toBeGreaterThanOrEqual(502);
		expect(got.head).toContain("content-type: text/html");
		expect(reached()).toBe(before);
	});
});
