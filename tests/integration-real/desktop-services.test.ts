import { spawn } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
	type Browser,
	chromium,
	type Page,
	expect as pw,
} from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cleanupInnerDocker, innerDocker, TEST_IMAGES } from "./docker-host.js";
import { seedImages } from "./docker-install.js";
import {
	CF_TOKEN,
	copyInto,
	ECHO_PORT,
	FAKES,
	type GatewayHost,
	installGatewayHost,
	NAMES,
	PANEL_HOST,
	ROOT_CRT,
	removeGatewayHost,
	ZONE,
} from "./gateway-host.js";
import { container, root, run, sh, skipRealHost } from "./helpers.js";
import { PASSWORD } from "./neo-host.js";
import {
	Api,
	approveWaitingDeviceAsync,
	loginOnTarget,
	setEnv,
	type TrpcAnswer,
	waitFor,
} from "./vm-api.js";

// Desktop view, milestone M7: the service windows and custom LAN apps on the REAL stack (real neo, real Caddy, the release's
// own web build). The dev target is the NUC (neo, Caddy, Docker). The home network is a veth pair inside it: `m7lan0`
// (192.168.200.1/24) is the host's LAN-side address, and the network namespace `m7home` (192.168.200.50) is the device
// on that LAN: an HTTP echo, an HTTPS server with a certificate for its NAME, a self-signed HTTPS server, and the
// "other client" that asks Caddy. (A second dev-target container would do as well, but the Docker VM disk had less than
// the 20 GB the preflight wants for another one, and this needs nothing a namespace cannot give.) A stub DNS in the
// target stands for the home resolver, so host names in app addresses resolve to what each case needs.
//
// What this proves (spec 7.1, 9.11): the grant flow of a desktop-only app including its denial reasons; the SSRF matrix
// (every refused target is refused before Caddy's configuration changes by a byte); an https device whose certificate is
// for its name works (R3 I2) and a wrong or unknown certificate gives the honest verdict and a 502 until the owner accepts
// it; orphaned app routes are swept before the gateway starts and an app is not deleted without the gateway; the panel's
// CSP lets the panel frame its own zone and nothing else; and a real Chromium shows a service window, its sandbox, and an
// external address in a tab, never in a frame.
// Not verified here, only on the NUC: the real LAN, real DNS, Tailscale and Cloudflare, and Safari/Firefox.

const remote = `/var/tmp/neo-desktop-services-${process.pid}`;
const SCENARIOS = `${root}/tests/integration-real`;
const NODE = "/opt/neo/node/bin/node";
const APP_DIR = "/opt/neo/current/app";
const MINUTES = 60_000;
const PKI = "/var/tmp/neo-m7";
const HOME_NS = "m7home";
/** The host's address on the home network, and the device's. */
const HOME_HOST = "192.168.200.1";
const HOME_DEVICE = "192.168.200.50";
const BUSYBOX = TEST_IMAGES.busybox?.tag ?? "busybox:1.37";
const FEATURES = [
	"home",
	"docker",
	"settings",
	"settings.network",
	"desktop",
	"desktop.services",
];
const PANEL = `https://${PANEL_HOST}`;
const TLS_PORT = 9443;
const SELF_PORT = 9444;
const NAME_OK = "nas.home.test";
const NAME_SELF = "selfsigned.home.test";
const COOKIE = "__Host-neo_svc";
const PUBLIC_ADDRESS = "93.184.216.34";
const DNS_UNIT = "ct-m7-dns";

interface Reply {
	code: number;
	headers: Record<string, string>;
	setCookie: string[];
	text: string;
	err: string;
}

/** Splits a curl answer made with `-i`. */
function parseReply(r: { code: number; body: string; err: string }): Reply {
	const at = r.body.indexOf("\r\n\r\n");
	const head = at < 0 ? "" : r.body.slice(0, at);
	const headers: Record<string, string> = {};
	const setCookie: string[] = [];
	for (const line of head.split("\r\n").slice(1)) {
		const colon = line.indexOf(":");
		if (colon < 1) continue;
		const name = line.slice(0, colon).toLowerCase();
		const value = line.slice(colon + 1).trim();
		if (name === "set-cookie") setCookie.push(value);
		headers[name] = headers[name] ? `${headers[name]}, ${value}` : value;
	}
	return {
		code: r.code,
		headers,
		setCookie,
		text: at < 0 ? r.body : r.body.slice(at + 4),
		err: r.err,
	};
}

interface Echo {
	tls?: boolean;
	method: string;
	url: string;
	peer: string;
	headers: Record<string, string>;
}

describe.skipIf(skipRealHost)(
	"desktop service windows and custom LAN apps on the real stack",
	{ timeout: 40 * MINUTES },
	() => {
		let host: GatewayHost;
		let lanIp = "";
		let deviceIp = "";
		let proxyIp = "";
		let dockerBridgeIp = "";
		let panelCookie = "";
		let panelCsrf = "";
		let originalResolv = "";

		// ---- requests from the device on the home network through Caddy ----------------------------------------------
		const edge = (
			name: string,
			path = "/",
			opts: {
				method?: string;
				headers?: Record<string, string>;
				body?: unknown;
			} = {},
		): Reply => {
			const headers = {
				...(opts.body === undefined
					? {}
					: { "content-type": "application/json" }),
				...opts.headers,
			};
			const r = run([
				"ip",
				"netns",
				"exec",
				HOME_NS,
				"curl",
				"-sS",
				"-i",
				"--max-time",
				"20",
				"-w",
				"\n%{http_code}",
				"--resolve",
				`${name}:443:${lanIp}`,
				"--cacert",
				ROOT_CRT,
				...(opts.method ? ["-X", opts.method] : []),
				...Object.entries(headers).flatMap(([k, v]) => ["-H", `${k}: ${v}`]),
				...(opts.body === undefined ? [] : ["-d", JSON.stringify(opts.body)]),
				`https://${name}${path}`,
			]);
			const lines = r.out.split("\n");
			const code = Number(lines.pop());
			return parseReply({ code, body: lines.join("\n"), err: r.err });
		};
		const appHost = (label: string) => `${label}.${ZONE}`;
		/** A request the way the panel's frame makes it: same-origin, with the grant cookie if there is one. */
		const asApp = (
			label: string,
			grant: string | null,
			over: Record<string, string> = {},
			path = "/",
			method = "GET",
		) =>
			edge(appHost(label), path, {
				method,
				headers: {
					"sec-fetch-site": "same-origin",
					"sec-fetch-mode": "cors",
					...(grant ? { cookie: grant } : {}),
					...over,
				},
			});
		const echoOf = (r: Reply): Echo => JSON.parse(r.text) as Echo;
		const panel = (
			path: string,
			opts: {
				method?: "GET" | "POST";
				body?: unknown;
				session?: boolean;
				/** A session cookie to send, with `session: false` (the sign-in has no CSRF token yet). */
				cookie?: string;
			} = {},
		) =>
			edge(PANEL_HOST, path, {
				method: opts.method,
				body: opts.body,
				headers: {
					origin: PANEL,
					...(opts.session === false
						? opts.cookie
							? { cookie: opts.cookie }
							: {}
						: { cookie: panelCookie, "x-neo-csrf": panelCsrf }),
				},
			});

		// ---- the API of the running neo (loopback, the way the other real-host tests call it) ----------------------
		const api = () => host.api;
		const failure = (answer: TrpcAnswer) => answer.error?.message ?? "";
		const code = (answer: TrpcAnswer) =>
			answer.error?.data?.neoCode ?? answer.error?.data?.code ?? "";
		const services = () =>
			api().query<
				{
					routeId: string;
					label: string;
					title: string;
					origin: string;
					owner: { kind: string; name: string };
					auth: string;
					frame: string;
				}[]
			>("desktop.services.list");
		const apps = () =>
			api().query<{ id: string; title: string; url: string }[]>(
				"desktop.apps.list",
			);
		interface CreatedApp {
			id: string;
			route: {
				routeId: string;
				label: string;
				ip: string;
				port: number;
				scheme: string;
				auth: string;
				tlsInsecure: boolean;
				disabled: string | null;
			} | null;
		}
		const createApp = (
			title: string,
			url: string,
			route:
				| {
						label: string;
						auth: "none" | "neo";
						tlsInsecure?: boolean;
				  }
				| undefined,
		) =>
			api().mutate("desktop.apps.create", {
				title,
				url,
				...(route
					? {
							route: {
								label: route.label,
								auth: route.auth,
								access: { kind: "any" },
								tlsInsecure: route.tlsInsecure ?? false,
							},
						}
					: {}),
			});
		const created = (answer: TrpcAnswer): CreatedApp => {
			expect(answer.error, JSON.stringify(answer.error)).toBeUndefined();
			return answer.result?.data as unknown as CreatedApp;
		};

		/** Caddy's whole running configuration, from the admin socket. */
		const caddyConfig = () =>
			run([
				"curl",
				"-sS",
				"--unix-socket",
				"/run/neo-caddy/admin.sock",
				"http://localhost/config/",
			]).out;
		const caddyRoutes = () =>
			JSON.parse(
				run([
					"curl",
					"-sS",
					"--unix-socket",
					"/run/neo-caddy/admin.sock",
					"http://localhost/config/apps/http/servers/internal/routes",
				]).out,
			) as Record<string, unknown>[];

		const restartNeo = async () => {
			sh("systemctl restart neo.service");
			await api().waitHealthy();
		};

		// ---- the home network: a veth pair between the host and a namespace that holds the device ---------------------
		const teardownHome = () => {
			run([
				"bash",
				"-c",
				`ip link del m7lan0 2>/dev/null; ip netns del ${HOME_NS} 2>/dev/null; true`,
			]);
		};
		const setupHome = () => {
			teardownHome();
			sh(
				[
					`ip netns add ${HOME_NS}`,
					`ip link add m7lan0 type veth peer name m7lan1`,
					`ip link set m7lan1 netns ${HOME_NS}`,
					`ip addr add ${HOME_HOST}/24 dev m7lan0`,
					"ip link set m7lan0 up",
					`ip netns exec ${HOME_NS} ip addr add ${HOME_DEVICE}/24 dev m7lan1`,
					`ip netns exec ${HOME_NS} ip link set m7lan1 up`,
					`ip netns exec ${HOME_NS} ip link set lo up`,
					// the device reaches the host's other addresses (Caddy listens on the host's LAN address) through this one
					`ip netns exec ${HOME_NS} ip route add default via ${HOME_HOST}`,
				].join(" && "),
			);
		};

		const startDns = (answers: Record<string, string>) => {
			sh(
				`systemctl stop ${DNS_UNIT}.service 2>/dev/null; systemctl reset-failed ${DNS_UNIT}.service 2>/dev/null; true`,
			);
			const flags = Object.entries(answers)
				.map(([name, ip]) => `--answer ${name}=${ip}`)
				.join(" ");
			sh(
				`systemd-run --quiet --collect --unit=${DNS_UNIT} ${NODE} ${FAKES}/fake-router-dns.ts --port 53 --host 127.0.0.2 --zone zone.invalid --behavior nxdomain ${flags}`,
			);
		};

		const dnsAnswers = (flip: string): Record<string, string> => ({
			[NAME_OK]: deviceIp,
			[NAME_SELF]: deviceIp,
			"pub.home.test": PUBLIC_ADDRESS,
			"mixed.home.test": `${deviceIp},${PUBLIC_ADDRESS}`,
			"toproxy.home.test": proxyIp,
			"loop.home.test": "127.0.0.1",
			"self.home.test": lanIp,
			"flip.home.test": flip,
		});

		beforeAll(async () => {
			cleanupInnerDocker();
			host = await installGatewayHost(remote, FEATURES);
			// The device's home network is not the container's LAN: without this its sign-in would be the Internet's (switched off).
			host.api.addLanRanges(PASSWORD, ["192.168.200.0/24"]);
			seedImages();
			copyInto(container, `${SCENARIOS}/desktop-orphan-scenario.mjs`, APP_DIR);
			lanIp = host.lanIp;
			deviceIp = HOME_DEVICE;
			setupHome();
			expect(lanIp).not.toBe(HOME_HOST);

			// A container on neo-proxy: an address inside the network neo owns for stacks.
			innerDocker([
				"run",
				"-d",
				"--name",
				"neo-t-m7-proxy",
				"--label",
				"neo.test=1",
				"--network",
				"neo-proxy",
				BUSYBOX,
				"sleep",
				"7200",
			]);
			proxyIp = innerDocker([
				"inspect",
				"-f",
				'{{(index .NetworkSettings.Networks "neo-proxy").IPAddress}}',
				"neo-t-m7-proxy",
			]).trim();
			dockerBridgeIp = innerDocker([
				"network",
				"inspect",
				"bridge",
				"-f",
				"{{(index .IPAM.Config 0).Gateway}}",
			]).trim();
			expect(proxyIp).toMatch(/^172\.30\./);

			// A throwaway CA and a certificate for NAME_OK from it. The CA is installed on the host later (see the https describe).
			sh(
				[
					`rm -rf ${PKI} && mkdir -p ${PKI} && cd ${PKI}`,
					"openssl req -x509 -newkey rsa:2048 -nodes -keyout ca.key -out ca.crt -days 2 -subj /CN=neo-m7-throwaway-ca -addext basicConstraints=critical,CA:TRUE -addext keyUsage=critical,keyCertSign,cRLSign",
					`openssl req -newkey rsa:2048 -nodes -keyout nas.key -out nas.csr -subj /CN=${NAME_OK}`,
					`printf 'subjectAltName=DNS:${NAME_OK}\\nbasicConstraints=CA:FALSE\\n' > nas.ext`,
					"openssl x509 -req -in nas.csr -CA ca.crt -CAkey ca.key -CAcreateserial -out nas.crt -days 2 -extfile nas.ext",
					"chmod 755 . && chmod 644 ca.crt nas.crt nas.key",
				].join(" && "),
			);
			for (const [unit, args] of [
				["ct-m7-echo", [`${FAKES}/echo-server.mjs`, String(ECHO_PORT)]],
				[
					"ct-m7-tls",
					[
						`${FAKES}/tls-echo-server.mjs`,
						String(TLS_PORT),
						`${PKI}/nas.crt`,
						`${PKI}/nas.key`,
					],
				],
				[
					"ct-m7-selfsigned",
					[`${FAKES}/https-echo-server.mjs`, String(SELF_PORT)],
				],
			] as const) {
				sh(
					`systemctl stop ${unit}.service 2>/dev/null; systemctl reset-failed ${unit}.service 2>/dev/null; true`,
				);
				sh(
					`systemd-run --quiet --collect --unit=${unit} ip netns exec ${HOME_NS} ${NODE} ${args.join(" ")}`,
				);
			}

			// The home resolver: neo's resolver asks the stub, which knows the names of the cases.
			originalResolv = sh("cat /etc/resolv.conf");
			startDns(dnsAnswers(deviceIp));
			sh("printf 'nameserver 127.0.0.2\\n' > /etc/resolv.conf");
			await restartNeo();

			api().do("network.gateway.configure", { names: NAMES, token: CF_TOKEN });
			await waitFor(
				"the wildcard certificate",
				() =>
					api().query<{ certificate: { state: string } }>(
						"network.gateway.status",
					).certificate.state === "valid",
				120_000,
				1000,
			);
			// the three servers of the device are up
			for (const port of [ECHO_PORT, TLS_PORT, SELF_PORT])
				await waitFor(
					`the device to listen on ${port}`,
					() =>
						run([
							"ip",
							"netns",
							"exec",
							HOME_NS,
							"ss",
							"-H",
							"-ltn",
						]).out.includes(`:${port} `),
					30_000,
					500,
				);
		}, 40 * MINUTES);

		afterAll(() => {
			if (process.env.NEO_TEST_KEEP === "1") return;
			sh(
				`cat > /etc/resolv.conf <<'EOF'\n${originalResolv}\nEOF\nrm -f /usr/local/share/ca-certificates/neo-m7-ca.crt; update-ca-certificates --fresh >/dev/null 2>&1; systemctl stop ${DNS_UNIT}.service ct-m7-echo.service ct-m7-tls.service ct-m7-selfsigned.service 2>/dev/null; rm -rf ${PKI}; true`,
			);
			teardownHome();
			cleanupInnerDocker();
			removeGatewayHost(host);
		}, 300_000);

		// ---- the panel -----------------------------------------------------------------------------------------------

		describe("the panel over https", () => {
			it("signs in over https through Caddy and gets a Secure, host-only __Host- session cookie", () => {
				// A device the server does not know waits for the NUC's approval: the shared login approves it, then the page's own
				// poll brings the session. The calls go through Caddy from the device on the home network.
				const signed = loginOnTarget(PASSWORD, {
					cookieName: "__Host-neo_session",
					send: (path, body, cookie) => {
						const r = panel(`/trpc/${path}`, {
							method: body === undefined ? "GET" : "POST",
							body,
							session: false,
							cookie,
						});
						// 409 is neod taking no sign-in for the moment: the shared login reads why and waits
						expect([200, 409], r.text).toContain(r.code);
						return {
							text: r.text,
							headers: r.setCookie.map((c) => `set-cookie: ${c}`).join("\r\n"),
							err: r.err,
						};
					},
				});
				panelCookie = signed.cookie;
				panelCsrf = signed.csrf;
				expect(panelCookie).not.toBe("");
				expect(panelCsrf).not.toBe("");
				const set = signed.setCookie;
				expect(set).toMatch(/;\s*Secure/i);
				expect(set).toMatch(/;\s*HttpOnly/i);
				expect(set).toMatch(/Path=\//);
				expect(set).not.toMatch(/Domain=/i);
			});

			it("a desktop mutation through Caddy needs the CSRF token and an allowed Origin, and is refused without them", () => {
				const body = {
					title: "Guarded",
					url: "https://example.org/",
				};
				const call = (headers: Record<string, string>) =>
					edge(PANEL_HOST, "/trpc/desktop.apps.create", {
						method: "POST",
						body,
						headers,
					});
				// no CSRF token
				expect(call({ origin: PANEL, cookie: panelCookie }).code).toBe(403);
				// a foreign Origin, with the token
				expect(
					call({
						origin: "https://evil.example",
						cookie: panelCookie,
						"x-neo-csrf": panelCsrf,
					}).code,
				).toBe(403);
				// no Origin at all
				expect(
					call({ cookie: panelCookie, "x-neo-csrf": panelCsrf }).code,
				).toBe(403);
				// no session
				expect([401, 403]).toContain(
					call({ origin: PANEL, "x-neo-csrf": panelCsrf }).code,
				);
				expect(apps()).toEqual([]);
				// all three in order: it goes through (a link app needs no recent login), and is removed again
				const ok = call({
					origin: PANEL,
					cookie: panelCookie,
					"x-neo-csrf": panelCsrf,
				});
				expect(ok.code, ok.text).toBe(200);
				for (const app of apps())
					api().do("desktop.apps.delete", { id: app.id });
				expect(apps()).toEqual([]);
			});

			it("the panel's CSP frames the zone's apps and nothing else, on the page the desktop is served from", () => {
				for (const path of ["/", "/desktop", "/healthz"]) {
					const r = panel(path, { session: false });
					expect(r.code, path).toBe(200);
					const csp = r.headers["content-security-policy"] ?? "";
					expect(csp, path).toContain(`frame-src https://*.${ZONE};`);
					// the wildcard is the zone's, never wider, and nothing else may frame the panel
					expect(csp.match(/frame-src[^;]*/)?.[0]).toBe(
						`frame-src https://*.${ZONE}`,
					);
					expect(csp).toContain("frame-ancestors 'none'");
					expect(csp).toContain("default-src 'self'");
				}
			});
		});

		// ---- (c) the SSRF matrix, before there is any app route -----------------------------------------------------

		describe("a custom app's address is refused before any route reaches Caddy", () => {
			const REFUSALS: [string, () => string, RegExp][] = [
				["loopback", () => "http://127.0.0.1:9100/", /special network/],
				[
					"neo's own port on loopback",
					() => "http://127.0.0.1:8080/",
					/special network/,
				],
				[
					"localhost, through the resolver",
					() => "http://loop.home.test:8080/",
					/Only addresses in your home network/,
				],
				[
					"the host's LAN address",
					() => `http://${lanIp}:8080/`,
					/belongs to this host/,
				],
				[
					"the host's address on the home network",
					() => `http://${HOME_HOST}:8080/`,
					/belongs to this host/,
				],
				[
					"a name that resolves to the host's LAN address",
					() => "http://self.home.test:9100/",
					/belongs to this host/,
				],
				[
					"a neo-proxy container address",
					() => `http://${proxyIp}:80/`,
					/Docker network on this host/,
				],
				[
					"a name that resolves into neo-proxy",
					() => "http://toproxy.home.test/",
					/Docker network on this host/,
				],
				[
					"Docker's own bridge",
					() => `http://${dockerBridgeIp}:2375/`,
					/belongs to this host|Docker network on this host/,
				],
				[
					"the cloud metadata address",
					() => "http://169.254.169.254/latest/meta-data/",
					/cloud metadata address/,
				],
				[
					"another link-local address",
					() => "http://169.254.1.1/",
					/special network/,
				],
				[
					"a name that resolves to a public address",
					() => "http://pub.home.test/",
					/Only addresses in your home network/,
				],
				[
					"a name with one LAN and one public address",
					() => "http://mixed.home.test:9100/",
					/Only addresses in your home network/,
				],
				[
					"a public address",
					() => `http://${PUBLIC_ADDRESS}/`,
					/Only addresses in your home network/,
				],
				[
					"the network address of the home network",
					() => "http://192.168.200.0/",
					/network or broadcast address/,
				],
				[
					"the broadcast address of the home network",
					() => "http://192.168.200.255/",
					/network or broadcast address/,
				],
				[
					"loopback as one decimal number",
					() => "http://2130706433/",
					/special network/,
				],
				["loopback in hex", () => "http://0x7f.1/", /special network/],
				["IPv6 loopback", () => "http://[::1]:8080/", /IPv6/],
				[
					"the unspecified address",
					() => "http://0.0.0.0:8080/",
					/special network/,
				],
				[
					"loopback as an IPv4-mapped IPv6 address",
					() => "http://[::ffff:127.0.0.1]:8080/",
					/IPv6/,
				],
				[
					"credentials in the address",
					() => `http://admin:secret@${deviceIp}:9100/`,
					/without a user name/,
				],
				[
					"a name that does not resolve",
					() => "http://nowhere.home.test/",
					/does not resolve/,
				],
				[
					"a scheme that is not http",
					() => "ftp://192.168.200.9/",
					/http:\/\/ or https:\/\/|Only http/,
				],
			];

			it("check() and create() refuse every one, name the reason, and Caddy's configuration does not change by a byte", () => {
				const before = caddyConfig();
				expect(before).not.toBe("");
				const mismatches: string[] = [];
				for (const [what, url, reason] of REFUSALS) {
					const target = url();
					const checked = api().mutate("desktop.apps.check", { url: target });
					const made = createApp("Refused", target, {
						label: "refused",
						auth: "neo",
					});
					for (const [call, answer] of [
						["check", checked],
						["create", made],
					] as const) {
						if (answer.result !== undefined)
							mismatches.push(`${call} ACCEPTED ${what} ${target}`);
						else if (!reason.test(failure(answer)))
							mismatches.push(
								`${call} ${what} ${target}: ${failure(answer).slice(0, 160)}`,
							);
					}
				}
				expect(mismatches).toEqual([]);
				// nothing was written and nothing reached Caddy
				expect(apps()).toEqual([]);
				expect(services().filter((s) => s.owner.kind === "app")).toEqual([]);
				expect(caddyConfig()).toBe(before);
				const dials = caddyConfig();
				for (const dial of [
					"127.0.0.1:9100",
					`${lanIp}:`,
					`${proxyIp}:`,
					"169.254.169.254",
					PUBLIC_ADDRESS,
				])
					expect(dials, dial).not.toContain(`"dial":"${dial}`);
				expect(dials).not.toContain("refused.lab.example.test");
			});
		});

		// ---- (a) (b) a custom app on the LAN through the grant flow --------------------------------------------------

		describe("a desktop-only app on the LAN: the service window flow", () => {
			let app: CreatedApp;
			let other: CreatedApp;
			let openUrl = "";
			let grant = "";

			it("check() looks at the device, pins its address and says it answers", () => {
				const checked = api().do<{
					ip: string;
					port: number;
					scheme: string;
					tcp: string;
					certificate: string | null;
					resolved: string[] | null;
				}>("desktop.apps.check", { url: `http://${deviceIp}:${ECHO_PORT}/` });
				expect(checked).toMatchObject({
					ip: deviceIp,
					port: ECHO_PORT,
					scheme: "http",
					tcp: "ok",
					certificate: null,
					resolved: null,
				});
				const dead = api().do<{ tcp: string }>("desktop.apps.check", {
					url: `http://${deviceIp}:9/`,
				});
				expect(dead.tcp).toBe("refused");
			});

			it("create() routes it through neo as a desktop-only service and lists it", () => {
				app = created(
					createApp("LAN echo", `http://${deviceIp}:${ECHO_PORT}/`, {
						label: "lanecho",
						auth: "neo",
					}),
				);
				expect(app.route).toMatchObject({
					label: "lanecho",
					ip: deviceIp,
					port: ECHO_PORT,
					scheme: "http",
					auth: "neo",
					disabled: null,
				});
				const listed = services().find((s) => s.label === "lanecho");
				expect(listed).toMatchObject({
					routeId: app.route?.routeId,
					title: "LAN echo",
					origin: `https://${appHost("lanecho")}`,
					owner: { kind: "app", name: "LAN echo" },
					auth: "neo",
				});
				// Caddy has the route and it dials the pinned address, not a name
				const config = caddyConfig();
				expect(config).toContain(appHost("lanecho"));
				expect(config).toContain(`"dial":"${deviceIp}:${ECHO_PORT}"`);
			});

			it("a second desktop-only app on the same LAN, for the cross-host cases", () => {
				other = created(
					createApp("Second", `http://${deviceIp}:${ECHO_PORT}/`, {
						label: "second",
						auth: "neo",
					}),
				);
				expect(other.route?.auth).toBe("neo");
			});

			it("opening needs the panel locked to the gateway: the answer says so, and no ticket is issued", () => {
				const opened = api().mutate("desktop.services.open", {
					routeId: app.route?.routeId,
				});
				expect(code(opened)).toBe("UNAVAILABLE");
				expect(failure(opened)).toMatch(/Desktop apps need the gateway/);
			});

			it("an open route (auth none) is served to anyone, carries only the panel's frame-ancestors of neo, and is gone with its app", () => {
				const plain = created(
					createApp("Open echo", `http://${deviceIp}:${ECHO_PORT}/`, {
						label: "openecho",
						auth: "none",
					}),
				);
				// served to everyone who reaches the name
				const r = asApp("openecho", null);
				expect(r.code, r.text).toBe(200);
				expect(echoOf(r).url).toBe("/");
				// the only thing of neo on an open route is the panel's frame-ancestors (the panel frames every internal app)
				expect(r.headers["content-security-policy"]).toBe(
					`frame-ancestors 'self' ${PANEL}`,
				);
				api().do("desktop.apps.delete", { id: plain.id });
				expect(asApp("openecho", null).code).toBe(404);
			});

			it("lock the panel to the gateway (through Caddy, as the Network page does)", async () => {
				const r = panel("/trpc/network.gateway.lock", {
					method: "POST",
					body: {},
				});
				expect(r.code, r.text).toBe(200);
				await waitFor(
					"neo to listen on loopback only",
					() => {
						const l = sh("ss -H -ltn")
							.split("\n")
							.map((x) => x.trim().split(/\s+/)[3] ?? "");
						return (
							l.includes("127.0.0.1:8080") &&
							!l.some((a) => a.endsWith(":8080") && a !== "127.0.0.1:8080")
						);
					},
					90_000,
					1000,
				);
				await api().waitHealthy();
			}, 180_000);

			it("without a grant the app is the listener's 401, never the device", () => {
				const r = asApp("lanecho", null);
				expect(r.code).toBe(401);
				expect(r.headers["x-neo-deny-reason"]).toBe("no-grant");
				expect(r.text).toContain("Open this app from the neod desktop");
				expect(r.text).not.toContain('"method"');
				// the 401 page lets only the panel frame it and posts to the panel only
				expect(r.headers["content-security-policy"]).toContain(
					`frame-ancestors ${PANEL}`,
				);
				expect(r.text).toContain(PANEL);
				expect(r.headers["cache-control"]).toContain("no-store");
			});

			it("a ticket from the panel is exchanged for a Strict, host-only, HttpOnly grant, and the app then answers", () => {
				const opened = api().do<{ url: string; expiresAt: number }>(
					"desktop.services.open",
					{ routeId: app.route?.routeId, next: "/docs?x=1" },
				);
				openUrl = opened.url;
				const url = new URL(openUrl);
				expect(url.host).toBe(appHost("lanecho"));
				expect(url.pathname).toBe("/.well-known/neo-desktop/enter");
				expect(url.searchParams.get("next")).toBe("/docs?x=1");
				const entered = edge(url.host, url.pathname + url.search);
				expect(entered.code, entered.text).toBe(302);
				expect(entered.headers.location).toBe("/docs?x=1");
				const set = entered.setCookie.find((c) => c.startsWith(`${COOKIE}=`));
				expect(set).toBeDefined();
				expect(set).toMatch(/;\s*Secure/i);
				expect(set).toMatch(/;\s*HttpOnly/i);
				expect(set).toMatch(/;\s*SameSite=Strict/i);
				expect(set).toMatch(/Path=\//);
				expect(set).not.toMatch(/Domain=/i);
				grant = /(__Host-neo_svc=[^;]+)/.exec(set ?? "")?.[1] ?? "";

				const r = asApp("lanecho", grant, {}, "/docs?x=1");
				expect(r.code, r.text).toBe(200);
				const echo = echoOf(r);
				expect(echo.url).toBe("/docs?x=1");
				expect(echo.headers.host).toBe(appHost("lanecho"));
				// the device never sees the grant, and the request came from c1 (Caddy), not from the client
				expect(echo.headers.cookie ?? "").not.toContain("neo_svc");
				expect(echo.peer).toContain(HOME_HOST);
				// the panel may frame it, whatever the device's own headers say
				expect(r.headers["content-security-policy"]).toContain(
					`frame-ancestors 'self' ${PANEL}`,
				);
			});

			it("the ticket was single use, and a ticket works on its own host only", () => {
				const url = new URL(openUrl);
				const again = edge(url.host, url.pathname + url.search);
				expect(again.code).toBe(403);
				expect(again.headers["x-neo-deny-reason"]).toBe("unknown-ticket");

				const t2 = api().do<{ url: string }>("desktop.services.open", {
					routeId: app.route?.routeId,
				});
				const wrong = new URL(t2.url);
				const onOther = edge(appHost("second"), wrong.pathname + wrong.search);
				expect(onOther.code).toBe(403);
				expect(onOther.headers["x-neo-deny-reason"]).toBe("wrong-host");
				// trying it on the wrong host used it up
				const onOwn = edge(wrong.host, wrong.pathname + wrong.search);
				expect(onOwn.code).toBe(403);
				expect(onOwn.headers["x-neo-deny-reason"]).toBe("unknown-ticket");
			});

			it("a `next` that leaves the host is refused before the ticket is used", () => {
				const t = api().do<{ url: string }>("desktop.services.open", {
					routeId: app.route?.routeId,
				});
				const url = new URL(t.url);
				const evil = edge(
					url.host,
					`${url.pathname}?t=${url.searchParams.get("t")}&next=//evil.example/`,
				);
				expect(evil.code).toBe(403);
				expect(evil.headers["x-neo-deny-reason"]).toBe("bad-next");
				const fine = edge(url.host, url.pathname + url.search);
				expect(fine.code).toBe(302);
			});

			it("each denial reason is the listener's, and the device is not asked", () => {
				// the grant of one app does not open another
				const cross = asApp("second", grant);
				expect(cross.code).toBe(401);
				expect(cross.headers["x-neo-deny-reason"]).toBe("wrong-host");
				// two grant cookies are ambiguous: denied
				const dup = asApp("lanecho", `${grant}; ${grant}`);
				expect(dup.code).toBe(401);
				expect(dup.headers["x-neo-deny-reason"]).toBe("duplicate-grant");
				// a cookie that is not a grant
				const forged = asApp("lanecho", `${COOKIE}=${"A".repeat(43)}`);
				expect(forged.code).toBe(401);
				expect(forged.headers["x-neo-deny-reason"]).toBe("unknown-grant");
				expect(forged.setCookie.join("\n")).toMatch(/Max-Age=0/);
				// a request from a sibling site: the fetch-metadata gate (the cookie is SameSite=Strict, but siblings share a site)
				const sibling = asApp("lanecho", grant, {
					"sec-fetch-site": "same-site",
					"sec-fetch-mode": "cors",
				});
				expect(sibling.code).toBe(403);
				expect(sibling.headers["x-neo-deny-reason"]).toBe("fetch-metadata");
				const cross2 = asApp("lanecho", grant, {
					"sec-fetch-site": "cross-site",
					"sec-fetch-mode": "cors",
				});
				expect(cross2.code).toBe(403);
				// a navigation from anywhere is fine (a link on a page); a POST from a sibling is not
				const nav = asApp("lanecho", grant, {
					"sec-fetch-site": "same-site",
					"sec-fetch-mode": "navigate",
				});
				expect(nav.code).toBe(200);
				const post = asApp(
					"lanecho",
					grant,
					{
						"sec-fetch-site": "same-site",
						origin: `https://${appHost("second")}`,
					},
					"/",
					"POST",
				);
				expect(post.code).toBe(403);
				expect(post.headers["x-neo-deny-reason"]).toBe("fetch-metadata-unsafe");
				const samePost = asApp("lanecho", grant, {}, "/", "POST");
				expect(samePost.code).toBe(200);
				// still good after all that
				expect(asApp("lanecho", grant).code).toBe(200);
			});

			it("a client outside the route's access range gets the gateway's 403 (the name exists) and the listener is not asked", () => {
				api().do("desktop.apps.update", {
					id: other.id,
					route: {
						label: "second",
						auth: "neo",
						access: { kind: "cidrs", cidrs: ["10.99.0.0/24"] },
						tlsInsecure: false,
					},
				});
				const r = asApp("second", null);
				expect(r.code).toBe(403);
				expect(r.text).toContain("only open to certain networks");
				expect(r.headers["x-neo-deny-reason"]).toBeUndefined();
				api().do("desktop.apps.update", {
					id: other.id,
					route: {
						label: "second",
						auth: "neo",
						access: { kind: "any" },
						tlsInsecure: false,
					},
				});
				expect(asApp("second", null).code).toBe(401);
			});

			it("logging out ends the grant at the next request", () => {
				const second = new Api();
				second.login(PASSWORD);
				const t = second.do<{ url: string }>("desktop.services.open", {
					routeId: app.route?.routeId,
				});
				const url = new URL(t.url);
				const entered = edge(url.host, url.pathname + url.search);
				const mine = /(__Host-neo_svc=[^;]+)/.exec(
					entered.setCookie.join("\n"),
				)?.[1] as string;
				expect(asApp("lanecho", mine).code).toBe(200);
				second.do("auth.logout", {});
				const after = asApp("lanecho", mine);
				expect(after.code).toBe(401);
				expect(["session-ended", "unknown-grant"]).toContain(
					after.headers["x-neo-deny-reason"],
				);
				// the first session's grant is untouched
				expect(asApp("lanecho", grant).code).toBe(200);
			});

			it("switching the route to open denies the old grant for good; switching back needs a new ticket", () => {
				api().do("desktop.services.setAuth", {
					routeId: app.route?.routeId,
					auth: "none",
				});
				// served openly now, without any cookie, and an open route is no desktop-only app: no ticket for it
				expect(asApp("lanecho", null).code).toBe(200);
				const noTicket = api().mutate("desktop.services.open", {
					routeId: app.route?.routeId,
				});
				expect(code(noTicket)).toBe("NOT_FOUND");
				expect(failure(noTicket)).toMatch(/not a desktop-only app/);
				api().do("desktop.services.setAuth", {
					routeId: app.route?.routeId,
					auth: "neo",
				});
				const r = asApp("lanecho", grant);
				expect(r.code).toBe(401);
				expect(["unknown-grant", "route-not-neo"]).toContain(
					r.headers["x-neo-deny-reason"],
				);
				// a new ticket works again
				const t = api().do<{ url: string }>("desktop.services.open", {
					routeId: app.route?.routeId,
				});
				const url = new URL(t.url);
				const entered = edge(url.host, url.pathname + url.search);
				grant = /(__Host-neo_svc=[^;]+)/.exec(
					entered.setCookie.join("\n"),
				)?.[1] as string;
				expect(asApp("lanecho", grant).code).toBe(200);
			});

			it("a neo restart keeps an open app open, still refuses a made-up grant, and gives new tickets", async () => {
				await restartNeo();
				expect(asApp("lanecho", grant).code).toBe(200);
				const r = asApp("lanecho", `__Host-neo_svc=${"A".repeat(43)}`);
				expect(r.code).toBe(401);
				expect(r.headers["x-neo-deny-reason"]).toBe("unknown-grant");
				const t = api().do<{ url: string }>("desktop.services.open", {
					routeId: app.route?.routeId,
				});
				const url = new URL(t.url);
				const entered = edge(url.host, url.pathname + url.search);
				grant = /(__Host-neo_svc=[^;]+)/.exec(
					entered.setCookie.join("\n"),
				)?.[1] as string;
				expect(asApp("lanecho", grant).code).toBe(200);
			}, 120_000);

			it("probe reads the device's framing headers; deleting the app removes the name at once and kills the grant", () => {
				const probe = api().do<{ frame: string }>("desktop.services.probe", {
					routeId: app.route?.routeId,
				});
				expect(probe.frame).toBe("ok");
				api().do("desktop.apps.delete", { id: app.id });
				expect(services().find((s) => s.label === "lanecho")).toBeUndefined();
				const gone = asApp("lanecho", grant);
				expect(gone.code).toBe(404);
				expect(caddyConfig()).not.toContain(appHost("lanecho"));
				api().do("desktop.apps.delete", { id: other.id });
			});
		});

		// ---- (d) an https device ------------------------------------------------------------------------------------

		describe("an https device on the LAN: the certificate is checked for its name", () => {
			/** The JSON of the Caddy route that serves the app's name. */
			const httpsRoute = (label: string) => {
				const route = caddyRoutes().find((r) =>
					JSON.stringify(r).includes(appHost(label)),
				);
				return JSON.stringify(route ?? {});
			};

			let nas: CreatedApp;

			it("a certificate for the device's NAME from a CA the host does not know yet: untrusted, and the route answers 502", () => {
				const checked = api().do<{ certificate: string; tcp: string }>(
					"desktop.apps.check",
					{ url: `https://${NAME_OK}:${TLS_PORT}/` },
				);
				expect(checked).toMatchObject({ tcp: "ok", certificate: "untrusted" });
				nas = created(
					createApp("NAS", `https://${NAME_OK}:${TLS_PORT}/`, {
						label: "nas",
						auth: "none",
					}),
				);
				expect(nas.route).toMatchObject({
					ip: deviceIp,
					port: TLS_PORT,
					scheme: "https",
					tlsInsecure: false,
				});
				expect(asApp("nas", null).code).toBe(502);
			});

			it("once the owner has installed that CA on the host: trusted without restarting neo, verified against the name, and it answers", async () => {
				// What the owner does for a home network CA: put it in the system store.
				sh(
					`cp ${PKI}/ca.crt /usr/local/share/ca-certificates/neo-m7-ca.crt && update-ca-certificates`,
				);
				const checked = api().do<{
					ip: string;
					scheme: string;
					hostname: string;
					resolved: string[];
					tcp: string;
					certificate: string;
				}>("desktop.apps.check", { url: `https://${NAME_OK}:${TLS_PORT}/` });
				expect(checked).toMatchObject({
					ip: deviceIp,
					scheme: "https",
					hostname: NAME_OK,
					resolved: [deviceIp],
					tcp: "ok",
					certificate: "trusted",
				});
				// Caddy dials the pinned IP and verifies for the name
				const config = httpsRoute("nas");
				expect(config).toContain(`"dial":"${deviceIp}:${TLS_PORT}"`);
				expect(config).toContain(`"server_name":"${NAME_OK}"`);
				expect(config).not.toContain("insecure_skip_verify");
				// The probe reads the host's store at once, but Caddy reads it only when it starts: until the restart the dialog's
				// "trusted" and the route disagree (this is why the dialog tells the owner to restart neo-caddy).
				expect(asApp("nas", null).code).toBe(502);
				sh("systemctl restart neo-caddy.service");
				api().do("network.gateway.applyNow", {});
				const r = await waitFor(
					"the route to answer through the restarted Caddy",
					() => {
						const reply = asApp("nas", null);
						return reply.code === 200 ? reply : null;
					},
					60_000,
					1000,
				);
				const echo = echoOf(r);
				expect(echo.tls).toBe(true);
				// Caddy's own behaviour for a TLS upstream: the device sees its address as Host, and the name the client used
				// is in X-Forwarded-Host. (An http upstream gets the client's Host unchanged, see "LAN echo" above.)
				expect(echo.headers.host).toBe(`${deviceIp}:${TLS_PORT}`);
				expect(echo.headers["x-forwarded-host"]).toBe(appHost("nas"));
				expect(nas.route?.label).toBe("nas");
			});

			it("the same device by IP has no certificate for an IP: untrusted, a 502 until the owner accepts it, then it works", () => {
				const checked = api().do<{ certificate: string; tcp: string }>(
					"desktop.apps.check",
					{ url: `https://${deviceIp}:${TLS_PORT}/` },
				);
				expect(checked).toMatchObject({ tcp: "ok", certificate: "untrusted" });
				const made = created(
					createApp("NAS by IP", `https://${deviceIp}:${TLS_PORT}/`, {
						label: "nasip",
						auth: "none",
					}),
				);
				const config = httpsRoute("nasip");
				expect(config).not.toContain("server_name");
				expect(asApp("nasip", null).code).toBe(502);
				api().do("desktop.apps.update", {
					id: made.id,
					route: {
						label: "nasip",
						auth: "none",
						access: { kind: "any" },
						tlsInsecure: true,
					},
				});
				expect(httpsRoute("nasip")).toContain("insecure_skip_verify");
				const r = asApp("nasip", null);
				expect(r.code, r.text).toBe(200);
				expect(echoOf(r).tls).toBe(true);
			});

			it("a self-signed device by NAME: untrusted, 502, and accepted works (the 'self-signed accepted' path)", () => {
				const checked = api().do<{ certificate: string }>(
					"desktop.apps.check",
					{ url: `https://${NAME_SELF}:${SELF_PORT}/` },
				);
				expect(checked.certificate).toBe("untrusted");
				const made = created(
					createApp("Self signed", `https://${NAME_SELF}:${SELF_PORT}/`, {
						label: "selfsigned",
						auth: "none",
					}),
				);
				expect(httpsRoute("selfsigned")).toContain(
					`"server_name":"${NAME_SELF}"`,
				);
				expect(asApp("selfsigned", null).code).toBe(502);
				api().do("desktop.apps.update", {
					id: made.id,
					route: {
						label: "selfsigned",
						auth: "none",
						access: { kind: "any" },
						tlsInsecure: true,
					},
				});
				// accepting the certificate means no verification at all, so no name is sent either
				const config = httpsRoute("selfsigned");
				expect(config).toContain("insecure_skip_verify");
				expect(config).not.toContain("server_name");
				const r = asApp("selfsigned", null);
				expect(r.code, r.text).toBe(200);
				expect(r.text).toContain("https upstream: GET /");
			});

			it("an https device that is not listening: the honest TCP verdict and no certificate verdict", () => {
				const dead = api().do<{ tcp: string; certificate: string }>(
					"desktop.apps.check",
					{ url: `https://${deviceIp}:9/` },
				);
				expect(dead).toMatchObject({ tcp: "refused", certificate: "unknown" });
			});

			it("the apps are removed again", () => {
				for (const app of apps())
					api().do("desktop.apps.delete", { id: app.id });
				expect(apps()).toEqual([]);
				expect(asApp("nas", null).code).toBe(404);
			});
		});

		// ---- a name is pinned: DNS rebinding cannot move the route -------------------------------------------------

		describe("a name is resolved once and pinned", () => {
			it("when the name later resolves to loopback, re-check is refused and the route keeps dialling the pinned device", () => {
				const made = created(
					createApp("Flip", `http://flip.home.test:${ECHO_PORT}/`, {
						label: "flip",
						auth: "none",
					}),
				);
				expect(made.route?.ip).toBe(deviceIp);
				expect(asApp("flip", null).code).toBe(200);
				startDns(dnsAnswers("127.0.0.1"));
				sh("sleep 1");
				const again = api().mutate("desktop.apps.recheck", { id: made.id });
				expect(failure(again)).toMatch(/Only addresses in your home network/);
				// nothing moved: the route still points at the device it was pinned to, and still works
				const view = apps().find(
					(a) => a.id === made.id,
				) as unknown as CreatedApp;
				expect(view.route?.ip).toBe(deviceIp);
				expect(caddyConfig()).toContain(`"dial":"${deviceIp}:${ECHO_PORT}"`);
				expect(caddyConfig()).not.toContain('"dial":"127.0.0.1:9100"');
				expect(asApp("flip", null).code).toBe(200);
				// moving the app to the name that now resolves to loopback is refused too, and keeps the route
				const moved = api().mutate("desktop.apps.update", {
					id: made.id,
					url: `http://loop.home.test:${ECHO_PORT}/`,
				});
				expect(failure(moved)).toMatch(/Only addresses in your home network/);
				expect(asApp("flip", null).code).toBe(200);
				api().do("desktop.apps.delete", { id: made.id });
				startDns(dnsAnswers(deviceIp));
			});
		});

		// ---- (f) orphans and the gateway ---------------------------------------------------------------------------

		describe("app routes without an app, and apps without the gateway", () => {
			const scenario = (...args: string[]) =>
				run([
					"bash",
					"-c",
					`cd ${APP_DIR} && runuser -u neo -- ${NODE} ${APP_DIR}/desktop-orphan-scenario.mjs ${args.join(" ")}`,
				]);

			it("an orphaned app route (a crash between the route and the row) is removed when neo starts (that it happens before the first configuration is pinned in app.desktop-apps-wiring.test.ts)", async () => {
				const kept = created(
					createApp("Kept", `http://${deviceIp}:${ECHO_PORT}/`, {
						label: "kept",
						auth: "none",
					}),
				);
				expect(asApp("kept", null).code).toBe(200);
				sh("systemctl stop neo.service");
				const put = scenario(
					"put",
					"orphan",
					"zzzzzzzzzzzz",
					deviceIp,
					String(ECHO_PORT),
				);
				expect(put.status, put.err).toBe(0);
				// and an app whose row lost the link to its route (a crash between adding a route and writing the row)
				expect(scenario("unlink", kept.id).status).toBe(0);
				expect(scenario("routes").out).toContain("orphan app");
				// Caddy still has what neo last gave it: the orphan was never in it
				expect(caddyConfig()).not.toContain(appHost("orphan"));
				const since = sh("date '+%Y-%m-%d %H:%M:%S'").trim();
				sh("systemctl start neo.service");
				await api().waitHealthy();
				const routes = scenario("routes").out;
				expect(routes).not.toContain("orphan");
				expect(routes).toContain("kept app");
				expect(caddyConfig()).not.toContain(appHost("orphan"));
				expect(asApp("orphan", null).code).toBe(404);
				// the route of an app that has a row survives the sweep
				expect(asApp("kept", null).code).toBe(200);
				const relinked = (
					apps() as unknown as { id: string; route: { label: string } | null }[]
				).find((a) => a.id === kept.id);
				expect(relinked?.route?.label).toBe("kept");
				const journal = sh(
					`journalctl -u neo.service --no-pager -o cat --since '${since}' || true`,
				);
				expect(journal).toContain("removed an orphaned app route");
			}, 120_000);

			it("with the desktop off nobody can see or remove a custom app, so its route is not served; it is back when the desktop is", async () => {
				const off = created(
					createApp("Off", `http://${deviceIp}:${ECHO_PORT}/`, {
						label: "offapp",
						auth: "none",
					}),
				);
				expect(asApp("offapp", null).code).toBe(200);
				setEnv(
					"NEO_FEATURES",
					[...FEATURES.filter((f) => f !== "desktop"), "gateway"].join(","),
				);
				await restartNeo();
				try {
					await waitFor(
						"the route to leave Caddy's configuration",
						() => asApp("offapp", null).code === 404,
						60_000,
						1000,
					);
					expect(caddyConfig()).not.toContain(appHost("offapp"));
					// the row and the route are kept, only not served, and the owner is told why
					expect(scenario("routes").out).toContain("offapp app");
					const attention = await waitFor(
						"the attention item of the disabled route",
						() =>
							api()
								.query<{ id: string; title: string; detail: string }[]>(
									"attention.list",
								)
								.find(
									(i) => i.id === `app-route-disabled:${off.route?.routeId}`,
								),
						60_000,
						1000,
					);
					expect(attention.title).toBe("Custom app Off was disabled");
					expect(attention.detail).toMatch(/off while the desktop is off/);
				} finally {
					setEnv("NEO_FEATURES", [...FEATURES, "gateway"].join(","));
					await restartNeo();
				}
				await waitFor(
					"the route to be served again",
					() => asApp("offapp", null).code === 200,
					60_000,
					1000,
				);
				api().do("desktop.apps.delete", { id: off.id });
				expect(asApp("offapp", null).code).toBe(404);
			}, 240_000);

			it("without the gateway an app with a route cannot be deleted or unrouted, and nothing is changed", async () => {
				const view = apps().find(
					(a) => a.title === "Kept",
				) as unknown as CreatedApp;
				setEnv(
					"NEO_FEATURES",
					FEATURES.filter((f) => f !== "gateway").join(","),
				);
				await restartNeo();
				try {
					const deleted = api().mutate("desktop.apps.delete", { id: view.id });
					expect(code(deleted)).toBe("UNAVAILABLE");
					expect(failure(deleted)).toMatch(/needs the gateway/);
					const unrouted = api().mutate("desktop.apps.update", {
						id: view.id,
						route: null,
					});
					expect(code(unrouted)).toBe("UNAVAILABLE");
					expect(apps().map((a) => a.id)).toContain(view.id);
					expect(scenario("routes").out).toContain("kept app");
				} finally {
					setEnv("NEO_FEATURES", [...FEATURES, "gateway"].join(","));
					await restartNeo();
				}
				// with the gateway back the same call works, and the name stops answering
				expect(asApp("kept", null).code).toBe(200);
				api().do("desktop.apps.delete", { id: view.id });
				expect(apps()).toEqual([]);
				expect(scenario("routes").out).not.toContain("kept");
				expect(asApp("kept", null).code).toBe(404);
			}, 180_000);
		});

		// ---- (e) the Browser app and a real Chromium ---------------------------------------------------------------

		describe("in a real Chromium", () => {
			let browser: Browser;
			let tunnel: { port: number; close: () => void };
			let app: CreatedApp;
			const SANDBOX =
				"allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals";

			/** An HTTP proxy for the browser: every CONNECT is tunnelled to Caddy on c1's LAN address, whatever name was asked for. */
			const startTunnel = () =>
				new Promise<{ port: number; close: () => void }>((resolve) => {
					const server = createHttpServer();
					server.on("connect", (_req, client, head) => {
						const child = spawn("docker", [
							"exec",
							"-i",
							container,
							"socat",
							"-",
							`TCP:${lanIp}:443`,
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

			const signedIn = async (): Promise<Page> => {
				const context = await browser.newContext({ ignoreHTTPSErrors: true });
				const page = await context.newPage();
				await page.goto(`${PANEL}/login`);
				await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
				const answered = page.waitForResponse(
					(r) => r.url().includes("auth.login"),
					{ timeout: 30_000 },
				);
				await page.getByRole("button", { name: "Sign in" }).click();
				// A browser the NUC does not know yet waits for its approval (what the power button does on the NUC). The login goes
				// through the proxy tunnel of this very process, so wait for its answer first (the approval row exists then), and
				// approve without blocking the event loop: the page's own auth.approval call has to pass the tunnel as well.
				let login: Awaited<typeof answered> | undefined;
				let answer = "";
				try {
					login = await answered;
					answer = await login.text();
					expect(answer).toContain('"kind":"approval"');
					await approveWaitingDeviceAsync(10);
				} catch (error) {
					const shown = await page.locator("body").innerText();
					throw new Error(
						`${error}\nauth.login answered: ${login ? `${login.status()} ${answer.slice(0, 300)}` : "no answer"}\nthe page says: ${shown.slice(0, 300)}`,
					);
				}
				await page.waitForURL(/\/home$/, { timeout: 30_000 });
				return page;
			};

			beforeAll(async () => {
				app = created(
					createApp("LAN echo", `http://${deviceIp}:${ECHO_PORT}/`, {
						label: "lanecho",
						auth: "neo",
					}),
				);
				tunnel = await startTunnel();
				browser = await chromium.launch({
					proxy: { server: `http://127.0.0.1:${tunnel.port}` },
				});
				console.info(`[M7 browser] chromium ${browser.version()}`);
			}, 120_000);

			afterAll(async () => {
				await browser?.close();
				tunnel?.close();
				if (app) api().mutate("desktop.apps.delete", { id: app.id });
			});

			it("a service window frames the desktop-only app under the exact sandbox, and the app loads through the grant flow", async () => {
				const page = await signedIn();
				const violations: string[] = [];
				page.on("console", (m) => {
					if (m.text().includes("Content Security Policy"))
						violations.push(m.text());
				});
				await page.goto(
					`${PANEL}/desktop?open=${encodeURIComponent(`svc:${app.route?.routeId}`)}`,
				);
				const window = page
					.getByRole("region", { name: "LAN echo", exact: true })
					.and(page.locator("section.wm-win"));
				await pw(window).toBeVisible({ timeout: 30_000 });
				const frame = window.locator("iframe");
				await pw(frame).toHaveCount(1, { timeout: 30_000 });
				await pw(frame).toHaveAttribute("sandbox", SANDBOX);
				expect(await frame.getAttribute("sandbox")).not.toContain(
					"top-navigation",
				);
				await pw(frame).toHaveAttribute("allow", "clipboard-write; fullscreen");
				await pw(frame).toHaveAttribute("referrerpolicy", "no-referrer");
				await pw(frame).toHaveAttribute(
					"src",
					new RegExp(
						`^https://${appHost("lanecho").replaceAll(".", "\\.")}/\\.well-known/neo-desktop/enter\\?t=`,
					),
				);
				// the app really loaded inside the frame, behind the grant, from the device
				const inner = window.frameLocator("iframe");
				await pw(inner.locator("body")).toContainText('"method":"GET"', {
					timeout: 30_000,
				});
				const body = await inner.locator("body").textContent();
				const echo = JSON.parse(body ?? "") as Echo;
				expect(echo.url).toBe("/");
				expect(echo.headers.cookie ?? "").not.toContain("neo_svc");
				const frames = page.frames().map((f) => f.url());
				expect(frames).toContain(`https://${appHost("lanecho")}/`);
				expect(violations).toEqual([]);
				await page.context().close();
			}, 120_000);

			it("the Browser app opens an external address in a real tab with no opener, and frames nothing outside the zone", async () => {
				const page = await signedIn();
				await page.context().route("https://example.org/**", (route) =>
					route.fulfill({
						contentType: "text/html",
						body: "<h1>example</h1>",
					}),
				);
				await page.goto(`${PANEL}/desktop`);
				await pw(page.getByRole("toolbar", { name: "Menu bar" })).toBeVisible();
				await page.keyboard.press("ControlOrMeta+k");
				const search = page.getByRole("combobox", { name: /Search apps/ });
				await pw(search).toBeFocused();
				await search.fill("Browser");
				await page.keyboard.press("Enter");
				const browserWindow = page
					.getByRole("region", { name: "Browser", exact: true })
					.and(page.locator("section.wm-win"));
				await pw(browserWindow).toBeVisible();
				const bar = browserWindow.getByRole("textbox", { name: "Address" });

				// an address under the zone is framed (and the start page lists the app)
				await bar.fill(`https://${appHost("lanecho")}/docs`);
				await bar.press("Enter");
				await pw(browserWindow.locator("iframe")).toHaveCount(1);
				await pw(
					browserWindow.frameLocator("iframe").locator("body"),
				).toContainText('"url":"/docs"', { timeout: 30_000 });

				// an external address: a real tab, and never a second frame
				await browserWindow
					.getByRole("button", { name: "New tab", exact: true })
					.click();
				const popup = page.context().waitForEvent("page");
				await bar.fill("https://example.org/page");
				await bar.press("Enter");
				const tab = await popup;
				await tab.waitForURL("https://example.org/page");
				expect(await tab.evaluate(() => window.opener)).toBeNull();
				await tab.close();
				await pw(browserWindow.locator("iframe")).toHaveCount(1);
				for (const f of page.frames())
					expect(f.url()).not.toContain("example.org");
				await page.context().close();
			}, 120_000);

			it("a frame the page forces to an external address is refused by the panel's own CSP (frame-src), not by the client", async () => {
				const page = await signedIn();
				await page.goto(`${PANEL}/desktop`);
				await pw(page.getByRole("toolbar", { name: "Menu bar" })).toBeVisible();
				const result = await page.evaluate(
					() =>
						new Promise<{ blocked: string; directive: string }>((resolve) => {
							document.addEventListener("securitypolicyviolation", (e) =>
								resolve({
									blocked: e.blockedURI,
									directive: e.effectiveDirective,
								}),
							);
							const f = document.createElement("iframe");
							f.src = "https://example.org/";
							document.body.append(f);
							setTimeout(
								() => resolve({ blocked: "(none)", directive: "(none)" }),
								10_000,
							);
						}),
				);
				expect(result.directive).toBe("frame-src");
				expect(result.blocked).toContain("example.org");
				// the same for an http address of the zone, and for a lookalike name outside it
				for (const src of [
					`http://${appHost("lanecho")}/`,
					`https://${appHost("lanecho")}.evil.example/`,
					`https://evil.example/${appHost("lanecho")}`,
				]) {
					const r = await page.evaluate(
						(src) =>
							new Promise<string>((resolve) => {
								document.addEventListener(
									"securitypolicyviolation",
									(e) => resolve(e.effectiveDirective),
									{ once: true },
								);
								const f = document.createElement("iframe");
								f.src = src;
								document.body.append(f);
								setTimeout(() => resolve("(none)"), 10_000);
							}),
						src,
					);
					expect(r, src).toBe("frame-src");
				}
				await page.context().close();
			}, 120_000);
		});
	},
);
