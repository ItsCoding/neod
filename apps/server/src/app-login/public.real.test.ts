import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import {
	connect,
	createServer,
	type NetConnectOpts,
	type Server as NetServer,
} from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { RouteUpstream } from "@neo/shared";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { createLocalJWKSet, jwtVerify } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
	type FakeCloudflare,
	type IssueJwtInput,
	startFakeCloudflare,
} from "../../../../tests/fakes/fake-cloudflare.js";
import {
	container,
	releaseTarball,
	sh,
	skipRealHost,
} from "../../../../tests/integration-real/helpers.js";
import { CloudflareService } from "../cloudflare/service.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { appPerson, appPublic, stack } from "../db/schema.js";
import { createServiceAuthApp, listenOnSocket } from "../desktop/listener.js";
import { buildCaddyConfig } from "../gateway/caddy-config.js";
import { DEFAULT_TOKEN_FILE } from "../gateway/placeholders.js";
import { SecretStore } from "../secrets/store.js";
import { createPassKeys, type PassKeys } from "./keys.js";
import { createPublicGate } from "./public-gate.js";
import { publicRouteIdAt } from "./public-names.js";

// A public address behind Cloudflare Access on a real Caddy, asked about by neod's own check: what reaches the app is
// what neod answered, and nothing else. neod and the app run in this process, Caddy in the target; the keys are those of
// a stand-in Cloudflare. Needs `socat` in the target. Caddy is taken from the release, or from NEO_TEST_CADDY.

const DIR = "/var/tmp/neo-public-test";
const UNITS = ["neo-alp-app", "neo-alp-check", "neo-alp-caddy"];
const TUNNEL_PORT = 8444;
const APP_PORT = 3000;
const BASE = "example.test";
const HOST = `music.${BASE}`;
const STACK = "stack000001a";
const TOKEN = "cf_token_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789";

const exec = promisify(execFile);
const portOf = (server: NetServer) =>
	(server.address() as { port: number }).port;

/** Carries connections from the container on to what listens on this side. */
function relay(address: string, to: () => NetConnectOpts): Promise<NetServer> {
	const server = createServer((from) => {
		const onward = connect(to());
		from.on("error", () => onward.destroy());
		onward.on("error", () => from.destroy());
		from.pipe(onward).pipe(from);
	});
	return new Promise((resolve) =>
		server.listen(0, address, () => resolve(server)),
	);
}

/** Where the route Caddy is given leads. */
const BUILT: RouteUpstream = {
	host: "127.0.0.1",
	port: APP_PORT,
	scheme: "http",
	tlsInsecure: false,
};

describe.skipIf(skipRealHost)(
	"a public address behind Access, on a real Caddy",
	() => {
		let work: string;
		let fake: FakeCloudflare;
		let db: Db;
		let svc: CloudflareService;
		let keys: PassKeys;
		let serving: RouteUpstream;
		let check: FastifyInstance;
		let checkRelay = "";
		let aud = "";
		let otherAud = "";
		let nameId = "";
		/** The header lines of every request the app got. */
		const reached: string[][] = [];
		const servers: NetServer[] = [];

		const appServer = () => {
			const server = createHttpServer((request, response) => {
				reached.push(request.rawHeaders);
				if (request.url === "/broken") {
					response.writeHead(200, { "content-length": "4096" });
					response.write("half", () => response.socket?.destroy());
					return;
				}
				response.end("app");
			});
			server.on("upgrade", (request, socket) => {
				reached.push(request.rawHeaders);
				socket.end(
					"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n",
				);
			});
			return server;
		};

		const unit = (name: string, command: string) =>
			sh(
				`systemctl stop ${name}.service 2>/dev/null; systemctl reset-failed ${name}.service 2>/dev/null; systemd-run --unit=${name} --setenv=XDG_CONFIG_HOME=${DIR}/config --setenv=HOME=${DIR} ${command}`,
			);
		const startCheck = () =>
			unit(
				"neo-alp-check",
				`socat UNIX-LISTEN:${DIR}/check.sock,fork,unlink-early ${checkRelay}`,
			);

		/** One request at the tunnel port, as cloudflared would bring it. Not by `sh`: this process answers behind Caddy. */
		async function visit(
			headers: string[],
			path = "/songs",
			extra: string[] = [],
		) {
			const { stdout } = await exec("docker", [
				"exec",
				container,
				"curl",
				"-s",
				"--max-time",
				"8",
				"--noproxy",
				"*",
				"-D",
				"-",
				"-w",
				"\n%{http_code}",
				...extra,
				...[
					`Host: ${HOST}`,
					"Cf-Connecting-Ip: 203.0.113.9",
					...headers,
				].flatMap((h) => ["-H", h]),
				`http://127.0.0.1:${TUNNEL_PORT}${path}`,
			]).catch((error: { stdout: string }) => error);
			const out = stdout.replaceAll("\r", "").trimEnd();
			return {
				status: Number(out.slice(out.lastIndexOf("\n") + 1)),
				text: out,
			};
		}

		const pass = (input: Partial<IssueJwtInput> = {}) =>
			fake.issueJwt({ aud, email: "sam@example.com", ...input });
		const jwt = (value: string) => `Cf-Access-Jwt-Assertion: ${value}`;
		const tell = (on: boolean) => {
			const row = {
				tellApp: on,
				confirmedTarget: `stack:${STACK}:web:8080`,
				passAudience: "a1b2".repeat(8),
			};
			db.insert(appPublic)
				.values({ hostnameId: nameId, ...row })
				.onConflictDoUpdate({ target: appPublic.hostnameId, set: row })
				.run();
		};

		/** Name and value of every line the app got that says, or could say, who somebody is. */
		const saidToApp = (raw: readonly string[]) => {
			const lines: string[] = [];
			for (let i = 0; i < raw.length; i += 2) {
				const name = (raw[i] as string).toLowerCase().replaceAll("_", "-");
				if (/^(cf-access|remote-|x-neo|x-forwarded-user|cookie)/.test(name))
					lines.push(`${name}: ${raw[i + 1]}`);
			}
			return lines.sort();
		};

		const FORGED = [
			"Cf-Access-Authenticated-User-Email: forged@example.com",
			"cF-aCCESS-authenticated-USER-email: forged@example.com",
			"Cf_Access_Authenticated_User_Email: forged@example.com",
			"Cf_Access_Jwt_Assertion: forged",
			"Cf-Access-Jwt_Assertion: forged",
			"Cf-Access-Client-Id: forged",
			"Cf-Access-Client-Secret: forged",
			"Remote-User: forged",
			"Remote-Email: forged@example.com",
			"Remote-Groups: owner",
			"REMOTE_USER: forged",
			"X-Neo-Jwt-Assertion: forged",
			"X_Neo_Jwt_Assertion: forged",
			"X-Forwarded-User: forged",
			"Cookie: keep=1; CF_Authorization=forged",
		];

		beforeAll(async () => {
			work = mkdtempSync(join(tmpdir(), "neo-alp-"));
			const now = () => Date.now();
			fake = await startFakeCloudflare({
				zones: [BASE],
				tokens: { [TOKEN]: {} },
			});
			db = openDb(":memory:");
			runMigrations(db);
			const secrets = new SecretStore(db, randomBytes(32), now);
			const stacks = [
				{ id: STACK, name: "music", autoDeploy: { mode: "manual" as const } },
			];
			svc = new CloudflareService({
				db,
				secrets,
				clock: now,
				gateway: { names: () => ({ base: BASE, sub: "lab" }) },
				refreshTunnel: async () => {},
				api: fake.api,
				certsUrl: fake.certs,
				caddyPort: TUNNEL_PORT,
				stacks: {
					byName: (n) => stacks.find((s) => s.name === n) ?? null,
					byId: (i) => stacks.find((s) => s.id === i) ?? null,
					list: () => stacks,
				},
				services: async () => ["web"],
				sleep: async () => {},
				log: () => {},
				audit: () => {},
				onError: () => {},
			});
			await svc.setToken(TOKEN);
			await svc.accessDefaults({
				teamDomain: fake.team,
				sessionDuration: "24h",
				defaultEmails: ["sam@example.com"],
			});
			await svc.createTunnel("neo-host");
			const add = (label: string) =>
				svc.addHostname("music", {
					label,
					zone: BASE,
					service: "web",
					port: 8080,
					access: { mode: "access", emails: ["sam@example.com"] },
				});
			const name = await add("music");
			const other = await add("other");
			nameId = name.id;
			aud = (await svc.accessFor(name.id))?.aud as string;
			otherAud = (await svc.accessFor(other.id))?.aud as string;
			db.insert(stack)
				.values({
					id: STACK,
					name: "music",
					sourceKind: "inline",
					source: {},
					tags: [],
					autoDeploy: {},
					restartPolicy: "unless-stopped",
					hooks: [],
					limits: {},
					createdAt: 1,
					updatedAt: 1,
				})
				.run();
			db.update(appPerson)
				.set({ shortName: "sam", email: "sam@example.com", updatedAt: 1 })
				.where(eq(appPerson.kind, "owner"))
				.run();
			keys = createPassKeys(db, secrets, now);
			check = await createServiceAuthApp({
				grants: {} as never,
				panelOrigins: () => [],
				audit: () => {},
				publicGate: createPublicGate({
					db,
					clock: now,
					passKeys: keys,
					routes: () => [],
					loginHost: () => `login.lab.${BASE}`,
					upstreamOf: () => serving,
					accessFor: (id) => svc.accessFor(id),
				}),
			});
			const socket = join(work, "check.sock");
			await listenOnSocket(check, socket);

			const bridge = execFileSync("docker", [
				"inspect",
				"-f",
				"{{range .NetworkSettings.Networks}}{{.Gateway}}{{end}}",
				container,
			])
				.toString()
				.trim();
			const open = async (to: () => NetConnectOpts) => {
				const server = await relay(bridge, to);
				servers.push(server);
				return `TCP:${bridge}:${portOf(server)}`;
			};
			checkRelay = await open(() => ({ path: socket }));
			const app = appServer();
			servers.push(app);
			await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
			const appRelay = await open(() => ({
				port: portOf(app),
				host: "127.0.0.1",
			}));

			// the id the name's route is built for is the one its passes have
			tell(false);
			const config = buildCaddyConfig({
				names: { base: BASE, sub: "lab" },
				listen: { lan: "127.0.0.1", tailscale: null },
				panelPort: APP_PORT,
				routes: [],
				issuer: "internal",
				acmeCa: "staging",
				tokenFile: DEFAULT_TOKEN_FILE,
				adminSocket: `unix/${DIR}/admin.sock|0660`,
				storageRoot: `${DIR}/data`,
				svcAuthSocket: `${DIR}/check.sock`,
				appLogin: { socket: `${DIR}/login.sock` },
				publicIdOf: (host) => publicRouteIdAt(db, [], host),
				tunnel: {
					port: TUNNEL_PORT,
					ingressPort: 9999,
					hooksHostname: null,
					panelHostname: null,
					routes: [
						{
							host: HOST,
							to: { kind: "upstream", upstream: BUILT },
							pathPrefix: null,
							cloudflareAccess: true,
							check: { tellApp: false },
						},
					],
				},
			});
			writeFileSync(join(work, "caddy.json"), JSON.stringify(config));
			let caddy = process.env.NEO_TEST_CADDY;
			if (!caddy) {
				execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);
				caddy = join(work, "neo/caddy/caddy");
			}
			sh(`rm -rf ${DIR} && mkdir -p ${DIR}`);
			execFileSync("docker", ["cp", caddy, `${container}:${DIR}/caddy`]);
			execFileSync("docker", [
				"cp",
				join(work, "caddy.json"),
				`${container}:${DIR}/caddy.json`,
			]);
			sh(`chmod 755 ${DIR}/caddy`);
			unit(
				"neo-alp-app",
				`socat TCP-LISTEN:${APP_PORT},bind=127.0.0.1,fork,reuseaddr ${appRelay}`,
			);
			startCheck();
			unit("neo-alp-caddy", `${DIR}/caddy run --config ${DIR}/caddy.json`);
			await exec("docker", [
				"exec",
				container,
				"bash",
				"-c",
				`for i in $(seq 1 60); do curl -s -m 5 --noproxy '*' -o /dev/null http://127.0.0.1:${TUNNEL_PORT}/ && exit 0; sleep 1; done; journalctl -u neo-alp-caddy -n 40; exit 1`,
			]);
		}, 240_000);

		afterAll(async () => {
			if (process.env.NEO_TEST_KEEP !== "1")
				sh(
					`${UNITS.map((u) => `systemctl stop ${u}.service 2>/dev/null; systemctl reset-failed ${u}.service 2>/dev/null;`).join(" ")} rm -rf ${DIR}; true`,
				);
			for (const server of servers) server.close();
			await check?.close();
			svc?.stop();
			await fake?.close();
			db?.$client.close();
			if (work) rmSync(work, { recursive: true, force: true });
		}, 60_000);

		beforeEach(() => {
			serving = BUILT;
			tell(false);
			reached.length = 0;
		});

		it("what a visitor sends under Cloudflare's names never reaches the app", async () => {
			const token = pass();
			const got = await visit([jwt(token), ...FORGED]);
			expect(got.status).toBe(200);
			expect(saidToApp(reached[0] ?? [])).toEqual([
				"cf-access-authenticated-user-email: sam@example.com",
				`cf-access-jwt-assertion: ${token}`,
				"cookie: keep=1",
				// what the tunnel listener writes on every request itself
				"x-neo-listener: tunnel",
			]);
			// the pass twice is no pass
			const twice = await visit([jwt(token), jwt(pass())]);
			expect(twice.status).toBe(403);
			expect(reached).toHaveLength(1);
		});

		it("a name that leads elsewhere than the route was built for reaches nothing", async () => {
			const token = pass();
			// (whatever a visitor says for the route, also naming it as a header of this connection only)
			const claimed = await visit([
				jwt(token),
				"X-Neo-Leads-To: something",
				"Connection: X-Neo-Leads-To",
			]);
			expect(claimed.status).toBe(200);
			serving = { ...BUILT, port: APP_PORT + 1 };
			reached.length = 0;
			const held = await visit([jwt(token)]);
			expect(held.status).toBe(503);
			expect(held.text).toContain("Try again in a moment.");
			expect(reached).toEqual([]);
			serving = BUILT;
			expect((await visit([jwt(token)])).status).toBe(200);
		});

		it("a refusal is what the check wrote and the app is not asked", async () => {
			for (const headers of [[], [`Cookie: CF_Authorization=${pass()}`]]) {
				const got = await visit(headers);
				expect(got.status).toBe(403);
				expect(got.text).toContain("<!doctype html>");
				expect(got.text).not.toContain("app\n");
			}
			expect(reached).toHaveLength(0);
		});

		it("a listener that is down opens nothing", async () => {
			sh("systemctl stop neo-alp-check.service");
			try {
				const got = await visit([jwt(pass())]);
				expect(got.status).toBeGreaterThanOrEqual(500);
				expect(reached).toHaveLength(0);
			} finally {
				startCheck();
			}
		});

		it("a websocket is asked about like a request", async () => {
			const upgrade = [
				"Connection: Upgrade",
				"Upgrade: websocket",
				"Sec-WebSocket-Version: 13",
				"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
			];
			const refused = await visit(upgrade, "/live", ["--http1.1"]);
			expect(refused.status).toBe(403);
			expect(reached).toHaveLength(0);
			tell(true);
			const taken = await visit([...upgrade, jwt(pass()), ...FORGED], "/live", [
				"--http1.1",
			]);
			expect(taken.text).toContain("101 Switching Protocols");
			expect(saidToApp(reached[0] ?? [])).toContain("remote-user: sam");
			expect(saidToApp(reached[0] ?? []).join()).not.toContain("forged");
		});

		it("with a pass of this address the app gets exactly what neod set", async () => {
			tell(true);
			const token = pass();
			const got = await visit([jwt(token), ...FORGED]);
			expect(got.status).toBe(200);
			const said = saidToApp(reached[0] ?? []);
			const signed = said.find((l) => l.startsWith("x-neo-jwt-assertion: "));
			expect(said.filter((l) => l !== signed)).toEqual([
				"cf-access-authenticated-user-email: sam@example.com",
				`cf-access-jwt-assertion: ${token}`,
				"cookie: keep=1",
				"remote-email: sam@example.com",
				"remote-groups: external",
				"remote-name: sam",
				"remote-user: sam",
				"x-neo-listener: tunnel",
			]);
			const { payload } = await jwtVerify(
				signed?.slice("x-neo-jwt-assertion: ".length) ?? "",
				createLocalJWKSet(keys.published()),
				{ issuer: `https://login.lab.${BASE}`, typ: "neod-app+jwt" },
			);
			expect(payload).toMatchObject({ via: "cloudflare" });
		});

		it("with another address's pass it gets nothing", async () => {
			tell(true);
			const got = await visit([jwt(pass({ aud: otherAud }))]);
			expect(got.status).toBe(403);
			expect(reached).toHaveLength(0);
		});

		it("the log of an answer that stops early holds none of these headers", async () => {
			tell(true);
			const token = pass();
			sh("journalctl --rotate && journalctl --vacuum-time=1s");
			await visit([jwt(token)], "/broken");
			expect(reached).toHaveLength(1);
			const log = sh("sleep 1; journalctl -u neo-alp-caddy -o cat --no-pager");
			// the line is there, or this proves nothing
			expect(log).toContain("aborting with incomplete response");
			expect(log).not.toContain(token);
			expect(log).not.toContain("sam@example.com");
			const signed = saidToApp(reached[0] ?? [])
				.find((l) => l.startsWith("x-neo-jwt-assertion: "))
				?.slice("x-neo-jwt-assertion: ".length) as string;
			expect(log).not.toContain(signed);
		});
	},
);
