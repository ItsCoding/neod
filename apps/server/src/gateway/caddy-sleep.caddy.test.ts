// Sleep when idle against a real Caddy: what the unit tests cannot know (how Caddy treats the gate, the log, streams and
// a configuration swap under a held request). Runs only with NEO_TEST_CADDY=<binary built from install/release/caddy>:
//   GOOS=darwin GOARCH=arm64 go build -o <file> ./install/release/caddy
import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createSocket, type Socket as DgramSocket } from "node:dgram";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import {
	Agent,
	createServer,
	type IncomingHttpHeaders,
	request,
	type Server,
} from "node:http";
import { type AddressInfo, createServer as createNetServer } from "node:net";
import { join } from "node:path";
import { createRealCaddy } from "@neo/host";
import { GatewayNames, type GatewayRoute } from "@neo/shared";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "vitest";
import { buildCaddyConfig } from "./caddy-config.js";
import { DEFAULT_TOKEN_FILE } from "./placeholders.js";
import { canonicalJson } from "./service.js";

const BIN = process.env.NEO_TEST_CADDY;

interface Seen {
	method: string;
	url: string;
	headers: IncomingHttpHeaders;
	body: string;
}

const names = GatewayNames.parse({ base: "example.net", sub: "lab" });
const freePort = () =>
	new Promise<number>((resolve) => {
		const probe = createNetServer();
		probe.listen(0, "127.0.0.1", () => {
			const { port } = probe.address() as AddressInfo;
			probe.close(() => resolve(port));
		});
	});
const until = async (ok: () => boolean | Promise<boolean>, ms = 5000) => {
	const end = Date.now() + ms;
	while (!(await ok())) {
		if (Date.now() > end) throw new Error("condition not met in time");
		await new Promise((r) => setTimeout(r, 25));
	}
};

describe.skipIf(!BIN)("stack sleep on a real Caddy", () => {
	let dir: string;
	let caddy: ChildProcess;
	let internalPort: number;
	let tunnelPort: number;
	let appPort: number;
	const servers: { close(): void }[] = [];
	const appSeen: Seen[] = [];
	const wakeSeen: Seen[] = [];
	const lines: Record<string, any>[] = [];
	let waker: "proceed" | "page" | "hold" = "proceed";
	let held: (() => void)[] = [];
	let grant = 200;
	let stderr = "";
	let sink: DgramSocket | undefined;
	let logPort = 0;

	const record = (into: Seen[], then: (seen: Seen, res: any) => void): Server =>
		createServer((req, res) => {
			let body = "";
			req.on("data", (chunk) => {
				body += chunk;
			});
			req.on("end", () => {
				const seen = {
					method: req.method ?? "",
					url: req.url ?? "",
					headers: req.headers,
					body,
				};
				into.push(seen);
				then(seen, res);
			});
		});
	const listen = async (server: Server, at: string | number) => {
		await new Promise<void>((resolve) =>
			typeof at === "string"
				? server.listen(at, resolve)
				: server.listen(at, "127.0.0.1", resolve),
		);
		servers.push({
			close: () => {
				server.closeAllConnections();
				server.close();
			},
		});
	};

	const route = (
		label: string,
		over: Partial<GatewayRoute> = {},
	): GatewayRoute => ({
		id: label.padEnd(12, "0").slice(0, 12),
		label,
		listener: "internal",
		owner: { kind: "stack", id: label },
		upstream: {
			host: "127.0.0.1",
			port: appPort,
			scheme: "http",
			tlsInsecure: false,
		},
		access: { kind: "lan" },
		auth: "none",
		createdAt: 1,
		updatedAt: 1,
		...over,
	});

	const config = () => {
		const routes = [
			route("open"),
			route("denied", { access: { kind: "cidrs", cidrs: ["10.9.0.0/16"] } }),
			route("secure", { auth: "neo" }),
		];
		const sleepRoute = (slot: string, tier: "internal" | "public") => ({
			slot,
			tier,
			ignore: ["/health"],
		});
		const built = buildCaddyConfig({
			names,
			listen: { lan: "127.0.0.1", tailscale: null },
			lanCidr: "127.0.0.0/8",
			panelPort: 9,
			routes,
			issuer: "internal",
			acmeCa: "production",
			tokenFile: DEFAULT_TOKEN_FILE,
			adminSocket: `unix/${dir}/admin.sock|0660`,
			storageRoot: join(dir, "data"),
			svcAuthSocket: join(dir, "auth.sock"),
			tunnel: {
				port: tunnelPort,
				ingressPort: 9,
				hooksHostname: null,
				panelHostname: null,
				routes: [
					{
						host: "app.example.com",
						to: {
							kind: "upstream",
							upstream: {
								host: "127.0.0.1",
								port: appPort,
								scheme: "http",
								tlsInsecure: false,
							},
						},
						pathPrefix: null,
					},
				],
			},
			sleep: {
				wakerSocket: join(dir, "wake.sock"),
				logPort,
				heartbeatSocket: join(dir, "beat.sock"),
				markerDir: join(dir, "markers"),
				routes: new Map([
					...routes.map(
						(r) =>
							[
								`private:${r.id}`,
								sleepRoute(`private:${r.label}`, "internal"),
							] as const,
					),
					["public:app.example.com", sleepRoute("public:1", "public")],
				]),
			},
		}) as any;
		// the only change for this machine: the internal server speaks plain HTTP on a free port
		const internal = built.apps.http.servers.internal;
		internal.listen = [`127.0.0.1:${internalPort}`];
		internal.automatic_https = { disable: true };
		delete internal.tls_connection_policies;
		delete built.apps.tls;
		delete built.apps.pki;
		return built;
	};

	let admin: ReturnType<typeof createRealCaddy>;
	let loaded = false;
	const markers = [
		"private-open",
		"private-denied",
		"private-secure",
		"public-1",
	];
	/** The configuration is loaded once; a stack sleeps and wakes by the marker files alone. */
	const load = async (dormant: boolean) => {
		if (!loaded) {
			const next = config();
			await admin.load(next);
			// the gateway service refuses a configuration Caddy does not keep as given
			expect(canonicalJson(await admin.config())).toBe(canonicalJson(next));
			loaded = true;
		}
		for (const name of markers)
			if (dormant) await writeFile(join(dir, "markers", name), "");
			else await rm(join(dir, "markers", name), { force: true });
	};

	const send = (
		host: string,
		path = "/",
		options: {
			method?: string;
			headers?: Record<string, string>;
			body?: string;
			port?: number;
		} = {},
	) =>
		new Promise<{ status: number; body: string; headers: IncomingHttpHeaders }>(
			(resolve, reject) => {
				const req = request(
					{
						host: "127.0.0.1",
						port: options.port ?? internalPort,
						path,
						method: options.method ?? "GET",
						headers: { host, ...options.headers },
						agent: false,
					},
					(res) => {
						let body = "";
						res.on("data", (chunk) => {
							body += chunk;
						});
						res.on("end", () =>
							resolve({
								status: res.statusCode ?? 0,
								body,
								headers: res.headers,
							}),
						);
					},
				);
				req.on("error", reject);
				req.end(options.body);
			},
		);

	/** A websocket handshake and one echoed line, through Caddy. */
	const socket = (host: string) =>
		new Promise<{ echo(text: string): Promise<string>; close(): void }>(
			(resolve, reject) => {
				const req = request({
					host: "127.0.0.1",
					port: internalPort,
					path: "/live",
					headers: {
						host,
						connection: "Upgrade",
						upgrade: "websocket",
						"sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
						"sec-websocket-version": "13",
					},
					agent: false,
				});
				req.on("upgrade", (_res, stream) =>
					resolve({
						echo: (text) =>
							new Promise((done) => {
								stream.once("data", (data) => done(String(data)));
								stream.write(text);
							}),
						close: () => stream.destroy(),
					}),
				);
				req.on("response", (res) =>
					reject(new Error(`no upgrade: ${res.statusCode}`)),
				);
				req.on("error", reject);
				req.end();
			},
		);

	beforeAll(async () => {
		dir = await mkdtemp("/tmp/neo-cs-");
		await mkdir(join(dir, "markers"));
		[internalPort, tunnelPort, appPort, logPort] = [
			await freePort(),
			await freePort(),
			await freePort(),
			await freePort(),
		];
		const app = record(appSeen, (_seen, res) => res.end("app"));
		app.on("upgrade", (req, stream) => {
			const accept = createHash("sha1")
				.update(
					`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`,
				)
				.digest("base64");
			stream.write(
				`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
			);
			stream.on("data", (data) => stream.write(data));
			// as an app does: when the other side ends the stream, end ours
			stream.on("end", () => stream.end());
			stream.on("error", () => {});
		});
		await listen(app, appPort);
		await listen(
			record(wakeSeen, (_seen, res) => {
				const proceed = () => {
					res.writeHead(200, { "X-Neo-Proceed": "1" });
					res.end();
				};
				if (waker === "proceed") proceed();
				else if (waker === "hold") held.push(proceed);
				else {
					res.writeHead(503, { "Content-Type": "text/html" });
					res.end("waiting page");
				}
			}),
			join(dir, "wake.sock"),
		);
		await listen(
			record([], (_seen, res) => {
				res.writeHead(grant);
				res.end(grant === 200 ? "" : "sign in");
			}),
			join(dir, "auth.sock"),
		);
		sink = createSocket("udp4");
		sink.on("message", (message) => {
			for (const part of message.toString().split("\n"))
				if (part) lines.push(JSON.parse(part));
		});
		await new Promise<void>((resolve) =>
			(sink as DgramSocket).bind(logPort, "127.0.0.1", resolve),
		);
		servers.push({
			close: () => {
				try {
					sink?.close();
				} catch {
					// closed by the stalled-neo test
				}
			},
		});
		await writeFile(
			join(dir, "boot.json"),
			JSON.stringify({ admin: { listen: `unix/${dir}/admin.sock|0660` } }),
		);
		caddy = spawn(BIN as string, ["run", "--config", join(dir, "boot.json")], {
			env: { HOME: dir, XDG_DATA_HOME: dir, XDG_CONFIG_HOME: dir },
			stdio: ["ignore", "ignore", "pipe"],
		});
		caddy.stderr?.on("data", (chunk) => {
			stderr += chunk;
		});
		admin = createRealCaddy({ socket: join(dir, "admin.sock"), bin: BIN });
		await until(async () =>
			admin.ping().then(
				() => true,
				() => false,
			),
		);
	}, 30_000);

	afterAll(async () => {
		caddy?.kill("SIGKILL");
		for (const server of servers) server.close();
		if (dir) await rm(dir, { recursive: true, force: true });
	});

	beforeEach(() => {
		appSeen.length = 0;
		wakeSeen.length = 0;
		lines.length = 0;
		held = [];
		waker = "proceed";
		grant = 200;
	});

	test("awake: neod is never asked, and the log line has time, host and status only", async () => {
		await load(false);
		const answer = await send("open.lab.example.net", "/private?token=secret", {
			method: "POST",
			headers: { cookie: "a=b", authorization: "Bearer x" },
			body: "payload",
		});
		expect([answer.status, answer.body]).toEqual([200, "app"]);
		expect(appSeen.map((s) => s.body)).toEqual(["payload"]);
		expect(wakeSeen).toEqual([]);
		await until(() => lines.length > 0);
		const [line] = lines;
		expect(line?.request).toEqual({ host: "open.lab.example.net" });
		expect(line?.status).toBe(200);
		expect(typeof line?.ts).toBe("number");
		expect(Object.keys(line ?? {}).sort()).toEqual(
			["level", "logger", "msg", "request", "status", "ts"].sort(),
		);
		expect(JSON.stringify(lines)).not.toMatch(/secret|Bearer|a=b|127\.0\.0\.1/);
	});

	test("asleep: the request is held, neod sees no body or credentials, the app gets it once and whole", async () => {
		await load(true);
		waker = "hold";
		const answer = send("open.lab.example.net", "/upload?n=1", {
			method: "POST",
			headers: {
				cookie: "session=private",
				authorization: "Bearer private",
				"content-type": "text/plain",
				"x-neo-wake": "private:somebody-else",
			},
			body: "payload",
		});
		await until(() => held.length === 1);
		expect(appSeen).toEqual([]);
		expect(wakeSeen).toHaveLength(1);
		const ask = wakeSeen[0] as Seen;
		expect([ask.method, ask.url, ask.body]).toEqual([
			"GET",
			"/wake/upload",
			"",
		]);
		expect(ask.headers["x-neo-wake"]).toBe("private:open");
		expect(ask.headers["x-neo-wake-method"]).toBe("POST");
		expect(ask.headers["x-neo-wake-tier"]).toBe("internal");
		expect(ask.headers["x-neo-wake-client"]).toBe("127.0.0.1");
		expect(ask.headers.cookie).toBeUndefined();
		expect(ask.headers.authorization).toBeUndefined();
		held[0]?.();
		expect((await answer).body).toBe("app");
		expect(appSeen).toHaveLength(1);
		expect(appSeen[0]).toMatchObject({
			method: "POST",
			url: "/upload?n=1",
			body: "payload",
		});
		expect(appSeen[0]?.headers.cookie).toBe("session=private");
		expect(appSeen[0]?.headers["x-neo-listener"]).toBe("internal");
	});

	test("asleep: a held request survives the stack waking under it", async () => {
		await load(true);
		waker = "hold";
		const answer = send("open.lab.example.net", "/swap", {
			method: "PUT",
			body: "kept",
		});
		await until(() => held.length === 1);
		await load(false);
		held[0]?.();
		expect((await answer).body).toBe("app");
		expect(appSeen.map((s) => [s.method, s.body])).toEqual([["PUT", "kept"]]);
		// and the next one no longer asks neo
		await send("open.lab.example.net", "/after");
		expect(wakeSeen).toHaveLength(1);
	});

	test("asleep: whoever may not use the app cannot wake it", async () => {
		await load(true);
		expect((await send("denied.lab.example.net")).status).toBe(403);
		grant = 403;
		const refused = await send("secure.lab.example.net");
		expect([refused.status, refused.body]).toEqual([403, "sign in"]);
		expect(wakeSeen).toEqual([]);
		expect(appSeen).toEqual([]);
		grant = 200;
		expect((await send("secure.lab.example.net")).body).toBe("app");
		expect(wakeSeen).toHaveLength(1);
	});

	test("asleep: any answer but proceed is the client's answer and the app is not asked", async () => {
		await load(true);
		waker = "page";
		const answer = await send("open.lab.example.net");
		expect([answer.status, answer.body]).toEqual([503, "waiting page"]);
		expect(appSeen).toEqual([]);
	});

	test("asleep: a public name is gated the same way", async () => {
		await load(true);
		const answer = await send("app.example.com", "/", { port: tunnelPort });
		expect(answer.body).toBe("app");
		expect(wakeSeen[0]?.headers["x-neo-wake"]).toBe("public:1");
		expect(wakeSeen[0]?.headers["x-neo-wake-tier"]).toBe("public");
		expect(appSeen[0]?.headers["x-neo-listener"]).toBe("tunnel");
	});

	test("asleep: a websocket waits and is then upgraded to the app", async () => {
		await load(true);
		waker = "hold";
		const opening = socket("open.lab.example.net");
		await until(() => held.length === 1);
		expect(wakeSeen[0]?.headers.upgrade).toBeUndefined();
		expect(wakeSeen[0]?.headers["x-neo-wake-upgrade"]).toBe("websocket");
		held[0]?.();
		const ws = await opening;
		expect(await ws.echo("ping")).toBe("ping");
		ws.close();
	});

	test("an open stream counts as a request in flight at its upstream", async () => {
		await load(false);
		const inFlight = async () =>
			(await admin.upstreams()).find(
				(u) => u.address === `127.0.0.1:${appPort}`,
			)?.requests ?? 0;
		await until(async () => (await inFlight()) === 0);
		const ws = await socket("open.lab.example.net");
		expect(await inFlight()).toBe(1);
		// still counted while the stack goes to sleep under it
		await load(true);
		expect(await inFlight()).toBe(1);
		ws.close();
		await until(async () => (await inFlight()) === 0);
	});

	test("robots, ignored and prefetch requests leave no log line; the heartbeat does", async () => {
		await load(false);
		for (const path of [
			"/robots.txt",
			"/favicon.ico",
			"/.well-known/caldav",
			"/health",
		])
			await send("open.lab.example.net", path);
		await send("open.lab.example.net", "/page", {
			headers: { "sec-purpose": "prefetch;prerender" },
		});
		await new Promise<void>((resolve, reject) =>
			request(
				{
					socketPath: join(dir, "beat.sock"),
					headers: { host: "neo-heartbeat" },
				},
				(res) => {
					expect(res.statusCode).toBe(204);
					res.resume();
					res.on("end", resolve);
				},
			)
				.on("error", reject)
				.end(),
		);
		await until(() => lines.length > 0);
		await new Promise((r) => setTimeout(r, 200));
		expect(lines.map((l) => l.request.host)).toEqual(["neo-heartbeat"]);
	});

	test("going to sleep and waking never reload the configuration", async () => {
		await load(false);
		const before = canonicalJson(await admin.config());
		const loads = () => stderr.split('"msg":"load complete"').length;
		const reloads = loads();
		// the log line of a load is there to be counted
		expect(reloads).toBeGreaterThan(1);
		await load(true);
		waker = "page";
		expect((await send("open.lab.example.net")).status).toBe(503);
		await load(false);
		expect((await send("open.lab.example.net")).status).toBe(200);
		expect(canonicalJson(await admin.config())).toBe(before);
		expect(loads()).toBe(reloads);
	});

	test("an unwritable or missing marker folder leaves every route open, like a stack that is awake", async () => {
		await load(false);
		await rm(join(dir, "markers"), { recursive: true });
		try {
			expect((await send("open.lab.example.net")).status).toBe(200);
			expect(wakeSeen).toEqual([]);
		} finally {
			await mkdir(join(dir, "markers"));
		}
	});

	test("neod gone: a sleeping route says the app is unavailable, an awake one is untouched", async () => {
		await load(true);
		const [wakeServer] = servers.slice(1, 2);
		wakeServer?.close();
		await rm(join(dir, "wake.sock"), { force: true });
		expect((await send("open.lab.example.net")).status).toBe(502);
		await load(false);
		expect((await send("open.lab.example.net")).status).toBe(200);
		expect(stderr).not.toContain("panic");
	});

	test("a neod that does not read the log does not stall awake apps", async () => {
		// the real sink goes, and a process takes its port that binds it and then blocks for ever, as a stuck neo does
		sink?.close();
		const stuck = spawn(
			process.execPath,
			[
				"-e",
				`require("node:dgram").createSocket("udp4").bind(${logPort},"127.0.0.1",()=>{console.log("up");Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0)})`,
			],
			{ stdio: ["ignore", "pipe", "ignore"] },
		);
		try {
			await new Promise((resolve) => stuck.stdout?.once("data", resolve));
			await load(false);
			const agent = new Agent({ keepAlive: true, maxSockets: 40 });
			let next = 0;
			const failures: string[] = [];
			const started = Date.now();
			await Promise.all(
				Array.from({ length: 40 }, async () => {
					while (next < 8000) {
						next++;
						const status = await new Promise<number | string>((resolve) => {
							const req = request(
								{
									host: "127.0.0.1",
									port: internalPort,
									path: "/flood",
									headers: { host: "open.lab.example.net" },
									agent,
									timeout: 5000,
								},
								(res) => {
									res.resume();
									res.on("end", () => resolve(res.statusCode ?? 0));
								},
							);
							req.on("timeout", () => {
								req.destroy();
								resolve("stalled");
							});
							req.on("error", () => resolve("error"));
							req.end();
						});
						if (status !== 200) {
							failures.push(String(status));
							return;
						}
					}
				}),
			);
			agent.destroy();
			expect(failures).toEqual([]);
			expect(Date.now() - started).toBeLessThan(60_000);
		} finally {
			stuck.kill("SIGKILL");
		}
	}, 90_000);
});
