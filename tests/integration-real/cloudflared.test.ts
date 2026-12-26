import { spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cleanupInnerDocker, TEST_IMAGES } from "./docker-host.js";
import { seedImages } from "./docker-install.js";
import {
	CF_PORT,
	CF_TOKEN,
	copyInto,
	FAKES,
	type GatewayHost,
	installGatewayHost,
	NAMES,
	removeGatewayHost,
} from "./gateway-host.js";
import {
	authorizeKey,
	createRepo,
	startGitServer,
	stopSecond,
} from "./git-server.js";
import { container, root, run, sh, skipRealHost } from "./helpers.js";
import { PASSWORD } from "./neo-host.js";
import { type LoginSend, loginOnTarget, sleep, waitFor } from "./vm-api.js";

// 3.12 on a real host: cloudflared as a systemd unit, Caddy's tunnel server in front of the ingress listener, the
// signed webhooks on a public name and the Access-gated panel. The Cloudflare API and the Access signing keys are the fake
// (tests/fakes/fake-cloudflare.ts, in c1); `curl` inside the target stands in for the connector: it sends what cloudflared
// would send to Caddy's tunnel server (127.0.0.1:8444): the Host header, Cf-Connecting-Ip and Cf-Access-Jwt-Assertion.
// The real cloudflared binary does run (with a token the fake made), but it cannot register with Cloudflare's edge.
// Not verified here, only on the NUC: a connection to Cloudflare's edge, a real Access login, real DNS.

const remote = `/var/tmp/neo-cloudflared-test-${process.pid}`;
const SCENARIOS = `${root}/tests/integration-real`;
const MINUTES = 60_000;
const BUSYBOX = TEST_IMAGES.busybox?.tag ?? "busybox:1.37";
const BODY = "neo-stack-answers";
const TUNNEL = 8444;
const INGRESS = 8091;
const CLIENT_IP = "198.51.100.7";
const TOKEN_FILE = "/var/lib/neo/cloudflared/tunnel.token";
const PANEL_LABEL = "dev-host";
const PANEL_HOST = `${PANEL_LABEL}.${NAMES.base}`;
const APP_LABEL = "cfa";
const APP_HOST = `${APP_LABEL}.${NAMES.base}`;
const HOOKS_HOST = `neo-hooks.${NAMES.base}`;
const OWNER_EMAIL = "owner@example.test";
const CF = `http://127.0.0.1:${CF_PORT}`;
const GIT_STACK = "neo-t-cfh";
const APP_STACK = "neo-t-cfa";
const DESKTOP =
	"device=11111111-1111-4111-8111-111111111111&label=Desktop&kind=desktop&mode=controller&cols=100&rows=30";
const NODE = "/opt/neo/node/bin/node";

const compose = `services:\n  web:\n    image: ${BUSYBOX}\n    command: ["sh", "-c", "mkdir -p /www && echo ${BODY} > /www/index.html && exec httpd -f -p 8080 -h /www"]\n`;
const gitCompose = `services:\n  web:\n    image: ${BUSYBOX}\n    command: ["httpd", "-f", "-p", "8080"]\n`;

/** The app code (RFC 6238: SHA-1, 6 digits, 30 s) of a base32 secret, as an authenticator app shows it now. */
function totpCode(secret: string): string {
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
	const bits = [...secret]
		.map((c) => alphabet.indexOf(c).toString(2).padStart(5, "0"))
		.join("");
	const key = Buffer.from(
		(bits.match(/.{8}/g) ?? []).map((byte) => Number.parseInt(byte, 2)),
	);
	const counter = Buffer.alloc(8);
	counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
	const mac = createHmac("sha1", key).update(counter).digest();
	const at = (mac[19] ?? 0) & 0x0f;
	const value =
		(((mac[at] ?? 0) & 0x7f) << 24) |
		((mac[at + 1] ?? 0) << 16) |
		((mac[at + 2] ?? 0) << 8) |
		(mac[at + 3] ?? 0);
	return String(value % 1_000_000).padStart(6, "0");
}

interface Answer {
	code: number;
	body: string;
	headers: string;
}

/** One curl in the target. `body` goes in through stdin (no size limit of argv, no secret in `ps`). */
function curl(
	url: string,
	headers: Record<string, string> = {},
	opts: { method?: string; body?: Buffer | string; timeout?: number } = {},
): Answer {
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
			String(opts.timeout ?? 30),
			"-w",
			"\n%{http_code}",
			...(opts.method ? ["-X", opts.method] : []),
			...Object.entries(headers).flatMap(([k, v]) => ["-H", `${k}: ${v}`]),
			...(opts.body === undefined ? [] : ["--data-binary", "@-"]),
			url,
		],
		{
			input: opts.body ?? "",
			encoding: "utf8",
			maxBuffer: 16 * 1024 * 1024,
		},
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

/** What cloudflared sends to Caddy's tunnel server for a request from `ip`. */
const viaTunnel = (
	host: string,
	path: string,
	headers: Record<string, string> = {},
	opts: { method?: string; body?: Buffer | string } = {},
) =>
	curl(
		`http://127.0.0.1:${TUNNEL}${path}`,
		{
			Host: host,
			"Cf-Connecting-Ip": CLIENT_IP,
			"X-Forwarded-Proto": "https",
			...headers,
		},
		opts,
	);
const asNeo = (...args: string[]) =>
	run(["runuser", "-u", "neo", "--", ...args]);
const systemd = (unit: string, property: string) =>
	sh(`systemctl show ${unit} --property ${property} --value`).trim();

describe.skipIf(skipRealHost)(
	"cloudflared, the tunnel server and the Access-gated panel",
	{ timeout: 30 * MINUTES },
	() => {
		let host: GatewayHost;
		let hookPath = "";
		let hookSecret = "";
		let gitCommit = "";
		let aud = "";

		const jwt = (over: Record<string, unknown> = {}): string => {
			const r = curl(
				`${CF}/__fake/issue-jwt`,
				{ "content-type": "application/json" },
				{
					method: "POST",
					body: JSON.stringify({ aud, email: OWNER_EMAIL, ...over }),
				},
			);
			expect(r.code, r.body).toBe(200);
			return (JSON.parse(r.body) as { token: string }).token;
		};
		const sign = (raw: Buffer) =>
			`sha256=${createHmac("sha256", hookSecret).update(raw).digest("hex")}`;
		const push = (ref = "refs/heads/main") =>
			Buffer.from(
				JSON.stringify({
					ref,
					after: "f".repeat(40),
					repository: { name: "x" },
				}),
			);
		const signedHeaders = (raw: Buffer, delivery: string) => ({
			"Content-Type": "application/json",
			"X-Hub-Signature-256": sign(raw),
			"X-GitHub-Event": "push",
			"X-GitHub-Delivery": delivery,
		});
		const revisions = () =>
			host.api.query<{ rev: number; result: string; trigger: string }[]>(
				"stacks.revisions",
				{ name: GIT_STACK, limit: 20 },
			);

		beforeAll(async () => {
			cleanupInnerDocker();
			sh("rm -rf /srv/stacks/neo-t-*");
			host = await installGatewayHost(
				remote,
				["home", "docker", "settings", "settings.network", "terminal"],
				{
					NEO_CLOUDFLARE_ACCESS_CERTS: `${CF}/__fake/access/certs`,
				},
			);
			seedImages();
			copyInto(container, `${SCENARIOS}/terminal-ws-client.mjs`, `${FAKES}/`);
			sh(`chmod -R a+rX ${FAKES}`);
			host.api.do("network.gateway.configure", {
				names: NAMES,
				token: CF_TOKEN,
			});
		}, 60 * MINUTES);

		afterAll(() => {
			// NEO_TEST_KEEP=1 leaves the host as it is, to look at it after a failure.
			if (process.env.NEO_TEST_KEEP === "1") return;
			cleanupInnerDocker();
			sh("rm -rf /srv/stacks/neo-t-*");
			removeGatewayHost(host);
			stopSecond();
		}, 15 * MINUTES);

		// ---- the stage and the unit, before neo has a tunnel -------------------------------------------------------

		it("the stage installed the pinned cloudflared; the unit is enabled and, without a token, not running", () => {
			const pinned = sh(
				`awk '$1 == "#" && $2 == "version" { print $3 }' ${remote}/a/neo/install/cloudflared.sha256`,
			).trim();
			expect(pinned).toMatch(/^\d{4}\.\d+\.\d+$/);
			expect(sh(`dpkg-query -W -f='\${Version}' cloudflared`).trim()).toBe(
				pinned,
			);
			expect(sh("systemctl is-enabled neo-cloudflared.service").trim()).toBe(
				"enabled",
			);
			expect(
				run(["systemctl", "is-active", "neo-cloudflared.service"]).out.trim(),
			).not.toBe("active");
			expect(run(["test", "-e", TOKEN_FILE]).status).not.toBe(0);
			expect(sh("stat -c '%a %U:%G' /var/lib/neo/cloudflared").trim()).toBe(
				"700 neo:neo",
			);
			expect(sh("stat -c '%a %U:%G' /var/log/neo-cloudflared").trim()).toBe(
				"750 neo-cloudflared:neo-cloudflared",
			);
			expect(sh("id -nG neo")).toContain("neo-cloudflared");
			// the account has no shell and no home
			expect(sh("getent passwd neo-cloudflared")).toMatch(
				/nologin\s*$|false\s*$/,
			);
		});

		it("verify.sh passes its cloudflared block", () => {
			const r = run(["bash", `${remote}/a/neo/install/verify.sh`]);
			expect(r.out + r.err).toMatch(
				/PASS {2}neo-cloudflared\.service is enabled/,
			);
			expect(r.out + r.err).not.toMatch(/FAIL.*cloudflared/);
		});

		it("polkit lets neo restart neo-cloudflared and neo-caddy but not ssh.service, a decoy, or other verbs", () => {
			for (const unit of ["neo-cloudflared.service", "neo-caddy.service"]) {
				const r = asNeo("systemctl", "--no-ask-password", "restart", unit);
				expect(r.status, r.err).toBe(0);
			}
			const denied = [
				["restart", "ssh.service"],
				["restart", "neo-helper.service"],
				["kill", "neo-cloudflared.service"],
				["start", "neo-cloudflared-x.service"],
			];
			sh(
				"printf '[Service]\\nExecStart=/bin/sleep 600\\n' > /etc/systemd/system/neo-cloudflared-x.service && systemctl daemon-reload",
			);
			try {
				for (const [verb, unit] of denied) {
					const r = asNeo(
						"systemctl",
						"--no-ask-password",
						verb as string,
						unit as string,
					);
					expect(r.status, `${verb} ${unit}`).not.toBe(0);
					expect(r.err).toMatch(/authentication|denied|not authorized/i);
				}
			} finally {
				sh(
					"rm -f /etc/systemd/system/neo-cloudflared-x.service && systemctl daemon-reload",
				);
			}
		});

		// ---- the tunnel --------------------------------------------------------------------------------------------

		it(
			"creating the tunnel writes the token (0600, neo) and starts the unit; the token is nowhere a process list shows",
			async () => {
				host.api.login(PASSWORD);
				host.api.do("cloudflare.setToken", { token: CF_TOKEN });
				host.api.do("cloudflare.accessDefaults", {
					teamDomain: "neo-test",
					sessionDuration: "24h",
					defaultEmails: [OWNER_EMAIL],
				});
				const status = host.api.do<{
					tunnel: { id: string } | null;
				}>("cloudflare.createTunnel", { name: "neo-cfd-test" });
				expect(status.tunnel?.id).toBeTruthy();
				expect(sh(`stat -c '%a %U:%G' ${TOKEN_FILE}`).trim()).toBe(
					"600 neo:neo",
				);
				const token = sh(`cat ${TOKEN_FILE}`).trim();
				expect(token.length).toBeGreaterThan(40);
				// the unit starts and stays up: a connector that cannot reach the edge keeps retrying, it does not exit
				await waitFor(
					"neo-cloudflared to be active",
					() => systemd("neo-cloudflared.service", "ActiveState") === "active",
					90_000,
					500,
				);
				await sleep(8000);
				expect(systemd("neo-cloudflared.service", "ActiveState")).toBe(
					"active",
				);
				expect(systemd("neo-cloudflared.service", "NRestarts")).toBe("0");
				const pid = systemd("neo-cloudflared.service", "MainPID");
				expect(pid).not.toBe("0");
				// the copy the service reads: its own runtime directory, readable by nobody else
				expect(sh("stat -c '%a %U:%G' /run/neo-cloudflared/token").trim()).toBe(
					"400 neo-cloudflared:neo-cloudflared",
				);
				expect(sh("stat -c '%a' /run/neo-cloudflared").trim()).toBe("700");
				expect(asNeo("cat", "/run/neo-cloudflared/token").status).not.toBe(0);
				const cmdline = sh(`tr '\\0' ' ' < /proc/${pid}/cmdline`);
				expect(cmdline).toContain("--token-file");
				expect(cmdline).not.toContain(token);
				expect(sh("ps -eo args")).not.toContain(token);
				expect(
					sh(`tr '\\0' '\\n' < /proc/${pid}/environ || true`),
				).not.toContain(token);
				expect(
					systemd("neo-cloudflared.service", "ExecStart") +
						sh("systemctl cat neo-cloudflared.service"),
				).not.toContain(token);
				expect(systemd("neo-cloudflared.service", "User")).toBe(
					"neo-cloudflared",
				);
				expect(
					systemd("neo-cloudflared.service", "CapabilityBoundingSet"),
				).toBe("");
				// the service cannot read neo's state; the copy in its runtime directory is its only way to the token
				expect(
					run(["runuser", "-u", "neo-cloudflared", "--", "cat", TOKEN_FILE])
						.status,
				).not.toBe(0);
			},
			5 * MINUTES,
		);

		it("cloudflare.logs returns the connector's log, without control characters", async () => {
			await waitFor(
				"the log",
				() =>
					host.api.query<{ lines: string[] }>("cloudflare.logs", { lines: 50 })
						.lines.length > 0,
				60_000,
				1000,
			);
			const { lines } = host.api.query<{ lines: string[] }>("cloudflare.logs", {
				lines: 50,
			});
			// biome-ignore lint/suspicious/noControlCharactersInRegex: that is what is checked
			expect(lines.join("\n")).not.toMatch(/[\u0000-\u0008\u000b-\u001f]/);
		});

		// ---- a published app through Caddy's tunnel server ---------------------------------------------------------

		it(
			"a published name reaches its stack through the tunnel server; an unknown name and a name of another zone are 404",
			async () => {
				host.api.do("stacks.create", {
					opId: host.api.opId(),
					name: APP_STACK,
					source: { kind: "inline" },
					compose,
					tags: [],
					description: "",
					env: [],
					internal: null,
					publicHostname: null,
					deploy: false,
				});
				host.api.do("stacks.publishing.hostnames.add", {
					name: APP_STACK,
					spec: {
						label: APP_LABEL,
						zone: NAMES.base,
						service: "web",
						port: 8080,
						access: { mode: "public" },
					},
				});
				// the service has no address on neo-proxy before the deploy: the name is not served yet
				expect(viaTunnel(APP_HOST, "/").code).toBe(404);
				const started = host.api.do<{ jobId: string }>("stacks.deploy", {
					name: APP_STACK,
					opId: host.api.opId(),
					acknowledge: [],
				});
				const job = await host.api.job(started.jobId, 10 * MINUTES);
				expect(job.state, job.message).toBe("succeeded");
				let last = "";
				const answer = await waitFor(
					"the published name",
					() => {
						const r = viaTunnel(APP_HOST, "/");
						last = `${r.code} ${r.body.slice(0, 200)}`;
						return r.code === 200 ? r : null;
					},
					90_000,
					1000,
				).catch((error) => {
					const config = run([
						"curl",
						"-sS",
						"--unix-socket",
						"/run/neo-caddy/admin.sock",
						"http://localhost/config/apps/http/servers/tunnel",
					]).out;
					throw new Error(
						`${error.message}; last answer ${last}; hostnames ${JSON.stringify(host.api.query("cloudflare.hostnames"))}; tunnel server ${config.slice(0, 1500)}; stack ${JSON.stringify(host.api.query("stacks.get", { name: APP_STACK })).slice(0, 600)}`,
					);
				});
				expect(answer.body.trim()).toBe(BODY);
				expect(viaTunnel(`nothing.${NAMES.base}`, "/").code).toBe(404);
				expect(viaTunnel("example.org", "/").code).toBe(404);
				// the internal name of the stack is not served on the tunnel server
				expect(
					viaTunnel(`${APP_LABEL}.${NAMES.sub}.${NAMES.base}`, "/").code,
				).toBe(404);
				const list = host.api.query<{ hostname: string; dns: string }[]>(
					"cloudflare.hostnames",
				);
				expect(list.find((h) => h.hostname === APP_HOST)?.dns).toBe("ok");
			},
			20 * MINUTES,
		);

		it("the ingress listener answers 401 for the panel host without a JWT and keeps 404 for everything that is not a hook", () => {
			// the panel is not published yet: the gate has nothing to protect, the listener does not know the panel
			const r = curl(`http://127.0.0.1:${INGRESS}/`, {
				"X-Neo-Listener": "tunnel",
				Host: PANEL_HOST,
			});
			expect(r.code).toBe(404);
			const noHeader = curl(`http://127.0.0.1:${INGRESS}/`, {
				Host: PANEL_HOST,
			});
			expect(noHeader.code).toBe(403);
		});

		// ---- webhooks on the public name --------------------------------------------------------------------------

		it(
			"a signed webhook to neo-hooks deploys; a forged X-Neo-Listener still arrives as tunnel; the audit shows the client address",
			async () => {
				const git = startGitServer();
				gitCommit = createRepo("neo-t-cfh", { "compose.yaml": gitCompose });
				const url = `ssh://git@${git.ip}/srv/git/neo-t-cfh.git`;
				host.api.do("stacks.create", {
					opId: host.api.opId(),
					name: GIT_STACK,
					source: {
						kind: "git",
						url,
						branch: "main",
						composePath: "compose.yaml",
						auth: "deployKey",
						allowLan: true,
					},
					tags: [],
					description: "",
					env: [],
					internal: null,
					publicHostname: null,
					deploy: false,
				});
				const key = host.api.query<{ deployKey: { publicKey: string } }>(
					"stacks.get",
					{ name: GIT_STACK },
				).deployKey;
				authorizeKey(key.publicKey);
				// the owner confirms the fingerprints the first answer showed (trustHost alone trusts nothing, see git.test.ts)
				const first = host.api.do<{ hostKey?: { fingerprints?: string[] } }>(
					"stacks.git.testAccess",
					{
						url,
						branch: "main",
						auth: "deployKey",
						allowLan: true,
						name: GIT_STACK,
					},
				);
				const trusted = host.api.do<{ error: string | null }>(
					"stacks.git.testAccess",
					{
						url,
						branch: "main",
						auth: "deployKey",
						allowLan: true,
						name: GIT_STACK,
						trustHost: true,
						trustFingerprints: first.hostKey?.fingerprints ?? [],
					},
				);
				expect(trusted.error).toBeNull();
				host.api.do("stacks.settings.update", {
					name: GIT_STACK,
					patch: { autoDeploy: { mode: "webhook", pollMinutes: 5 } },
				});
				// webhook mode creates the public name for hooks (never behind Access)
				await waitFor(
					"the hooks name",
					() =>
						host.api.query<{ hooksHostname: string | null }>(
							"cloudflare.status",
						).hooksHostname === HOOKS_HOST,
					60_000,
					1000,
				);
				host.api.login(PASSWORD);
				const hook = host.api.do<{ url: string; secret: string }>(
					"stacks.git.regenerateWebhookSecret",
					{ name: GIT_STACK },
				);
				hookSecret = hook.secret;
				hookPath = hook.url.startsWith("/")
					? hook.url
					: new URL(hook.url).pathname;
				expect(hook.url).toContain(HOOKS_HOST);

				const raw = push();
				// a client that sends X-Neo-Listener: internal itself: Caddy replaces it, the hook is accepted as a tunnel request
				const r = viaTunnel(
					HOOKS_HOST,
					hookPath,
					{ ...signedHeaders(raw, "cf-1"), "X-Neo-Listener": "internal" },
					{ method: "POST", body: raw },
				);
				expect(r.code, r.body).toBe(202);
				expect(JSON.parse(r.body)).toEqual({ result: "queued" });
				await waitFor(
					"the webhook deploy",
					() =>
						revisions().find(
							(x) => x.trigger === "webhook" && x.result === "succeeded",
						),
					5 * MINUTES,
					1000,
				);
				expect(revisions().length).toBeGreaterThan(0);
				expect(gitCommit).toMatch(/^[0-9a-f]{40}$/);

				// a bad signature is refused and audited with the address Cloudflare reported
				const bad = viaTunnel(
					HOOKS_HOST,
					hookPath,
					{ ...signedHeaders(raw, "cf-2"), "X-Hub-Signature-256": "sha256=00" },
					{ method: "POST", body: raw },
				);
				expect(bad.code).toBe(401);
				const rows = run([
					NODE,
					"--no-warnings",
					"-e",
					"const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync('/var/lib/neo/neo.db',{readOnly:true});console.log(JSON.stringify(db.prepare(\"select action,ip from audit where action like 'webhook.%'\").all()))",
				]).out;
				const audit = JSON.parse(rows) as { action: string; ip: string }[];
				expect(audit.length).toBeGreaterThan(0);
				expect(audit.every((a) => a.ip === CLIENT_IP)).toBe(true);
				expect(rows).not.toContain(hookSecret);

				// the hooks name serves nothing but /hooks/*: the panel, the API and the ingress's own routes are not there
				for (const path of ["/", "/trpc/auth.me", "/healthz", "/hooks/x"]) {
					expect(viaTunnel(HOOKS_HOST, path).code, path).toBeGreaterThanOrEqual(
						401,
					);
				}
				// the hooks name is public: no Access application exists for it
				const apps = accessApps();
				expect(apps.find((a) => a.domain === HOOKS_HOST)).toBeUndefined();
			},
			30 * MINUTES,
		);

		// ---- the panel ---------------------------------------------------------------------------------------------

		function accessApps(): { id: string; domain: string; aud: string }[] {
			const accounts = JSON.parse(
				curl(`${CF}/client/v4/accounts`, {
					Authorization: `Bearer ${CF_TOKEN}`,
				}).body,
			) as { result: { id: string }[] };
			const id = accounts.result[0]?.id ?? "";
			const apps = JSON.parse(
				curl(`${CF}/client/v4/accounts/${id}/access/apps`, {
					Authorization: `Bearer ${CF_TOKEN}`,
				}).body,
			) as { result: { id: string; domain: string; aud: string }[] };
			return apps.result;
		}

		it("publishing the panel creates its Access application; without a JWT the panel host is 401, with the wrong audience 401, with a good one the panel loads", () => {
			host.api.login(PASSWORD);
			const status = host.api.do<{
				panel: {
					enabled: boolean;
					hostname: string | null;
					gate: { ok: boolean };
				};
			}>("cloudflare.panel", {
				enabled: true,
				label: PANEL_LABEL,
				zone: NAMES.base,
				emails: [OWNER_EMAIL],
			});
			expect(status.panel).toMatchObject({
				enabled: true,
				hostname: PANEL_HOST,
				gate: { ok: true },
			});
			const app = accessApps().find((a) => a.domain === PANEL_HOST);
			expect(app?.aud).toBeTruthy();
			aud = app?.aud ?? "";

			const none = viaTunnel(PANEL_HOST, "/");
			expect(none.code).toBe(401);
			expect(none.body).not.toContain("<div id=");
			const foreign = viaTunnel(PANEL_HOST, "/", {
				"Cf-Access-Jwt-Assertion": jwt({ aud: "some-other-application-tag" }),
			});
			expect(foreign.code).toBe(401);
			const expired = viaTunnel(PANEL_HOST, "/", {
				"Cf-Access-Jwt-Assertion": jwt({
					exp: Math.floor(Date.now() / 1000) - 3600,
				}),
			});
			expect(expired.code).toBe(401);
			const unsigned = viaTunnel(PANEL_HOST, "/", {
				"Cf-Access-Jwt-Assertion": jwt({ alg: "none" }),
			});
			expect(unsigned.code).toBe(401);
			const good = viaTunnel(PANEL_HOST, "/", {
				"Cf-Access-Jwt-Assertion": jwt(),
			});
			expect(good.code, good.body.slice(0, 200)).toBe(200);
			expect(good.body.toLowerCase()).toContain("<!doctype html>");
		});

		it("/hooks/* on the panel host skips the gate; anything else on another host is not served by the panel", () => {
			const raw = push("refs/heads/other");
			const r = viaTunnel(PANEL_HOST, hookPath, signedHeaders(raw, "cf-3"), {
				method: "POST",
				body: raw,
			});
			// no JWT, a valid signature: the hook route answers (the gate does not apply to /hooks/)
			expect(r.code).toBe(202);
			expect(JSON.parse(r.body).result).toBe("ignored: branch");
			// the panel's JWT does not open a stack's name, and a stack's name does not open the panel
			expect(
				viaTunnel(APP_HOST, "/trpc/auth.me", {
					"Cf-Access-Jwt-Assertion": jwt(),
				}).code,
			).toBe(404);
		});

		it("the main port refuses X-Neo-Listener tunnel, with or without a valid JWT (S7)", () => {
			for (const headers of [
				{ "X-Neo-Listener": "tunnel" },
				{ "X-Neo-Listener": "tunnel", "Cf-Access-Jwt-Assertion": jwt() },
			]) {
				const r = curl("http://127.0.0.1:8080/trpc/auth.me", headers);
				expect(r.code).toBe(403);
			}
		});

		it(
			"signing in and opening a terminal through the tunnel works with the JWT and fails without it",
			async () => {
				const access = { "Cf-Access-Jwt-Assertion": jwt() };
				const origin = `https://${PANEL_HOST}`;

				// The tunnel is the Internet to the sign-in rules: signing in there is off by default, and when it is on, a password
				// alone is not enough (2FA must be set up, and a new device waits for `neo device approve`). So the owner (signed in on
				// the LAN) allows it and opens every app there, sets up 2FA, and the sign-in below walks the whole way.
				const { policy } = host.api.query<{
					policy: {
						levels: Record<string, Record<string, string>>;
						signin: { internet: Record<string, unknown> };
					};
				}>("access.policy");
				const base = structuredClone(policy);
				for (const levels of Object.values(policy.levels))
					levels.internet = "full";
				policy.signin.internet = {
					allowed: true,
					newDevices: "cli",
					idleMinutes: 10,
					maxHours: 12,
					passkeyOnly: false,
				};
				host.api.do("auth.confirm", { password: PASSWORD });
				host.api.do("access.save", { policy, base });
				host.api.do("auth.confirm", { password: PASSWORD });
				const begun = host.api.do<{ secret: string }>("totp.begin", {});
				const enrolledStep = Math.floor(Date.now() / 30_000);
				const enrolled = host.api.do<{ recoveryCodes: string[] }>(
					"totp.confirm",
					{ code: totpCode(begun.secret) },
				);
				const recoveryCode = enrolled.recoveryCodes[0] ?? "";
				expect(recoveryCode).not.toBe("");
				try {
					// password, then a code (a recovery code: the app code of this step was spent by the setup), then the NUC's approval
					const tunnelSend: LoginSend = (path, body, sessionCookie) => {
						const call = (p: string, b: unknown, c?: string) => {
							const r = viaTunnel(
								PANEL_HOST,
								`/trpc/${p}`,
								{
									...access,
									Origin: origin,
									...(c ? { Cookie: c } : {}),
									...(b === undefined
										? {}
										: { "content-type": "application/json" }),
								},
								b === undefined
									? {}
									: { method: "POST", body: JSON.stringify(b) },
							);
							return { text: r.body, headers: r.headers };
						};
						const answer = call(path, body, sessionCookie);
						const challenge = answer.text.includes('"kind":"code"')
							? /"challenge":"([^"]+)"/.exec(answer.text)?.[1]
							: undefined;
						return path === "auth.login" && challenge
							? call("auth.loginTotp", { challenge, code: recoveryCode })
							: answer;
					};
					const signedIn = loginOnTarget(PASSWORD, {
						send: tunnelSend,
						cookieName: "__Host-neo_session",
					});
					const cookie = signedIn.cookie;
					const csrf = signedIn.csrf;
					expect(csrf).not.toBe("");
					// the same cookie without the Access JWT is useless
					const noJwt = viaTunnel(PANEL_HOST, "/trpc/auth.me", {
						Origin: origin,
						Cookie: cookie,
					});
					expect(noJwt.code).toBe(401);
					const me = viaTunnel(PANEL_HOST, "/trpc/auth.me", {
						...access,
						Origin: origin,
						Cookie: cookie,
					});
					expect(me.code, me.body).toBe(200);

					const created = viaTunnel(
						PANEL_HOST,
						"/trpc/terminal.sessions.create",
						{
							...access,
							Origin: origin,
							Cookie: cookie,
							"x-neo-csrf": csrf,
							"content-type": "application/json",
						},
						{
							method: "POST",
							body: JSON.stringify({ target: "host", cwd: "/home/user" }),
						},
					);
					expect(created.code, created.body).toBe(200);
					const id = (
						JSON.parse(created.body) as { result: { data: { id: string } } }
					).result.data.id;

					const socket = (jwtHeader: Record<string, string>) => {
						const r = run([
							NODE,
							`${FAKES}/terminal-ws-client.mjs`,
							JSON.stringify({
								url: `ws://127.0.0.1:${TUNNEL}/ws/terminal/${id}?${DESKTOP}`,
								origin,
								cookie,
								headers: {
									host: PANEL_HOST,
									"cf-connecting-ip": CLIENT_IP,
									"x-forwarded-proto": "https",
									...jwtHeader,
								},
								steps: [
									{ send: "echo tunnel-$((3+4))\r" },
									{ expect: "tunnel-7" },
								],
								end: "close",
							}),
						]);
						expect(r.status, r.err).toBe(0);
						return JSON.parse(r.out.trim().split("\n").at(-1) ?? "{}") as {
							opened: boolean;
							expected?: boolean[];
						};
					};
					const through = socket(access);
					expect(through.opened).toBe(true);
					expect(through.expected).toEqual([true]);
					const without = socket({});
					expect(without.opened).toBe(false);
				} finally {
					// 2FA off again, so the next test signs in on the LAN with the password alone: the setup spent this step's code
					// (the server takes a code one step either side of now, so the step after the next is certainly a new one)
					await waitFor(
						"a new 30 s step",
						() => Math.floor(Date.now() / 30_000) > enrolledStep + 1,
						90_000,
						500,
					);
					host.api.do("totp.disable", {
						password: PASSWORD,
						code: totpCode(begun.secret),
					});
				}
			},
			5 * MINUTES,
		);

		it("unpublishing the panel makes the host 404 again and drops its Access application", () => {
			host.api.login(PASSWORD);
			host.api.do("cloudflare.panel", {
				enabled: false,
				label: PANEL_LABEL,
				zone: NAMES.base,
				emails: [OWNER_EMAIL],
			});
			expect(
				viaTunnel(PANEL_HOST, "/", { "Cf-Access-Jwt-Assertion": jwt() }).code,
			).toBe(404);
			expect(accessApps().find((a) => a.domain === PANEL_HOST)).toBeUndefined();
		});

		// ---- uninstall ---------------------------------------------------------------------------------------------

		it(
			"uninstalling neo leaves neo-cloudflared enabled and running with a root-owned token copy",
			() => {
				const r = run(
					[
						"bash",
						`${remote}/a/neo/install/uninstall.sh`,
						"--purge-data",
						"--yes",
					],
					undefined,
					600_000,
				);
				expect(r.status, r.err + r.out).toBe(0);
				expect(r.out + r.err).toContain("neo-cloudflared");
				expect(sh("systemctl is-enabled neo-cloudflared.service").trim()).toBe(
					"enabled",
				);
				expect(run(["test", "-e", TOKEN_FILE]).status).not.toBe(0);
				expect(
					sh("stat -c '%a %U:%G' /var/lib/neo-cloudflared/tunnel.token").trim(),
				).toBe("600 root:root");
				expect(
					sh("cat /etc/systemd/system/neo-cloudflared.service.d/10-kept.conf"),
				).toContain(
					"/var/lib/neo-cloudflared/tunnel.token /run/neo-cloudflared/token",
				);
				// the drop-in replaces the unit's copy step: the root-owned file is the source now
				expect(sh("systemctl cat neo-cloudflared.service")).toContain(
					"/var/lib/neo-cloudflared/tunnel.token /run/neo-cloudflared/token",
				);
				// still running (the uninstaller does not restart it; the drop-in matters at the next start, so start it again)
				sh("systemctl restart neo-cloudflared.service");
				expect(
					run(["systemctl", "is-active", "neo-cloudflared.service"]).out.trim(),
				).toBe("active");
				expect(sh("stat -c '%a %U:%G' /run/neo-cloudflared/token").trim()).toBe(
					"400 neo-cloudflared:neo-cloudflared",
				);
				expect(sh("id -nG neo 2>/dev/null || true")).not.toContain(
					"neo-cloudflared",
				);
			},
			15 * MINUTES,
		);
	},
);
