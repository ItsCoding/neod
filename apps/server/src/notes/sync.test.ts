import type { AddressInfo } from "node:net";
import { createHost } from "@neo/host";
import {
	type FeatureId,
	NOTES_ACCESS_MESSAGE,
	NOTES_CLOSE,
	NOTES_YJS_CONTENT_KEY,
	type NotesLimits,
} from "@neo/shared";
import { slateNodesToInsertDelta } from "@slate-yjs/core";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import { afterEach, describe, expect, test, vi } from "vitest";
import WebSocket from "ws";
import * as awarenessProtocol from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";
import {
	callerFor,
	callTool,
	ownerContext,
	registryOf,
	toolCtx,
} from "../../test/assistant-tool-kit.js";
import { signIn as signInAs } from "../../test/signin.js";
import { PRESET, writePolicy } from "../access/policy.js";
import { createApp } from "../app.js";
import { notesTools } from "../assistant/tools/notes.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit } from "../db/schema.js";
import { createNotesEvents, type NotesService } from "./events.js";
import { createNotesStore } from "./store.js";
import {
	type AwarenessSpeaker,
	BACKFILL_DELAY_MS,
	ownAwarenessUpdate,
	plainTextOf,
} from "./sync.js";

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const T0 = 1_800_000_000_000;
const MESSAGE_SYNC = 0;
const MESSAGE_AWARENESS = 1;

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

function environment() {
	const clock = { now: T0 };
	const db = openDb(":memory:");
	runMigrations(db);
	const auth = createAuth(db, { now: () => clock.now });
	const store = createNotesStore(db, { clock: () => clock.now });
	const events = createNotesEvents();
	const service: NotesService = { store, events };
	cleanup.push(() => void db.$client.close());
	return { clock, db, auth, store, events, service };
}
type Env = ReturnType<typeof environment>;

interface StartOptions {
	features?: FeatureId[];
	limits?: Partial<NotesLimits>;
	revalidateMs?: number;
	pingMs?: number;
}

/** An app over the environment's database. Closing it (a restart) leaves the database as it is. */
async function start(env: Env, options: StartOptions = {}) {
	const host = createHost({ NEO_HOST: "mock" });
	const app = await createApp({
		db: env.db,
		auth: env.auth,
		host,
		clock: () => env.clock.now,
		services: { notes: env.service },
		notes: {
			limits: options.limits,
			revalidateMs: options.revalidateMs ?? 20,
			pingMs: options.pingMs,
		},
		config: {
			origins: [ORIGIN],
			features: options.features ?? ["home", "notes"],
			version: "1",
			cookieSecure: "false",
		},
	});
	let closed = false;
	const close = async () => {
		if (closed) return;
		closed = true;
		await app.close();
	};
	cleanup.push(close);
	await app.listen({ port: 0, host: "127.0.0.1" });
	const { port } = app.server.address() as AddressInfo;
	return { app, port, close };
}

async function signIn(env: Env) {
	await env.auth.setupWithToken(issueSetupToken(env.db, T0), PASSWORD);
	const login = await signInAs(env.auth, PASSWORD, "127.0.0.1", "test", false);
	if (!("cookie" in login)) throw new Error("expected a session");
	return {
		cookie: login.cookie.split(";")[0] as string,
		sessionId: env.auth.validate(login.cookie, "lan")?.id as string,
	};
}

interface Peer {
	doc: Y.Doc;
	awareness: awarenessProtocol.Awareness;
	ws: WebSocket;
	closed: Promise<number>;
	/** Resolves once the server's sync step 2 arrived. */
	synced: Promise<void>;
	text(): string;
	type(text: string): void;
	send(data: Uint8Array | string): void;
	/** Drops the socket without telling the document (an offline phase); the doc keeps its edits. */
	cut(): void;
}

interface ConnectOptions {
	cookie?: string | null;
	origin?: string | null;
	host?: string;
	doc?: Y.Doc;
	/** False: the client reads the server's pings but never answers them. */
	autoPong?: boolean;
}

function connect(
	port: number,
	cookie: string,
	noteId: string,
	options: ConnectOptions = {},
): Peer {
	const doc = options.doc ?? new Y.Doc();
	const awareness = new awarenessProtocol.Awareness(doc);
	const headers: Record<string, string> = {};
	if (options.origin !== null) headers.origin = options.origin ?? ORIGIN;
	const sent = options.cookie === undefined ? cookie : options.cookie;
	if (sent !== null) headers.cookie = sent;
	if (options.host) headers.host = options.host;
	const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/notes/${noteId}`, {
		headers,
		...(options.autoPong === undefined ? {} : { autoPong: options.autoPong }),
	});
	ws.binaryType = "nodebuffer";
	let markSynced: () => void = () => {};
	const synced = new Promise<void>((resolve) => {
		markSynced = resolve;
	});
	const closed = new Promise<number>((resolve) => {
		ws.on("close", (code) => resolve(code));
		ws.on("error", () => {});
	});
	ws.on("open", () => {
		const encoder = encoding.createEncoder();
		encoding.writeVarUint(encoder, MESSAGE_SYNC);
		syncProtocol.writeSyncStep1(encoder, doc);
		ws.send(encoding.toUint8Array(encoder));
		const states = awareness.getStates();
		if (states.size > 0) {
			const aw = encoding.createEncoder();
			encoding.writeVarUint(aw, MESSAGE_AWARENESS);
			encoding.writeVarUint8Array(
				aw,
				awarenessProtocol.encodeAwarenessUpdate(awareness, [...states.keys()]),
			);
			ws.send(encoding.toUint8Array(aw));
		}
	});
	ws.on("message", (data: Buffer) => {
		const decoder = decoding.createDecoder(new Uint8Array(data));
		const kind = decoding.readVarUint(decoder);
		if (kind === MESSAGE_SYNC) {
			const reply = encoding.createEncoder();
			encoding.writeVarUint(reply, MESSAGE_SYNC);
			const type = syncProtocol.readSyncMessage(decoder, reply, doc, ws);
			if (encoding.length(reply) > 1) ws.send(encoding.toUint8Array(reply));
			if (type === syncProtocol.messageYjsSyncStep2) markSynced();
		} else if (kind === MESSAGE_AWARENESS) {
			awarenessProtocol.applyAwarenessUpdate(
				awareness,
				decoding.readVarUint8Array(decoder),
				ws,
			);
		}
	});
	doc.on("update", (update: Uint8Array, origin: unknown) => {
		if (origin === ws || ws.readyState !== WebSocket.OPEN) return;
		const encoder = encoding.createEncoder();
		encoding.writeVarUint(encoder, MESSAGE_SYNC);
		syncProtocol.writeUpdate(encoder, update);
		ws.send(encoding.toUint8Array(encoder));
	});
	awareness.on(
		"update",
		({
			added,
			updated,
			removed,
		}: {
			added: number[];
			updated: number[];
			removed: number[];
		}) => {
			if (ws.readyState !== WebSocket.OPEN) return;
			const encoder = encoding.createEncoder();
			encoding.writeVarUint(encoder, MESSAGE_AWARENESS);
			encoding.writeVarUint8Array(
				encoder,
				awarenessProtocol.encodeAwarenessUpdate(awareness, [
					...added,
					...updated,
					...removed,
				]),
			);
			ws.send(encoding.toUint8Array(encoder));
		},
	);
	const peer: Peer = {
		doc,
		awareness,
		ws,
		closed,
		synced,
		text: () => doc.getText(NOTES_YJS_CONTENT_KEY).toString(),
		type: (text) => {
			const t = doc.getText(NOTES_YJS_CONTENT_KEY);
			t.insert(t.length, text);
		},
		send: (data) =>
			ws.send(typeof data === "string" ? data : Buffer.from(data)),
		cut: () => ws.terminate(),
	};
	cleanup.push(() => {
		awareness.destroy();
		ws.terminate();
	});
	return peer;
}

/** The status code of an upgrade the server refused before switching protocols. */
function refusedWith(
	port: number,
	cookie: string,
	path: string,
	options: ConnectOptions = {},
): Promise<number | "open"> {
	return new Promise((resolve) => {
		const headers: Record<string, string> = {};
		if (options.origin !== null) headers.origin = options.origin ?? ORIGIN;
		const sent = options.cookie === undefined ? cookie : options.cookie;
		if (sent !== null) headers.cookie = sent;
		if (options.host) headers.host = options.host;
		const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
		ws.on("unexpected-response", (_req, res) => {
			resolve(res.statusCode ?? 0);
			ws.terminate();
		});
		ws.on("open", () => {
			resolve("open");
			ws.terminate();
		});
		ws.on("error", () => {});
	});
}

const contentOf = (env: Env, id: string): string => {
	const saved = env.store.loadDoc(id);
	const doc = new Y.Doc();
	if (saved.snapshot) Y.applyUpdate(doc, saved.snapshot);
	for (const u of saved.updates) Y.applyUpdate(doc, u.bytes);
	return doc.getText(NOTES_YJS_CONTENT_KEY).toString();
};

describe("converging clients", () => {
	test("two clients see each other's typing", async () => {
		const env = environment();
		const { cookie } = await signIn(env);
		const { port } = await start(env);
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		const a = connect(port, cookie, page.id);
		const b = connect(port, cookie, page.id);
		await Promise.all([a.synced, b.synced]);
		a.type("hello ");
		await vi.waitFor(() => expect(b.text()).toBe("hello "));
		b.type("world");
		await vi.waitFor(() => expect(a.text()).toBe("hello world"));
		expect(a.text()).toBe(b.text());
	});

	test("a client that joins later gets the whole text", async () => {
		const env = environment();
		const { cookie } = await signIn(env);
		const { port } = await start(env);
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		const a = connect(port, cookie, page.id);
		await a.synced;
		a.type("early text");
		await vi.waitFor(() => expect(contentOf(env, page.id)).toBe("early text"));
		const b = connect(port, cookie, page.id);
		await b.synced;
		await vi.waitFor(() => expect(b.text()).toBe("early text"));
	});

	test("edits made offline merge without loss when the client reconnects", async () => {
		const env = environment();
		const { cookie } = await signIn(env);
		const { port } = await start(env);
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		const a = connect(port, cookie, page.id);
		const phoneDoc = new Y.Doc();
		const phone = connect(port, cookie, page.id, { doc: phoneDoc });
		await Promise.all([a.synced, phone.synced]);
		a.type("base. ");
		await vi.waitFor(() => expect(phone.text()).toBe("base. "));

		phone.cut();
		await phone.closed;
		phone.type("phone edit. "); // while offline
		a.type("mac edit. ");
		await vi.waitFor(() =>
			expect(contentOf(env, page.id)).toContain("mac edit. "),
		);

		const back = connect(port, cookie, page.id, { doc: phoneDoc });
		await back.synced;
		await vi.waitFor(() => {
			expect(a.text()).toContain("phone edit. ");
			expect(back.text()).toContain("mac edit. ");
			expect(a.text()).toBe(back.text());
		});
		await vi.waitFor(() => expect(contentOf(env, page.id)).toBe(a.text()));
	});
});

/** Waits for `check` without `setTimeout` (a test that fakes it polls on the event loop instead). */
async function until(check: () => void, limitMs = 3000): Promise<void> {
	const end = Date.now() + limitMs;
	for (;;) {
		try {
			check();
			return;
		} catch (error) {
			if (Date.now() > end) throw error;
			await new Promise((resolve) => setImmediate(resolve));
		}
	}
}

describe("persistence", () => {
	test("every update is saved before the document is closed", async () => {
		const env = environment();
		const { cookie } = await signIn(env);
		const { port } = await start(env);
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		const a = connect(port, cookie, page.id);
		await a.synced;
		a.type("saved at once");
		await vi.waitFor(() =>
			expect(env.store.loadDoc(page.id).updates.length).toBeGreaterThan(0),
		);
		expect(contentOf(env, page.id)).toBe("saved at once");
	});

	test("the text comes back after the server restarted", async () => {
		const env = environment();
		const { cookie } = await signIn(env);
		const first = await start(env);
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		const a = connect(first.port, cookie, page.id);
		await a.synced;
		a.type("still here");
		await vi.waitFor(() => expect(contentOf(env, page.id)).toBe("still here"));
		await first.close();
		await a.closed;

		const second = await start(env);
		const b = connect(second.port, cookie, page.id);
		await b.synced;
		await vi.waitFor(() => expect(b.text()).toBe("still here"));
	});

	test("closing the server folds the open documents into snapshots", async () => {
		const env = environment();
		const { cookie } = await signIn(env);
		const run = await start(env);
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		const a = connect(run.port, cookie, page.id);
		await a.synced;
		a.type("Needle in the text");
		await vi.waitFor(() => expect(contentOf(env, page.id)).not.toBe(""));
		await run.close();
		const saved = env.store.loadDoc(page.id);
		expect(saved.snapshot).not.toBeNull();
		expect(saved.updates).toEqual([]);
		expect(contentOf(env, page.id)).toBe("Needle in the text");
		// the search finds the text of the snapshot
		expect(env.store.search("needle").map((n) => n.id)).toEqual([page.id]);
	});

	test("the last client leaving takes a snapshot", async () => {
		const env = environment();
		const { cookie } = await signIn(env);
		const { port } = await start(env);
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		const a = connect(port, cookie, page.id);
		await a.synced;
		a.type("closing words");
		await vi.waitFor(() => expect(contentOf(env, page.id)).not.toBe(""));
		a.ws.close();
		await a.closed;
		await vi.waitFor(() =>
			expect(env.store.loadDoc(page.id).snapshot).not.toBeNull(),
		);
		expect(env.store.loadDoc(page.id).updates).toEqual([]);
		expect(contentOf(env, page.id)).toBe("closing words");
	});

	test("the text is searchable 5 s after the last update while the page is still open, without a snapshot (P-114)", async () => {
		const env = environment();
		const { cookie } = await signIn(env);
		const { port } = await start(env);
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		const a = connect(port, cookie, page.id);
		await a.synced;
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			a.type("Haystack ");
			await until(() => expect(contentOf(env, page.id)).toBe("Haystack "));
			a.type("needle");
			await until(() =>
				expect(contentOf(env, page.id)).toBe("Haystack needle"),
			);
			// still typing: nothing is indexed yet, and no snapshot was taken
			expect(env.store.loadDoc(page.id).snapshot).toBeNull();
			expect(env.store.search("needle")).toEqual([]);
			await vi.advanceTimersByTimeAsync(4_900);
			expect(env.store.search("needle")).toEqual([]);
			await vi.advanceTimersByTimeAsync(200);
			expect(env.store.search("needle").map((n) => n.id)).toEqual([page.id]);
			expect(env.store.loadDoc(page.id).snapshot).toBeNull();
		} finally {
			vi.useRealTimers();
		}
	});

	test("a page edited before P-114 and never opened again is indexed shortly after the start", async () => {
		const env = environment();
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		const doc = new Y.Doc();
		doc.on("update", (update: Uint8Array) =>
			env.store.appendUpdate(page.id, update),
		);
		doc.getText(NOTES_YJS_CONTENT_KEY).insert(0, "Forgotten needle");
		expect(env.store.search("needle")).toEqual([]);

		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			await start(env);
			// not at once: the start is not held up by it
			expect(env.store.search("needle")).toEqual([]);
			await vi.advanceTimersByTimeAsync(BACKFILL_DELAY_MS + 10);
			await until(() =>
				expect(env.store.search("needle").map((n) => n.id)).toEqual([page.id]),
			);
			expect(env.store.pagesWithUnfoldedUpdates(10)).toEqual([]);
		} finally {
			vi.useRealTimers();
		}
	});

	test("each update restarts the 5 s wait", async () => {
		const env = environment();
		const { cookie } = await signIn(env);
		const { port } = await start(env);
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		const a = connect(port, cookie, page.id);
		await a.synced;
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			a.type("first ");
			await until(() => expect(contentOf(env, page.id)).toBe("first "));
			await vi.advanceTimersByTimeAsync(4_000);
			a.type("second");
			await until(() => expect(contentOf(env, page.id)).toBe("first second"));
			await vi.advanceTimersByTimeAsync(4_000);
			expect(env.store.search("second")).toEqual([]);
			await vi.advanceTimersByTimeAsync(1_100);
			expect(env.store.search("second").map((n) => n.id)).toEqual([page.id]);
		} finally {
			vi.useRealTimers();
		}
	});

	test("type, disconnect, search: the text is found even when the snapshot cannot be taken", async () => {
		const env = environment();
		const { cookie } = await signIn(env);
		const { port } = await start(env);
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		// the fold fails (the database refuses the snapshot): the text must still reach the search
		const snapshot = vi
			.spyOn(env.store, "saveSnapshot")
			.mockImplementation(() => {
				throw new Error("disk full");
			});
		const a = connect(port, cookie, page.id);
		await a.synced;
		a.type("Needle in a page");
		await vi.waitFor(() => expect(contentOf(env, page.id)).not.toBe(""));
		a.ws.close();
		await a.closed;
		await vi.waitFor(() =>
			expect(env.store.search("needle").map((n) => n.id)).toEqual([page.id]),
		);
		expect(snapshot).toHaveBeenCalled();
		expect(env.store.loadDoc(page.id).snapshot).toBeNull();
	});

	test("compaction after N updates keeps the content", async () => {
		const env = environment();
		const { cookie } = await signIn(env);
		const { port } = await start(env, { limits: { compactAfterUpdates: 3 } });
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		const a = connect(port, cookie, page.id);
		await a.synced;
		for (let i = 0; i < 8; i += 1) {
			a.type(`${i},`);
			await vi.waitFor(() => expect(contentOf(env, page.id)).toBe(a.text()));
		}
		const saved = env.store.loadDoc(page.id);
		expect(saved.snapshot).not.toBeNull();
		expect(saved.updates.length).toBeLessThan(3);
		expect(contentOf(env, page.id)).toBe("0,1,2,3,4,5,6,7,");
		// a fresh client still gets everything
		const b = connect(port, cookie, page.id);
		await b.synced;
		await vi.waitFor(() => expect(b.text()).toBe("0,1,2,3,4,5,6,7,"));
	});
});

describe("refusals before the upgrade", () => {
	test("no session cookie: 401, a dead cookie: 401", async () => {
		const env = environment();
		const { cookie } = await signIn(env);
		const { port } = await start(env);
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		const path = `/ws/notes/${page.id}`;
		expect(await refusedWith(port, cookie, path, { cookie: null })).toBe(401);
		expect(
			await refusedWith(port, cookie, path, { cookie: "neo_session=nope" }),
		).toBe(401);
	});

	test("a missing or foreign Origin: 403; a foreign Host name: 421", async () => {
		const env = environment();
		const { cookie } = await signIn(env);
		const { port } = await start(env);
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		const path = `/ws/notes/${page.id}`;
		expect(await refusedWith(port, cookie, path, { origin: null })).toBe(403);
		expect(
			await refusedWith(port, cookie, path, { origin: "https://evil.test" }),
		).toBe(403);
		expect(
			await refusedWith(port, cookie, path, { origin: "http://127.0.0.1:1" }),
		).toBe(403);
		expect(await refusedWith(port, cookie, path, { host: "evil.test" })).toBe(
			421,
		);
		// the good request still works
		expect(await refusedWith(port, cookie, path)).toBe("open");
	});

	test("a trashed page, a folder, an unknown id and a bad id: 404", async () => {
		const env = environment();
		const { cookie } = await signIn(env);
		const { port } = await start(env);
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		const folder = env.store.create({
			parentId: null,
			kind: "folder",
			title: "F",
		});
		env.store.trash(page.id);
		for (const id of [
			page.id,
			folder.id,
			"zzzzzzzzzzzz",
			"bad",
			"ABCDEFGHIJKL",
		])
			expect(await refusedWith(port, cookie, `/ws/notes/${id}`), id).toBe(404);
	});

	test("with the feature off the route answers 404 even for a good request", async () => {
		const env = environment();
		const { cookie } = await signIn(env);
		const { port } = await start(env, { features: ["home"] });
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		expect(await refusedWith(port, cookie, `/ws/notes/${page.id}`)).toBe(404);
	});

	test("a page with too many sockets refuses the next one with 429", async () => {
		const env = environment();
		const { cookie } = await signIn(env);
		const { port } = await start(env, { limits: { maxClientsPerNote: 2 } });
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		const a = connect(port, cookie, page.id);
		const b = connect(port, cookie, page.id);
		await Promise.all([a.synced, b.synced]);
		expect(await refusedWith(port, cookie, `/ws/notes/${page.id}`)).toBe(429);
		a.ws.close();
		await a.closed;
		await vi.waitFor(async () =>
			expect(await refusedWith(port, cookie, `/ws/notes/${page.id}`)).toBe(
				"open",
			),
		);
	});

	test("refusals are audited without the content, and a repeat is written once", async () => {
		const env = environment();
		const { cookie } = await signIn(env);
		const { port } = await start(env);
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		const path = `/ws/notes/${page.id}`;
		await refusedWith(port, cookie, path, { cookie: null });
		await refusedWith(port, cookie, path, { cookie: null });
		await refusedWith(port, cookie, "/ws/notes/zzzzzzzzzzzz");
		const actions = env.db
			.select()
			.from(audit)
			.all()
			.map((row) => row.action)
			.filter((action) => action.startsWith("notes."));
		expect(
			actions.filter((a) => a === "notes.refused unauthenticated"),
		).toHaveLength(1);
		expect(actions).toContain("notes.refused not-found");
	});
});

describe("limits and hostile input", () => {
	test("a message over the cap closes the socket with 1009", async () => {
		const env = environment();
		const { cookie } = await signIn(env);
		const { port } = await start(env, { limits: { maxUpdateBytes: 2048 } });
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		const a = connect(port, cookie, page.id);
		await a.synced;
		a.send(new Uint8Array(5000));
		expect(await a.closed).toBe(NOTES_CLOSE.TOO_BIG);
		expect(env.store.loadDoc(page.id).updates).toEqual([]);
	});

	test("an update that would push the document over its cap closes the socket with 1009 and stores nothing", async () => {
		const env = environment();
		const { cookie } = await signIn(env);
		const { port } = await start(env, {
			limits: { maxUpdateBytes: 4096, maxDocBytes: 3000 },
		});
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		const a = connect(port, cookie, page.id);
		await a.synced;
		a.type("x".repeat(2000));
		await vi.waitFor(() => expect(contentOf(env, page.id)).toHaveLength(2000));
		const b = connect(port, cookie, page.id);
		await b.synced;
		b.type("y".repeat(2000));
		expect(await b.closed).toBe(NOTES_CLOSE.TOO_BIG);
		expect(contentOf(env, page.id)).toBe("x".repeat(2000));
		expect(a.text()).toBe("x".repeat(2000));
	});

	test("a flood of messages closes the socket with 1008", async () => {
		const env = environment();
		const { cookie } = await signIn(env);
		const { port } = await start(env, { limits: { maxMessagesPerSecond: 10 } });
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		const a = connect(port, cookie, page.id);
		await a.synced;
		const step1 = encoding.createEncoder();
		encoding.writeVarUint(step1, MESSAGE_SYNC);
		syncProtocol.writeSyncStep1(step1, new Y.Doc());
		for (let i = 0; i < 60; i += 1) a.send(encoding.toUint8Array(step1));
		expect(await a.closed).toBe(1008);
	});

	test("garbage frames close that socket and the server keeps serving", async () => {
		const env = environment();
		const { cookie } = await signIn(env);
		const { port } = await start(env);
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		const good = connect(port, cookie, page.id);
		await good.synced;

		const frames: Array<[string, Uint8Array | string]> = [
			["empty", new Uint8Array(0)],
			["unknown type", Uint8Array.from([42, 1, 2, 3])],
			["truncated varint", Uint8Array.from([0xff, 0xff, 0xff, 0xff, 0xff])],
			["sync with a lying length", Uint8Array.from([0, 2, 250, 1, 1])],
			[
				"sync with an update that is not one",
				Uint8Array.from([0, 2, 3, 9, 9, 9]),
			],
			["awareness garbage", Uint8Array.from([1, 4, 255, 255, 255, 255])],
		];
		for (const [name, frame] of frames) {
			const bad = connect(port, cookie, page.id);
			await bad.synced;
			bad.send(frame);
			const code = await bad.closed;
			expect([NOTES_CLOSE.BAD_FRAME, 1003, 1011], name).toContain(code);
		}
		const text = connect(port, cookie, page.id);
		await text.synced;
		text.send("not binary");
		expect(await text.closed).toBe(1003);

		// the page is still alive for the good client
		good.type("fine");
		await vi.waitFor(() => expect(contentOf(env, page.id)).toBe("fine"));
	});
});

describe("awareness", () => {
	test("is relayed to the other clients and never saved", async () => {
		const env = environment();
		const { cookie } = await signIn(env);
		const { port } = await start(env);
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		const a = connect(port, cookie, page.id);
		const b = connect(port, cookie, page.id);
		await Promise.all([a.synced, b.synced]);
		a.awareness.setLocalState({ name: "Mac" });
		await vi.waitFor(() => {
			const names = [...b.awareness.getStates().values()].map(
				(s) => (s as { name?: string }).name,
			);
			expect(names).toContain("Mac");
		});
		expect(env.store.loadDoc(page.id).updates).toEqual([]);
		expect(env.store.loadDoc(page.id).snapshot).toBeNull();

		// a client that joins later sees who is there
		const c = connect(port, cookie, page.id);
		await c.synced;
		await vi.waitFor(() => {
			const names = [...c.awareness.getStates().values()].map(
				(s) => (s as { name?: string }).name,
			);
			expect(names).toContain("Mac");
		});

		// when the device leaves, its presence goes
		a.ws.close();
		await a.closed;
		await vi.waitFor(() => {
			const names = [...b.awareness.getStates().values()].map(
				(s) => (s as { name?: string }).name,
			);
			expect(names).not.toContain("Mac");
		});
	});

	test("an awareness message over its cap closes the socket with 1009", async () => {
		const env = environment();
		const { cookie } = await signIn(env);
		const { port } = await start(env, { limits: { maxAwarenessBytes: 256 } });
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		const a = connect(port, cookie, page.id);
		await a.synced;
		a.awareness.setLocalState({ name: "x".repeat(1000) });
		expect(await a.closed).toBe(NOTES_CLOSE.TOO_BIG);
	});
});

describe("a session or page that ends", () => {
	test("signing out closes the socket with 4401", async () => {
		const env = environment();
		const { cookie, sessionId } = await signIn(env);
		const { port } = await start(env);
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		const a = connect(port, cookie, page.id);
		await a.synced;
		env.auth.revoke(sessionId);
		expect(await a.closed).toBe(NOTES_CLOSE.UNAUTHENTICATED);
	});

	test("trashing the page closes its sockets with 4404 and keeps what was typed", async () => {
		const env = environment();
		const { cookie } = await signIn(env);
		const { port } = await start(env);
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		const a = connect(port, cookie, page.id);
		await a.synced;
		a.type("before the trash");
		await vi.waitFor(() => expect(contentOf(env, page.id)).not.toBe(""));
		const ids = env.store.trash(page.id);
		env.service.events.emit({ kind: "trashed", ids });
		expect(await a.closed).toBe(NOTES_CLOSE.GONE);
		expect(contentOf(env, page.id)).toBe("before the trash");
	});

	test("a page trashed without an event is noticed by the periodic check", async () => {
		const env = environment();
		const { cookie } = await signIn(env);
		const { port } = await start(env);
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		const a = connect(port, cookie, page.id);
		await a.synced;
		env.store.trash(page.id);
		expect(await a.closed).toBe(NOTES_CLOSE.GONE);
	});
});

describe("idle sockets", () => {
	test("a socket that stops answering pings is dropped", async () => {
		const env = environment();
		const { cookie } = await signIn(env);
		const { port } = await start(env, { pingMs: 30 });
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		const quiet = connect(port, cookie, page.id, { autoPong: false });
		const alive = connect(port, cookie, page.id);
		await Promise.all([quiet.synced, alive.synced]);
		expect(await quiet.closed).toBe(1006);
		// the one that answers stays
		expect(alive.ws.readyState).toBe(WebSocket.OPEN);
	});
});

describe("plainTextOf", () => {
	test("reads the text of a Plate-shaped document, block by block", () => {
		const doc = new Y.Doc();
		const root = doc.get(NOTES_YJS_CONTENT_KEY, Y.XmlText);
		const heading = new Y.XmlText();
		root.insertEmbed(0, heading);
		heading.insert(0, "Title here");
		const paragraph = new Y.XmlText();
		root.insertEmbed(1, paragraph);
		paragraph.insert(0, "Body ");
		paragraph.insert(5, "bold", { bold: true });
		expect(plainTextOf(doc)).toBe("Title here\nBody bold");
	});

	test("an empty or foreign document gives an empty string", () => {
		expect(plainTextOf(new Y.Doc())).toBe("");
		const doc = new Y.Doc();
		doc.getMap(NOTES_YJS_CONTENT_KEY).set("a", 1);
		expect(plainTextOf(doc)).toBe("");
	});
});

describe("a page at its size limit, failures of the store, and slow or greedy sockets", () => {
	test("deleted text no longer counts: a page at its limit can still lose text (the updates are folded first)", async () => {
		const env = environment();
		const { cookie } = await signIn(env);
		const { port } = await start(env, {
			limits: { maxUpdateBytes: 4096, maxDocBytes: 3000 },
		});
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		const a = connect(port, cookie, page.id);
		await a.synced;
		const text = a.doc.getText(NOTES_YJS_CONTENT_KEY);
		// Four times 800 characters in and out: the raw updates add up to well over 3000 bytes, the page itself never exceeds 800.
		for (const ch of ["w", "x", "y", "z"]) {
			a.type(ch.repeat(800));
			await vi.waitFor(() =>
				expect(contentOf(env, page.id)).toContain(ch.repeat(800)),
			);
			if (ch !== "z") {
				text.delete(0, text.length);
				await vi.waitFor(() => expect(contentOf(env, page.id)).toBe(""));
			}
		}
		expect(a.ws.readyState).toBe(WebSocket.OPEN);
		expect(contentOf(env, page.id)).toBe("z".repeat(800));
	});

	test("an update that cannot be saved closes the sockets with 1011, loses nothing that was saved, and the next session works", async () => {
		const env = environment();
		const { cookie } = await signIn(env);
		const { port } = await start(env);
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		const a = connect(port, cookie, page.id);
		const b = connect(port, cookie, page.id);
		await Promise.all([a.synced, b.synced]);
		a.type("saved ");
		await vi.waitFor(() => expect(contentOf(env, page.id)).toBe("saved "));
		const real = env.store.appendUpdate.bind(env.store);
		env.store.appendUpdate = () => {
			throw new Error("disk full");
		};
		a.type("lost");
		expect(await Promise.all([a.closed, b.closed])).toEqual([1011, 1011]);
		// nothing was relayed or stored for the failed update
		expect(b.text()).toBe("saved ");
		expect(contentOf(env, page.id)).toBe("saved ");
		env.store.appendUpdate = real;
		// the memory copy was dropped: a new session starts from the store and edits are saved again
		const c = connect(port, cookie, page.id);
		await c.synced;
		expect(c.text()).toBe("saved ");
		c.type("again");
		await vi.waitFor(() => expect(contentOf(env, page.id)).toBe("saved again"));
	});

	test("a page whose stored state cannot be read is never opened as an empty one: 1011", async () => {
		const env = environment();
		const { cookie } = await signIn(env);
		const { port } = await start(env);
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		const real = env.store.loadDoc.bind(env.store);
		env.store.loadDoc = () => {
			throw new Error("database is locked");
		};
		const a = connect(port, cookie, page.id);
		expect(await a.closed).toBe(1011);
		env.store.loadDoc = real;
		const b = connect(port, cookie, page.id);
		await b.synced;
		expect(b.text()).toBe("");
	});

	test("a socket may speak for 8 awareness ids; a ninth closes it with 1008", async () => {
		const env = environment();
		const { cookie } = await signIn(env);
		const { port } = await start(env);
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		const awarenessOf = (ids: number[]) => {
			const inner = encoding.createEncoder();
			encoding.writeVarUint(inner, ids.length);
			for (const id of ids) {
				encoding.writeVarUint(inner, id);
				encoding.writeVarUint(inner, 1);
				encoding.writeVarString(inner, JSON.stringify({ name: `n${id}` }));
			}
			const outer = encoding.createEncoder();
			encoding.writeVarUint(outer, MESSAGE_AWARENESS);
			encoding.writeVarUint8Array(outer, encoding.toUint8Array(inner));
			return encoding.toUint8Array(outer);
		};
		const ok = connect(port, cookie, page.id);
		await ok.synced;
		ok.send(awarenessOf([1, 2, 3, 4, 5, 6, 7, 8]));
		await new Promise((r) => setTimeout(r, 100));
		expect(ok.ws.readyState).toBe(WebSocket.OPEN);
		const greedy = connect(port, cookie, page.id);
		await greedy.synced;
		greedy.send(awarenessOf([11, 12, 13, 14, 15, 16, 17, 18, 19]));
		expect(await greedy.closed).toBe(1008);
		// the other socket and its ids are untouched
		expect(ok.ws.readyState).toBe(WebSocket.OPEN);
	});

	test("a reader that does not read is dropped with 1013 once its backlog passes the limit, and the others go on", async () => {
		const env = environment();
		const { cookie } = await signIn(env);
		const { port } = await start(env, {
			limits: {
				maxUpdateBytes: 64 * 1024,
				maxDocBytes: 256 * 1024,
				compactAfterUpdates: 20,
			},
		});
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		const writer = connect(port, cookie, page.id);
		const slow = connect(port, cookie, page.id);
		const quick = connect(port, cookie, page.id);
		await Promise.all([writer.synced, slow.synced, quick.synced]);
		// the slow one stops reading from its socket: what the server sends piles up in the kernel and then in the server
		(slow.ws as unknown as { _socket: { pause(): void } })._socket.pause();
		const text = writer.doc.getText(NOTES_YJS_CONTENT_KEY);
		const chunk = "q".repeat(48 * 1024);
		// stays under the flood limit of 500 messages a second
		for (let i = 0; i < 400; i++) {
			text.insert(0, chunk);
			text.delete(0, chunk.length);
			await new Promise((r) => setTimeout(r, 8));
		}
		// The server has put the close frame behind the backlog: reading again delivers the backlog, then 1013.
		(slow.ws as unknown as { _socket: { resume(): void } })._socket.resume();
		expect(await slow.closed).toBe(1013);
		expect(quick.ws.readyState).toBe(WebSocket.OPEN);
		expect(writer.ws.readyState).toBe(WebSocket.OPEN);
	}, 60_000);
});

describe("updates with missing dependencies, foreign awareness and repeated sync steps", () => {
	/** A sync update message for a change that depends on data the server never received (a clock gap). */
	function gapBytes(chunk: string): Uint8Array {
		const attacker = new Y.Doc();
		attacker.clientID = 424242;
		const text = attacker.getText(NOTES_YJS_CONTENT_KEY);
		text.insert(0, "a");
		const before = Y.encodeStateVector(attacker);
		text.insert(1, chunk);
		return Y.encodeStateAsUpdate(attacker, before);
	}
	function gapUpdate(chunk: string): Uint8Array {
		const encoder = encoding.createEncoder();
		encoding.writeVarUint(encoder, MESSAGE_SYNC);
		syncProtocol.writeUpdate(encoder, gapBytes(chunk));
		return encoding.toUint8Array(encoder);
	}
	const storedBytes = (env: Env, id: string): number => {
		const saved = env.store.loadDoc(id);
		return (
			(saved.snapshot?.byteLength ?? 0) +
			saved.updates.reduce((sum, u) => sum + u.bytes.byteLength, 0)
		);
	};

	test("an update with a gap closes only that socket (1007); the other device stays connected and in sync, nothing of it is stored or snapshotted", async () => {
		const env = environment();
		const { cookie } = await signIn(env);
		const { port } = await start(env);
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		const a = connect(port, cookie, page.id);
		const hostile = connect(port, cookie, page.id);
		await Promise.all([a.synced, hostile.synced]);
		a.type("ok ");
		await vi.waitFor(() => expect(contentOf(env, page.id)).toBe("ok "));
		const before = storedBytes(env, page.id);
		hostile.send(gapUpdate("x".repeat(200_000)));
		expect(await hostile.closed).toBe(1007);
		// the other device is untouched: still open, and its next edit is saved
		await new Promise((r) => setTimeout(r, 50));
		expect(a.ws.readyState).toBe(WebSocket.OPEN);
		expect(storedBytes(env, page.id)).toBe(before);
		a.type("more");
		await vi.waitFor(() => expect(contentOf(env, page.id)).toBe("ok more"));
		// a new device gets the page as it is; nothing of the pending data is in memory to be snapshotted when the last one leaves
		const c = connect(port, cookie, page.id);
		await c.synced;
		expect(c.text()).toBe("ok more");
		a.ws.close();
		c.ws.close();
		await Promise.all([a.closed, c.closed]);
		await vi.waitFor(() =>
			expect(env.store.loadDoc(page.id).snapshot).not.toBeNull(),
		);
		expect(storedBytes(env, page.id)).toBeLessThan(2000);
		expect(contentOf(env, page.id)).toBe("ok more");
	});

	test("a delete set for data the server lacks (pending deletes) is refused the same way", async () => {
		const attacker = new Y.Doc();
		attacker.clientID = 424243;
		const text = attacker.getText(NOTES_YJS_CONTENT_KEY);
		text.insert(0, "abcdef");
		const before = Y.encodeStateVector(attacker);
		text.delete(1, 3);
		const probe = new Y.Doc();
		Y.applyUpdate(probe, Y.encodeStateAsUpdate(attacker, before));
		// the premise of the test: this update leaves only a pending delete set, no pending structs
		expect(probe.store.pendingDs).not.toBeNull();
		expect(probe.store.pendingStructs).toBeNull();
		const encoder = encoding.createEncoder();
		encoding.writeVarUint(encoder, MESSAGE_SYNC);
		syncProtocol.writeUpdate(encoder, Y.encodeStateAsUpdate(attacker, before));
		const env = environment();
		const { cookie } = await signIn(env);
		const { port } = await start(env);
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		const a = connect(port, cookie, page.id);
		const hostile = connect(port, cookie, page.id);
		await Promise.all([a.synced, hostile.synced]);
		a.type("ok ");
		await vi.waitFor(() => expect(contentOf(env, page.id)).toBe("ok "));
		hostile.send(encoding.toUint8Array(encoder));
		expect(await hostile.closed).toBe(1007);
		expect(a.ws.readyState).toBe(WebSocket.OPEN);
		a.type("more");
		await vi.waitFor(() => expect(contentOf(env, page.id)).toBe("ok more"));
	});

	test("a gapped struct section followed by a delete section that does not decode: that socket ends and nothing stays pending for the next device", async () => {
		const bytes = gapBytes("x".repeat(1000));
		const broken = bytes.slice(0, bytes.length - 1);
		// the premise: yjs integrates the structs (sets them aside as pending), then fails on the delete section
		const probe = new Y.Doc();
		expect(() => Y.applyUpdate(probe, broken)).toThrow();
		expect(probe.store.pendingStructs).not.toBeNull();
		const encoder = encoding.createEncoder();
		encoding.writeVarUint(encoder, MESSAGE_SYNC);
		syncProtocol.writeUpdate(encoder, broken);
		const env = environment();
		const { cookie } = await signIn(env);
		const { port } = await start(env);
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		const a = connect(port, cookie, page.id);
		const hostile = connect(port, cookie, page.id);
		await Promise.all([a.synced, hostile.synced]);
		hostile.send(encoding.toUint8Array(encoder));
		expect(await hostile.closed).toBe(1007);
		// an innocent device edits next: before the fix it tripped over the data the throw had left behind
		a.type("fine");
		await vi.waitFor(() => expect(contentOf(env, page.id)).toBe("fine"));
		await new Promise((r) => setTimeout(r, 50));
		expect(a.ws.readyState).toBe(WebSocket.OPEN);
	});

	test("a mixed update (one part integrates, one is gapped) whose saving fails still drops the page for everybody (1011)", async () => {
		const good = new Y.Doc();
		good.clientID = 515151;
		good.getText(NOTES_YJS_CONTENT_KEY).insert(0, "good");
		const mixed = Y.mergeUpdates([
			Y.encodeStateAsUpdate(good),
			gapBytes("gap"),
		]);
		const encoder = encoding.createEncoder();
		encoding.writeVarUint(encoder, MESSAGE_SYNC);
		syncProtocol.writeUpdate(encoder, mixed);
		const env = environment();
		const { cookie } = await signIn(env);
		const { port } = await start(env);
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		const a = connect(port, cookie, page.id);
		const hostile = connect(port, cookie, page.id);
		await Promise.all([a.synced, hostile.synced]);
		const real = env.store.appendUpdate.bind(env.store);
		env.store.appendUpdate = () => {
			throw new Error("disk full");
		};
		hostile.send(encoding.toUint8Array(encoder));
		expect(await Promise.all([a.closed, hostile.closed])).toEqual([1011, 1011]);
		env.store.appendUpdate = real;
		const c = connect(port, cookie, page.id);
		await c.synced;
		expect(c.text()).toBe("");
		c.type("again");
		await vi.waitFor(() => expect(contentOf(env, page.id)).toBe("again"));
	});

	test("pending data in the store is dropped once at load, so no device is blamed for it later", async () => {
		const env = environment();
		const { cookie } = await signIn(env);
		const { port } = await start(env);
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		// a poisoned store: an update that depends on data nobody has stored
		env.store.appendUpdate(page.id, gapBytes("z"));
		const a = connect(port, cookie, page.id);
		await a.synced;
		a.type("ok");
		await vi.waitFor(() => expect(contentOf(env, page.id)).toContain("ok"));
		await new Promise((r) => setTimeout(r, 50));
		expect(a.ws.readyState).toBe(WebSocket.OPEN);
	});

	test("the only socket on a page sends a gap: the last-out snapshot does not write the pending data", async () => {
		const env = environment();
		const { cookie } = await signIn(env);
		const { port } = await start(env);
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		const a = connect(port, cookie, page.id);
		await a.synced;
		a.type("ok ");
		await vi.waitFor(() => expect(contentOf(env, page.id)).toBe("ok "));
		a.send(gapUpdate("y".repeat(100_000)));
		expect(await a.closed).toBe(1007);
		await new Promise((r) => setTimeout(r, 50));
		expect(storedBytes(env, page.id)).toBeLessThan(2000);
		const b = connect(port, cookie, page.id);
		await b.synced;
		expect(b.text()).toBe("ok ");
	});

	const awarenessMessageOf = (entries: Array<[number, number, unknown]>) => {
		const inner = encoding.createEncoder();
		encoding.writeVarUint(inner, entries.length);
		for (const [id, clock, state] of entries) {
			encoding.writeVarUint(inner, id);
			encoding.writeVarUint(inner, clock);
			encoding.writeVarString(inner, JSON.stringify(state));
		}
		const outer = encoding.createEncoder();
		encoding.writeVarUint(outer, MESSAGE_AWARENESS);
		encoding.writeVarUint8Array(outer, encoding.toUint8Array(inner));
		return encoding.toUint8Array(outer);
	};

	test("a socket cannot remove another device's presence, and a removal of an unknown id is ignored", async () => {
		const env = environment();
		const { cookie } = await signIn(env);
		const { port } = await start(env);
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		const a = connect(port, cookie, page.id);
		const watcher = connect(port, cookie, page.id);
		const rude = connect(port, cookie, page.id);
		await Promise.all([a.synced, watcher.synced, rude.synced]);
		a.awareness.setLocalState({ name: "A" });
		await vi.waitFor(() =>
			expect(watcher.awareness.getStates().has(a.doc.clientID)).toBe(true),
		);
		// A removal would be repaired a moment later (the owner answers with a newer clock): the watcher must never see it at all.
		let removalSeen = false;
		watcher.awareness.on("update", ({ removed }: { removed: number[] }) => {
			if (removed.includes(a.doc.clientID)) removalSeen = true;
		});
		rude.send(
			awarenessMessageOf([
				[
					a.doc.clientID,
					1000, // a newer clock than the owner's: it would win if it were applied
					null,
				],
				[777001, 5, null],
				[777002, 5, null],
			]),
		);
		await new Promise((r) => setTimeout(r, 150));
		expect(removalSeen).toBe(false);
		expect(watcher.awareness.getStates().has(a.doc.clientID)).toBe(true);
		expect(rude.ws.readyState).toBe(WebSocket.OPEN);
		// its own presence still goes with it when it leaves
		rude.awareness.setLocalState({ name: "R" });
		await vi.waitFor(() =>
			expect(watcher.awareness.getStates().has(rude.doc.clientID)).toBe(true),
		);
		rude.ws.close();
		await vi.waitFor(() =>
			expect(watcher.awareness.getStates().has(rude.doc.clientID)).toBe(false),
		);
	});

	test.each([" null", "null\n", "\tnull", "\n null \r\n"])(
		"a removal written with whitespace (%j) is still a removal: not applied for ids the socket does not control",
		async (variant) => {
			const env = environment();
			const { cookie } = await signIn(env);
			const { port } = await start(env);
			const page = env.store.create({
				parentId: null,
				kind: "page",
				title: "P",
			});
			const a = connect(port, cookie, page.id);
			const watcher = connect(port, cookie, page.id);
			const rude = connect(port, cookie, page.id);
			await Promise.all([a.synced, watcher.synced, rude.synced]);
			a.awareness.setLocalState({ name: "A" });
			await vi.waitFor(() =>
				expect(watcher.awareness.getStates().has(a.doc.clientID)).toBe(true),
			);
			let removalSeen = false;
			watcher.awareness.on("update", ({ removed }: { removed: number[] }) => {
				if (removed.length > 0) removalSeen = true;
			});
			const inner = encoding.createEncoder();
			const ids = [
				a.doc.clientID,
				...Array.from({ length: 300 }, (_, i) => 900000 + i),
			];
			encoding.writeVarUint(inner, ids.length);
			for (const id of ids) {
				encoding.writeVarUint(inner, id);
				encoding.writeVarUint(inner, 1000);
				encoding.writeVarString(inner, variant);
			}
			const outer = encoding.createEncoder();
			encoding.writeVarUint(outer, MESSAGE_AWARENESS);
			encoding.writeVarUint8Array(outer, encoding.toUint8Array(inner));
			rude.send(encoding.toUint8Array(outer));
			await new Promise((r) => setTimeout(r, 150));
			expect(removalSeen).toBe(false);
			expect(watcher.awareness.getStates().has(a.doc.clientID)).toBe(true);
			expect(rude.ws.readyState).toBe(WebSocket.OPEN);
		},
	);

	describe("ownAwarenessUpdate, as a function", () => {
		const frame = (entries: Array<[number, string]>) => {
			const inner = encoding.createEncoder();
			encoding.writeVarUint(inner, entries.length);
			for (const [id, state] of entries) {
				encoding.writeVarUint(inner, id);
				encoding.writeVarUint(inner, 1);
				encoding.writeVarString(inner, state);
			}
			return encoding.toUint8Array(inner);
		};
		const speaker = (
			...ids: number[]
		): AwarenessSpeaker & { closed: number[] } => {
			const closed: number[] = [];
			return {
				controlled: new Set(ids),
				close: (code) => void closed.push(code),
				closed,
			};
		};
		const idsOf = (update: Uint8Array | null): number[] => {
			if (update === null) return [];
			const decoder = decoding.createDecoder(update);
			const n = decoding.readVarUint(decoder);
			const out: number[] = [];
			for (let i = 0; i < n; i++) {
				out.push(decoding.readVarUint(decoder));
				decoding.readVarUint(decoder);
				decoding.readVarString(decoder);
			}
			return out;
		};

		test.each([
			"null",
			" null",
			"null\n",
			"\tnull",
			"\n null \r\n",
			"1e400",
			"-1e400",
			" 1e999 ",
		])(
			"the state %j is a removal: for an id the socket does not control it is dropped",
			(state) => {
				const me = speaker(1);
				const out = ownAwarenessUpdate(
					frame(Array.from({ length: 300 }, (_, i) => [5000 + i, state])),
					me,
					[me],
				);
				expect(out).toBeNull();
				expect(me.closed).toEqual([]);
			},
		);

		test.each(["null", " null", "1e400"])(
			"the state %j for an id the socket controls goes through, written as null",
			(state) => {
				const me = speaker(1);
				const out = ownAwarenessUpdate(frame([[1, state]]), me, [me]);
				expect(idsOf(out)).toEqual([1]);
				const decoder = decoding.createDecoder(out as Uint8Array);
				decoding.readVarUint(decoder);
				decoding.readVarUint(decoder);
				decoding.readVarUint(decoder);
				expect(decoding.readVarString(decoder)).toBe("null");
			},
		);

		test("ids that another socket controls are never touched, and a frame past the id cap is refused whole", () => {
			const me = speaker(1);
			const other = speaker(2);
			expect(
				idsOf(
					ownAwarenessUpdate(
						frame([
							[2, '{"x":1}'],
							[1, '{"x":1}'],
						]),
						me,
						[me, other],
					),
				),
			).toEqual([1]);
			const greedy = speaker();
			expect(
				ownAwarenessUpdate(
					frame(Array.from({ length: 9 }, (_, i) => [100 + i, "{}"])),
					greedy,
					[greedy],
				),
			).toBeNull();
			expect(greedy.closed).toEqual([1008]);
		});

		test("a state that is not JSON throws", () => {
			const me = speaker();
			expect(() =>
				ownAwarenessUpdate(frame([[1, "{nope"]]), me, [me]),
			).toThrow();
		});
	});

	test("a frame that would take a socket past its eight ids is refused as a whole: nobody sees any of its presences", async () => {
		const env = environment();
		const { cookie } = await signIn(env);
		const { port } = await start(env);
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		const watcher = connect(port, cookie, page.id);
		const greedy = connect(port, cookie, page.id);
		await Promise.all([watcher.synced, greedy.synced]);
		const inner = encoding.createEncoder();
		const ids = Array.from({ length: 200 }, (_, i) => 800000 + i);
		encoding.writeVarUint(inner, ids.length);
		for (const id of ids) {
			encoding.writeVarUint(inner, id);
			encoding.writeVarUint(inner, 1);
			encoding.writeVarString(inner, JSON.stringify({ name: "x" }));
		}
		const outer = encoding.createEncoder();
		encoding.writeVarUint(outer, MESSAGE_AWARENESS);
		encoding.writeVarUint8Array(outer, encoding.toUint8Array(inner));
		greedy.send(encoding.toUint8Array(outer));
		expect(await greedy.closed).toBe(1008);
		await new Promise((r) => setTimeout(r, 50));
		expect(ids.some((id) => watcher.awareness.getStates().has(id))).toBe(false);
	});

	test("a repeated sync step 1 within a second is ignored; a later one is answered", async () => {
		const env = environment();
		const { cookie } = await signIn(env);
		const { port } = await start(env);
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		const a = connect(port, cookie, page.id);
		await a.synced;
		let answers = 0;
		a.ws.on("message", (data: Buffer) => {
			const decoder = decoding.createDecoder(new Uint8Array(data));
			if (decoding.readVarUint(decoder) !== MESSAGE_SYNC) return;
			if (decoding.readVarUint(decoder) === syncProtocol.messageYjsSyncStep2)
				answers += 1;
		});
		const step1 = () => {
			const encoder = encoding.createEncoder();
			encoding.writeVarUint(encoder, MESSAGE_SYNC);
			syncProtocol.writeSyncStep1(encoder, new Y.Doc());
			return encoding.toUint8Array(encoder);
		};
		for (let i = 0; i < 20; i++) a.send(step1());
		await new Promise((r) => setTimeout(r, 150));
		expect(answers).toBe(0);
		expect(a.ws.readyState).toBe(WebSocket.OPEN);
		await new Promise((r) => setTimeout(r, 1000));
		a.send(step1());
		await vi.waitFor(() => expect(answers).toBe(1));
	});
});

describe("the server-side edit of an open page (the Assistant's notes tools)", () => {
	/** The document of a peer that reads the page as the editor does (the shared type is an XmlText). */
	const editorDoc = () => {
		const doc = new Y.Doc();
		doc.get(NOTES_YJS_CONTENT_KEY, Y.XmlText);
		return doc;
	};
	const AUTHOR = { name: "Assistant", color: "#0ea5e9" };
	const append = (text: string) => (content: Y.XmlText) =>
		content.applyDelta([
			...(content.length > 0 ? [{ retain: content.length }] : []),
			...(slateNodesToInsertDelta([
				{ type: "p", children: [{ text }] },
			] as never) as never[]),
		] as never);

	test("an edit reaches an editor that has the page open, is saved, announced and shown as the Assistant's", async () => {
		const env = environment();
		const { cookie } = await signIn(env);
		const { port, app } = await start(env);
		const live = app.notesLive;
		if (!live)
			throw new Error("the live editor is wired when the feature is on");
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		const seen: string[] = [];
		env.events.subscribe((c) => seen.push(`${c.kind}:${c.ids.join(",")}`));
		const doc = editorDoc();
		const editor = connect(port, cookie, page.id, { doc });
		await editor.synced;

		live.edit(page.id, AUTHOR, append("written by the assistant"));

		await vi.waitFor(() =>
			expect(plainTextOf(doc)).toBe("written by the assistant"),
		);
		expect(seen).toContain(`content:${page.id}`);
		// saved: a new editor gets it from the store
		const later = editorDoc();
		const second = connect(port, cookie, page.id, { doc: later });
		await second.synced;
		await vi.waitFor(() =>
			expect(plainTextOf(later)).toBe("written by the assistant"),
		);
		// the search text is up to date (it is only written with a snapshot)
		expect(env.store.search("assistant").map((n) => n.id)).toEqual([page.id]);
		// the editor sees a peer called Assistant, and it goes again
		const named = () =>
			[...editor.awareness.getStates().values()].some(
				(s) => (s as { data?: { name?: string } }).data?.name === "Assistant",
			);
		await vi.waitFor(() => expect(named()).toBe(true));
		await vi.waitFor(() => expect(named()).toBe(false), { timeout: 8000 });
	}, 15_000);

	test("the notes_edit tool changes a page an editor has open, and merges with what the owner types", async () => {
		const env = environment();
		const { cookie } = await signIn(env);
		const { port, app } = await start(env);
		const live = app.notesLive;
		if (!live)
			throw new Error("the live editor is wired when the feature is on");
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		const doc = editorDoc();
		const editor = connect(port, cookie, page.id, { doc });
		await editor.synced;
		// the owner types in the open editor
		doc
			.get(NOTES_YJS_CONTENT_KEY, Y.XmlText)
			.applyDelta(
				slateNodesToInsertDelta([
					{ type: "p", children: [{ text: "owner line" }] },
				] as never) as never,
			);
		await vi.waitFor(() =>
			expect(plainTextOf(openStoreDoc(env, page.id))).toBe("owner line"),
		);

		const notes = { ...env.service, live };
		const registry = registryOf(notesTools, { notes });
		const ctx = toolCtx(
			callerFor(
				ownerContext({
					db: env.db,
					features: ["home", "notes"],
					services: { notes },
				}),
			),
		);
		const { risk, result } = await callTool(
			registry,
			"notes_edit",
			{ id: page.id, text: "# From the assistant\n- item" },
			ctx,
		);
		expect(risk).toBe("safe");
		expect(result.text).toContain("text (added)");
		await vi.waitFor(() =>
			expect(plainTextOf(doc)).toBe("owner line\nFrom the assistant\nitem"),
		);
		expect(plainTextOf(openStoreDoc(env, page.id))).toBe(
			"owner line\nFrom the assistant\nitem",
		);
		// the editor can keep typing on top of it
		doc
			.get(NOTES_YJS_CONTENT_KEY, Y.XmlText)
			.applyDelta(
				slateNodesToInsertDelta([
					{ type: "p", children: [{ text: "owner again" }] },
				] as never) as never,
			);
		await vi.waitFor(() =>
			expect(plainTextOf(openStoreDoc(env, page.id))).toContain("owner again"),
		);
	}, 15_000);

	test("a page nobody has open is edited from the store and not kept in memory", async () => {
		const env = environment();
		await signIn(env);
		const { app } = await start(env);
		const live = app.notesLive;
		if (!live)
			throw new Error("the live editor is wired when the feature is on");
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		live.edit(page.id, AUTHOR, append("one"));
		live.edit(page.id, AUTHOR, append("two"));
		expect(plainTextOf(openStoreDoc(env, page.id))).toBe("one\ntwo");
		expect(env.store.loadDoc(page.id).snapshot).not.toBeNull();
		expect(env.store.search("two").map((n) => n.id)).toEqual([page.id]);
	});

	test("a folder, a trashed page, an unknown id and a feature that is off are refused", async () => {
		const env = environment();
		await signIn(env);
		const { app } = await start(env);
		const live = app.notesLive;
		if (!live)
			throw new Error("the live editor is wired when the feature is on");
		const folder = env.store.create({
			parentId: null,
			kind: "folder",
			title: "F",
		});
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		env.store.trash(page.id);
		for (const id of [folder.id, page.id, "aaaaaaaaaaaa"])
			expect(() => live.edit(id, AUTHOR, append("x"))).toThrow(/No such page/);
		const off = environment();
		await signIn(off);
		const { app: offApp } = await start(off, { features: ["home"] });
		expect(offApp.notesLive).toBeUndefined();
		// The service object the caller handed in is left as it was.
		expect(off.service.live).toBeUndefined();
		expect(env.service.live).toBeUndefined();
	});

	test("a page already near its size limit is not changed from here", async () => {
		const env = environment();
		await signIn(env);
		const { app } = await start(env, { limits: { maxDocBytes: 200 } });
		const live = app.notesLive;
		if (!live)
			throw new Error("the live editor is wired when the feature is on");
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		live.edit(page.id, AUTHOR, append("a".repeat(150)));
		expect(() => live.edit(page.id, AUTHOR, append("b"))).toThrow(/too big/);
		expect(plainTextOf(openStoreDoc(env, page.id))).toBe("a".repeat(150));
	});

	test("an edit cannot grow a page past the limit, and the page is left as it was", async () => {
		const env = environment();
		await signIn(env);
		const { app } = await start(env, { limits: { maxDocBytes: 1000 } });
		const live = app.notesLive;
		if (!live)
			throw new Error("the live editor is wired when the feature is on");
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		live.edit(page.id, AUTHOR, append("a".repeat(100)));
		const before = env.store.loadDoc(page.id).updates.length;
		// The page is under half the limit, so the check before the edit lets this through; the result would be over.
		expect(() => live.edit(page.id, AUTHOR, append("b".repeat(1200)))).toThrow(
			/too big/,
		);
		expect(plainTextOf(openStoreDoc(env, page.id))).toBe("a".repeat(100));
		expect(env.store.loadDoc(page.id).updates.length).toBe(before);
		// A smaller edit still goes through, and so does one that shrinks the page.
		live.edit(page.id, AUTHOR, append("c".repeat(20)));
		live.edit(page.id, AUTHOR, (content) => content.delete(0, content.length));
		expect(plainTextOf(openStoreDoc(env, page.id))).toBe("");
	});
});

describe("the network access policy", () => {
	const policyWith = (env: Env, level: "hidden" | "view" | "full") => {
		const policy = structuredClone(PRESET);
		policy.levels.notes.lan = level;
		writePolicy(env.db, policy, "owner", T0);
	};

	test("a view-only network can read the page live, and what it types is dropped and audited", async () => {
		const env = environment();
		policyWith(env, "view");
		const { cookie } = await signIn(env);
		const { port } = await start(env);
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		const a = connect(port, cookie, page.id);
		await a.synced;
		a.type("must not be saved");
		await vi.waitFor(() =>
			expect(
				env.db
					.select()
					.from(audit)
					.all()
					.some((r) => r.action === "notes.refused access"),
			).toBe(true),
		);
		expect(contentOf(env, page.id)).toBe("");
		// The socket stays: it still receives what others change.
		expect(a.ws.readyState).toBe(WebSocket.OPEN);
	});

	test("the client is told that its changes are dropped, and at a later question that they are taken again", async () => {
		const env = environment();
		policyWith(env, "view");
		const { cookie } = await signIn(env);
		const { port } = await start(env);
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		const a = connect(port, cookie, page.id);
		const told: number[] = [];
		a.ws.on("message", (data: Buffer) => {
			const decoder = decoding.createDecoder(new Uint8Array(data));
			if (decoding.readVarUint(decoder) === NOTES_ACCESS_MESSAGE)
				told.push(decoding.readVarUint(decoder));
		});
		await a.synced;
		a.type("x");
		await vi.waitFor(() => expect(told).toContain(0));
		policyWith(env, "full");
		const question = () => {
			const encoder = encoding.createEncoder();
			encoding.writeVarUint(encoder, MESSAGE_SYNC);
			syncProtocol.writeSyncStep1(encoder, a.doc);
			a.ws.send(encoding.toUint8Array(encoder));
		};
		// The server answers a question at most once a second, and keeps the policy's answer as long.
		await vi.waitFor(
			() => {
				question();
				expect(told.at(-1)).toBe(1);
			},
			{ timeout: 5_000, interval: 1_200 },
		);
	});

	test("hidden: the upgrade is a 403", async () => {
		const env = environment();
		policyWith(env, "hidden");
		const { cookie } = await signIn(env);
		const { port } = await start(env);
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		expect(await refusedWith(port, cookie, `/ws/notes/${page.id}`)).toBe(403);
	});

	test("full: typing is saved as before", async () => {
		const env = environment();
		policyWith(env, "full");
		const { cookie } = await signIn(env);
		const { port } = await start(env);
		const page = env.store.create({ parentId: null, kind: "page", title: "P" });
		const a = connect(port, cookie, page.id);
		await a.synced;
		a.type("saved");
		await vi.waitFor(() => expect(contentOf(env, page.id)).toBe("saved"));
	});
});

/** The page as the store has it. */
function openStoreDoc(env: Env, id: string): Y.Doc {
	const saved = env.store.loadDoc(id);
	const doc = new Y.Doc();
	if (saved.snapshot) Y.applyUpdate(doc, saved.snapshot);
	for (const u of saved.updates) Y.applyUpdate(doc, u.bytes);
	return doc;
}
