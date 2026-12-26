import { randomBytes, randomUUID } from "node:crypto";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { get as httpGet, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost } from "@neo/host";
import {
	CONSOLE_CLOSE,
	FeatureId,
	type GatewayRoute,
	type Network,
	NOTES_CLOSE,
	OTHER_NETWORK,
	refusalMessage,
	TERMINAL_CLOSE,
} from "@neo/shared";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import WebSocket from "ws";
import { sessionOn } from "../test/signin.js";
import {
	APP_IDS,
	type Level,
	type Policy,
	SIGNIN_DEFAULTS,
	writePolicy,
} from "./access/policy.js";
import { createApp } from "./app.js";
import { createAuth } from "./auth/sessions.js";
import { issueSetupToken } from "./auth/setup-token.js";
import { MOCK_BOX_ID } from "./boxes/mock.js";
import { runMigrations } from "./db/migrate.js";
import { openDb } from "./db/open.js";
import { job as jobTable } from "./db/schema.js";
import { ServiceGrants } from "./desktop/grants.js";
import { appRouter } from "./routers/index.js";
import type { VsCodeService } from "./vscode/service.js";

// Whatever is open follows the policy: every subscription and every socket route of the real router is opened from a
// network at full, the policy is changed, and each is expected to go on or to end.

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const T0 = 1_800_000_000_000;
const PEER = "x-test-peer";
const ADDRESS: Record<Network, string> = {
	lan: "127.0.0.1",
	tailscale: "100.101.102.103",
	internet: "203.0.113.5",
};
const MACHINE = "dev-debian-01";
const NAMES = { base: "example.test", sub: "lab" };
const HOST = "notes.lab.example.test";
/** A desktop-only app of the Desktop view. */
const ROUTE: GatewayRoute = {
	id: "aaaaaaaaaaaa",
	label: "notes",
	listener: "internal",
	owner: { kind: "stack", id: "notes" },
	upstream: {
		host: "172.30.1.2",
		port: 80,
		scheme: "http",
		tlsInsecure: false,
	},
	access: { kind: "any" },
	auth: "neo",
	createdAt: 1,
	updatedAt: 1,
};
/** Long enough for a change to have arrived, and for something that wrongly ended to have said so. */
const SETTLE_MS = 700;

/** Every app at `level` on the networks named, full elsewhere. */
function policyAt(level: Level, ...networks: Network[]): Policy {
	const levels = {} as Policy["levels"];
	for (const app of APP_IDS)
		levels[app] = { lan: "full", tailscale: "full", internet: "full" };
	for (const app of APP_IDS)
		for (const network of networks) levels[app][network] = level;
	// the home network's Settings stay full
	levels.settings.lan = "full";
	return {
		levels,
		extraLan: [],
		signin: {
			...structuredClone(SIGNIN_DEFAULTS),
			internet: {
				allowed: true,
				newDevices: "cli",
				idleMinutes: 10,
				maxHours: 12,
				passkeyOnly: false,
			},
		},
	};
}
const FULL = policyAt("full");

/** Subscriptions that look, and so go on while their app is at view. */
const GOES_ON_AT_VIEW = [
	"activity.hardware.live",
	"activity.live",
	"assistant.watch",
	"attention.watch",
	"boxes.watch",
	"connectivity.watch",
	"docker.logs.stream",
	"drop.watch",
	"jobs.logTail",
	"jobs.watch",
	"machines.statsLive",
	"machines.watch",
	"metrics.live",
	"netflows.live",
	"network.gateway.watch",
	"notes.db.todosChanged",
	"notes.db.watch",
	"processes.live",
	"processes.overview",
	"stacks.watch",
	"terminal.events",
	"terminal.sessions.watch",
];
/** Subscriptions that show what a shell shows: full access only. */
const ENDS_AT_VIEW = [
	"terminal.claude.approvals.watch",
	"terminal.claude.watch",
];
/** Open to every signed-in session, whatever the levels say. */
const NOT_BY_LEVEL = ["access.watch", "approvals.watch"];
/** Subscriptions this world has nothing to open with; each is held by the same middleware as the others. */
const NOTHING_TO_OPEN: Record<string, string> = {
	"drop.rooms.watch": "a room needs a published name",
	"terminal.claude.lane": "a lane needs a running agent conversation",
};
/** The subscriptions that also answer for a second box: opened once more for it, and judged as for this server. */
const OF_A_BOX: Record<string, Record<string, unknown>> = {
	"activity.hardware.live": { box: MOCK_BOX_ID },
	"activity.live": { box: MOCK_BOX_ID },
	"processes.overview": { view: "processes", box: MOCK_BOX_ID },
};
const ofABox = (path: string) => `${path} of a box`;
const BOX_SUBS = Object.keys(OF_A_BOX).map(ofABox);
/** VS Code on this host, a desktop-only route that is a shell. */
const CODE: GatewayRoute = {
	...ROUTE,
	id: "bbbbbbbbbbbb",
	label: "code-neo",
	owner: { kind: "vscode", id: "host" },
};
const SOCKETS = [
	"/trpc",
	"/ws/console/:name",
	"/ws/notes/:id",
	"/ws/terminal/:sessionId",
];

interface Sub {
	/** The sentence it ended with, once it did. */
	error: () => string | undefined;
	started: () => boolean;
	stopped: () => boolean;
	data: () => unknown[];
}
interface Sock {
	ws: WebSocket;
	closed: () => number | undefined;
	texts: () => string[];
}

async function world() {
	const home = mkdtempSync(join(tmpdir(), "neo-follow-"));
	const exports = join(home, "exports");
	const staging = join(home, "staging");
	for (const dir of ["stacks", "state", "exports", "staging", "web"])
		mkdirSync(join(home, dir));
	const key = randomBytes(32);
	writeFileSync(join(home, "secret.key"), key.toString("hex"), { mode: 0o600 });
	writeFileSync(join(home, "web", "index.html"), "<html></html>");
	// far more than what a connection that is not read can take in
	writeFileSync(join(exports, "big.qcow2"), Buffer.alloc(64 * 1024 * 1024));
	vi.stubEnv("NEO_HOST", "mock");
	vi.stubEnv("NEO_DB", join(home, "neo.db"));
	vi.stubEnv("NEO_SECRET_KEY", join(home, "secret.key"));
	vi.stubEnv("NEO_STACKS_ROOT", join(home, "stacks"));
	vi.stubEnv("NEO_STACKS_STATE", join(home, "state"));
	vi.stubEnv("NEO_RESTIC_CACHE", join(home, "restic-cache"));
	vi.stubEnv("NEO_RESTORED_DIR", join(home, "restored"));
	vi.stubGlobal("fetch", () =>
		Promise.reject(new Error("no outside connection in this test")),
	);
	const db = openDb(join(home, "neo.db"));
	runMigrations(db);
	const auth = createAuth(db, { now: () => T0, dataKey: key });
	const socketRoutes: string[] = [];
	const onInit = (message: unknown) => {
		const { fastify } = message as { fastify: FastifyInstance };
		fastify.addHook("onRoute", (route) => {
			if ((route as { websocket?: boolean }).websocket === true)
				socketRoutes.push(route.url);
		});
	};
	subscribe("fastify.initialization", onInit);
	const grants = new ServiceGrants({
		clock: () => T0,
		routes: () => [ROUTE, CODE],
		names: () => NAMES,
		isLive: (id) => auth.isActive(id),
		db,
	});
	let now = T0;
	/** Stands in for the VS Code servers: what is asked to be cut is looked at. */
	const vscode = { cut: vi.fn(), cutWhere: vi.fn() };
	const app = await createApp({
		db,
		auth,
		dataKey: key,
		host: createHost({ NEO_HOST: "mock" }),
		clock: () => now,
		services: {
			serviceGrants: grants,
			vscode: vscode as unknown as VsCodeService,
		},
		terminal: {
			peerAddress: (request: IncomingMessage) =>
				String(request.headers[PEER] ?? ADDRESS.lan),
		},
		exports: { dir: exports, stagingDir: staging },
		storage: { mountRoot: join(home, "nas") },
		memory: { dir: join(home, "memory") },
		// a second box: the mock one, with the real agent behind it
		boxes: { mock: { entry: "unused" }, release: "1" },
		config: {
			origins: [ORIGIN],
			features: [...FeatureId.options],
			version: "1",
			cookieSecure: "false",
			webDist: join(home, "web"),
		},
	});
	await app.listen({ port: 0, host: "127.0.0.1" });
	unsubscribe("fastify.initialization", onInit);
	const { port } = app.server.address() as AddressInfo;
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	const set = (policy: Policy) => writePolicy(db, policy, "owner", T0);
	set(FULL);
	/** A connection of its own to the same database: a change as the command makes it, from outside this server. */
	const outside = openDb(join(home, "neo.db"));
	const open: WebSocket[] = [];

	const headersOf = (at: { cookie: string }, from: Network) => ({
		origin: ORIGIN,
		cookie: at.cookie,
		[PEER]: ADDRESS[from],
	});

	/** A browser on `from`: a session of its own and one `/trpc` socket. */
	async function browser(from: Network) {
		const at = sessionOn(db, from, T0);
		const frames = new Map<number, Array<Record<string, unknown>>>();
		let closed: number | undefined;
		let next = 0;
		const ws = new WebSocket(`ws://127.0.0.1:${port}/trpc`, {
			headers: headersOf(at, from),
		});
		open.push(ws);
		ws.on("message", (raw) => {
			const text = raw.toString();
			if (!text.startsWith("{")) return;
			const frame = JSON.parse(text);
			frames.get(frame.id)?.push(frame);
		});
		ws.on("close", (code) => {
			closed = code;
		});
		await new Promise<void>((resolve, reject) => {
			ws.once("error", reject);
			ws.once("open", () => resolve());
		});
		const sub = (path: string, input?: unknown): Sub => {
			next += 1;
			const mine: Array<Record<string, unknown>> = [];
			frames.set(next, mine);
			ws.send(
				JSON.stringify({
					id: next,
					method: "subscription",
					params: { path, input },
				}),
			);
			const results = () =>
				mine.map((f) => f.result as { type?: string; data?: unknown });
			return {
				error: () =>
					(mine.find((f) => f.error)?.error as { message: string } | undefined)
						?.message,
				started: () => results().some((r) => r?.type === "started"),
				stopped: () => results().some((r) => r?.type === "stopped"),
				data: () =>
					results()
						.filter((r) => r?.type === "data")
						.map((r) => r.data),
			};
		};
		const post = async (path: string, input: unknown) => {
			const res = await app.inject({
				method: "POST",
				url: `/trpc/${path}`,
				headers: {
					...headersOf(at, from),
					"x-neo-csrf": at.csrf,
					"content-type": "application/json",
				},
				payload: JSON.stringify(input),
			});
			expect(res.statusCode, `${path}: ${res.body}`).toBe(200);
			return res.json().result.data;
		};
		const socket = async (url: string): Promise<Sock> => {
			const texts: string[] = [];
			let code: number | undefined;
			const one = new WebSocket(`ws://127.0.0.1:${port}${url}`, {
				headers: headersOf(at, from),
			});
			open.push(one);
			one.on("message", (data, isBinary) => {
				if (!isBinary) texts.push(data.toString());
			});
			one.on("close", (c) => {
				code = c;
			});
			await new Promise<void>((resolve, reject) => {
				one.once("error", reject);
				one.once("open", () => resolve());
			});
			return { ws: one, closed: () => code, texts: () => texts };
		};
		return { at, sub, post, socket, socketClosed: () => closed };
	}

	// what the subscriptions and sockets are about
	const seed = await browser("lan");
	const session = (
		await seed.post("terminal.sessions.create", { target: "host" })
	).id as string;
	const note = (
		await seed.post("notes.create", {
			parentId: null,
			kind: "page",
			title: "Page",
		})
	).id as string;
	const database = (
		await seed.post("notes.db.create", {
			parentId: null,
			title: "Table",
			template: "todo",
		})
	).id as string;
	// a deploy that goes on for as long as the test: its watchers have something to wait for
	const job = "followjob001";
	db.insert(jobTable)
		.values({
			id: job,
			kind: "stack.deploy",
			state: "running",
			createdAt: T0,
			updatedAt: T0,
		})
		.run();

	const INPUT: Record<string, unknown> = {
		"docker.logs.stream": { tail: 50 },
		"jobs.watch": { id: job },
		"jobs.logTail": { id: job, fromLine: 0 },
		"machines.statsLive": { name: MACHINE },
		"notes.db.watch": { id: database, rev: 0 },
		"processes.live": { sort: "cpu" },
		"processes.overview": { view: "processes" },
		"terminal.claude.approvals.watch": { id: session },
		"terminal.claude.lane": {
			id: session,
			sessionId: randomUUID(),
			agentId: "a".repeat(17),
		},
		"terminal.claude.watch": { id: session },
	};
	const subscriptions = Object.entries(
		appRouter._def.procedures as unknown as Record<
			string,
			{ _def: { type: string } }
		>,
	)
		.filter(([, p]) => p._def.type === "subscription")
		.map(([path]) => path)
		.sort();

	return {
		app,
		port,
		set,
		setOutside: (policy: Policy) => writePolicy(outside, policy, "cli", T0 + 1),
		browser,
		headersOf,
		session,
		note,
		job,
		grants,
		vscode,
		later(ms: number) {
			now += ms;
		},
		/** The actions of the refused calls in the audit log, oldest first. */
		refusals: () =>
			db.$client
				.prepare(
					"select action from audit where action like 'access.refused %' order by rowid",
				)
				.pluck()
				.all() as string[],
		INPUT,
		subscriptions,
		socketRoutes,
		/** The terminal and console sockets as a page on `from` opens them. */
		async terminal(b: Awaited<ReturnType<typeof browser>>) {
			const sock = await b.socket(
				`/ws/terminal/${session}?device=${randomUUID()}&label=Laptop&kind=desktop&mode=mirror&cols=80&rows=24`,
			);
			await vi.waitFor(() =>
				expect(sock.texts().join()).toContain('"t":"hello"'),
			);
			return sock;
		},
		async console(b: Awaited<ReturnType<typeof browser>>) {
			const ticket = await b.post("machines.console.ticket", {
				name: MACHINE,
			});
			return b.socket(ticket.url);
		},
		async close() {
			for (const ws of open) ws.terminate();
			await app.close();
			outside.$client.close();
			db.$client.close();
			vi.unstubAllGlobals();
			vi.unstubAllEnvs();
			rmSync(home, { recursive: true, force: true });
		},
	};
}

let t: Awaited<ReturnType<typeof world>>;
beforeAll(async () => {
	t = await world();
}, 60_000);
afterAll(async () => {
	await t?.close();
});

const settle = () => new Promise((resolve) => setTimeout(resolve, SETTLE_MS));

/** Every subscription of the router but those with nothing to open, on one socket, all of them started. */
async function openAll(b: Awaited<ReturnType<typeof t.browser>>) {
	const subs = new Map<string, Sub>();
	for (const path of t.subscriptions)
		if (!(path in NOTHING_TO_OPEN)) subs.set(path, b.sub(path, t.INPUT[path]));
	for (const [path, input] of Object.entries(OF_A_BOX))
		subs.set(ofABox(path), b.sub(path, input));
	await vi.waitFor(
		() => {
			for (const [path, sub] of subs)
				expect(sub.started() || sub.error(), path).toBeTruthy();
		},
		{ timeout: 5000 },
	);
	await settle();
	for (const [path, sub] of subs) expect(sub.error(), path).toBeUndefined();
	return subs;
}
const ended = (subs: Map<string, Sub>) =>
	[...subs].filter(([, s]) => s.error() !== undefined).map(([path]) => path);
const sorted = (paths: string[]) => [...paths].sort();

describe("what is open follows the policy", () => {
	test("every subscription and every socket route is on a list", () => {
		expect(t.subscriptions).toEqual(
			sorted([
				...GOES_ON_AT_VIEW,
				...ENDS_AT_VIEW,
				...NOT_BY_LEVEL,
				...Object.keys(NOTHING_TO_OPEN),
			]),
		);
		expect(sorted([...new Set(t.socketRoutes)])).toEqual(SOCKETS);
	});

	test("a save that changes nothing for a connection leaves it open", async () => {
		t.set(FULL);
		const b = await t.browser("tailscale");
		const subs = await openAll(b);
		const terminal = await t.terminal(b);
		const console = await t.console(b);
		const notes = await b.socket(`/ws/notes/${t.note}`);
		t.set(policyAt("hidden", "internet"));
		await settle();
		expect(ended(subs)).toEqual([]);
		expect([terminal.closed(), console.closed(), notes.closed()]).toEqual([
			undefined,
			undefined,
			undefined,
		]);
		expect(b.socketClosed()).toBeUndefined();
	}, 30_000);

	test("at view, what only looks goes on and what shows a shell ends", async () => {
		t.set(FULL);
		const b = await t.browser("tailscale");
		const lan = await t.browser("lan");
		const subs = await openAll(b);
		const atHome = lan.sub("terminal.claude.watch", { id: t.session });
		const terminal = await t.terminal(b);
		const home = await t.terminal(lan);
		const console = await t.console(b);
		const notes = await b.socket(`/ws/notes/${t.note}`);
		t.set(policyAt("view", "tailscale"));
		await vi.waitFor(
			() => {
				expect(sorted(ended(subs))).toEqual(ENDS_AT_VIEW);
				expect(terminal.closed()).toBe(TERMINAL_CLOSE.FORBIDDEN);
				expect(console.closed()).toBe(CONSOLE_CLOSE.FORBIDDEN);
			},
			{ timeout: 2000 },
		);
		await settle();
		expect(subs.get("terminal.claude.watch")?.error()).toBe(
			refusalMessage("hostTerminal", "tailscale", "full"),
		);
		expect(terminal.texts().join()).toContain(
			refusalMessage("hostTerminal", "tailscale", "view"),
		);
		// a page at view is still there to read, and the socket the subscriptions share was never closed
		expect(notes.closed()).toBeUndefined();
		expect(b.socketClosed()).toBeUndefined();
		// the home network has nothing to notice, and the shell goes on
		expect(atHome.error()).toBeUndefined();
		expect(home.closed()).toBeUndefined();
		const list = lan.sub("terminal.sessions.watch");
		await vi.waitFor(() =>
			expect(JSON.stringify(list.data())).toContain(t.session),
		);
		expect(JSON.stringify(list.data())).not.toContain('"state":"ended"');
	}, 30_000);

	test("at hidden, everything that goes by a level ends, with the sentence", async () => {
		t.set(FULL);
		const b = await t.browser("tailscale");
		const subs = await openAll(b);
		const terminal = await t.terminal(b);
		const console = await t.console(b);
		const notes = await b.socket(`/ws/notes/${t.note}`);
		t.set(policyAt("hidden", "tailscale"));
		await vi.waitFor(
			() => {
				expect(sorted(ended(subs))).toEqual(
					sorted([...GOES_ON_AT_VIEW, ...ENDS_AT_VIEW, ...BOX_SUBS]),
				);
				expect(terminal.closed()).toBe(TERMINAL_CLOSE.FORBIDDEN);
				expect(console.closed()).toBe(CONSOLE_CLOSE.FORBIDDEN);
				expect(notes.closed()).toBe(NOTES_CLOSE.FORBIDDEN);
			},
			{ timeout: 2000 },
		);
		expect(subs.get("stacks.watch")?.error()).toBe(
			refusalMessage("docker", "tailscale", "hidden"),
		);
		for (const path of NOT_BY_LEVEL)
			expect(subs.get(path)?.error(), path).toBeUndefined();
		expect(b.socketClosed()).toBeUndefined();
	}, 30_000);

	test("a change made outside the server, as the command makes it, is followed too", async () => {
		t.set(FULL);
		const b = await t.browser("tailscale");
		const stacks = b.sub("stacks.watch");
		const terminal = await t.terminal(b);
		t.setOutside(policyAt("hidden", "tailscale"));
		await vi.waitFor(
			() => {
				expect(stacks.error()).toBeDefined();
				expect(terminal.closed()).toBe(TERMINAL_CLOSE.FORBIDDEN);
			},
			{ timeout: 2500 },
		);
	}, 30_000);

	test("switching sign-in off for a network ends everything of it", async () => {
		t.set(FULL);
		const b = await t.browser("tailscale");
		const subs = await openAll(b);
		const terminal = await t.terminal(b);
		const console = await t.console(b);
		const notes = await b.socket(`/ws/notes/${t.note}`);
		const off = structuredClone(FULL);
		off.signin.tailscale.allowed = false;
		t.set(off);
		await vi.waitFor(
			() => {
				expect(sorted(ended(subs))).toEqual(sorted([...subs.keys()]));
				expect(terminal.closed()).toBe(TERMINAL_CLOSE.UNAUTHENTICATED);
				expect(console.closed()).toBe(CONSOLE_CLOSE.UNAUTHENTICATED);
				expect(notes.closed()).toBe(NOTES_CLOSE.UNAUTHENTICATED);
			},
			{ timeout: 2000 },
		);
	}, 30_000);

	test("an address that now counts as another network keeps nothing open", async () => {
		t.set(FULL);
		const b = await t.browser("internet");
		const stacks = b.sub("stacks.watch");
		const notes = await b.socket(`/ws/notes/${t.note}`);
		await vi.waitFor(() => expect(stacks.started()).toBe(true));
		t.set({ ...FULL, extraLan: ["203.0.113.0/24"] });
		await vi.waitFor(
			() => {
				expect(stacks.error()).toBe(OTHER_NETWORK("lan"));
				expect(notes.closed()).toBe(NOTES_CLOSE.UNAUTHENTICATED);
			},
			{ timeout: 2000 },
		);
	}, 30_000);

	test("a job's log ends when the job's own app becomes hidden", async () => {
		t.set(FULL);
		const b = await t.browser("tailscale");
		const log = b.sub("jobs.logTail", { id: t.job, fromLine: 0 });
		await vi.waitFor(() => expect(log.started()).toBe(true));
		// Activity, which a job is read through, stays
		const hidden = policyAt("full");
		hidden.levels.docker.tailscale = "hidden";
		t.set(hidden);
		await vi.waitFor(
			() =>
				expect(log.error()).toBe(
					refusalMessage("docker", "tailscale", "hidden"),
				),
			{ timeout: 2000 },
		);
	}, 30_000);

	test("access.watch says which policy is stored: another one after a change, the same one for the same policy", async () => {
		t.set(FULL);
		const b = await t.browser("tailscale");
		const watch = b.sub("access.watch");
		await vi.waitFor(() => expect(watch.data()).toHaveLength(1));
		t.set(policyAt("view", "tailscale"));
		await vi.waitFor(() => expect(watch.data()).toHaveLength(2), {
			timeout: 2000,
		});
		t.set(FULL);
		await vi.waitFor(() => expect(watch.data()).toHaveLength(3), {
			timeout: 2000,
		});
		const [first, second, third] = watch.data();
		expect(second).not.toEqual(first);
		// taken from the policy itself, so that it says the same before and after a restart
		expect(third).toEqual(first);
		expect(first).toEqual({
			revision: expect.stringMatching(/^[0-9a-f]{16}$/),
		});
	}, 30_000);

	test("what one change ends is audited once for each app of a browser", async () => {
		t.set(FULL);
		const b = await t.browser("tailscale");
		const subs = await openAll(b);
		await t.terminal(b);
		await b.socket(`/ws/notes/${t.note}`);
		// past the minute in which a refusal of one address is written once
		t.later(2 * 60_000);
		const before = t.refusals().length;
		t.set(policyAt("hidden", "tailscale"));
		await vi.waitFor(() => expect(ended(subs).length).toBeGreaterThan(20), {
			timeout: 3000,
		});
		await settle();
		// a call that several apps would allow is written under the first of them
		const apps = t
			.refusals()
			.slice(before)
			.map((action) => (action.split(" ")[1] ?? "").split("+")[0] ?? "");
		expect(apps.length).toBeGreaterThan(3);
		expect(sorted(apps)).toEqual(sorted([...new Set(apps)]));
	}, 30_000);

	test("a desktop app's ticket and grant go with the level that opened them", async () => {
		t.set(FULL);
		const tailscale = await t.browser("tailscale");
		const lan = await t.browser("lan");
		const enter = (session: string) =>
			t.grants.issueTicket(session, T0 + 3_600_000, ROUTE.id)?.ticket ?? "";
		const away = t.grants.enter(enter(tailscale.at.id), HOST);
		const home = t.grants.enter(enter(lan.at.id), HOST);
		expect([away.ok, home.ok]).toEqual([true, true]);
		enter(tailscale.at.id);
		enter(lan.at.id);
		const lower = policyAt("full");
		lower.levels.serviceApps.tailscale = "view";
		t.set(lower);
		await vi.waitFor(() =>
			expect(t.grants.count(tailscale.at.id)).toEqual({
				tickets: 0,
				grants: 0,
			}),
		);
		expect(t.grants.count(lan.at.id)).toEqual({ tickets: 1, grants: 1 });
	}, 30_000);

	/** A ticket of `session` for the route, exchanged from `from`. */
	const exchange = (session: string, route: GatewayRoute, from: Network) =>
		t.grants.enter(
			t.grants.issueTicket(session, T0 + 3_600_000, route.id)?.ticket ?? "",
			`${route.label}.lab.example.test`,
			{ network: from },
		);

	test("a desktop app's grant answers only where the session it came from does", async () => {
		t.set(FULL);
		const b = await t.browser("tailscale");
		expect(exchange(b.at.id, ROUTE, "internet")).toEqual({
			ok: false,
			reason: "other-network",
		});
		const away = exchange(b.at.id, ROUTE, "tailscale");
		if (!away.ok) throw new Error(away.reason);
		const asked = (network: Network) =>
			t.grants.check({
				cookie: `__Host-neo_svc=${away.grant}`,
				host: HOST,
				method: "GET",
				secFetchSite: "same-origin",
				upgrade: false,
				network,
			});
		expect(asked("internet")).toMatchObject({
			ok: false,
			reason: "other-network",
		});
		expect(asked("tailscale")).toEqual({ ok: true });
		const off = structuredClone(FULL);
		off.signin.tailscale.allowed = false;
		t.set(off);
		await vi.waitFor(() => expect(t.grants.count(b.at.id).grants).toBe(0));
	}, 30_000);

	test("a ticket is not exchanged for a level that does not open the window", async () => {
		t.set(FULL);
		const b = await t.browser("tailscale");
		const lower = policyAt("full");
		lower.levels.hostTerminal.tailscale = "view";
		t.set(lower);
		expect(exchange(b.at.id, CODE, "tailscale")).toEqual({
			ok: false,
			reason: "not-allowed",
		});
		expect(exchange(b.at.id, ROUTE, "tailscale").ok).toBe(true);
	}, 30_000);

	test("VS Code is cut when a level it goes by is lowered, with or without a grant left", async () => {
		const cut = () => {
			const which = t.vscode.cutWhere.mock.calls.map(([concerns]) =>
				["host", "a-machine"].filter(concerns as (ownerId: string) => boolean),
			);
			t.vscode.cutWhere.mockClear();
			return which;
		};
		t.set(FULL);
		const b = await t.browser("tailscale");
		expect(exchange(b.at.id, CODE, "tailscale").ok).toBe(true);
		await settle();
		cut();
		t.vscode.cut.mockClear();
		const host = policyAt("full");
		host.levels.hostTerminal.tailscale = "view";
		t.set(host);
		await vi.waitFor(() => expect(t.grants.count(b.at.id).grants).toBe(0));
		expect(t.vscode.cut).toHaveBeenCalledWith("host");
		expect(cut()).toEqual([["host"]]);
		// no grant is left to find, and the shells of other computers still cut theirs
		const shells = structuredClone(host);
		shells.levels.shells.internet = "hidden";
		t.set(shells);
		await vi.waitFor(() => expect(t.vscode.cutWhere).toHaveBeenCalled());
		expect(cut()).toEqual([["a-machine"]]);
		// raised again: nothing to end
		t.set(FULL);
		await settle();
		expect(cut()).toEqual([]);
	}, 30_000);

	test("a download in progress is cut off when its app goes below what it takes", async () => {
		t.set(FULL);
		const b = await t.browser("tailscale");
		let received = 0;
		let complete = false;
		let over = false;
		await new Promise<void>((resolve, reject) => {
			const request = httpGet(
				{
					port: t.port,
					host: "127.0.0.1",
					path: "/download/export/big.qcow2",
					headers: t.headersOf(b.at, "tailscale"),
				},
				(response) => {
					expect(response.statusCode).toBe(200);
					// nothing is taken until the policy changed, so most of the file is still on its way
					response.pause();
					response.on("data", (chunk: Buffer) => {
						received += chunk.length;
					});
					response.on("end", () => {
						complete = response.complete;
					});
					response.on("close", () => {
						over = true;
					});
					response.on("error", () => {});
					setTimeout(() => {
						t.set(policyAt("view", "tailscale"));
						setTimeout(() => response.resume(), SETTLE_MS);
					}, 100);
					resolve();
				},
			);
			request.on("error", reject);
		});
		await vi.waitFor(() => expect(over).toBe(true), { timeout: 5000 });
		expect(complete).toBe(false);
		expect(received).toBeLessThan(64 * 1024 * 1024);
	}, 30_000);
});
