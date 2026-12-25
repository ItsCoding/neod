import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSoftAuthenticator } from "../../apps/server/test/webauthn.js";
import {
	CF_TOKEN,
	type GatewayHost,
	installGatewayHost,
	NAMES,
	PANEL_HOST,
	removeGatewayHost,
	ZONE,
} from "./gateway-host.js";
import { container, run, sh, skipRealHost } from "./helpers.js";
import { PASSWORD } from "./neo-host.js";
import { waitFor } from "./vm-api.js";

// The sign-in for apps from outside on a real host: the installed units, Caddy's tunnel server and neod. The Cloudflare API is
// the fake; `curl` inside the target stands in for the connector and sends to Caddy's tunnel server what cloudflared would.
// The passkey is a software one, in this test. Not verified here: Cloudflare's edge, a real app, a browser.

const remote = `/var/tmp/neo-signin-public-test-${process.pid}`;
const MINUTES = 60_000;
const TUNNEL = 8444;
const HOST = `signin.${NAMES.base}`;
const ORIGIN = `https://${HOST}`;
const OWNER_EMAIL = "owner@example.test";
const CALLBACK = "https://app.example.test/callback";
const SERVICE = "neo-signin-public.service";
const SOCKET = "neo-signin-public.socket";
const FILE_SOCKET = "/run/neo-signin-public.sock";

interface Answer {
	code: number;
	headers: string;
	body: string;
}

/** What cloudflared sends to Caddy's tunnel server: one curl in the target, the body through stdin. */
function viaTunnel(
	host: string,
	path: string,
	opts: {
		method?: string;
		headers?: Record<string, string>;
		body?: string;
	} = {},
): Answer {
	const headers: Record<string, string> = {
		Host: host,
		"Cf-Connecting-Ip": "198.51.100.7",
		"X-Forwarded-Proto": "https",
		...opts.headers,
	};
	const r = spawnSync(
		"docker",
		[
			"exec",
			"-i",
			container,
			"curl",
			"-sS",
			"-i",
			"--max-time",
			"20",
			"-w",
			"\n%{http_code}",
			...(opts.method ? ["-X", opts.method] : []),
			...Object.entries(headers).flatMap(([k, v]) => ["-H", `${k}: ${v}`]),
			...(opts.body === undefined ? [] : ["--data-binary", "@-"]),
			`http://127.0.0.1:${TUNNEL}${path}`,
		],
		{ input: opts.body ?? "", encoding: "utf8", maxBuffer: 4 * 1024 * 1024 },
	);
	const out = r.stdout ?? "";
	const cut = out.lastIndexOf("\n");
	const raw = out.slice(0, cut);
	const at = raw.indexOf("\r\n\r\n");
	return {
		code: Number(out.slice(cut + 1)),
		headers: at < 0 ? raw : raw.slice(0, at),
		body: at < 0 ? "" : raw.slice(at + 4),
	};
}

const headerOf = (answer: Answer, name: string): string =>
	new RegExp(`^${name}:\\s*([^\\r\\n]*)`, "im").exec(answer.headers)?.[1] ?? "";

/** A browser at the public name: it keeps the cookies and posts as the service's own page does. */
function browser() {
	const cookies = new Map<string, string>();
	const send = (
		path: string,
		opts: {
			method?: string;
			body?: string;
			headers?: Record<string, string>;
		} = {},
	) => {
		const jar = [...cookies].map(([k, v]) => `${k}=${v}`).join("; ");
		const answer = viaTunnel(HOST, path, {
			...opts,
			headers: { ...(jar ? { Cookie: jar } : {}), ...opts.headers },
		});
		for (const [, name, value] of answer.headers.matchAll(
			/^set-cookie:\s*([^=;\r\n]+)=([^;\r\n]*)/gim,
		)) {
			if (value) cookies.set(name as string, value);
			else cookies.delete(name as string);
		}
		return answer;
	};
	return {
		cookies,
		get: (path: string) => send(path),
		post: (path: string, value: unknown) =>
			send(path, {
				method: "POST",
				body: JSON.stringify(value),
				headers: {
					"content-type": "application/json",
					origin: ORIGIN,
					"sec-fetch-site": "same-origin",
				},
			}),
	};
}

const unitState = (unit: string) =>
	sh(`systemctl show ${unit} --property ActiveState --value`).trim();

describe.skipIf(skipRealHost)(
	"the sign-in for apps from outside, on a real host",
	{ timeout: 10 * MINUTES },
	() => {
		let host: GatewayHost;
		const app = { id: "", secret: "" };
		const device = createSoftAuthenticator();
		/** When this file began, by the target's clock: its journal keeps what earlier files wrote. */
		let since = "";
		/** Everything that must be in no journal line. */
		const secrets: string[] = [OWNER_EMAIL];

		const critical = <T>(path: string, input: unknown): T => {
			host.api.do("auth.confirm", { password: PASSWORD });
			return host.api.do<T>(path, input);
		};

		beforeAll(async () => {
			since = sh("date +%s").trim();
			host = await installGatewayHost(remote, [
				"home",
				"docker",
				"docker.tunnel",
				"settings",
				"settings.network",
				"app-login",
				"app-login.provider",
			]);
			host.api.login(PASSWORD);
			host.api.do("network.gateway.configure", {
				names: NAMES,
				token: CF_TOKEN,
			});
			await waitFor(
				"the gateway's names",
				() =>
					run([
						"curl",
						"-fsS",
						"--unix-socket",
						"/run/neo-caddy/admin.sock",
						"http://localhost/config/apps/http",
					]).out.includes(PANEL_HOST),
				3 * MINUTES,
				2000,
			);
			sh(`neo app-login owner --email ${OWNER_EMAIL}`);
			critical("cloudflare.setToken", { token: CF_TOKEN });
			critical("cloudflare.createTunnel", { name: "neo-signin-test" });
			expect(
				critical<{ name: string }>("signInProvider.publish", {
					label: "signin",
				}).name,
			).toBe(HOST);

			const added = sh(
				`neo app-login provider client add Photos --redirect ${CALLBACK}`,
			);
			app.id = /^id: (\S+)$/m.exec(added)?.[1] ?? "";
			app.secret = /^secret: (\S+)$/m.exec(added)?.[1] ?? "";
			expect(app.id && app.secret, added).toBeTruthy();
			secrets.push(app.secret);

			// the owner's passkey for outside, made from the panel
			const options = critical<Parameters<typeof device.register>[0]>(
				"signInProvider.ownerPasskeyOptions",
				{},
			);
			host.api.do("signInProvider.ownerPasskeyAdd", {
				name: "Test",
				response: device.register(options, {
					origin: `https://${PANEL_HOST}`,
				}),
			});
		}, 60 * MINUTES);

		afterAll(() => {
			// NEO_TEST_KEEP=1 leaves the host as it is, to look at it after a failure.
			if (process.env.NEO_TEST_KEEP === "1") return;
			removeGatewayHost(host);
		}, 15 * MINUTES);

		it("a foreign Host never reaches the service", async () => {
			await waitFor(
				"the route of the public name",
				() => viaTunnel(HOST, "/jwks").code === 200,
				2 * MINUTES,
				2000,
			);
			sh(`systemctl stop ${SERVICE}`);
			for (const other of [
				"evil.example.com",
				PANEL_HOST,
				`login.${ZONE}`,
				`other.${NAMES.base}`,
				`x.${HOST}`,
				"localhost",
			]) {
				const answer = viaTunnel(other, "/.well-known/openid-configuration");
				expect(answer.body, other).not.toContain("authorization_endpoint");
			}
			// nothing connected to the socket, so nothing started it
			expect(unitState(SERVICE)).toBe("inactive");
			expect(viaTunnel(HOST, "/jwks").code).toBe(200);
			expect(unitState(SERVICE)).toBe("active");
		});

		it("discovery and keys through the gateway name the public name only", () => {
			const found = viaTunnel(HOST, "/.well-known/openid-configuration");
			expect(found.code, found.body).toBe(200);
			const config = JSON.parse(found.body) as Record<string, unknown>;
			expect(config.issuer).toBe(ORIGIN);
			const addresses = Object.entries(config).filter(
				([key]) => key.endsWith("_endpoint") || key === "jwks_uri",
			);
			expect(addresses.length).toBeGreaterThan(2);
			for (const [key, value] of addresses)
				expect(value, key).toMatch(new RegExp(`^${ORIGIN}/`));
			expect(found.body).not.toMatch(/localhost|127\.0\.0\.1|neo\.lab\./);
			const keys = viaTunnel(HOST, "/jwks");
			expect(keys.code).toBe(200);
			const listed = (JSON.parse(keys.body) as { keys: object[] }).keys;
			expect(listed.length).toBeGreaterThan(0);
			for (const key of listed) expect(key).not.toHaveProperty("d");
		});

		it("a whole sign-in ends with a code and a token", () => {
			const agent = browser();
			const verifier = randomBytes(32).toString("base64url");
			const query = new URLSearchParams({
				response_type: "code",
				client_id: app.id,
				redirect_uri: CALLBACK,
				scope: "openid email profile groups",
				state: "state-1",
				code_challenge: createHash("sha256")
					.update(verifier)
					.digest("base64url"),
				code_challenge_method: "S256",
			});
			const local = (address: string) => {
				const url = new URL(address, ORIGIN);
				return `${url.pathname}${url.search}`;
			};
			const started = agent.get(`/authorize?${query}`);
			expect(started.code, started.body).toBe(303);
			const page = local(headerOf(started, "location"));
			expect(page).toMatch(/^\/interaction\//);
			const shown = agent.get(page);
			expect(shown.body).toContain("Sign in to continue to Photos.");

			const asked = agent.post(`${page}/options`, {});
			expect(asked.code, asked.body).toBe(200);
			const verified = agent.post(`${page}/verify`, {
				response: device.assert(JSON.parse(asked.body), { origin: ORIGIN }),
			});
			expect(verified.code, verified.body).toBe(200);
			let next = (JSON.parse(verified.body) as { redirectTo: string })
				.redirectTo;
			for (let hop = 0; hop < 6 && !next.startsWith(CALLBACK); hop += 1) {
				const answer = agent.get(local(next));
				expect(answer.code, `${hop} ${answer.body}`).toBe(303);
				next = headerOf(answer, "location");
			}
			const back = new URL(next);
			expect(`${back.origin}${back.pathname}`).toBe(CALLBACK);
			expect(back.searchParams.get("state")).toBe("state-1");
			const code = back.searchParams.get("code") ?? "";
			expect(code).not.toBe("");

			const trade = () =>
				viaTunnel(HOST, "/token", {
					method: "POST",
					headers: {
						authorization: `Basic ${Buffer.from(`${app.id}:${app.secret}`).toString("base64")}`,
						"content-type": "application/x-www-form-urlencoded",
					},
					body: new URLSearchParams({
						grant_type: "authorization_code",
						code,
						redirect_uri: CALLBACK,
						code_verifier: verifier,
					}).toString(),
				});
			const traded = trade();
			expect(traded.code, traded.body).toBe(200);
			const tokens = JSON.parse(traded.body) as {
				id_token: string;
				access_token: string;
			};
			const claims = JSON.parse(
				Buffer.from(
					tokens.id_token.split(".")[1] ?? "",
					"base64url",
				).toString(),
			) as Record<string, unknown>;
			expect(claims).toMatchObject({
				iss: ORIGIN,
				aud: app.id,
				email: OWNER_EMAIL,
				groups: ["owner"],
			});
			secrets.push(
				code,
				tokens.id_token,
				tokens.access_token,
				...agent.cookies.values(),
			);
			// the code works once
			expect(trade().code).toBe(400);
		});

		it("the service's user can open no database, no secret key and no network", () => {
			const probe = sh(`
pid=$(systemctl show ${SERVICE} --property MainPID --value)
uid=$(awk '/^Uid:/{print $2}' /proc/$pid/status)
gid=$(awk '/^Gid:/{print $2}' /proc/$pid/status)
group=$(getent group neo-signin | cut -d: -f3)
grep -E '^(Uid|Groups|CapEff|NoNewPrivs|Seccomp):' /proc/$pid/status
nsenter -t $pid -m -n -- setpriv --reuid=$uid --regid=$gid --groups=$group -- sh -c '
  cat /var/lib/neo/neo.db >/dev/null 2>&1 && echo OPEN database
  cat /etc/neo/secret.key >/dev/null 2>&1 && echo OPEN key
  curl -s --max-time 5 http://127.0.0.1:8080/healthz >/dev/null 2>&1 && echo OPEN neo
  curl -s --max-time 5 --unix-socket /run/neo-caddy/admin.sock http://localhost/config/ >/dev/null 2>&1 && echo OPEN caddy
  curl -s --max-time 5 http://1.1.1.1/ >/dev/null 2>&1 && echo OPEN internet
  test -S /run/neo-signin/api.sock && echo api-socket
  echo "links: $(ls /sys/class/net | tr "\\n" " ")"
  true
'
# as root, because the service may pass through the folder of its socket and not list it
echo "sockets: $(nsenter -t $pid -m -- find /run -type s | tr '\\n' ' ')"
`);
			expect(probe).not.toContain("OPEN");
			expect(probe).toContain("api-socket");
			// of all the sockets of the host under /run, neod's one for this service
			expect(probe).toMatch(/^sockets: \/run\/neo-signin\/api\.sock $/m);
			expect(probe).toMatch(/^CapEff:\s+0+$/m);
			expect(probe).toMatch(/^NoNewPrivs:\s+1$/m);
			expect(probe).toMatch(/^Seccomp:\s+2$/m);
			// a throwaway user: not root, not neo
			const uid = Number(/^Uid:\s+(\d+)/m.exec(probe)?.[1]);
			expect(uid).toBeGreaterThan(1000);
			expect(sh("id -u neo").trim()).not.toBe(String(uid));
		});

		it("verify.sh finds the service confined and its socket as it is meant to be", () => {
			const r = run(["bash", `${host.remote}/a/neo/install/verify.sh`]);
			const lines = `${r.out}\n${r.err}`
				.split("\n")
				.filter((line) => /signin|sign-in service|neo-signin/i.test(line));
			expect(lines.length, r.out).toBeGreaterThan(8);
			for (const line of lines) expect(line).not.toMatch(/FAIL/i);
		});

		it("neod stopped: the socket is down and nothing starts neod; after a restart the service answers again", async () => {
			sh("systemctl stop neo.service");
			try {
				await waitFor(
					"the socket to be gone",
					() => unitState(SOCKET) !== "active",
					30_000,
					500,
				);
				expect(unitState(SERVICE)).not.toBe("active");
				expect(run(["test", "-S", FILE_SOCKET]).status).not.toBe(0);
				expect(
					viaTunnel(HOST, "/.well-known/openid-configuration").code,
				).not.toBe(200);
				expect(unitState("neo.service")).toBe("inactive");
				expect(unitState(SERVICE)).not.toBe("active");
			} finally {
				sh("systemctl start neo.service");
				await host.api.waitHealthy();
			}
			await waitFor(
				"the service to answer",
				() => viaTunnel(HOST, "/jwks").code === 200,
				2 * MINUTES,
				2000,
			);
			expect(unitState(SOCKET)).toBe("active");
		});

		it("no line of the journal of caddy, neod or the service holds a code, a token, a secret or an e-mail", () => {
			// the sign-in of the case above put its values in the list
			expect(secrets.length).toBeGreaterThan(3);
			const journal = sh(
				`journalctl --no-pager -o cat --since @${since} -u neo.service -u neo-caddy.service -u ${SERVICE} -u ${SOCKET}`,
			);
			expect(journal.length).toBeGreaterThan(0);
			for (const [index, value] of secrets.entries())
				expect(journal.includes(value), `value ${index}`).toBe(false);
		});
	},
);
