import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cleanupInnerDocker, TEST_IMAGES } from "./docker-host.js";
import { seedImages } from "./docker-install.js";
import {
	CF_TOKEN,
	c1Address,
	copyInto,
	FAKES,
	type GatewayHost,
	installGatewayHost,
	NAMES,
	prepareC2,
	removeGatewayHost,
	runC2,
	shareRootWithC2,
	startC2,
	stopC2,
	TS_IP,
	viaGateway,
	ZONE,
} from "./gateway-host.js";
import { container, root, run, sh, skipRealHost } from "./helpers.js";
import { waitFor } from "./vm-api.js";

// 3.8 on a real host: stacks reach the gateway. neo is installed with Docker and Caddy (internal CA), a busybox stack is
// deployed, its internal name is put in the gateway, and real TLS clients (c1 over ts0, c2 over the LAN address) ask for
// it. The tunnel server is Caddy's second server on 127.0.0.1:8444 for the names of `public_hostname`; cloudflared (3.11)
// is not part of this test, a plain HTTP client on the host stands in for it. Not verified here, only on the NUC: the real
// LAN and Tailscale addresses, Cloudflare.

const remote = `/var/tmp/neo-gateway-routes-${process.pid}`;
const SCENARIOS = `${root}/tests/integration-real`;
const NODE = "/opt/neo/node/bin/node";
const APP = "/opt/neo/current/app";
const BUSYBOX = TEST_IMAGES.busybox?.tag ?? "busybox:1.37";
const TUNNEL = 8444;
const MINUTES = 60_000;
const PUBLIC_NAME = "gwa.pub.example.test";
const BODY = "neo-stack-answers";

const stackName = (short: string) => `neo-t-${short}`;
const web = `services:\n  web:\n    image: ${BUSYBOX}\n    command: ["sh", "-c", "mkdir -p /www && echo ${BODY} > /www/index.html && exec httpd -f -p 8080 -h /www"]\n`;

describe.skipIf(skipRealHost)(
	"stack routes through the gateway",
	{ timeout: 20 * MINUTES },
	() => {
		let host: GatewayHost;
		let lanIp = "";
		let stackId = "";

		const create = (short: string) =>
			host.api.do("stacks.create", {
				opId: host.api.opId(),
				name: stackName(short),
				source: { kind: "inline" },
				compose: web,
				tags: [],
				description: "",
				env: [],
				internal: null,
				publicHostname: null,
				deploy: false,
			});
		const deploy = async (short: string) => {
			const started = host.api.do<{ jobId: string }>("stacks.deploy", {
				name: stackName(short),
				opId: host.api.opId(),
				acknowledge: [],
			});
			const job = await host.api.job(started.jobId, 10 * MINUTES);
			expect(job.state, job.message).toBe("succeeded");
		};
		// The stack's one internal name: added the first time, changed (access) afterwards.
		const setInternal = (
			short: string,
			access: Record<string, unknown> | undefined = undefined,
		) => {
			const name = stackName(short);
			const current = host.api.query<{ internal: { id: string }[] }>(
				"stacks.publishing.get",
				{ name },
			).internal[0];
			return current
				? host.api.do<{ internal: { ip: string | null }[] }>(
						"stacks.publishing.updateInternal",
						{
							name,
							id: current.id,
							enabled: true,
							...(access ? { access } : {}),
						},
					)
				: host.api.do<{ internal: { ip: string | null }[] }>(
						"stacks.publishing.addInternal",
						{
							name,
							label: short,
							service: "web",
							port: 8080,
							...(access ? { access } : {}),
						},
					);
		};
		const fromC2 = (label: string) =>
			viaGateway({
				host: `${label}.${ZONE}`,
				ip: lanIp,
				from: "c2",
			});
		const overTs0 = (label: string) =>
			viaGateway({ host: `${label}.${ZONE}`, ip: TS_IP });
		const scenario = (file: string, ...args: string[]) =>
			run([
				"bash",
				"-c",
				`cd ${APP} && runuser -u neo -- ${NODE} ${APP}/${file} ${args.join(" ")}`,
			]);
		const tunnelGet = (hostHeader: string) =>
			run([
				"curl",
				"-sS",
				"--max-time",
				"10",
				"-w",
				"\n%{http_code}",
				"-H",
				`Host: ${hostHeader}`,
				`http://127.0.0.1:${TUNNEL}/`,
			]);
		const tunnelStatus = (hostHeader: string) =>
			Number(tunnelGet(hostHeader).out.trim().split("\n").pop());

		beforeAll(async () => {
			cleanupInnerDocker();
			sh("rm -rf /srv/stacks/neo-t-*");
			startC2();
			host = await installGatewayHost(remote, [
				"home",
				"docker",
				"settings",
				"settings.network",
			]);
			seedImages();
			lanIp = c1Address();
			copyInto(container, `${SCENARIOS}/public-hostname-scenario.mjs`, APP);
			sh(`chmod -R a+rX ${FAKES}`);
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
		}, 60 * MINUTES);

		afterAll(() => {
			// NEO_TEST_KEEP=1 leaves the hosts as they are, to look at them after a failure.
			if (process.env.NEO_TEST_KEEP === "1") return;
			cleanupInnerDocker();
			sh("rm -rf /srv/stacks/neo-t-*");
			removeGatewayHost(host);
			stopC2();
		}, 10 * MINUTES);

		it("the internal name of a busybox stack answers from c2 over the LAN address and from c1 over ts0", async () => {
			create("gwa");
			stackId = host.api.query<{ id: string }>("stacks.get", {
				name: stackName("gwa"),
			}).id;
			setInternal("gwa");
			await deploy("gwa");
			await waitFor(
				"the route",
				() => fromC2("gwa").code === 200,
				60_000,
				1000,
			);
			const lan = fromC2("gwa");
			expect(lan.code, lan.err + lan.body).toBe(200);
			expect(lan.body.trim()).toBe(BODY);
			const ts = overTs0("gwa");
			expect(ts.code, ts.err + ts.body).toBe(200);
			expect(ts.body.trim()).toBe(BODY);
			const exposure = host.api.query<{
				gateway: boolean;
				internal: { ip: string | null; url: string }[];
			}>("stacks.publishing.get", { name: stackName("gwa") });
			expect(exposure.gateway).toBe(true);
			expect(exposure.internal[0]?.ip).toBe("172.30.1.1");
			expect(exposure.internal[0]?.url).toBe(`https://gwa.${ZONE}`);
		});

		it("the route points at the stack's neo-proxy address and nothing else is published", () => {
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
			expect(config.out).toContain('{"dial":"172.30.1.1:8080"}');
			const id =
				run([
					"docker",
					"ps",
					"-aq",
					"--filter",
					`label=com.docker.compose.project=${stackName("gwa")}`,
				])
					.out.split("\n")
					.find(Boolean) ?? "";
			const ports = run(["docker", "port", id]);
			expect(ports.out.trim()).toBe("");
		});

		it("an unknown name still gets the gateway's 404 and a name of the stack that is not routed does too", () => {
			expect(fromC2("nothing").code).toBe(404);
			expect(fromC2("neo-t-gwa").code).toBe(404);
		});

		it("access lan answers on the LAN address and gets a 403 that says why over ts0", () => {
			setInternal("gwa", { kind: "lan" });
			host.api.do("network.gateway.applyNow", {});
			expect(fromC2("gwa").code).toBe(200);
			// the name exists, so it is a refusal and not the 404 of a name nobody serves; curl asks for no HTML, so a text
			const refused = overTs0("gwa");
			expect(refused.code).toBe(403);
			expect(refused.body).toContain("only open to certain networks");
			expect(refused.body).toContain("came over Tailscale");
			expect(refused.body).not.toContain("No app at this name");
			setInternal("gwa", { kind: "any" });
			host.api.do("network.gateway.applyNow", {});
			expect(overTs0("gwa").code).toBe(200);
		});

		it(
			"the name still answers after a redeploy, with the same address",
			async () => {
				await deploy("gwa");
				await waitFor(
					"the route",
					() => fromC2("gwa").code === 200,
					60_000,
					1000,
				);
				const exposure = host.api.query<{
					internal: { ip: string | null }[];
				}>("stacks.publishing.get", { name: stackName("gwa") });
				expect(exposure.internal[0]?.ip).toBe("172.30.1.1");
				expect(fromC2("gwa").body.trim()).toBe(BODY);
			},
			15 * MINUTES,
		);

		it(
			"publishing a service of a deployed stack needs a deploy, which then puts the route",
			async () => {
				create("gwb");
				await deploy("gwb");
				setInternal("gwb");
				expect(fromC2("gwb").code).toBe(404);
				await deploy("gwb");
				await waitFor(
					"the route",
					() => fromC2("gwb").code === 200,
					60_000,
					1000,
				);
				expect(fromC2("gwb").body.trim()).toBe(BODY);
				// the second stack got the next address
				const exposure = host.api.query<{
					internal: { ip: string | null }[];
				}>("stacks.publishing.get", { name: stackName("gwb") });
				expect(exposure.internal[0]?.ip).toBe("172.30.1.2");
			},
			20 * MINUTES,
		);

		it("a restart of neo-caddy keeps the stack routes", async () => {
			sh("systemctl restart neo-caddy.service");
			await waitFor(
				"the route",
				() => fromC2("gwa").code === 200,
				60_000,
				1000,
			);
			expect(fromC2("gwb").code).toBe(200);
		}, 120_000);

		it(
			"a public name serves the stack on the tunnel server, which listens on loopback only",
			async () => {
				// no enabled public_hostname row yet: Caddy has no tunnel server
				expect(tunnelGet(PUBLIC_NAME).status).not.toBe(0);
				const r = scenario(
					"public-hostname-scenario.mjs",
					"put",
					stackId,
					PUBLIC_NAME,
					"web",
					"8080",
				);
				expect(r.status, r.err + r.out).toBe(0);
				// 3.11 tells the service when it edits the table; here neo reads it when it starts
				sh("systemctl restart neo.service");
				await host.api.waitHealthy();
				await waitFor(
					"the tunnel server",
					() => tunnelStatus(PUBLIC_NAME) === 200,
					60_000,
					1000,
				);
				const hit = tunnelGet(PUBLIC_NAME);
				expect(hit.out.trim().split("\n")[0]).toBe(BODY);
				// the internal name does not exist on this server, nor does an unknown one
				expect(tunnelStatus(`gwa.${ZONE}`)).toBe(404);
				expect(tunnelStatus("nothing.pub.example.test")).toBe(404);
				// loopback only
				const local = sh("ss -H -ltn")
					.split("\n")
					.map((l) => l.trim().split(/\s+/)[3] ?? "");
				expect(local).toContain(`127.0.0.1:${TUNNEL}`);
				for (const bad of [
					`0.0.0.0:${TUNNEL}`,
					`*:${TUNNEL}`,
					`[::]:${TUNNEL}`,
				])
					expect(local, bad).not.toContain(bad);
				const lan = runC2([
					"curl",
					"-sS",
					"--max-time",
					"5",
					"-H",
					`Host: ${PUBLIC_NAME}`,
					`http://${lanIp}:${TUNNEL}/`,
				]);
				expect(lan.status).not.toBe(0);
				// the internal listener still serves the same stack after neo restarted
				expect(fromC2("gwa").code).toBe(200);
			},
			5 * MINUTES,
		);

		it(
			"a restart of neo-caddy resumes the tunnel server too, and a removed row takes it away after neo starts again",
			async () => {
				sh("systemctl restart neo-caddy.service");
				await waitFor(
					"the tunnel server",
					() => tunnelStatus(PUBLIC_NAME) === 200,
					60_000,
					1000,
				);
				scenario("public-hostname-scenario.mjs", "remove", PUBLIC_NAME);
				sh("systemctl restart neo.service");
				await host.api.waitHealthy();
				await waitFor(
					"the tunnel server to go",
					() =>
						tunnelGet(PUBLIC_NAME).status !== 0 ||
						tunnelStatus(PUBLIC_NAME) !== 200,
					60_000,
					1000,
				);
				expect(tunnelStatus(PUBLIC_NAME)).not.toBe(200);
				expect(fromC2("gwa").code).toBe(200);
			},
			5 * MINUTES,
		);

		it("turning the name off removes the route", () => {
			const gwa = host.api.query<{ internal: { id: string }[] }>(
				"stacks.publishing.get",
				{ name: stackName("gwa") },
			);
			host.api.do("stacks.publishing.updateInternal", {
				name: stackName("gwa"),
				id: gwa.internal[0]?.id,
				enabled: false,
			});
			host.api.do("network.gateway.applyNow", {});
			expect(fromC2("gwa").code).toBe(404);
			expect(fromC2("gwb").code).toBe(200);
		});
	},
);
