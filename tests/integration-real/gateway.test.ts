import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
	removeGatewayHost,
	shareRootWithC2,
	startC2,
	startEchoInC2,
	stopC2,
	TS_IP,
	viaGateway,
} from "./gateway-host.js";
import { container, root, run, sh, skipRealHost } from "./helpers.js";
import { waitFor } from "./vm-api.js";

// Card 1b.2b on a real host: neo installed with Caddy (internal CA), the gateway configured through the API, and what
// Caddy then does with real TLS clients. c1 is the host, c2 the LAN client and the upstream of the routes. Everything that
// needs the owner's accounts (Let's Encrypt, Cloudflare) is a fake or a structure check; see the NUC runbook.
const remote = `/var/tmp/neo-gateway-test-${process.pid}`;
const SCENARIOS = `${root}/tests/integration-real`;
const NODE = "/opt/neo/node/bin/node";
// The scenarios import the release's packages, so they sit in the app directory (node resolves from the file, not the cwd).
const APP = "/opt/neo/current/app";

const asNeo = (...args: string[]) =>
	run(["runuser", "-u", "neo", "--", ...args]);

describe.skipIf(skipRealHost)("gateway on a real host", () => {
	let host: GatewayHost;
	let lanIp = "";
	let c2Ip = "";

	const scenario = (file: string, ...args: string[]) =>
		run([
			"bash",
			"-c",
			`cd /opt/neo/current/app && runuser -u neo -- ${NODE} ${APP}/${file} ${args.join(" ")}`,
		]);
	const putRoute = (
		label: string,
		hostIp: string,
		port: number,
		access = "any",
	) => {
		const r = scenario(
			"gateway-route-scenario.mjs",
			"put",
			label,
			hostIp,
			String(port),
			"http",
			access,
		);
		expect(r.status, r.err + r.out).toBe(0);
	};

	beforeAll(async () => {
		startC2();
		host = await installGatewayHost(remote, ["home", "settings.network"]);
		copyInto(container, `${SCENARIOS}/gateway-route-scenario.mjs`, APP);
		copyInto(container, `${SCENARIOS}/gateway-caddy-scenario.mjs`, APP);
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
	}, 30 * 60_000);

	afterAll(() => {
		// NEO_TEST_KEEP=1 leaves the hosts as they are, to look at them after a failure.
		if (process.env.NEO_TEST_KEEP === "1") return;
		removeGatewayHost(host);
		stopC2();
	}, 300_000);

	it("the status shows the names, both listen addresses and a valid certificate from the internal CA", () => {
		const status = host.api.query<Record<string, any>>(
			"network.gateway.status",
		);
		expect(status).toMatchObject({
			configured: true,
			names: NAMES,
			panelUrl: `https://${PANEL_HOST}`,
			caddy: { running: true, lastApply: { ok: true } },
			certificate: { state: "valid", issuer: expect.stringContaining("Caddy") },
			token: { set: true, zone: "example.test" },
			listen: { lan: lanIp, tailscale: TS_IP },
			locked: false,
		});
		expect(JSON.stringify(status)).not.toContain(CF_TOKEN);
	});

	it("load of the internal config listens on the LAN address and ts0, on 443 and 80, and nowhere else", () => {
		const listening = sh("ss -H -ltn").split("\n");
		const local = listening.map((l) => l.trim().split(/\s+/)[3] ?? "");
		for (const want of [
			`${lanIp}:443`,
			`${TS_IP}:443`,
			`${lanIp}:80`,
			`${TS_IP}:80`,
		])
			expect(local, want).toContain(want);
		for (const bad of [
			"0.0.0.0:443",
			"*:443",
			"[::]:443",
			"0.0.0.0:80",
			"*:80",
			"[::]:80",
		])
			expect(local, bad).not.toContain(bad);
		// no admin listener on TCP
		expect(local.some((l) => l.endsWith(":2019"))).toBe(false);
	});

	it("the panel answers over https with the certificate of the internal CA", () => {
		const r = viaGateway({ host: PANEL_HOST, path: "/healthz", ip: lanIp });
		expect(r.code, r.err + r.body).toBe(200);
		expect(r.body).toContain('"version"');
		// the Tailscale-side listener serves the same name
		const ts = viaGateway({ host: PANEL_HOST, path: "/healthz", ip: TS_IP });
		expect(ts.code, ts.err).toBe(200);
	});

	it("a client on the LAN (c2) reaches the panel over https by name", () => {
		const r = viaGateway({
			host: PANEL_HOST,
			path: "/healthz",
			ip: lanIp,
			from: "c2",
		});
		expect(r.code, r.err + r.body).toBe(200);
	});

	it("a route answers with the upstream, and Caddy sets the listener and client headers itself", () => {
		putRoute("app", c2Ip, ECHO_PORT);
		const apply = host.api.do<{ ok: boolean }>("network.gateway.applyNow", {});
		expect(apply.ok).toBe(true);
		const r = viaGateway({
			host: "app.lab.example.test",
			path: "/hello?x=1",
			ip: lanIp,
			from: "c2",
		});
		expect(r.code, r.err + r.body).toBe(200);
		const seen = JSON.parse(r.body) as {
			url: string;
			headers: Record<string, string>;
		};
		expect(seen.url).toBe("/hello?x=1");
		expect(seen.headers["x-neo-listener"]).toBe("internal");
		expect(seen.headers["x-forwarded-for"]).toBe(c2Ip);
		expect(seen.headers["x-forwarded-proto"]).toBe("https");
		expect(seen.headers["x-forwarded-host"]).toBe("app.lab.example.test");
	});

	it("X-Neo-Listener and X-Forwarded-* sent by the client are replaced, not passed on", () => {
		const r = viaGateway({
			host: "app.lab.example.test",
			ip: lanIp,
			from: "c2",
			headers: {
				"X-Neo-Listener": "tunnel",
				"X-Forwarded-For": "6.6.6.6",
				"X-Forwarded-Proto": "http",
				"X-Forwarded-Host": "evil.example",
			},
		});
		const seen = JSON.parse(r.body) as { headers: Record<string, string> };
		expect(seen.headers["x-neo-listener"]).toBe("internal");
		expect(seen.headers["x-forwarded-for"]).toBe(c2Ip);
		expect(seen.headers["x-forwarded-proto"]).toBe("https");
		expect(seen.headers["x-forwarded-host"]).toBe("app.lab.example.test");
	});

	it("a websocket upgrade through a route stays open and echoes", () => {
		const r = viaGateway({
			host: "app.lab.example.test",
			ip: lanIp,
			from: "c2",
			extra: [
				"--http1.1",
				"-H",
				"Connection: Upgrade",
				"-H",
				"Upgrade: websocket",
				"-H",
				"Sec-WebSocket-Version: 13",
				"-H",
				"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
				"-i",
				"--max-time",
				"3",
			],
		});
		expect(r.out).toContain("101");
		expect(r.out.toLowerCase()).toContain("upgrade: websocket");
	});

	it("an unknown name under the zone gets the 404 body, not the panel", () => {
		const r = viaGateway({ host: "nothing.lab.example.test", ip: lanIp });
		expect(r.code, r.err).toBe(404);
		expect(r.body).toBe("No app at this name");
	});

	it("a name outside the zone fails the TLS handshake, and so does a connection without a name", () => {
		const outside = viaGateway({
			host: "neo.other.example",
			ip: lanIp,
			insecure: true,
		});
		expect(outside.status).not.toBe(0);
		expect(outside.code).not.toBe(200);
		const byIp = run([
			"curl",
			"-sS",
			"-k",
			"--max-time",
			"10",
			"-o",
			"/dev/null",
			"-w",
			"%{http_code}",
			`https://${lanIp}/`,
		]);
		expect(byIp.out.trim()).toBe("000");
		expect(byIp.status).not.toBe(0);
	});

	it("after requests to several names Caddy's storage holds only the wildcard certificate", () => {
		viaGateway({ host: "app.lab.example.test", ip: lanIp });
		viaGateway({ host: "other.lab.example.test", ip: lanIp });
		const dirs = sh("ls -1 /var/lib/neo-caddy/data/certificates/local")
			.trim()
			.split("\n");
		expect(dirs).toEqual(["wildcard_.lab.example.test"]);
	});

	it("port 80 redirects to https", () => {
		const r = run([
			"curl",
			"-sS",
			"-i",
			"--max-time",
			"10",
			"-H",
			`Host: ${PANEL_HOST}`,
			`http://${lanIp}/some/path?q=1`,
		]);
		expect(r.out).toMatch(/^HTTP\/1\.1 30[78]/);
		expect(r.out.toLowerCase()).toContain(
			`location: https://${PANEL_HOST}/some/path?q=1`,
		);
	});

	it("the token file is neo:neo-caddy 0640 and the running config (internal CA: no DNS provider at all) has no token", () => {
		expect(
			sh("stat -c '%a %U:%G' /var/lib/neo-gateway/caddy/cf-dns-token").trim(),
		).toBe("640 neo:neo-caddy");
		const config = run([
			"runuser",
			"-u",
			"neo",
			"--",
			"curl",
			"-sS",
			"--unix-socket",
			"/run/neo-caddy/admin.sock",
			"http://localhost/config/",
		]);
		expect(config.out).toContain('"module":"internal"');
		expect(config.out).not.toContain(CF_TOKEN);
		// neo.env, the process environment of neo and of Caddy, and the database have no token
		const pid = sh(
			"systemctl show neo.service --property MainPID --value",
		).trim();
		const caddyPid = sh(
			"systemctl show neo-caddy.service --property MainPID --value",
		).trim();
		for (const path of [
			`/proc/${pid}/environ`,
			`/proc/${caddyPid}/environ`,
			"/etc/neo/neo.env",
		])
			expect(sh(`cat ${path}`), path).not.toContain(CF_TOKEN);
		expect(sh("grep -c cf_token /var/lib/neo/neo.db || true").trim()).toBe("0");
	});

	it("the real admin client pings, reads and reloads over the socket as neo", () => {
		const r = scenario("gateway-caddy-scenario.mjs", "client");
		expect(r.status, r.err + r.out).toBe(0);
		expect(JSON.parse(r.out.trim().split("\n").pop() ?? "{}")).toMatchObject({
			version: expect.stringMatching(/^v2\./),
			same: true,
			hasAdmin: true,
		});
	});

	it("renew forces a reload and Caddy keeps serving", () => {
		const r = host.api.do<{ ok: boolean }>("network.gateway.renew", {});
		expect(r.ok).toBe(true);
		expect(
			viaGateway({ host: PANEL_HOST, path: "/healthz", ip: lanIp }).code,
		).toBe(200);
	});

	it("a restart of neo-caddy resumes the last config, also with neo stopped", async () => {
		sh("systemctl stop neo.service");
		try {
			sh("systemctl restart neo-caddy.service");
			// the panel route points at neo, which is down: Caddy answers 502 for it, and the app route still works
			const app = viaGateway({
				host: "app.lab.example.test",
				ip: lanIp,
				from: "c2",
			});
			expect(app.code, app.err + app.body).toBe(200);
			const panel = viaGateway({
				host: PANEL_HOST,
				path: "/healthz",
				ip: lanIp,
			});
			expect(panel.code).toBe(502);
		} finally {
			sh("systemctl start neo.service");
			await host.api.waitHealthy();
		}
	}, 120_000);

	it("caddy validate accepts the acme configuration with a dummy token file", () => {
		sh(
			`install -d -m 0777 /var/tmp/gw-validate && printf '${CF_TOKEN}' > /var/tmp/gw-validate/token && chmod 0644 /var/tmp/gw-validate/token`,
		);
		const built = scenario(
			"gateway-caddy-scenario.mjs",
			"acme",
			"/var/tmp/gw-validate/token",
		);
		expect(built.status, built.err).toBe(0);
		const dir = mkdtempSync(join(tmpdir(), "neo-acme-"));
		try {
			writeFileSync(
				join(dir, "acme.json"),
				built.out.trim().split("\n").pop() ?? "",
			);
			copyInto(
				container,
				join(dir, "acme.json"),
				"/var/tmp/gw-validate/acme.json",
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
		sh("chmod 0644 /var/tmp/gw-validate/acme.json");
		// as neo-caddy: validating provisions the storage module, which must not leave root-owned files in Caddy's state
		const r = run([
			"runuser",
			"-u",
			"neo-caddy",
			"--",
			"env",
			"XDG_DATA_HOME=/var/tmp/gw-validate/xdg",
			"XDG_CONFIG_HOME=/var/tmp/gw-validate/xdgc",
			"/opt/neo/caddy/caddy",
			"validate",
			"--config",
			"/var/tmp/gw-validate/acme.json",
		]);
		expect(r.status, r.err).toBe(0);
		expect(r.err + r.out).toContain("Valid configuration");
		sh("rm -rf /var/tmp/gw-validate");
	}, 120_000);

	it("a route removed from the table is gone after the next apply", () => {
		scenario("gateway-route-scenario.mjs", "remove", "app");
		const apply = host.api.do<{ ok: boolean; changed: boolean }>(
			"network.gateway.applyNow",
			{},
		);
		expect(apply).toMatchObject({ ok: true, changed: true });
		const r = viaGateway({ host: "app.lab.example.test", ip: lanIp });
		expect(r.code).toBe(404);
	});
});
