import type { IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { createHost, type VmDriver } from "@neo/host";
import { CONSOLE_CLOSE, type FeatureId } from "@neo/shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import WebSocket from "ws";
import { openAccess } from "../../test/access-open.js";
import { sessionOn, signIn } from "../../test/signin.js";
import { createApp } from "../app.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit } from "../db/schema.js";
import { ConsoleTickets } from "./tickets.js";
import { pumpToSocket } from "./ws.js";

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const T0 = 1_800_000_000_000;
const HOUR = 3_600_000;
/** Seeded by the mock: running, running, stopped. */
const RUNNING = "dev-debian-01";
const OTHER_RUNNING = "win11-desktop";
const STOPPED = "haos";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

interface SetupOptions {
	features?: FeatureId[];
	peer?: string;
	revalidateMs?: number;
	pingMs?: number;
	pongTimeoutMs?: number;
	/** Replaces the driver the console asks for socket paths. */
	wrap?: (driver: VmDriver) => VmDriver;
}

async function setup(options: SetupOptions = {}) {
	const clock = { now: T0 };
	const db = openDb(":memory:");
	runMigrations(db);
	// These tests are about the transport rule, not the network policy.
	openAccess(db);
	const auth = createAuth(db, { now: () => clock.now });
	const mock = createHost({ NEO_HOST: "mock" });
	const host = options.wrap ? { ...mock, vm: options.wrap(mock.vm) } : mock;
	const tickets = new ConsoleTickets({ clock: () => clock.now });
	let peer = options.peer ?? "127.0.0.1";
	const app = await createApp({
		db,
		auth,
		host,
		clock: () => clock.now,
		services: { consoleTickets: tickets },
		config: {
			origins: [ORIGIN],
			features: options.features ?? ["home", "machines"],
			version: "1",
			cookieSecure: "false",
		},
		terminal: { peerAddress: (_request: IncomingMessage) => peer },
		console: {
			revalidateMs: options.revalidateMs ?? 20,
			pingMs: options.pingMs,
			pongTimeoutMs: options.pongTimeoutMs,
			screenshotMinIntervalMs: 60_000,
		},
	});
	cleanup.push(async () => {
		await app.close();
		db.$client.close();
	});
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	await app.listen({ port: 0, host: "127.0.0.1" });
	const { port } = app.server.address() as AddressInfo;
	const login = await signIn(auth, PASSWORD, "127.0.0.1", "test", false);
	if (!("cookie" in login)) throw new Error("expected a session");
	const cookie = login.cookie.split(";")[0] as string;
	const session = auth.validate(cookie, "lan");
	if (!session) throw new Error("expected a session");

	function connect(
		machine: string,
		opts: {
			ticket?: string | null;
			cookie?: string | null;
			origin?: string | null;
			headers?: Record<string, string>;
			autoPong?: boolean;
			protocols?: string[];
		} = {},
	): Promise<Client> {
		const ticket =
			opts.ticket === undefined
				? tickets.issue(session?.id ?? "", machine).ticket
				: opts.ticket;
		const query = ticket === null ? "" : `?ticket=${ticket}`;
		const headers: Record<string, string> = { ...opts.headers };
		if (opts.origin !== null) headers.origin = opts.origin ?? ORIGIN;
		const c = opts.cookie === undefined ? cookie : opts.cookie;
		if (c !== null) headers.cookie = c;
		return new Promise((resolve) => {
			const ws = new WebSocket(
				`ws://127.0.0.1:${port}/ws/console/${encodeURIComponent(machine)}${query}`,
				opts.protocols ?? ["binary"],
				{ headers, autoPong: opts.autoPong ?? true },
			);
			const chunks: Buffer[] = [];
			const client: Client = {
				ws,
				chunks,
				closed: new Promise((done) => {
					ws.on("close", (code, reason) => {
						client.reason = reason.toString();
						done(code);
					});
				}),
				reason: "",
				status: undefined,
				received: () => Buffer.concat(chunks),
				until: (n) =>
					vi.waitFor(
						() => {
							if (client.received().length < n)
								throw new Error(`only ${client.received().length} bytes`);
						},
						{ timeout: 5000 },
					),
				take(n) {
					const all = client.received();
					chunks.length = 0;
					chunks.push(all.subarray(n));
					return all.subarray(0, n);
				},
			};
			ws.on("message", (data, isBinary) => {
				if (isBinary) chunks.push(data as Buffer);
			});
			ws.on("unexpected-response", (req, res) => {
				req.destroy();
				client.status = res.statusCode;
				resolve(client);
			});
			ws.on("error", () => {});
			ws.on("open", () => resolve(client));
			cleanup.push(() => ws.terminate());
		});
	}

	const auditActions = () =>
		db
			.select()
			.from(audit)
			.all()
			.map((row) => row.action);

	return {
		app,
		db,
		auth,
		clock,
		host,
		tickets,
		connect,
		cookie,
		session,
		port,
		auditActions,
		auditTargets: () =>
			db
				.select()
				.from(audit)
				.all()
				.map((row) => row.target),
		setPeer: (value: string) => {
			peer = value;
		},
	};
}

interface Client {
	ws: WebSocket;
	chunks: Buffer[];
	closed: Promise<number>;
	reason: string;
	status: number | undefined;
	received(): Buffer;
	until(n: number): Promise<void>;
	take(n: number): Buffer;
}

describe("console websocket: refusals", () => {
	test("a foreign Origin, a missing Origin and a near miss get a 403 and one audit entry", async () => {
		const t = await setup();
		for (const origin of ["https://evil.test", null, `${ORIGIN}.evil.test`]) {
			const client = await t.connect(RUNNING, { origin });
			expect(client.status).toBe(403);
		}
		expect(
			t.auditActions().filter((a) => a === "console.refused origin"),
		).toHaveLength(1);
		expect(t.auditActions()).not.toContain("console.open");
	});

	test("no cookie is 4401 and audited", async () => {
		const t = await setup();
		const client = await t.connect(RUNNING, { cookie: null });
		expect(await client.closed).toBe(CONSOLE_CLOSE.UNAUTHENTICATED);
		expect(t.auditActions()).toContain("console.refused unauthenticated");
	});

	test("a refusal records a valid machine name, never the raw text of an unauthenticated peer (M-5)", async () => {
		const named = await setup();
		await (await named.connect(RUNNING, { cookie: null })).closed;
		expect(named.auditTargets()).toContain(RUNNING);
		const hostile = await setup();
		const raw = `a\nb${"z".repeat(150)}`;
		await (await hostile.connect(raw, { cookie: null })).closed;
		expect(hostile.auditActions()).toContain("console.refused unauthenticated");
		expect(hostile.auditTargets().join("")).not.toContain("zzz");
		expect(hostile.auditTargets().join("")).not.toContain("\n");
	});

	test("a garbage or revoked cookie is 4401", async () => {
		const t = await setup();
		const garbage = await t.connect(RUNNING, { cookie: "neo_session=nope" });
		expect(await garbage.closed).toBe(4401);
		const ticket = t.tickets.issue(t.session.id, RUNNING).ticket;
		t.auth.revoke(t.session.id);
		const revoked = await t.connect(RUNNING, { ticket });
		expect(await revoked.closed).toBe(4401);
	});

	test("a login hours old connects: there is no 4412 any more", async () => {
		const t = await setup();
		t.clock.now += 13 * HOUR;
		const client = await t.connect(RUNNING);
		await client.until(12);
		expect(client.received().subarray(0, 4).toString()).toBe("RFB ");
		expect(t.auditActions()).not.toContain("console.refused recent-login");
		client.ws.close();
		await client.closed;
	});

	test("plain HTTP from a LAN peer is 4403 with the reason, loopback and Tailscale are ok", async () => {
		const t = await setup({ peer: "192.168.1.50" });
		const lan = await t.connect(RUNNING, {
			headers: { "x-forwarded-proto": "https" },
		});
		expect(await lan.closed).toBe(CONSOLE_CLOSE.FORBIDDEN);
		expect(lan.reason).toMatch(/HTTPS|Tailscale/);
		expect(t.auditActions()).toContain("console.refused transport");
		for (const peer of ["127.0.0.1", "100.101.102.103"]) {
			t.setPeer(peer);
			// a session belongs to its network: the Tailscale peer comes in with a Tailscale session
			const own =
				peer === "127.0.0.1"
					? undefined
					: sessionOn(t.db, "tailscale", t.clock.now);
			const ok = await t.connect(
				RUNNING,
				own
					? {
							cookie: own.cookie,
							ticket: t.tickets.issue(own.id, RUNNING).ticket,
						}
					: {},
			);
			await ok.until(12);
			expect(ok.received().subarray(0, 4).toString()).toBe("RFB ");
			ok.ws.close();
			await ok.closed;
		}
	});

	test("a loopback proxy that reports plain HTTP is 4403", async () => {
		const t = await setup();
		const client = await t.connect(RUNNING, {
			headers: { "x-forwarded-proto": "http" },
		});
		expect(await client.closed).toBe(CONSOLE_CLOSE.FORBIDDEN);
	});

	test("no ticket, a malformed ticket and a made-up ticket are 4403", async () => {
		const t = await setup();
		for (const ticket of [
			null,
			"",
			"short",
			"A".repeat(43),
			`${"A".repeat(42)}!`,
		]) {
			const client = await t.connect(RUNNING, { ticket });
			expect(await client.closed, String(ticket)).toBe(CONSOLE_CLOSE.FORBIDDEN);
		}
		expect(t.auditActions()).toContain("console.refused ticket");
	});

	test("a reused ticket is 4403", async () => {
		const t = await setup();
		const ticket = t.tickets.issue(t.session.id, RUNNING).ticket;
		const first = await t.connect(RUNNING, { ticket });
		await first.until(12);
		const second = await t.connect(RUNNING, { ticket });
		expect(await second.closed).toBe(CONSOLE_CLOSE.FORBIDDEN);
	});

	test("a ticket for another machine or another session is 4403", async () => {
		const t = await setup();
		const other = t.tickets.issue(t.session.id, OTHER_RUNNING).ticket;
		expect(await (await t.connect(RUNNING, { ticket: other })).closed).toBe(
			CONSOLE_CLOSE.FORBIDDEN,
		);
		const foreign = t.tickets.issue("some-other-session", RUNNING).ticket;
		expect(await (await t.connect(RUNNING, { ticket: foreign })).closed).toBe(
			CONSOLE_CLOSE.FORBIDDEN,
		);
	});

	test("an expired ticket is 4403", async () => {
		const t = await setup();
		const ticket = t.tickets.issue(t.session.id, RUNNING).ticket;
		t.clock.now += 30_001;
		expect(await (await t.connect(RUNNING, { ticket })).closed).toBe(4403);
	});

	test("a stopped machine is 4409, an unknown one 4404", async () => {
		const t = await setup();
		expect(await (await t.connect(STOPPED)).closed).toBe(
			CONSOLE_CLOSE.NOT_RUNNING,
		);
		expect(await (await t.connect("no-such-vm")).closed).toBe(
			CONSOLE_CLOSE.NO_MACHINE,
		);
	});

	test("hostile machine names never reach the driver", async () => {
		const asked: string[] = [];
		const t = await setup({
			wrap: (vm) => ({
				...vm,
				consoleSocket: async (name) => {
					asked.push(name);
					return vm.consoleSocket(name);
				},
			}),
		});
		// invalid names are 1008; legal but unknown ones (the percent signs stay literal) are 4404
		for (const [name, code] of [
			["-rf", 1008],
			["a\nb", 1008],
			["%00", 4404],
			["a%2Fb", 4404],
			// the longest legal names, also encoded far past Fastify's default 100-character parameter limit (M-3)
			["x".repeat(200), 4404],
			["é".repeat(200), 4404],
			["x".repeat(201), 1008],
		] as const) {
			const client = await t.connect(name, {
				ticket: t.tickets.issue(t.session.id, name).ticket,
			});
			expect(client.status, name).toBeUndefined();
			expect(await client.closed, name).toBe(code);
		}
		expect(asked).toEqual([]);
	});

	test("with the machines feature off the console is refused, and audited", async () => {
		const t = await setup({ features: ["home"] });
		const client = await t.connect(RUNNING);
		expect(await client.closed).toBe(CONSOLE_CLOSE.FORBIDDEN);
		expect(t.auditActions()).toContain("console.refused disabled");
	});

	test("a text frame closes the socket with 1003", async () => {
		const t = await setup();
		const client = await t.connect(RUNNING);
		await client.until(12);
		client.ws.send("hello");
		expect(await client.closed).toBe(1003);
	});
});

describe("console websocket: the proxy", () => {
	test("bytes pass both ways unchanged (the RFB handshake against the fake server)", async () => {
		const t = await setup();
		const client = await t.connect(RUNNING);
		await client.until(12);
		expect(client.take(12).toString("latin1")).toBe("RFB 003.008\n");
		client.ws.send(Buffer.from("RFB 003.008\n"), { binary: true });
		await client.until(2);
		expect([...client.take(2)]).toEqual([1, 1]);
		client.ws.send(Buffer.from([1]));
		await client.until(4);
		expect([...client.take(4)]).toEqual([0, 0, 0, 0]);
		client.ws.send(Buffer.from([1]));
		await client.until(24);
		const head = client.take(24);
		const name = head.readUInt32BE(20);
		await client.until(name);
		expect(client.take(name).toString()).toBe(`neod mock (${RUNNING})`);
		// a full request gets a solid rectangle, byte for byte
		const request = Buffer.from([3, 0, 0, 0, 0, 0, 0, 4, 0, 2]);
		client.ws.send(request);
		await client.until(16 + 4 * 2 * 4);
		const update = client.take(16 + 4 * 2 * 4);
		expect(update.readUInt16BE(8)).toBe(4);
		expect(update.readUInt16BE(10)).toBe(2);
		expect(t.auditActions()).toContain("console.open");
		client.ws.close();
		await client.closed;
		await vi.waitFor(() => expect(t.auditActions()).toContain("console.close"));
	});

	test("the subprotocol binary is echoed; a client that offers none still connects", async () => {
		const t = await setup();
		const a = await t.connect(RUNNING);
		await a.until(12);
		expect(a.ws.protocol).toBe("binary");
		const b = await t.connect(RUNNING, { protocols: [] });
		await b.until(12);
		expect(b.ws.protocol).toBe("");
	});

	test("audit rows carry the machine name and never what was typed", async () => {
		const t = await setup();
		const client = await t.connect(RUNNING);
		await client.until(12);
		client.ws.send(Buffer.from("hunter2-secret"));
		client.ws.close();
		await client.closed;
		await vi.waitFor(() => expect(t.auditActions()).toContain("console.close"));
		const rows = t.db.select().from(audit).all();
		expect(JSON.stringify(rows)).not.toContain("hunter2");
		expect(rows.find((r) => r.action === "console.open")?.target).toBe(RUNNING);
	});

	test("the VM stopping closes the socket with 4410", async () => {
		const t = await setup();
		const client = await t.connect(RUNNING);
		await client.until(12);
		await t.host.vm.power(RUNNING, "forceOff");
		expect(await client.closed).toBe(CONSOLE_CLOSE.ENDED);
	});

	test("revoking the session closes 4401 within the revalidate interval", async () => {
		const t = await setup({ revalidateMs: 30 });
		const client = await t.connect(RUNNING);
		await client.until(12);
		t.auth.revoke(t.session.id);
		expect(await client.closed).toBe(CONSOLE_CLOSE.UNAUTHENTICATED);
	});

	test("the fifth console of one machine is 4429, another machine is not affected", async () => {
		const t = await setup();
		const open: Client[] = [];
		for (let i = 0; i < 4; i++) {
			const c = await t.connect(RUNNING);
			await c.until(12);
			open.push(c);
		}
		const fifth = await t.connect(RUNNING);
		expect(await fifth.closed).toBe(CONSOLE_CLOSE.BUSY);
		const elsewhere = await t.connect(OTHER_RUNNING);
		await elsewhere.until(12);
		// closing one makes room
		open[0]?.ws.close();
		await open[0]?.closed;
		await vi.waitFor(async () => {
			const again = await t.connect(RUNNING);
			await again.until(12);
		});
	});

	test("four racing upgrades of a machine with four open leave exactly four", async () => {
		const t = await setup();
		const all = await Promise.all(
			Array.from({ length: 8 }, () => t.connect(RUNNING)),
		);
		const codes = await Promise.race([
			Promise.all(
				all.map((c) =>
					Promise.race([
						c.closed,
						new Promise<number>((done) => setTimeout(() => done(0), 500)),
					]),
				),
			),
		]);
		expect(codes.filter((c) => c === 0)).toHaveLength(4);
		expect(codes.filter((c) => c === CONSOLE_CLOSE.BUSY)).toHaveLength(4);
	});

	test("a client that never answers pings is closed with 1001", async () => {
		const t = await setup({ pingMs: 20, pongTimeoutMs: 100 });
		const client = await t.connect(RUNNING, { autoPong: false });
		await client.until(12);
		expect(await client.closed).toBe(1001);
		expect(client.reason).toBe("idle");
	});

	test("a client that answers pings stays connected", async () => {
		const t = await setup({ pingMs: 20, pongTimeoutMs: 100 });
		const client = await t.connect(RUNNING);
		await client.until(12);
		await new Promise((done) => setTimeout(done, 400));
		expect(client.ws.readyState).toBe(WebSocket.OPEN);
	});

	test("the socket path comes from the driver, never from the request", async () => {
		const asked: string[] = [];
		const t = await setup({
			wrap: (vm) => ({
				...vm,
				consoleSocket: async (name) => {
					asked.push(name);
					return vm.consoleSocket(name);
				},
			}),
		});
		const client = await t.connect(RUNNING);
		await client.until(12);
		expect(asked).toEqual([RUNNING]);
	});

	test("a driver that cannot find the display closes with 1011 and a plain message", async () => {
		const t = await setup({
			wrap: (vm) => ({
				...vm,
				consoleSocket: async () => {
					throw new Error("internal: /var/lib/libvirt/qemu/x");
				},
			}),
		});
		const client = await t.connect(RUNNING);
		expect(await client.closed).toBe(1011);
		expect(client.reason).not.toContain("/var/lib");
	});

	test("backpressure pauses the unix socket (slow fake WebSocket)", () => {
		let buffered = 0;
		const sent: Uint8Array[] = [];
		const slow = {
			get bufferedAmount() {
				return buffered;
			},
			send(chunk: Uint8Array, _o: { binary: true }, cb: () => void) {
				sent.push(chunk);
				// a slow client: nothing leaves the socket until the test says so
				buffered += chunk.length;
				cb();
			},
		};
		let paused = 0;
		let resumed = 0;
		let onData: (chunk: Buffer) => void = () => {};
		const source = {
			pause: () => void paused++,
			resume: () => void resumed++,
			on: (_event: "data", cb: (chunk: Buffer) => void) => {
				onData = cb;
			},
		};
		const pump = pumpToSocket(slow, source);
		onData(Buffer.alloc(512 * 1024));
		expect(paused).toBe(0);
		onData(Buffer.alloc(600 * 1024));
		expect(paused).toBe(1);
		buffered = 100 * 1024;
		return vi
			.waitFor(() => expect(resumed).toBe(1), { timeout: 2000 })
			.finally(() => pump.stop());
	});
});

describe("screenshot route", () => {
	test("needs a session, is no-store, 404 for stopped and unknown machines", async () => {
		const t = await setup();
		const url = (name: string) =>
			`http://127.0.0.1:${t.port}/api/machines/${encodeURIComponent(name)}/screenshot.png`;
		expect((await fetch(url(RUNNING))).status).toBe(401);
		const ok = await fetch(url(RUNNING), { headers: { cookie: t.cookie } });
		expect(ok.status).toBe(200);
		expect(ok.headers.get("content-type")).toBe("image/png");
		expect(ok.headers.get("cache-control")).toBe("no-store");
		const bytes = Buffer.from(await ok.arrayBuffer());
		expect([...bytes.subarray(0, 8)]).toEqual([
			0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
		]);
		for (const name of [
			STOPPED,
			"no-such-vm",
			"-rf",
			"..",
			"a%00b",
			"x".repeat(200),
			"é".repeat(200),
		]) {
			const r = await fetch(url(name), { headers: { cookie: t.cookie } });
			expect(r.status, name).toBe(404);
		}
	});

	test("at most one capture per machine per interval", async () => {
		let shots = 0;
		const t = await setup({
			wrap: (vm) => ({
				...vm,
				screenshot: async (name, file) => {
					shots++;
					return vm.screenshot(name, file);
				},
			}),
		});
		const url = `http://127.0.0.1:${t.port}/api/machines/${RUNNING}/screenshot.png`;
		const responses = await Promise.all(
			Array.from({ length: 5 }, () =>
				fetch(url, { headers: { cookie: t.cookie } }),
			),
		);
		expect(responses.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
		await fetch(url, { headers: { cookie: t.cookie } });
		expect(shots).toBe(1);
	});

	test("a driver that writes something else than a PNG is a plain 503", async () => {
		const t = await setup({
			wrap: (vm) => ({
				...vm,
				screenshot: async (_name, file) => {
					const { writeFile } = await import("node:fs/promises");
					await writeFile(file, "P6 not a png");
				},
			}),
		});
		const r = await fetch(
			`http://127.0.0.1:${t.port}/api/machines/${RUNNING}/screenshot.png`,
			{ headers: { cookie: t.cookie } },
		);
		expect(r.status).toBe(503);
		expect(await r.text()).not.toContain("P6");
	});
});
