import { spawn } from "node:child_process";
import type {
	PublicKeyCredentialCreationOptionsJSON,
	PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSoftAuthenticator } from "../../apps/server/test/webauthn.js";
import {
	CF_TOKEN,
	c2Address,
	copyInto,
	ECHO_PORT,
	FAKES,
	type GatewayHost,
	installGatewayHost,
	NAMES,
	PANEL_HOST,
	prepareC2,
	ROOT_CRT,
	removeGatewayHost,
	runC2,
	shareRootWithC2,
	startC2,
	startEchoInC2,
	stopC2,
	viaGateway,
} from "./gateway-host.js";
import { container, root, run, sh, skipRealHost } from "./helpers.js";
import { PASSWORD } from "./neo-host.js";
import { loginOnTarget, sleep, waitFor } from "./vm-api.js";
import { removeContractLeftovers, rootVirsh } from "./vm-host.js";

// Card 1b.2c on a real host: the panel behind the gateway. c1 runs neo with Caddy in front (internal CA); c2 is the
// browser. Sign-in happens over https through Caddy (Secure `__Host-` cookie), the terminal and the VM console are
// reached through Caddy (wss), and "Close the plain HTTP address" is called through Caddy, after which neo listens on
// 127.0.0.1 only. `neo gateway unlock` opens the plain address again.
// Not verified here: a browser (cookie handling, the page reconnecting after the restart), real Let's Encrypt, and
// Tailscale as a path to the panel.
const remote = `/var/tmp/neo-gateway-panel-test-${process.pid}`;
const SCENARIOS = `${root}/tests/integration-real`;
const NODE = "/opt/neo/node/bin/node";
const APP = "/opt/neo/current/app";
const PANEL = `https://${PANEL_HOST}`;
const DESKTOP =
	"device=11111111-1111-4111-8111-111111111111&label=Desktop&kind=desktop&mode=controller&cols=100&rows=30";
const ISO = "ct-gwp.iso";
const VM = "ct-gwp-vm";

interface WsResult {
	status?: number | null;
	opened: boolean;
	closeCode: number | string | null;
	hello?: { role: string; sessionId: string } | null;
	expected?: boolean[];
	text?: string;
	banner?: string | null;
	security?: number[] | null;
}

describe.skipIf(skipRealHost)("the panel behind the gateway", () => {
	let host: GatewayHost;
	let lanIp = "";
	let c2Ip = "";
	let cookie = "";
	let csrf = "";
	// The known-device cookie the sign-in set: a passkey sign-in on this device needs no approval.
	let deviceCookie = "";

	// ---- requests from the "browser" (c2) through Caddy ----------------------------------------------------------
	const https = (
		path: string,
		opts: {
			method?: "GET" | "POST";
			body?: unknown;
			session?: boolean;
			origin?: string;
			/** The Cookie header of a request without the session (`session: false`): a session cookie of the sign-in (no CSRF token yet), or the known device alone. */
			cookie?: string;
		} = {},
	) => {
		const r = viaGateway({
			host: PANEL_HOST,
			ip: lanIp,
			from: "c2",
			path,
			method: opts.method,
			headers: {
				origin: opts.origin ?? PANEL,
				...(opts.body === undefined
					? {}
					: { "content-type": "application/json" }),
				...(opts.session === false
					? opts.cookie
						? { cookie: opts.cookie }
						: {}
					: { cookie, "x-neo-csrf": csrf }),
			},
			extra: [
				"-i",
				...(opts.body === undefined ? [] : ["-d", JSON.stringify(opts.body)]),
			],
		});
		const at = r.body.indexOf("\r\n\r\n");
		return {
			code: r.code,
			headers: at < 0 ? "" : r.body.slice(0, at),
			text: at < 0 ? r.body : r.body.slice(at + 4),
			err: r.err,
		};
	};
	const data = <T>(r: { text: string }): T => {
		const parsed = JSON.parse(r.text) as {
			result?: { data: T };
			error?: { message: string; data?: { code?: string } };
		};
		if (!parsed.result) throw new Error(`trpc error: ${r.text}`);
		return parsed.result.data;
	};

	// ---- websocket clients run on c1 against Caddy's LAN address ----------------------------------------------
	const wsClient = (
		script: "terminal" | "console",
		over: Record<string, unknown>,
	): WsResult => {
		const r = run([
			NODE,
			`${FAKES}/${script}-ws-client.mjs`,
			JSON.stringify({
				origin: PANEL,
				cookie,
				headers: { host: PANEL_HOST },
				tls: { servername: PANEL_HOST, caFile: ROOT_CRT },
				...over,
			}),
		]);
		expect(r.status, r.err).toBe(0);
		return JSON.parse(r.out.trim().split("\n").at(-1) ?? "{}") as WsResult;
	};
	const terminalViaCaddy = (id: string, steps: unknown[], over = {}) =>
		wsClient("terminal", {
			url: `wss://${lanIp}/ws/terminal/${id}?${DESKTOP}`,
			steps,
			end: "close",
			...over,
		});

	const newSession = () =>
		data<{ id: string }>(
			https("/trpc/terminal.sessions.create", {
				method: "POST",
				body: { target: "host", cwd: "/home/user" },
			}),
		).id;
	const ticket = () =>
		data<{ ticket: string }>(
			https("/trpc/machines.console.ticket", {
				method: "POST",
				body: { name: VM },
			}),
		).ticket;

	const listening = () =>
		sh("ss -H -ltn")
			.split("\n")
			.map((l) => l.trim().split(/\s+/)[3] ?? "")
			.filter(Boolean);

	beforeAll(async () => {
		startC2();
		host = await installGatewayHost(remote, [
			"home",
			"terminal",
			"settings",
			"settings.network",
			"machines",
		]);
		copyInto(container, `${SCENARIOS}/gateway-route-scenario.mjs`, APP);
		copyInto(container, `${SCENARIOS}/terminal-ws-client.mjs`, `${FAKES}/`);
		copyInto(container, `${SCENARIOS}/console-ws-client.mjs`, `${FAKES}/`);
		run(["chmod", "-R", "a+rX", FAKES]);
		lanIp = host.lanIp;
		c2Ip = c2Address();
		prepareC2();
		startEchoInC2();
		host.api.do("network.gateway.configure", {
			names: NAMES,
			token: CF_TOKEN,
		});
		await waitFor(
			"the wildcard certificate",
			() =>
				host.api.query<{ certificate: { state: string } }>(
					"network.gateway.status",
				).certificate.state === "valid",
			120_000,
			1000,
		);
		shareRootWithC2();
		// A running scratch machine for the console.
		removeContractLeftovers();
		expect(
			rootVirsh([
				"vol-create-as",
				"--pool",
				"neo-iso",
				"--name",
				ISO,
				"--capacity",
				`${2 ** 20}b`,
				"--format",
				"raw",
			]).status,
		).toBe(0);
		const created = host.api.do<{ jobId: string }>("machines.create", {
			opId: host.api.opId(),
			name: VM,
			preset: "linux",
			source: { kind: "iso", image: { pool: "neo-iso", volume: ISO } },
			vcpus: 1,
			memoryMiB: 256,
			diskGiB: 1,
			diskBus: "virtio",
			network: { kind: "nat" },
			startAfter: true,
		});
		const job = await host.api.job(created.jobId, 240_000);
		expect(job.state, job.message).toBe("succeeded");
		await waitFor(
			"the machine to run",
			() =>
				host.api
					.query<{ name: string; state: string }[]>("machines.list")
					.find((m) => m.name === VM)?.state === "running",
			60_000,
			1000,
		);
	}, 40 * 60_000);

	afterAll(() => {
		// NEO_TEST_KEEP=1 leaves the hosts as they are, to look at them after a failure.
		if (process.env.NEO_TEST_KEEP === "1") return;
		removeContractLeftovers();
		run(["tmux", "-L", "neo", "kill-server"], "user");
		removeGatewayHost(host);
		stopC2();
	}, 300_000);

	it("the panel answers over https through caddy for a client on the LAN", () => {
		const health = https("/healthz", { session: false });
		expect(health.code, health.err + health.text).toBe(200);
		expect(health.text).toContain('"version"');
		const page = https("/", { session: false });
		expect(page.code).toBe(200);
		expect(page.text.toLowerCase()).toContain("<!doctype html>");
	});

	it("sign-in over https sets a Secure __Host- cookie", () => {
		// A device the server does not know waits for the NUC's approval: the shared login approves it, then the page's own poll
		// brings the session. The calls go through Caddy from c2.
		const signed = loginOnTarget(PASSWORD, {
			cookieName: "__Host-neo_session",
			send: (path, body, withCookie) => {
				const r = https(`/trpc/${path}`, {
					method: body === undefined ? "GET" : "POST",
					body,
					session: false,
					cookie: withCookie,
				});
				// 409 is neod taking no sign-in for the moment: the shared login reads why and waits
				expect([200, 409], r.text).toContain(r.code);
				// The approval answer sets the known-device cookie next to the session (the passkey test below sends it).
				const device = /set-cookie: (__Host-neo_device=[^;]+)/i.exec(
					r.headers,
				)?.[1];
				if (device) deviceCookie = device;
				return { text: r.text, headers: r.headers, err: r.err };
			},
		});
		expect(signed.setCookie).toMatch(/;\s*Secure/i);
		expect(signed.setCookie).toMatch(/Path=\//);
		expect(signed.setCookie).not.toMatch(/Domain=/i);
		cookie = signed.cookie;
		csrf = signed.csrf;
		expect(deviceCookie, "the approval answer sets the device cookie").not.toBe(
			"",
		);
		expect(csrf).not.toBe("");
		// And the same cookie is the owner's session through the gateway.
		const me = https("/trpc/auth.me", {});
		expect(me.code, me.text).toBe(200);
	});

	it("a passkey is added over https and signs in, with the base domain as RP ID", () => {
		// Adding is a critical call: the password first, then the options, the (soft) authenticator, the answer.
		const confirmed = https("/trpc/auth.confirm", {
			method: "POST",
			body: { password: PASSWORD },
		});
		expect(confirmed.code, confirmed.text).toBe(200);
		const creation = data<PublicKeyCredentialCreationOptionsJSON>(
			https("/trpc/passkeys.registerOptions", { method: "POST", body: {} }),
		);
		expect(creation.rp.id).toBe(NAMES.base);
		const authenticator = createSoftAuthenticator();
		const registered = https("/trpc/passkeys.register", {
			method: "POST",
			body: {
				name: "Real host check",
				challenge: creation.challenge,
				response: authenticator.register(creation, { origin: PANEL }),
			},
		});
		expect(registered.code, registered.text).toBe(200);
		expect(data<{ name: string }>(registered).name).toBe("Real host check");

		// Without the session, on the same device: the options name the base domain, and the answer is a new session.
		const request = data<PublicKeyCredentialRequestOptionsJSON>(
			https("/trpc/auth.passkeyOptions", {
				method: "POST",
				body: {},
				session: false,
				cookie: deviceCookie,
			}),
		);
		expect(request.rpId).toBe(NAMES.base);
		const signedIn = https("/trpc/auth.loginPasskey", {
			method: "POST",
			body: {
				challenge: request.challenge,
				response: authenticator.assert(request, { origin: PANEL }),
			},
			session: false,
			cookie: deviceCookie,
		});
		expect(signedIn.code, signedIn.text).toBe(200);
		expect(signedIn.headers).toMatch(/set-cookie: __Host-neo_session=/i);
		expect(data<{ kind: string }>(signedIn).kind).toBe("session");

		// One session per device: this sign-in replaced the password session, so the later tests go on with the new one.
		const fresh = /set-cookie: (__Host-neo_session=[^;\r\n]+)/i.exec(
			signedIn.headers,
		)?.[1];
		expect(fresh, signedIn.headers).toBeTruthy();
		cookie = fresh ?? cookie;
		const me = https("/trpc/auth.me", {});
		expect(me.code, me.text).toBe(200);
		csrf = /"csrfToken":"([^"]+)"/.exec(me.text)?.[1] ?? "";
		expect(csrf).not.toBe("");
	});

	it("the plain port answers only to a Host it knows, and refuses the tunnel listener", () => {
		const plain = (headers: string[]) =>
			runC2([
				"curl",
				"-sS",
				"--max-time",
				"10",
				"-o",
				"/dev/null",
				"-w",
				"%{http_code}",
				...headers.flatMap((h) => ["-H", h]),
				`http://${lanIp}:8080/healthz`,
			]);
		expect(plain([]).out).toBe("200");
		expect(plain(["Host: evil.example"]).out).toBe("421");
		expect(plain(["X-Neo-Listener: tunnel"]).out).toBe("403");
		// a name of the zone that is not the panel is not served by neo either
		expect(plain(["Host: nothing.lab.example.test"]).out).toBe("421");
	});

	it("a terminal websocket through caddy is accepted and typed into", () => {
		const id = newSession();
		const r = terminalViaCaddy(id, [
			{ send: "echo via-caddy-$((20+22))\r" },
			{ expect: "via-caddy-42" },
		]);
		expect(r.hello).toMatchObject({ role: "controller", sessionId: id });
		expect(r.expected).toEqual([true]);
	}, 120_000);

	it("a console websocket through caddy gets the RFB banner", () => {
		const r = wsClient("console", {
			url: `wss://${lanIp}/ws/console/${VM}?ticket=${ticket()}`,
			rfb: true,
		});
		expect(r.opened).toBe(true);
		expect(r.banner).toBe("RFB 003.008\n");
		expect(r.security).toContain(1);
	}, 120_000);

	it("a websocket from a foreign Origin through caddy is refused", () => {
		const id = newSession();
		const r = terminalViaCaddy(id, [], { origin: "https://evil.example" });
		expect(r.opened).toBe(false);
	}, 60_000);

	it("a reload of caddy keeps an open terminal socket", async () => {
		const id = newSession();
		const client = spawn(
			"docker",
			[
				"exec",
				container,
				NODE,
				`${FAKES}/terminal-ws-client.mjs`,
				JSON.stringify({
					url: `wss://${lanIp}/ws/terminal/${id}?${DESKTOP}`,
					origin: PANEL,
					cookie,
					headers: { host: PANEL_HOST },
					tls: { servername: PANEL_HOST, caFile: ROOT_CRT },
					steps: [
						{ send: "echo before-reload-$((1+1))\r" },
						{ expect: "before-reload-2" },
						{ wait: 9000 },
						{ send: "echo after-reload-$((2+2))\r" },
						{ expect: "after-reload-4" },
					],
					end: "close",
				}),
			],
			{ stdio: ["ignore", "pipe", "pipe"] },
		);
		let out = "";
		client.stdout.on("data", (d) => {
			out += d;
		});
		const finished = new Promise<number | null>((done) =>
			client.on("close", done),
		);
		await sleep(3000);
		// A route change while the session is open: Caddy loads a new configuration.
		const put = run([
			"bash",
			"-c",
			`cd /opt/neo/current/app && runuser -u neo -- ${NODE} ${APP}/gateway-route-scenario.mjs put reload ${c2Ip} ${ECHO_PORT} http any`,
		]);
		expect(put.status, put.err + put.out).toBe(0);
		const applied = host.api.do<{ ok: boolean; changed: boolean }>(
			"network.gateway.applyNow",
			{},
		);
		expect(applied).toMatchObject({ ok: true, changed: true });
		expect(await finished).toBe(0);
		const r = JSON.parse(out.trim().split("\n").at(-1) ?? "{}") as WsResult;
		expect(r.expected).toEqual([true, true]);
	}, 120_000);

	describe("closing the plain address", () => {
		it("lock over the plain address is refused, and nothing changes", () => {
			const answer = host.api.mutate("network.gateway.lock", {});
			expect(answer.error?.data?.code).toBe("CONFLICT");
			expect(answer.error?.message).toContain(PANEL);
			expect(
				host.api.query<{ locked: boolean }>("network.gateway.status").locked,
			).toBe(false);
		});

		it("lock through caddy sets the setting, answers, and neo restarts bound to 127.0.0.1", async () => {
			const r = https("/trpc/network.gateway.lock", {
				method: "POST",
				body: {},
			});
			expect(r.code, r.text).toBe(200);
			expect(data<{ ok: boolean }>(r)).toEqual({ ok: true });
			await waitFor(
				"neo to listen on loopback only",
				() => {
					const l = listening();
					return (
						l.includes("127.0.0.1:8080") &&
						!l.some((a) => a.endsWith(":8080") && a !== "127.0.0.1:8080")
					);
				},
				90_000,
				1000,
			);
			await host.api.waitHealthy();
			const journal = sh(
				"journalctl -u neo.service --no-pager -o cat -n 300 || true",
			);
			expect(journal).toContain("locked to the gateway");
			expect(
				sh("journalctl -u neo.service --no-pager -n 300 || true"),
			).toContain("status=75");
			expect(
				host.api.query<{ locked: boolean }>("network.gateway.status").locked,
			).toBe(true);
		}, 180_000);

		it("the LAN address on 8080 refuses connections, and the panel still answers through caddy", () => {
			const plain = runC2([
				"curl",
				"-sS",
				"--max-time",
				"5",
				"-o",
				"/dev/null",
				`http://${lanIp}:8080/healthz`,
			]);
			expect(plain.status).toBe(7);
			const viaCaddy = https("/healthz", { session: false });
			expect(viaCaddy.code, viaCaddy.err).toBe(200);
		});

		it("the session survives the restart, and the terminal and the console work through caddy in gateway mode", () => {
			const id = newSession();
			const t = terminalViaCaddy(id, [
				{ send: "echo locked-$((10+11))\r" },
				{ expect: "locked-21" },
			]);
			expect(t.expected).toEqual([true]);
			const c = wsClient("console", {
				url: `wss://${lanIp}/ws/console/${VM}?ticket=${ticket()}`,
				rfb: true,
			});
			expect(c.banner).toBe("RFB 003.008\n");
		}, 120_000);

		it("ssh -L style loopback access still works, and a half-forwarded request does not", () => {
			expect(
				run(["curl", "-fsS", "http://127.0.0.1:8080/healthz"]).status,
			).toBe(0);
			const id = newSession();
			const direct = wsClient("terminal", {
				url: `ws://127.0.0.1:8080/ws/terminal/${id}?${DESKTOP}`,
				origin: "http://localhost:8080",
				headers: {},
				tls: undefined,
				steps: [{ send: "echo tunnel-$((3+4))\r" }, { expect: "tunnel-7" }],
			});
			expect(direct.expected).toEqual([true]);
			const half = wsClient("terminal", {
				url: `ws://127.0.0.1:8080/ws/terminal/${id}?${DESKTOP}`,
				origin: "http://localhost:8080",
				headers: { "x-forwarded-proto": "https" },
				tls: undefined,
			});
			expect(half.closeCode).toBe(4403);
			const tunnel = wsClient("terminal", {
				url: `ws://127.0.0.1:8080/ws/terminal/${id}?${DESKTOP}`,
				origin: "http://localhost:8080",
				headers: {
					"x-forwarded-proto": "https",
					"x-neo-listener": "tunnel",
				},
				tls: undefined,
			});
			expect(tunnel.opened).toBe(false);
		}, 120_000);

		it("neo gateway status says it is locked, and unlock restores the plain bind", async () => {
			const status = run(["neo", "gateway", "status"]);
			expect(status.out, status.err).toContain("locked to the gateway");
			const r = run(["neo", "gateway", "unlock"]);
			expect(r.status, r.err + r.out).toBe(0);
			expect(r.out).toContain("The plain address is open again");
			await waitFor(
				"neo to listen on its plain address again",
				() =>
					listening().some(
						(a) => a.endsWith(":8080") && a !== "127.0.0.1:8080",
					),
				90_000,
				1000,
			);
			await host.api.waitHealthy();
			const plain = runC2([
				"curl",
				"-sS",
				"--max-time",
				"10",
				"-o",
				"/dev/null",
				"-w",
				"%{http_code}",
				`http://${lanIp}:8080/healthz`,
			]);
			expect(plain.out).toBe("200");
			expect(
				host.api.query<{ locked: boolean }>("network.gateway.status").locked,
			).toBe(false);
		}, 180_000);
	});
});
