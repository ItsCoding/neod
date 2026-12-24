import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { COPIED_HEADERS } from "../../apps/server/src/app-login/identity.js";
import { buildCaddyConfig } from "../../apps/server/src/gateway/caddy-config.js";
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

// The second neod: it takes a request only with its session cookie and CSRF header, under its own name and from the
// origin it was told about (`neo gateway also-at`). Its answer is the header lines it got.
const NEOD_SCRIPT = `#!/bin/sh
cr=$(printf '\\r')
read -r request
head=$(while IFS= read -r line; do
	line=\${line%"$cr"}
	[ -z "$line" ] && break
	printf '%s\\n' "$line"
done)
has() { printf '%s\\n' "$head" | grep -qiE "$1"; }
status='403 Forbidden'
has '^cookie:.*__Host-neo_session=s1' && has '^x-neo-csrf: c1$' && has '^host: ${NEOD_HOST}$' &&
	has '^origin: https://${MARKED}$' && status='200 OK'
printf 'HTTP/1.1 %s\\r\\nContent-Type: text/plain\\r\\nConnection: close\\r\\nContent-Length: %s\\r\\n\\r\\n%s' "$status" "\${#head}" "$head"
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

const toNeod = (id: string, label: string, auth: "none" | "login") => ({
	id,
	label,
	listener: "internal" as const,
	owner: { kind: "app" as const, id },
	upstream: {
		host: "127.0.0.1",
		port: NEOD_PORT,
		scheme: "https" as const,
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
			toNeod("secondsecond", "second", "login"),
			toNeod("plainplainpl", "plain", "none"),
		],
		otherNeods: new Map([["secondsecond", NEOD_HOST]]),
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
				`printf 'subjectAltName=DNS:${NEOD_HOST},IP:127.0.0.1\\n' > ${DIR}/neod.ext`,
				`openssl x509 -req -days 2 -in ${DIR}/neod.csr -CA ${DIR}/ca.pem -CAkey ${DIR}/ca.key -CAcreateserial -extfile ${DIR}/neod.ext -out ${DIR}/neod.pem`,
			].join(" && "),
		);
		sh(
			`systemd-run --unit=neo-login-neod socat OPENSSL-LISTEN:${NEOD_PORT},bind=127.0.0.1,fork,reuseaddr,cert=${DIR}/neod.pem,key=${DIR}/neod.key,verify=0 EXEC:${DIR}/neod.sh`,
		);
		sh(
			`systemd-run --unit=neo-login-app socat TCP-LISTEN:${APP_PORT},bind=127.0.0.1,fork,reuseaddr EXEC:${DIR}/app.sh`,
		);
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
			"Cookie: neo_session=c; __Host-neo_way=owner; __Host-neo_session=d; more=2",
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

	it("neod down: the app is not reached and the visitor gets a page", () => {
		const before = reached();
		sh("systemctl stop neo-login-auth.service");
		const got = visit("full", ["Accept: text/html"]);
		expect(got.status).toBeGreaterThanOrEqual(502);
		expect(got.head).toContain("content-type: text/html");
		expect(reached()).toBe(before);
	});

	it("sign-in through the gateway to a second neod works when marked, not when unmarked", () => {
		const send = (host: string) =>
			ask(host, "/trpc/auth.login", [
				"Cookie: __Host-neo_session=s1; __Host-neo_svc=grant; test=full",
				"x-neo-csrf: c1",
				`Origin: https://${MARKED}`,
				...FORGED,
			]);

		const marked = send(MARKED);
		expect(marked.status).toBe(200);
		const got = marked.body.join("\n");
		expect(got).toContain("__Host-neo_session=s1");
		// this gateway's own grant and what it or the visitor says about who signed in stay here
		expect(got).not.toContain("__Host-neo_svc");
		expect(identityIn(marked.body)).toEqual([]);

		const unmarked = send(UNMARKED);
		expect(unmarked.status).toBe(403);
		const plain = unmarked.body.join("\n").toLowerCase();
		expect(plain).not.toContain("__host-neo_session");
		expect(plain).not.toContain("x-neo-csrf");
	});
});
