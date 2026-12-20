import { execFileSync, spawn } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	CF_TOKEN,
	c1Address,
	c2Address,
	ECHO_PORT,
	FAKES,
	type GatewayHost,
	installGatewayHost,
	NAMES,
	prepareC2,
	removeGatewayHost,
	runC2,
	shareRootWithC2,
	startC2,
	startEchoInC2,
	stopC2,
	TS_IP,
	viaGateway,
	ZONE,
} from "./gateway-host.js";
import { container, ok, root, run, sh, skipRealHost } from "./helpers.js";
import { waitFor } from "./vm-api.js";

// Card 2b.5 and the VM publishing model on a real host: a machine has several web addresses (one gateway route each, with
// its own label, port and slot), and a public name of the machine owns its target (pinned address, port, scheme). The
// machine is the second dev-target container (c2): its plain upstream (the echo server) and a self-signed https upstream
// stand for the web server inside a VM. The machine list is a stub (the container has no VMs); everything else is the
// installed release's own code run by tests/integration-real/web-address-scenario.mjs as the neo user while neo.service is
// stopped: the real Gateway, the real WebAddressService, the real tunnel input, the real Caddy through its admin socket,
// the real database. Caddy's own CA signs the wildcard certificate, and curl trusts that root only.
// Not verified here: a real VM (a guest whose address changes by DHCP, a guest web server), Let's Encrypt, a browser, and
// "save again" of a public name (it needs the Cloudflare service; the lab-host list covers it).
const remote = `/var/tmp/neo-web-address-${process.pid}`;
const SCRIPT = `${remote}/scenario.mjs`;
const NODE = "/opt/neo/node/bin/node";
const HTTPS_PORT = 9443;
const OTHER_IP = "192.168.99.99";
const FEATURES = ["home", "settings.network"];
// the first web address (label app, the echo port) and the second one (label tls, the https upstream)
const APP = `app.${ZONE}`;
const TLS = `tls.${ZONE}`;
// the public name of the machine (a public_hostname row of kind machine with its own target, put by the scenario) and
// Caddy's tunnel server
const PUBLIC_NAME = "app.pub.example.test";
const TUNNEL = 8444;
/** The address of the visitor as Cloudflare reports it (`Cf-Connecting-Ip`). */
const VISITOR_IP = "203.0.113.7";

/** What the tunnel server on 127.0.0.1:8444 answers for a Host header (cloudflared stands in as a plain HTTP client). */
function tunnelGet(
	hostHeader: string,
	extraHeaders: string[] = [],
): { code: number; body: string } {
	const r = run([
		"curl",
		"-sS",
		"--max-time",
		"10",
		"-w",
		"\n%{http_code}",
		"-H",
		`Host: ${hostHeader}`,
		...extraHeaders.flatMap((h) => ["-H", h]),
		`http://127.0.0.1:${TUNNEL}/`,
	]);
	const lines = r.out.split("\n");
	const code = Number(lines.pop());
	return { code: r.status === 0 ? code : 0, body: lines.join("\n") };
}

interface Attempt {
	ok?: Record<string, any>;
	code?: string;
	message?: string;
}

function scenario(
	args: string[],
	onCheckpoint: (name: string) => void,
): Promise<Record<string, any>> {
	return new Promise((resolve, reject) => {
		const child = spawn(
			"docker",
			[
				"exec",
				"-i",
				container,
				"runuser",
				"-u",
				"neo",
				"--",
				"env",
				`NEO_TAILSCALE_BIN=${FAKES}/fake-tailscale.sh`,
				`NEO_CLOUDFLARE_API=http://127.0.0.1:8788/client/v4`,
				NODE,
				SCRIPT,
				...args,
			],
			{ stdio: ["pipe", "pipe", "pipe"] },
		);
		let buffer = "";
		let err = "";
		let result: Record<string, any> | undefined;
		const timer = setTimeout(() => {
			child.kill();
			reject(new Error(`scenario timed out\n${buffer}\n${err}`));
		}, 600_000);
		child.stderr.on("data", (d) => {
			err += d;
		});
		child.stdout.on("data", (d) => {
			buffer += d;
			let at = buffer.indexOf("\n");
			while (at >= 0) {
				const line = buffer.slice(0, at);
				buffer = buffer.slice(at + 1);
				at = buffer.indexOf("\n");
				if (line.startsWith("CHECKPOINT ")) {
					try {
						onCheckpoint(line.slice(11).trim());
					} finally {
						child.stdin.write("go\n");
					}
				} else if (line.startsWith("RESULT ")) {
					result = JSON.parse(line.slice(7));
				}
			}
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			if (code !== 0 || !result)
				reject(new Error(`scenario failed (${code}): ${buffer}\n${err}`));
			else resolve(result);
		});
	});
}

describe.skipIf(skipRealHost)(
	"web addresses and public names of a machine on a real host",
	() => {
		let host: GatewayHost;
		let c1Ip = "";
		let c2Ip = "";
		let result: Record<string, any> = {};
		const seen: Record<
			string,
			{
				c1: ReturnType<typeof viaGateway>;
				c2: ReturnType<typeof viaGateway>;
				tls: {
					c1: ReturnType<typeof viaGateway>;
					c2: ReturnType<typeof viaGateway>;
				};
				config: string;
				tunnelPublic: { code: number; body: string };
				tunnelInternal: { code: number; body: string };
				tunnelSpoofed: { code: number; body: string };
			}
		> = {};

		const request = (from: "c1" | "c2", host = APP) =>
			viaGateway({ host, ip: c1Ip, from });

		beforeAll(async () => {
			startC2();
			host = await installGatewayHost(remote, FEATURES);
			c1Ip = c1Address();
			c2Ip = c2Address();
			prepareC2();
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
			startEchoInC2();
			runC2(["systemctl", "stop", "ct-https-echo.service"]);
			runC2(["systemctl", "reset-failed", "ct-https-echo.service"]);
			const started = runC2([
				"systemd-run",
				"--quiet",
				"--collect",
				"--unit=ct-https-echo",
				"/usr/local/bin/node",
				`${FAKES}/https-echo-server.mjs`,
				String(HTTPS_PORT),
			]);
			expect(started.status, started.err).toBe(0);
			await waitFor(
				"the https upstream",
				() =>
					runC2(["curl", "-ksS", `https://127.0.0.1:${HTTPS_PORT}/`]).status ===
					0,
				30_000,
				500,
			);
			execFileSync("docker", [
				"cp",
				`${root}/tests/integration-real/web-address-scenario.mjs`,
				`${container}:${SCRIPT}`,
			]);
			ok(["chmod", "644", SCRIPT]);
			// the scenario is the only gateway for its run
			sh("systemctl stop neo.service");
			result = await scenario(
				[c2Ip, String(ECHO_PORT), String(HTTPS_PORT), OTHER_IP, TS_IP],
				(name) => {
					const t0 = Date.now();
					seen[name] = {
						c1: request("c1"),
						c2: request("c2"),
						tls: { c1: request("c1", TLS), c2: request("c2", TLS) },
						config: sh(
							"curl -sS --max-time 20 --unix-socket /run/neo-caddy/admin.sock http://localhost/config/",
						),
						tunnelPublic: tunnelGet(PUBLIC_NAME),
						tunnelInternal: tunnelGet(APP),
						// cloudflared stands in again, and the visitor sent forwarded headers of his own
						tunnelSpoofed: tunnelGet(PUBLIC_NAME, [
							"X-Forwarded-Host: evil.example",
							"X-Forwarded-Proto: http",
							"X-Forwarded-For: 6.6.6.6",
							`Cf-Connecting-Ip: ${VISITOR_IP}`,
						]),
					};
					console.log(`checkpoint ${name}: ${Date.now() - t0} ms`);
				},
			);
		}, 40 * 60_000);

		afterAll(() => {
			if (process.env.NEO_TEST_KEEP === "1") return;
			runC2(["systemctl", "stop", "ct-https-echo.service", "ct-echo.service"]);
			removeGatewayHost(host);
			stopC2();
		}, 300_000);

		it("a public name with its own target is served before the machine has any web address", () => {
			expect(result.before).toEqual([]);
			const r = seen["name-alone"];
			expect(r?.tunnelPublic.code, r?.tunnelPublic.body).toBe(200);
			expect(r?.tunnelPublic.body).toContain("https upstream: GET /");
			expect(r?.config).toContain(PUBLIC_NAME);
			// no web address yet: the gateway has no route for the machine's label
			expect(r?.c1.code).not.toBe(200);
		});

		it("saving a web address makes the name answer the machine's page through Caddy, from the host and from another device", () => {
			expect(result.set.ok).toMatchObject({
				slot: expect.stringMatching(/^[a-z0-9]{1,16}$/),
				label: "app",
				port: ECHO_PORT,
				scheme: "http",
				tlsInsecure: false,
				ip: c2Ip,
				url: `https://${APP}`,
				ipMismatch: null,
			});
			for (const from of ["c1", "c2"] as const) {
				const r = seen["http-up"]?.[from];
				expect(r?.code, `${from}: ${r?.err}`).toBe(200);
				const echoed = JSON.parse(r?.body ?? "{}");
				expect(echoed.url).toBe("/");
				// the upstream is the machine: it saw the gateway (c1) as its peer
				expect(echoed.peer).toContain(c1Ip);
			}
		});

		it("verify reports the upstream, the gateway answer and the certificate", () => {
			expect(result.verify.ok).toMatchObject({
				upstream: "ok",
				certificate: "ok",
				gateway: { status: 200 },
				message: "The name works",
			});
		});

		it("a machine can have a second web address with another label and port, and each name reaches its own port", () => {
			expect(result.httpsStrict.ok).toMatchObject({
				slot: expect.stringMatching(/^[a-z0-9]{1,16}$/),
				label: "tls",
				port: HTTPS_PORT,
				scheme: "https",
				url: `https://${TLS}`,
			});
			// the second address has its own slot: the first one stays as it was
			expect(result.httpsStrict.ok?.slot).not.toBe(result.set.ok?.slot);
			expect(result.list.map((e: { label: string }) => e.label)).toEqual([
				"app",
				"tls",
			]);
			const app = seen["https-insecure"]?.c1;
			expect(app?.code).toBe(200);
			expect(JSON.parse(app?.body ?? "{}").url).toBe("/");
			for (const from of ["c1", "c2"] as const) {
				const r = seen["https-insecure"]?.tls[from];
				expect(r?.code, `${from}: ${r?.err}`).toBe(200);
				expect(r?.body).toContain("https upstream: GET /");
			}
		});

		it("an https machine with a self-signed certificate works only with the certificate check off", () => {
			expect(result.httpsStrict.ok).toMatchObject({
				scheme: "https",
				tlsInsecure: false,
			});
			expect(seen["https-strict"]?.tls.c1.code).toBe(502);
			expect(seen["https-strict"]?.tls.c2.code).toBe(502);
			expect(result.httpsInsecure.ok).toMatchObject({
				scheme: "https",
				tlsInsecure: true,
			});
			expect(seen["https-insecure"]?.tls.c1.code).toBe(200);
			expect(seen["https-insecure"]?.tls.c1.body).toContain(
				"https upstream: GET /",
			);
			expect(seen["https-insecure"]?.tls.c2.code).toBe(200);
		});

		it("hostile labels and addresses are refused and never reach Caddy's configuration", () => {
			for (const [label, a] of Object.entries(
				result.hostileLabels as Record<string, Attempt>,
			))
				expect(a.code, label).toBe("INVALID");
			for (const [why, a] of Object.entries(
				result.hostileAddresses as Record<string, Attempt>,
			))
				expect(a.code, `${why}: ${a.message}`).toBe("INVALID");
			expect([...result.otherRoutes].sort()).toEqual(["app", "tls"]);
			const config = seen.hostile?.config ?? "";
			expect(config).not.toContain("passwd");
			expect(config).not.toContain("other.");
			expect(config).not.toContain("8.8.8.8");
			expect(config).toContain(APP);
			expect(config).toContain(TLS);
		});

		it("a new address of the machine is reported on every web address, and the names keep the old one", () => {
			expect(result.mismatch).toHaveLength(2);
			for (const entry of result.mismatch as {
				ip: string;
				ipMismatch: string;
			}[]) {
				expect(entry.ip).toBe(c2Ip);
				expect(entry.ipMismatch).toContain(OTHER_IP);
			}
			expect(seen.mismatch?.c1.code).toBe(200);
		});

		it("a public name is not served while the machine reports another address", () => {
			// I7: the name is pinned to the address it was saved with; a machine that reports another one is not served
			const r = seen.mismatch?.tunnelPublic;
			expect(r?.code, r?.body).toBe(404);
			expect(r?.body).not.toContain("https upstream");
		});

		it("a stopped machine cannot get a web address, and its public name is not served until it runs again", () => {
			expect(result.stopped.code).toBe("CONFLICT");
			const stopped = seen.stopped?.tunnelPublic;
			expect(stopped?.code, stopped?.body).toBe(404);
			const again = seen["running-again"]?.tunnelPublic;
			expect(again?.code, again?.body).toBe(200);
			expect(again?.body).toContain("https upstream: GET /");
		});

		it("the tunnel server sets the forwarded headers itself: a spoofed X-Forwarded-Host, -Proto and -For never reach the machine", () => {
			const spoofed = seen["name-alone"]?.tunnelSpoofed;
			expect(spoofed?.code, spoofed?.body).toBe(200);
			// the https echo prints "https upstream: GET /" and then the headers it received as one JSON line
			const [first, json] = (spoofed?.body ?? "").split("\n");
			expect(first).toContain("https upstream: GET /");
			const headers = JSON.parse(json ?? "{}").headers ?? {};
			expect(headers["x-forwarded-host"]).toBe(PUBLIC_NAME);
			expect(headers["x-forwarded-proto"]).toBe("https");
			expect(headers["x-forwarded-for"]).toBe(VISITOR_IP);
			expect(headers["x-neo-listener"]).toBe("tunnel");
			// The runbook says Caddy 2.11 and later may rewrite Host for an https upstream. The Host value below is deliberately
			// loose until the first run on the lab host: then pin it to the one value observed there and match the runbook sentence.
			expect([PUBLIC_NAME, `${c2Ip}:${HTTPS_PORT}`]).toContain(headers.host);
		});

		it("the tunnel server has no internal name: it answers 404 for it", () => {
			for (const name of ["name-alone", "http-up"]) {
				expect(seen[name]?.tunnelInternal.code, name).toBe(404);
				expect(seen[name]?.tunnelInternal.body, name).not.toContain("peer");
			}
		});

		it("removing one web address takes only that address: the other one and the public name stay served", () => {
			expect(result.remove.ok).toBeUndefined();
			expect(result.remove.code).toBeUndefined();
			expect(result.afterRemove).toEqual(["app"]);
			expect(seen["removed-one"]?.tls.c1.code).not.toBe(200);
			expect(seen["removed-one"]?.config).not.toContain(TLS);
			expect(seen["removed-one"]?.config).toContain(APP);
			expect(seen["removed-one"]?.c1.code).toBe(200);
			// The kept address (app, plain http) uses another port than the public name (the https port), so the name being
			// served on its own https target proves it does not follow the web addresses.
			const name = seen["removed-one"]?.tunnelPublic;
			expect(name?.code, name?.body).toBe(200);
			expect(name?.body).toContain("https upstream: GET /");
		});

		it("deleting the machine takes its web addresses away, and its public name is not served any more", () => {
			expect(result.beforeForget).toBe(1);
			expect(result.afterForget).toEqual([]);
			expect(seen.forgotten?.c1.code).not.toBe(200);
			expect(seen.forgotten?.tls.c1.code).not.toBe(200);
			expect(seen.forgotten?.config).not.toContain(APP);
			expect(seen.forgotten?.config).not.toContain(TLS);
			// the row of the public name stays in this scenario (no Cloudflare cleanup); the machine is gone, so it is not served
			expect(seen.forgotten?.config).not.toContain(PUBLIC_NAME);
			expect(seen.forgotten?.tunnelPublic.code).toBe(404);
			expect(seen.forgotten?.tunnelPublic.body).not.toContain("https upstream");
		});
	},
);
