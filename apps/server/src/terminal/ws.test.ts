import type { IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { createHost, type TerminalDriver } from "@neo/host";
import {
	type FeatureId,
	type ServerFrame,
	TERMINAL_CLOSE,
	TERMINAL_GONE,
	type TerminalSession,
	TRANSPORT_REFUSED_MESSAGE,
} from "@neo/shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import WebSocket from "ws";
import { openAccess } from "../../test/access-open.js";
import {
	knownDevice,
	sessionCookieOf,
	sessionOn,
	signIn,
} from "../../test/signin.js";
import { createApp } from "../app.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import { ClaudeServers } from "../claude-view/servers.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit } from "../db/schema.js";
import { MAX_ATTACHMENTS, TerminalRegistry } from "./registry.js";

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const T0 = 1_800_000_000_000;
const HOUR = 3_600_000;

const desktop = {
	id: "11111111-1111-4111-8111-111111111111",
	label: "Desktop · Chrome",
	kind: "desktop",
} as const;
const phone = {
	id: "22222222-2222-4222-8222-222222222222",
	label: "Phone · Safari",
	kind: "phone",
} as const;
const device = (n: number) => ({
	id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
	label: `Device ${n}`,
	kind: "desktop" as const,
});

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

interface SetupOptions {
	features?: FeatureId[];
	peer?: string;
	revalidateMs?: number;
	logs?: string[];
	/** Puts a spy between the app and the mock host's terminal driver. */
	wrap?: (driver: TerminalDriver) => TerminalDriver;
	silentAskMs?: number;
}

/** What the server did to one PTY attachment, and a way to end it from the host's side. */
interface SpyAttachment {
	id: string;
	mode: "control" | "mirror";
	writes: Buffer[];
	resizes: Array<[number, number]>;
	closed: boolean;
	/** The program behind this attachment exits while the session lives on (tmux detach, an ssh drop). */
	exit(code: number | null): void;
}

/** A driver whose attachments record `write` and `resize`; `gate` holds every attach until it resolves. */
function spyDriver(gate?: () => Promise<void>) {
	const attachments: SpyAttachment[] = [];
	const wrap = (inner: TerminalDriver): TerminalDriver => ({
		...inner,
		async attach(id, opts) {
			await gate?.();
			const real = await inner.attach(id, opts);
			let onExit: ((code: number | null) => void) | undefined;
			const spy: SpyAttachment = {
				id,
				mode: opts.mode,
				writes: [],
				resizes: [],
				closed: false,
				exit: (code) => onExit?.(code),
			};
			attachments.push(spy);
			return {
				...real,
				onExit(cb) {
					onExit = cb;
					real.onExit(cb);
				},
				write(data) {
					spy.writes.push(Buffer.from(data));
					real.write(data);
				},
				resize(cols, rows) {
					spy.resizes.push([cols, rows]);
					real.resize(cols, rows);
				},
				close() {
					spy.closed = true;
					real.close();
				},
			};
		},
	});
	return { wrap, attachments };
}

async function setup(options: SetupOptions = {}) {
	const clock = { now: T0 };
	const db = openDb(":memory:");
	runMigrations(db);
	// These tests are about the transport rule, not the network policy.
	openAccess(db);
	const auth = createAuth(db, { now: () => clock.now });
	const mock = createHost({ NEO_HOST: "mock" });
	const host = options.wrap
		? { ...mock, terminal: options.wrap(mock.terminal) }
		: mock;
	// Sweeps are driven by hand, so a test decides when the heartbeat timeout fires.
	const registry = new TerminalRegistry({
		db,
		driver: host.terminal,
		user: "neo",
		clock: () => clock.now,
		timers: { setInterval: () => 0, clearInterval: () => {} },
	});
	let peer = options.peer ?? "127.0.0.1";
	const app = await createApp({
		db,
		auth,
		host,
		clock: () => clock.now,
		logger: options.logs
			? { stream: { write: (line: string) => void options.logs?.push(line) } }
			: undefined,
		config: {
			origins: [ORIGIN],
			features: options.features ?? ["home", "terminal"],
			version: "1",
			cookieSecure: "false",
		},
		terminal: {
			registry,
			peerAddress: (_request: IncomingMessage) => peer,
			revalidateMs: options.revalidateMs ?? 20,
			silentAskMs: options.silentAskMs,
		},
	});
	cleanup.push(async () => {
		for (const s of await host.terminal.list()) {
			if (s.id) await host.terminal.kill(s.id);
		}
		await app.close();
		db.$client.close();
	});
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	await app.listen({ port: 0, host: "127.0.0.1" });
	const { port } = app.server.address() as AddressInfo;
	const login = await signIn(auth, PASSWORD, "127.0.0.1", "test", false);
	if (!("cookie" in login)) throw new Error("expected a session");
	const cookie = login.cookie.split(";")[0] as string;

	function connect(
		sessionId: string,
		opts: {
			device?: { id: string; label: string; kind: string };
			mode?: "controller" | "mirror";
			cookie?: string | null;
			origin?: string | null;
			headers?: Record<string, string>;
			query?: string;
		} = {},
	): Promise<Client> {
		const d = opts.device ?? desktop;
		const query =
			opts.query ??
			`device=${d.id}&label=${encodeURIComponent(d.label)}&kind=${d.kind}&mode=${opts.mode ?? "controller"}&cols=100&rows=30`;
		const headers: Record<string, string> = { ...opts.headers };
		if (opts.origin !== null) headers.origin = opts.origin ?? ORIGIN;
		const c = opts.cookie === undefined ? cookie : opts.cookie;
		if (c !== null) headers.cookie = c;
		return new Promise((resolve) => {
			const ws = new WebSocket(
				`ws://127.0.0.1:${port}/ws/terminal/${sessionId}?${query}`,
				{ headers },
			);
			const client: Client = {
				ws,
				frames: [],
				chunks: [],
				text: () => Buffer.concat(client.chunks).toString("utf8"),
				closed: new Promise((done) => {
					ws.on("close", (code) => done(code));
				}),
				reason: new Promise((done) => {
					ws.on("close", (_, reason) => done(reason.toString()));
				}),
				status: undefined,
				send: (data) =>
					ws.send(typeof data === "string" ? Buffer.from(data) : data),
				sendText: (data) => ws.send(data),
				json: (frame) => ws.send(JSON.stringify(frame)),
				frame: <T extends ServerFrame["t"]>(t: T) =>
					vi.waitFor(
						() => {
							const found = client.frames.find((f) => f.t === t);
							if (!found) throw new Error(`no ${t} frame yet`);
							return found as Extract<ServerFrame, { t: T }>;
						},
						{ timeout: 5000 },
					),
				output: (needle) =>
					vi.waitFor(
						() => {
							if (!client.text().includes(needle)) {
								throw new Error(`no ${needle} in the output yet`);
							}
						},
						{ timeout: 5000 },
					),
			};
			ws.on("message", (data, isBinary) => {
				if (isBinary) client.chunks.push(data as Buffer);
				else client.frames.push(JSON.parse(data.toString()) as ServerFrame);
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
		registry,
		host,
		connect,
		cookie,
		auditActions,
		setPeer: (value: string) => {
			peer = value;
		},
		sessionOf: (cookieValue: string) => auth.validate(cookieValue, "lan"),
	};
}

interface Client {
	ws: WebSocket;
	frames: ServerFrame[];
	chunks: Buffer[];
	text(): string;
	closed: Promise<number>;
	reason: Promise<string>;
	status: number | undefined;
	send(data: string | Uint8Array): void;
	sendText(data: string): void;
	json(frame: object): void;
	frame<T extends ServerFrame["t"]>(
		t: T,
	): Promise<Extract<ServerFrame, { t: T }>>;
	output(needle: string): Promise<void>;
}

/** The mock driver without the list of saved servers: any server id gets a local shell, like the host. */
const anyServer = (driver: TerminalDriver): TerminalDriver => ({
	...driver,
	useResolver: () => {},
});

const create = (t: Awaited<ReturnType<typeof setup>>) =>
	t.registry.create({ target: "host" }).then((s) => s.id);

describe("terminal websocket: refusals", () => {
	test("a foreign Origin, a missing Origin and a near miss get a 403 and an audit entry", async () => {
		const t = await setup();
		const id = await create(t);
		for (const origin of ["https://evil.test", null, `${ORIGIN}.evil.test`]) {
			const client = await t.connect(id, { origin });
			expect(client.status).toBe(403);
		}
		expect(
			t.auditActions().filter((a) => a === "terminal.refused origin"),
		).toHaveLength(1);
		expect(t.registry.get(id)?.controller).toBeNull();
	});

	test("without a session cookie: error frame, then close 4401", async () => {
		const t = await setup();
		const id = await create(t);
		const client = await t.connect(id, { cookie: null });
		expect(await client.closed).toBe(TERMINAL_CLOSE.UNAUTHENTICATED);
		expect(client.frames).toMatchObject([
			{ t: "error", code: "UNAUTHENTICATED" },
		]);
		expect(t.auditActions()).toContain("terminal.refused unauthenticated");
	});

	test("a garbage or revoked cookie is 4401", async () => {
		const t = await setup();
		const id = await create(t);
		const garbage = await t.connect(id, { cookie: "neo_session=nope" });
		expect(await garbage.closed).toBe(4401);
		const session = t.sessionOf(t.cookie);
		if (!session) throw new Error("expected a session");
		t.auth.revoke(session.id);
		const revoked = await t.connect(id);
		expect(await revoked.closed).toBe(4401);
	});

	test("plain HTTP from outside loopback and Tailscale is 4403 with the reason, and audited", async () => {
		const t = await setup({ peer: "192.168.1.50" });
		const id = await create(t);
		const client = await t.connect(id, {
			headers: { "x-forwarded-proto": "https" },
		});
		expect(await client.closed).toBe(TERMINAL_CLOSE.FORBIDDEN);
		expect(client.frames).toMatchObject([{ t: "error", code: "TRANSPORT" }]);
		const first = client.frames[0];
		expect(first?.t === "error" && first.message).toMatch(/HTTPS|Tailscale/);
		expect(t.auditActions()).toContain("terminal.refused transport");
		expect(t.registry.get(id)?.controller).toBeNull();
	});

	test("loopback, Tailscale and an https gateway on loopback are accepted", async () => {
		const t = await setup();
		const id = await create(t);
		for (const [peer, device_, headers] of [
			["127.0.0.1", desktop, {}],
			["100.101.102.103", phone, {}],
			["::ffff:127.0.0.1", device(1), { "x-forwarded-proto": "https" }],
		] as const) {
			t.setPeer(peer);
			// a session belongs to its network: the Tailscale peer comes in with a Tailscale session
			const cookie = peer.startsWith("100.")
				? sessionOn(t.db, "tailscale", t.clock.now).cookie
				: undefined;
			const client = await t.connect(id, {
				device: device_,
				headers,
				...(cookie && { cookie }),
			});
			const hello = await client.frame("hello");
			expect(hello.sessionId).toBe(id);
			client.ws.close();
			await client.closed;
		}
	});

	test("a loopback proxy that reports plain HTTP is 4403", async () => {
		const t = await setup();
		const id = await create(t);
		const client = await t.connect(id, {
			headers: { "x-forwarded-proto": "http" },
		});
		expect(await client.closed).toBe(4403);
	});

	test("terminal.sessions.create and terminal.history over HTTP obey the same transport rule and need no fresh login", async () => {
		const t = await setup();
		const id = await create(t);
		const login = await t.app.inject({
			method: "POST",
			url: "/trpc/auth.login",
			headers: {
				origin: ORIGIN,
				"content-type": "application/json",
				cookie: knownDevice(t.auth),
			},
			payload: JSON.stringify({ password: PASSWORD }),
		});
		const cookie = sessionCookieOf(login.headers["set-cookie"]);
		const csrf = login.json().result.data.csrfToken as string;
		const create_ = (headers: Record<string, string> = {}) =>
			t.app.inject({
				method: "POST",
				url: "/trpc/terminal.sessions.create",
				headers: {
					origin: ORIGIN,
					cookie,
					"x-neo-csrf": csrf,
					"content-type": "application/json",
					...headers,
				},
				payload: JSON.stringify({ target: "host", command: "id" }),
			});
		const history = () =>
			t.app.inject({
				url: `/trpc/terminal.history?input=${encodeURIComponent(JSON.stringify({ id, lines: 10 }))}`,
				headers: { cookie },
			});
		const refused = async (
			res: Awaited<ReturnType<typeof create_>>,
			message: string,
		) => {
			expect(res.statusCode).toBe(403);
			expect(res.json().error).toMatchObject({
				message,
				data: { code: "FORBIDDEN", neoCode: "FORBIDDEN" },
			});
		};

		expect((await create_()).statusCode).toBe(200);
		expect((await history()).statusCode).toBe(200);

		t.setPeer("192.168.1.50");
		await refused(
			await create_({ "x-forwarded-proto": "https" }),
			TRANSPORT_REFUSED_MESSAGE,
		);
		await refused(await history(), TRANSPORT_REFUSED_MESSAGE);
		expect(t.auditActions()).toContain("terminal.refused transport");

		t.setPeer("127.0.0.1");
		// hours later the same sign-in is enough (no 12 h login any more)
		t.clock.now += 13 * HOUR;
		expect((await create_()).statusCode).toBe(200);
		expect((await history()).statusCode).toBe(200);
		expect(t.auditActions()).not.toContain("terminal.refused recent-login");
	});

	test("the terminal feature switched off is 4403, even for a signed-in owner", async () => {
		const t = await setup({ features: ["home"] });
		const id = await create(t);
		const client = await t.connect(id);
		expect(await client.closed).toBe(4403);
		expect(client.frames).toMatchObject([{ t: "error", code: "DISABLED" }]);
	});

	test("an unknown session is 4404, an ended one 4410, a bad id or query is closed", async () => {
		const t = await setup();
		expect(await (await t.connect("abcde12345")).closed).toBe(4404);
		const id = await create(t);
		// its shell ends by itself
		await t.host.terminal.kill(id);
		t.clock.now += 1000;
		await t.registry.reconcile();
		expect(await (await t.connect(id)).closed).toBe(4410);
		// the owner ends it: nothing is left of it
		await t.registry.kill(id);
		expect(await (await t.connect(id)).closed).toBe(4404);
		const live = await create(t);
		for (const query of ["", "device=nope&mode=controller", `mode=boss`]) {
			expect(await (await t.connect(live, { query })).closed).toBe(1008);
		}
		expect(await (await t.connect("..%2Fetc")).closed).toBe(1008);
	});

	test("a login hours old connects and streams: there is no 4412 any more", async () => {
		const t = await setup();
		const id = await create(t);
		t.clock.now += 13 * HOUR;
		const client = await t.connect(id);
		await client.frame("hello");
		expect(t.registry.get(id)?.controller).not.toBeNull();
		expect(t.auditActions()).not.toContain("terminal.refused recent-login");
	});

	test("revoking the session mid-stream closes with 4401 and frees the controller", async () => {
		const t = await setup();
		const id = await create(t);
		const client = await t.connect(id);
		await client.frame("hello");
		const session = t.sessionOf(t.cookie);
		if (!session) throw new Error("expected a session");
		t.auth.revoke(session.id);
		expect(await client.closed).toBe(TERMINAL_CLOSE.UNAUTHENTICATED);
		expect(t.registry.get(id)?.controller).toBeNull();
	});

	test("a frame after the revoke is not obeyed", async () => {
		const t = await setup({ revalidateMs: 60_000 });
		const id = await create(t);
		const client = await t.connect(id);
		await client.frame("hello");
		const session = t.sessionOf(t.cookie);
		if (!session) throw new Error("expected a session");
		t.auth.revoke(session.id);
		// Keystrokes re-check the session at most once a second.
		t.clock.now += 1001;
		client.send("echo after-revoke\n");
		expect(await client.closed).toBe(4401);
		expect(client.text()).not.toContain("after-revoke");
	});

	test("a control frame re-checks the session at once, whatever the throttle", async () => {
		const t = await setup({ revalidateMs: 60_000 });
		const id = await create(t);
		const client = await t.connect(id);
		await client.frame("hello");
		const session = t.sessionOf(t.cookie);
		if (!session) throw new Error("expected a session");
		t.auth.revoke(session.id);
		client.json({ t: "takeover" });
		expect(await client.closed).toBe(4401);
	});

	test("typing re-checks the session and records activity at most once a second, not per frame", async () => {
		const t = await setup({ revalidateMs: 60_000 });
		const id = await create(t);
		const client = await t.connect(id);
		await client.frame("hello");
		const validate = vi.spyOn(t.auth, "validate");
		const seen = vi.spyOn(t.registry, "seen");
		for (let i = 0; i < 50; i++) client.send("x");
		client.json({ t: "ping" });
		await client.frame("pong");
		expect(validate.mock.calls.length).toBeLessThanOrEqual(1);
		expect(seen.mock.calls.length).toBeLessThanOrEqual(1);
		t.clock.now += 1001;
		client.send("y");
		client.json({ t: "ping" });
		await vi.waitFor(() =>
			expect(client.frames.filter((f) => f.t === "pong")).toHaveLength(2),
		);
		expect(validate.mock.calls.length).toBeLessThanOrEqual(3);
		expect(seen.mock.calls.length).toBeGreaterThanOrEqual(2);
		expect(seen.mock.calls.length).toBeLessThanOrEqual(3);
		// Input seen inside the window still reaches lastActivityAt on the next recorded frame.
		expect(seen.mock.calls.some((call) => call[2] === true)).toBe(true);
	});

	test("more than 4 MiB of frames waiting for the attach closes the socket with 1009", async () => {
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const spy = spyDriver(() => gate);
		const t = await setup({ wrap: spy.wrap });
		const id = await create(t);
		const client = await t.connect(id);
		const chunk = Buffer.alloc(1_000_000, 0x61);
		for (let i = 0; i < 5; i++) client.send(chunk);
		expect(await client.closed).toBe(1009);
		release();
		// Nothing of it reached a shell.
		expect(spy.attachments.flatMap((a) => a.writes)).toEqual([]);
	});

	test("a socket that sends no frame for 90 s is closed with 1001, a ping keeps it, any role", async () => {
		const t = await setup();
		const id = await create(t);
		const control = await t.connect(id);
		const mirror = await t.connect(id, { device: phone, mode: "mirror" });
		const kept = await t.connect(id, { device: device(1), mode: "mirror" });
		await control.frame("hello");
		await mirror.frame("hello");
		await kept.frame("hello");
		t.clock.now += 60_000;
		kept.json({ t: "ping" });
		await kept.frame("pong");
		t.clock.now += 60_000;
		expect(await control.closed).toBe(1001);
		expect(await mirror.closed).toBe(1001);
		expect(kept.ws.readyState).toBe(WebSocket.OPEN);
		// The idle controller's place is free again.
		expect(t.registry.get(id)?.controller).toBeNull();
	});

	test("a frame over 1 MiB closes the socket", async () => {
		const t = await setup();
		const id = await create(t);
		const client = await t.connect(id);
		await client.frame("hello");
		client.send(new Uint8Array(1024 * 1024 + 1));
		// 1009 (too big) from the server's close frame, or 1006 when the reset beats it.
		expect([1006, 1009]).toContain(await client.closed);
		await vi.waitFor(() => expect(t.registry.get(id)?.controller).toBeNull());
	});

	test("the 9th attachment is 4429", async () => {
		const t = await setup();
		const id = await create(t);
		const clients: Client[] = [];
		for (let n = 1; n <= MAX_ATTACHMENTS; n++) {
			const c = await t.connect(id, { device: device(n), mode: "mirror" });
			await c.frame("hello");
			clients.push(c);
		}
		const ninth = await t.connect(id, { device: device(9), mode: "mirror" });
		expect(await ninth.closed).toBe(TERMINAL_CLOSE.TOO_MANY_ATTACHMENTS);
		// The same device reconnecting is not a 9th one.
		const again = await t.connect(id, { device: device(1), mode: "mirror" });
		await again.frame("hello");
	});

	test("a malformed text frame gets an error frame and the socket stays open", async () => {
		const t = await setup();
		const id = await create(t);
		const client = await t.connect(id);
		await client.frame("hello");
		client.sendText("not json");
		client.json({ t: "resize", cols: -1, rows: 5 });
		client.json({ t: "nope" });
		await vi.waitFor(() =>
			expect(client.frames.filter((f) => f.t === "error")).toHaveLength(3),
		);
		client.json({ t: "ping" });
		await client.frame("pong");
	});
});

describe("terminal websocket: sessions", () => {
	test("hello, typing, resize and output", async () => {
		const t = await setup();
		const id = await create(t);
		const client = await t.connect(id);
		const hello = await client.frame("hello");
		expect(hello).toMatchObject({
			sessionId: id,
			role: "controller",
			replay: { gapMs: null },
			session: { id, controller: { device: desktop } },
		});
		client.send("echo sum-$((20+22))\n");
		await client.output("sum-42");
		client.json({ t: "resize", cols: 133, rows: 41 });
		client.send("stty size\n");
		await client.output("41 133");
		client.json({ t: "ping" });
		await client.frame("pong");
	});

	test("redraw attaches a fresh client on the same socket, answers redrawn first, keeps the role and the screen", async () => {
		const spy = spyDriver();
		const t = await setup({ wrap: spy.wrap });
		const id = await create(t);
		const client = await t.connect(id);
		await client.frame("hello");
		client.send("echo before-$((20+22))\n");
		await client.output("before-42");
		const seen = client.chunks.length;
		client.json({ t: "redraw" });
		await client.frame("redrawn");
		await vi.waitFor(() => expect(spy.attachments).toHaveLength(2));
		expect(spy.attachments[0]?.closed).toBe(true);
		expect(spy.attachments[1]?.mode).toBe("control");
		// The screen comes again behind the marker, and typing still works: this device is still the controller.
		await vi.waitFor(() => expect(client.chunks.length).toBeGreaterThan(seen));
		client.send("echo after-$((1+1))\n");
		await client.output("after-2");
		expect(t.registry.get(id)?.controller?.device).toEqual(desktop);
	});

	test("a burst of redraws is answered, but costs one attach more than the first", async () => {
		const spy = spyDriver();
		const t = await setup({ wrap: spy.wrap });
		const id = await create(t);
		const client = await t.connect(id);
		await client.frame("hello");
		for (let i = 0; i < 5; i++) client.json({ t: "redraw" });
		await vi.waitFor(
			() =>
				expect(client.frames.filter((f) => f.t === "redrawn")).toHaveLength(2),
			{ timeout: 4000 },
		);
		client.json({ t: "ping" });
		await client.frame("pong");
		expect(client.frames.filter((f) => f.t === "redrawn")).toHaveLength(2);
		expect(spy.attachments).toHaveLength(3);
	});

	test("a mirror's redraw gives a mirror again: its input still reaches no PTY", async () => {
		const spy = spyDriver();
		const t = await setup({ wrap: spy.wrap });
		const id = await create(t);
		const control = await t.connect(id);
		await control.frame("hello");
		const mirror = await t.connect(id, { device: phone, mode: "mirror" });
		expect((await mirror.frame("hello")).role).toBe("mirror");
		mirror.json({ t: "redraw" });
		await mirror.frame("redrawn");
		await vi.waitFor(() => expect(spy.attachments).toHaveLength(3));
		expect(spy.attachments[2]?.mode).toBe("mirror");
		mirror.send("echo from-mirror\n");
		mirror.json({ t: "ping" });
		await mirror.frame("pong");
		expect(spy.attachments[2]?.writes).toEqual([]);
		expect(t.registry.get(id)?.controller?.device).toEqual(desktop);
	});

	test("a redraw right behind a takeover ends as the controller, and typing reaches the new client", async () => {
		const spy = spyDriver();
		const t = await setup({ wrap: spy.wrap });
		const id = await create(t);
		const control = await t.connect(id);
		await control.frame("hello");
		const phoneSocket = await t.connect(id, { device: phone, mode: "mirror" });
		await phoneSocket.frame("hello");
		phoneSocket.json({ t: "takeover" });
		phoneSocket.json({ t: "redraw" });
		await phoneSocket.frame("redrawn");
		await vi.waitFor(() =>
			expect(t.registry.get(id)?.controller?.device).toEqual(phone),
		);
		const last = () => spy.attachments.at(-1);
		await vi.waitFor(() => expect(last()?.mode).toBe("control"));
		phoneSocket.send("echo after-takeover-$((2+2))\n");
		await phoneSocket.output("after-takeover-4");
	});

	test("an attach that waits for another sign-in says so before the hello, and when it has stopped", async () => {
		let release = () => {};
		const t = await setup({
			wrap: (inner) => ({
				...inner,
				async attach(id, opts) {
					opts.waiting?.(true);
					await new Promise<void>((resolve) => {
						release = resolve;
					});
					opts.waiting?.(false);
					return inner.attach(id, opts);
				},
			}),
		});
		const socket = await t.connect(await create(t));
		expect(await socket.frame("waiting")).toEqual({ t: "waiting", on: true });
		release();
		await socket.frame("hello");
		expect(socket.frames.filter((f) => f.t === "waiting")).toEqual([
			{ t: "waiting", on: true },
			{ t: "waiting", on: false },
		]);
	});

	test("an attach that still waits when its socket closes is told to leave", async () => {
		let waiting: AbortSignal | undefined;
		const logs: string[] = [];
		const t = await setup({
			logs,
			wrap: (inner) => ({
				...inner,
				attach(_id, opts) {
					waiting = opts.signal;
					return new Promise((_, reject) =>
						opts.signal?.addEventListener("abort", () =>
							reject(opts.signal?.reason),
						),
					);
				},
			}),
		});
		const socket = await t.connect(await create(t));
		await vi.waitFor(() => expect(waiting).toBeDefined());
		expect(waiting?.aborted).toBe(false);
		socket.ws.close();
		await vi.waitFor(() => expect(waiting?.aborted).toBe(true));
		expect(logs.join("")).not.toContain("terminal attach failed");
	});

	test("a mirror sees the output, and its input and resize never reach a PTY: the server drops them", async () => {
		const spy = spyDriver();
		const t = await setup({ wrap: spy.wrap });
		const id = await create(t);
		const control = await t.connect(id);
		await control.frame("hello");
		const mirror = await t.connect(id, { device: phone, mode: "mirror" });
		expect((await mirror.frame("hello")).role).toBe("mirror");
		mirror.send("echo from-mirror\n");
		mirror.json({ t: "resize", cols: 20, rows: 5 });
		mirror.json({ t: "ping" });
		await mirror.frame("pong");
		control.send("echo from-control-$((1+1))\n");
		control.json({ t: "resize", cols: 90, rows: 33 });
		await mirror.output("from-control-2");
		await vi.waitFor(() =>
			expect(
				spy.attachments.find((a) => a.mode === "control")?.resizes,
			).toEqual([[90, 33]]),
		);
		const text = (a: SpyAttachment | undefined) =>
			Buffer.concat(a?.writes ?? []).toString();
		const controlAttachment = spy.attachments.find((a) => a.mode === "control");
		const mirrorAttachments = spy.attachments.filter(
			(a) => a.mode === "mirror",
		);
		expect(mirrorAttachments).toHaveLength(1);
		expect(text(controlAttachment)).toContain("from-control-");
		expect(text(controlAttachment)).not.toContain("from-mirror");
		for (const a of mirrorAttachments) {
			expect(a.writes).toEqual([]);
			expect(a.resizes).toEqual([]);
		}
		expect(control.text()).not.toContain("from-mirror");
	});

	test("a demoted controller's input and resize are dropped, too", async () => {
		const spy = spyDriver();
		const t = await setup({ wrap: spy.wrap });
		const id = await create(t);
		const a = await t.connect(id);
		await a.frame("hello");
		const b = await t.connect(id, { device: phone, mode: "mirror" });
		await b.frame("hello");
		b.json({ t: "takeover" });
		await a.frame("moved");
		a.send("echo demoted-typing\n");
		a.json({ t: "resize", cols: 11, rows: 7 });
		a.json({ t: "ping" });
		await vi.waitFor(() =>
			expect(a.frames.filter((f) => f.t === "pong")).toHaveLength(1),
		);
		for (const attachment of spy.attachments.slice(1)) {
			if (attachment.mode === "mirror") {
				expect(attachment.writes).toEqual([]);
				expect(attachment.resizes).toEqual([]);
			}
		}
		expect(spy.attachments.flatMap((x) => x.writes).join("")).not.toContain(
			"demoted-typing",
		);
	});

	test("asking for control while someone has it gives a mirror", async () => {
		const t = await setup();
		const id = await create(t);
		const first = await t.connect(id);
		await first.frame("hello");
		const second = await t.connect(id, { device: phone });
		expect((await second.frame("hello")).role).toBe("mirror");
	});

	test("takeover: the mirror becomes controller, the old one is demoted and told, and it is audited", async () => {
		const t = await setup();
		const id = await create(t);
		const a = await t.connect(id);
		await a.frame("hello");
		const b = await t.connect(id, { device: phone, mode: "mirror" });
		await b.frame("hello");

		b.json({ t: "takeover" });
		const role = await vi.waitFor(async () => {
			const frame = b.frames.find((f) => f.t === "role");
			if (!frame) throw new Error("no role frame yet");
			return frame;
		});
		expect(role).toMatchObject({
			role: "controller",
			session: { controller: { device: phone } },
		});
		expect(await a.frame("role")).toMatchObject({ role: "mirror" });
		expect(await a.frame("moved")).toMatchObject({ to: phone });
		expect(t.auditActions()).toContain("terminal.takeover");

		// The new controller types; the old one no longer can.
		a.send("echo from-old-$((1+1))\n");
		b.send("echo from-new-$((1+1))\n");
		await a.output("from-new-2");
		await b.output("from-new-2");
		expect(b.text()).not.toContain("from-old-2");

		// The old controller can take it back.
		a.json({ t: "takeover" });
		await vi.waitFor(async () =>
			expect(t.registry.get(id)?.controller?.device.id).toBe(desktop.id),
		);
		expect(await b.frame("moved")).toMatchObject({ to: desktop });
	});

	test("stepping down makes the controller a mirror, and another device can take over", async () => {
		const t = await setup();
		const id = await create(t);
		const a = await t.connect(id);
		await a.frame("hello");
		a.json({ t: "mirror" });
		await a.frame("role");
		expect(t.registry.get(id)?.controller).toBeNull();
		a.send("echo nope-$((1+1))\n");
		const b = await t.connect(id, { device: phone });
		expect((await b.frame("hello")).role).toBe("controller");
		b.send("echo yes-$((1+1))\n");
		await a.output("yes-2");
		expect(a.text()).not.toContain("nope-2");
	});

	test("a controller silent for 60 s is demoted and the session can be taken over", async () => {
		const t = await setup();
		const id = await create(t);
		const a = await t.connect(id);
		await a.frame("hello");
		t.clock.now += 61_000;
		t.registry.sweep();
		expect(await a.frame("role")).toMatchObject({ role: "mirror" });
		expect(t.registry.get(id)?.controller).toBeNull();
		const b = await t.connect(id, { device: phone });
		expect((await b.frame("hello")).role).toBe("controller");
	});

	test("a ping keeps the controller alive", async () => {
		const t = await setup();
		const id = await create(t);
		const a = await t.connect(id);
		await a.frame("hello");
		t.clock.now += 40_000;
		a.json({ t: "ping" });
		await a.frame("pong");
		t.clock.now += 40_000;
		t.registry.sweep();
		expect(t.registry.get(id)?.controller?.device.id).toBe(desktop.id);
	});

	test("detach leaves the session running and frees the device", async () => {
		const t = await setup();
		const id = await create(t);
		const a = await t.connect(id);
		await a.frame("hello");
		a.json({ t: "detach" });
		expect(await a.closed).toBe(TERMINAL_CLOSE.DETACHED);
		expect(t.registry.get(id)?.controller).toBeNull();
		expect(t.registry.get(id)?.state).toBe("running");
	});

	test("closing the socket detaches; the session lives on and a new socket sees the output", async () => {
		const t = await setup();
		const id = await create(t);
		const a = await t.connect(id);
		await a.frame("hello");
		a.send("echo before-drop-$((20+22))\n");
		await a.output("before-drop-42");
		a.ws.terminate();
		await a.closed;
		await vi.waitFor(async () =>
			expect(t.registry.get(id)?.controller).toBeNull(),
		);
		const b = await t.connect(id);
		const hello = await b.frame("hello");
		expect(hello.replay.gapMs).toEqual(expect.any(Number));
		await b.output("before-drop-42");
	});

	test("reconnecting resyncs: a new hello, the screen once, and the dropped socket is superseded", async () => {
		const t = await setup();
		const id = await create(t);
		const first = await t.connect(id);
		await first.frame("hello");
		first.send("echo mark-$((1+2))\n");
		await first.output("mark-3");

		// The same device again while the first socket is still open (a half-open connection).
		const second = await t.connect(id);
		await second.frame("hello");
		await second.output("mark-3");
		expect(await first.closed).toBe(TERMINAL_CLOSE.REPLACED);
		await vi.waitFor(() =>
			expect(second.text().match(/mark-3/g)).toHaveLength(1),
		);
		// The old socket's cleanup did not detach the new one.
		expect(t.registry.get(id)?.controller?.device.id).toBe(desktop.id);
		second.send("echo more-$((1+2))\n");
		await second.output("more-3");
		expect(second.text().match(/mark-3/g)).toHaveLength(1);
	});

	test("killing the session closes every socket with 4410", async () => {
		const t = await setup();
		const id = await create(t);
		const a = await t.connect(id);
		const b = await t.connect(id, { device: phone, mode: "mirror" });
		await a.frame("hello");
		await b.frame("hello");
		await t.registry.kill(id);
		expect(await a.closed).toBe(TERMINAL_CLOSE.ENDED);
		expect(await b.closed).toBe(TERMINAL_CLOSE.ENDED);
		expect(await a.reason).toBe(TERMINAL_GONE.killed);
		expect(await b.reason).toBe(TERMINAL_GONE.killed);
		// a device that comes back later is told the same; an id neod never had is not
		const late = await t.connect(id);
		expect(await late.closed).toBe(TERMINAL_CLOSE.NO_SESSION);
		expect(await late.reason).toBe(TERMINAL_GONE.killed);
		const never = await t.connect("zzzzzzzzzz");
		expect(await never.closed).toBe(TERMINAL_CLOSE.NO_SESSION);
		expect(await never.reason).toBe("no_session");
	});

	test("the shell exiting ends the session: exit frame, then 4410", async () => {
		const t = await setup();
		const id = await create(t);
		const a = await t.connect(id);
		await a.frame("hello");
		// The registry only ends a session that is older than the moment it asked the host.
		t.clock.now += 1000;
		a.send("exit 3\n");
		expect(await a.frame("exit")).toMatchObject({ code: 3 });
		expect(await a.closed).toBe(TERMINAL_CLOSE.ENDED);
		expect(await a.reason).toBe("session ended");
		expect(t.registry.get(id)?.state).toBe("ended");
	});

	test("a PTY that exits while the session lives closes with 1011 and no exit frame, so the client reconnects", async () => {
		const spy = spyDriver();
		const t = await setup({ wrap: spy.wrap });
		const id = await create(t);
		const a = await t.connect(id);
		await a.frame("hello");
		await vi.waitFor(() => expect(spy.attachments).toHaveLength(1));
		// tmux detach-client / an ssh drop: the client program ends, the session does not.
		t.clock.now += 1000;
		spy.attachments[0]?.exit(0);
		expect(await a.closed).toBe(1011);
		expect(a.frames.map((f) => f.t)).not.toContain("exit");
		expect(t.registry.get(id)?.state).toBe("running");
		expect(t.registry.get(id)?.controller).toBeNull();
		// A new socket attaches again.
		const again = await t.connect(id);
		expect((await again.frame("hello")).role).toBe("controller");
	});

	// 255 is ssh's own status. The host's session is on this computer: nothing to say about a line there.
	test("ssh's own exit on a machine says lost before the look, the host's does not", async () => {
		const spy = spyDriver();
		const t = await setup({ wrap: spy.wrap });
		const vm = (await t.registry.create({ target: "dev-box" })).id;
		cleanup.push(() => t.host.terminal.kill(vm));
		for (const [id, lost] of [
			[vm, true],
			[await create(t), false],
		] as const) {
			const a = await t.connect(id);
			await a.frame("hello");
			t.clock.now += 1000;
			spy.attachments.at(-1)?.exit(255);
			expect(await a.closed).toBe(1011);
			expect(a.frames.some((f) => f.t === "lost")).toBe(lost);
		}
	});

	test("an exit status that came from a saved server has it asked without waiting; a broken line does not", async () => {
		const spy = spyDriver();
		const t = await setup({
			wrap: (driver) => anyServer(spy.wrap(driver)),
		});
		const target = "srv-0000abcd";
		const id = (await t.registry.create({ target })).id;
		cleanup.push(() => t.host.terminal.kill(id));
		const asked = vi.spyOn(t.registry, "askAgain");
		for (const code of [255, 1]) {
			const a = await t.connect(id);
			await a.frame("hello");
			asked.mockClear();
			spy.attachments.at(-1)?.exit(code);
			await a.closed;
			expect(asked.mock.calls).toEqual(code === 255 ? [] : [[target]]);
		}
	});

	test("a client of a silent saved server that goes on running has the server asked", async () => {
		const t = await setup({ silentAskMs: 30, wrap: anyServer });
		const target = "srv-0000abcd";
		const id = (await t.registry.create({ target })).id;
		cleanup.push(() => t.host.terminal.kill(id));
		const get = t.registry.get.bind(t.registry);
		vi.spyOn(t.registry, "get").mockImplementation((wanted) => {
			const session = get(wanted);
			return (
				session && {
					...session,
					answering: { state: "silent", retrySeconds: 600 },
				}
			);
		});
		const asked = vi.spyOn(t.registry, "askAgain");
		const a = await t.connect(id);
		await a.frame("hello");
		await vi.waitFor(() => expect(asked).toHaveBeenCalledWith(target));
	});

	test("typing into a session of a saved server is told to Claude Code's service, to try an away server now", async () => {
		const spy = spyDriver();
		const wake = vi.spyOn(ClaudeServers.prototype, "wake");
		cleanup.push(() => wake.mockRestore());
		const t = await setup({
			features: ["home", "terminal", "terminal.servers"],
			wrap: (driver) => anyServer(spy.wrap(driver)),
		});
		const target = "srv-0000abcd";
		const id = (await t.registry.create({ target })).id;
		cleanup.push(() => t.host.terminal.kill(id));
		const a = await t.connect(id);
		await a.frame("hello");
		expect(wake).not.toHaveBeenCalled();
		a.send("ls\n");
		await vi.waitFor(() => expect(wake).toHaveBeenCalledWith(target, "press"));
		// a session of this computer is nobody's saved server
		wake.mockClear();
		const local = await t.connect(await create(t));
		await local.frame("hello");
		local.send("ls\n");
		await vi.waitFor(() =>
			expect(spy.attachments.at(-1)?.writes).toHaveLength(1),
		);
		expect(wake).not.toHaveBeenCalled();
	});

	test("a newer socket of the same device replaces the older one with 4409 and stays open: no flapping", async () => {
		const t = await setup();
		const id = await create(t);
		const first = await t.connect(id);
		await first.frame("hello");
		const second = await t.connect(id);
		await second.frame("hello");
		expect(await first.closed).toBe(4409);
		let secondClosed = false;
		void second.closed.then(() => {
			secondClosed = true;
		});
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(secondClosed).toBe(false);
		expect(second.ws.readyState).toBe(WebSocket.OPEN);
		expect(t.registry.get(id)?.controller?.device.id).toBe(desktop.id);
		// The replaced socket sent nothing but its close: a third socket of another device is a mirror.
		const mirror = await t.connect(id, { device: phone });
		expect((await mirror.frame("hello")).role).toBe("mirror");
	});

	test("a forced detach closes that device's socket with 4408", async () => {
		const t = await setup();
		const id = await create(t);
		const a = await t.connect(id);
		const b = await t.connect(id, { device: phone, mode: "mirror" });
		await a.frame("hello");
		await b.frame("hello");
		t.registry.detach(id, phone.id);
		expect(await b.closed).toBe(TERMINAL_CLOSE.DETACHED);
		expect(TERMINAL_CLOSE.DETACHED).toBe(4408);
		expect(t.registry.get(id)?.controller?.device.id).toBe(desktop.id);
	});

	test("closing the app closes the sockets and the ptys", async () => {
		const t = await setup();
		const id = await create(t);
		const a = await t.connect(id);
		await a.frame("hello");
		await t.app.close();
		expect(await a.closed).toEqual(expect.any(Number));
	});

	test("nothing typed or printed reaches the log or the audit table", async () => {
		const logs: string[] = [];
		const t = await setup({ logs });
		const id = await create(t);
		const a = await t.connect(id);
		await a.frame("hello");
		a.send("echo TOP-SECRET-$((20+22))\n");
		await a.output("TOP-SECRET-42");
		a.json({ t: "nope" });
		a.ws.terminate();
		await a.closed;
		const dump = JSON.stringify(t.db.select().from(audit).all());
		expect(dump).not.toContain("TOP-SECRET");
		expect(logs.join("\n")).not.toContain("TOP-SECRET");
		expect(logs.join("\n")).not.toContain(t.cookie.split("=")[1] as string);
	});

	test("session type from the hello is a TerminalSession", async () => {
		const t = await setup();
		const id = await create(t);
		const a = await t.connect(id);
		const hello = await a.frame("hello");
		const session: TerminalSession = hello.session;
		expect(session.state).toBe("running");
	});
});

describe("terminal websocket: clipboard", () => {
	// `printf` prints the escape for real; the typed text itself holds backslashes, not ESC.
	const copyCommand = (text: string, end = "\\007") =>
		`printf '\\033]52;c;${Buffer.from(text).toString("base64")}${end}'; echo done-${Buffer.from(text).length}\n`;

	test("a copy in the session reaches the controller and a mirror as a clipboard frame, and the stream is untouched", async () => {
		const t = await setup();
		const id = await create(t);
		const a = await t.connect(id);
		await a.frame("hello");
		const b = await t.connect(id, { device: phone, mode: "mirror" });
		await b.frame("hello");

		a.send(copyCommand("hello clipboard"));
		await a.output("done-15");
		for (const client of [a, b]) {
			const frame = await client.frame("clipboard");
			expect(frame).toMatchObject({
				t: "clipboard",
				entry: { id: 1, text: "hello clipboard", bytes: 15 },
			});
		}
		// Forwarded as it came: the browser's terminal still sees the OSC 52.
		await b.output("done-15");
		expect(a.text()).toContain("\x1b]52;c;aGVsbG8gY2xpcGJvYXJk\x07");
		expect(b.text()).toContain("\x1b]52;c;aGVsbG8gY2xpcGJvYXJk\x07");
		expect(t.registry.clipboard.history(id).entries).toHaveLength(1);
	});

	test("the history comes right after the hello, on attach and reconnect, for a mirror too", async () => {
		const t = await setup();
		const id = await create(t);
		const a = await t.connect(id);
		const early = await a.frame("clipboard-history");
		expect(early.history).toEqual({ entries: [], dropped: 0 });
		a.send(copyCommand("one"));
		a.send(copyCommand("two"));
		await a.output("done-3");
		await vi.waitFor(() =>
			expect(t.registry.clipboard.history(id).entries).toHaveLength(2),
		);

		for (const [device_, mode] of [
			[phone, "mirror"],
			[desktop, "controller"],
		] as const) {
			const next = await t.connect(id, { device: device_, mode });
			const history = await next.frame("clipboard-history");
			expect(history.history.entries.map((e) => e.text)).toEqual([
				"one",
				"two",
			]);
			// Straight behind the hello.
			expect(next.frames.map((f) => f.t).slice(0, 2)).toEqual([
				"hello",
				"clipboard-history",
			]);
		}
	});

	test("a read query is neither stored nor answered", async () => {
		const spy = spyDriver();
		const t = await setup({ wrap: spy.wrap });
		const id = await create(t);
		const a = await t.connect(id);
		await a.frame("hello");
		const query =
			"printf '\\033]52;c;?\\007'; printf '\\033]52;;?\\033\\\\'; echo query-done\n";
		a.send(query);
		await a.output("query-done");
		expect(t.registry.clipboard.history(id)).toEqual({
			entries: [],
			dropped: 0,
		});
		expect(a.frames.some((f) => f.t === "clipboard")).toBe(false);
		// Nothing was written to the program but what the controller typed.
		const control = spy.attachments.find((s) => s.mode === "control");
		expect(Buffer.concat(control?.writes ?? []).toString()).toBe(query);
	});

	test("clearing the history tells every device", async () => {
		const t = await setup();
		const id = await create(t);
		const a = await t.connect(id);
		const b = await t.connect(id, { device: phone, mode: "mirror" });
		await Promise.all([a.frame("hello"), b.frame("hello")]);
		t.registry.clipboard.add(id, "x");
		await b.frame("clipboard");
		t.registry.clipboard.clear(id);
		await a.frame("clipboard-cleared");
		await b.frame("clipboard-cleared");
	});

	test("the history goes with the session", async () => {
		const t = await setup();
		const id = await create(t);
		const a = await t.connect(id);
		await a.frame("hello");
		t.registry.clipboard.add(id, "gone soon");
		await t.registry.kill(id);
		expect(await a.closed).toBe(TERMINAL_CLOSE.ENDED);
		expect(t.registry.clipboard.history(id).entries).toEqual([]);
	});

	test("a copy is not logged, not audited and not in the database", async () => {
		const logs: string[] = [];
		const t = await setup({ logs });
		const id = await create(t);
		const a = await t.connect(id);
		await a.frame("hello");
		const before = t.auditActions().length;
		a.send(copyCommand("TOP-SECRET-CLIP"));
		await a.frame("clipboard");
		expect(t.auditActions()).toHaveLength(before);
		const tables = t.db.$client
			.prepare("select name from sqlite_master where type = 'table'")
			.all() as Array<{ name: string }>;
		for (const { name } of tables) {
			const rows = t.db.$client.prepare(`select * from "${name}"`).all();
			expect(JSON.stringify(rows)).not.toContain("TOP-SECRET-CLIP");
		}
		a.ws.terminate();
		await a.closed;
		expect(logs.join("\n")).not.toContain("TOP-SECRET-CLIP");
		expect(logs.join("\n")).not.toContain(
			Buffer.from("TOP-SECRET-CLIP").toString("base64"),
		);
	});
});
