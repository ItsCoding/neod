import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import {
	type AnswerRequest,
	type HelloReply,
	MEMORY_BODY_MAX,
	type MemoryRow,
} from "@neo/shared";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createTokenService } from "../api-tokens/service.js";
import {
	audit,
	memoryAnswer,
	memoryDevice,
	memoryDraw,
	memoryFact,
	memoryPending,
	memoryProject,
	memorySession,
} from "../db/schema.js";
import { markTunnelRequest } from "../ingress/mark.js";
import { createDecisionLog } from "./decisions.js";
import { MEMORY_DEVICE_PATH } from "./route.js";
import {
	bytesBelow,
	filesBelow,
	makeStorage,
	type StorageHarness,
} from "./test-support.js";
import { createMemory, type MemoryDeps, registerMemory } from "./wiring.js";

const ORIGIN = "https://neo.example.test";
// A made-up token in the shape of a real one, and a sentence that must not appear anywhere but sealed.
const TOKEN = `ghp_${"a1B2c3D4e5".repeat(4)}`;
const MARKER = "MARKER-the-purple-heron-4711";

let h: StorageHarness;
let app: FastifyInstance;
let memory: ReturnType<typeof createMemory>;
let tokens: ReturnType<typeof createTokenService>;
let peer: string;
let logged: string[];
let during: (() => void) | undefined;
let diskFull: boolean;

async function start(extra: Partial<MemoryDeps> = {}) {
	const app = Fastify({
		logger: {
			level: "trace",
			stream: { write: (line: string) => void logged.push(line) },
		},
	});
	app.addHook("onRequest", async (request) => {
		if (request.headers["x-test-ingress"] === "1")
			markTunnelRequest(request.raw, { subject: "s", email: "e@example.com" });
	});
	memory = createMemory({
		db: h.db,
		secrets: h.secrets,
		tokens,
		clock: h.clock,
		dir: h.disk,
		nas: h.nas,
		hostname: () => "neo-host",
		log: (message, detail) =>
			void logged.push(`${message} ${JSON.stringify(detail)}`),
		write: async (handle, data, position) => {
			during?.();
			const half = diskFull ? Math.floor(data.length / 2) : data.length;
			await handle.write(data, 0, half, position);
			if (diskFull)
				throw Object.assign(new Error(`no space near ${h.disk}`), {
					code: "ENOSPC",
				});
		},
		...extra,
	});
	registerMemory(app, memory, {
		originAllowed: (origin) => origin === ORIGIN,
		peerAddress: () => peer,
		clientIp: (request) => String(request.headers["x-test-ip"] ?? "100.64.0.1"),
	});
	await app.ready();
	return app;
}

beforeEach(async () => {
	h = await makeStorage();
	tokens = createTokenService(h.db, h.clock);
	peer = "127.0.0.1";
	logged = [];
	during = undefined;
	diskFull = false;
	app = await start();
});
afterEach(async () => {
	await app.close();
	await h.cleanup();
});

const post = (
	route: string,
	body: unknown,
	token?: string,
	headers: Record<string, string> = {},
) =>
	app.inject({
		method: "POST",
		url: `${MEMORY_DEVICE_PATH}/${route}`,
		headers: {
			"x-neo-listener": "internal",
			"content-type": "application/json",
			...(token ? { authorization: `Bearer ${token}` } : {}),
			...headers,
		},
		payload: typeof body === "string" ? body : JSON.stringify(body),
	});

/** A computer that connected the way a real one does. */
async function computer(name = "laptop") {
	const { code } = memory.devices.invite();
	const res = await post("connect", {
		v: 1,
		code,
		name,
		platform: "linux",
	});
	expect(res.statusCode).toBe(200);
	return res.json() as { device: string; token: string };
}
type Computer = Awaited<ReturnType<typeof computer>>;

/** A folder of the computer, answered. */
async function folder(
	c: Computer,
	answer: AnswerRequest["answer"] = "yes",
	repository?: string,
) {
	const localId = randomUUID();
	await post(
		"answer",
		{
			v: 1,
			localId,
			name: "app",
			answer,
			...(repository ? { repository } : {}),
		},
		c.token,
	);
	return localId;
}

const message = (uuid: string, text = `text of ${uuid}`): MemoryRow => ({
	uuid,
	at: h.now.value,
	kind: "message",
	text,
});
const rows = (
	c: Computer,
	localId: string,
	list: unknown[],
	session = "claude-session-1",
	extra: Record<string, unknown> = {},
) => {
	// as the plugin does: it names the Yes it goes by
	const gate = memory.projects.gate(c.device, localId);
	const yesAt = gate.allowed ? (gate.yesAt ?? undefined) : undefined;
	return post(
		"rows",
		{ v: 1, localId, session, yesAt, rows: list, ...extra },
		c.token,
	);
};

const sessions = () => h.db.select().from(memorySession).all();
const stored = async (at = 0) => {
	const session = sessions()[at];
	if (!session) return [];
	return memory.raw.read(session, 1, 500);
};
/** Nothing of a computer's content anywhere. */
const nothingStored = async () => {
	expect(sessions()).toEqual([]);
	expect(await filesBelow(h.disk)).toEqual([]);
};

describe("who is let in", () => {
	const bodies: Record<string, () => unknown> = {
		connect: () => ({
			v: 1,
			code: memory.devices.invite().code,
			name: "laptop",
			platform: "linux",
		}),
		hello: () => ({
			v: 1,
			folders: [{ localId: randomUUID(), name: "app" }],
		}),
		answer: () => ({
			v: 1,
			localId: randomUUID(),
			name: "app",
			answer: "yes",
		}),
		rows: () => ({
			v: 1,
			localId: randomUUID(),
			session: "s1",
			rows: [message("u1")],
		}),
		mcp: () => ({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
		activity: () => ({
			v: 1,
			localId: randomUUID(),
			session: "s1",
			events: [
				{ type: "limit", at: 1, window: "five_hour", percent: 1, account: "" },
			],
		}),
		counts: () => ({
			v: 1,
			batch: randomUUID(),
			hours: [
				{
					hour: 0,
					model: "claude-opus-5-6",
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
				},
			],
		}),
		summary: () => ({ v: 1, localId: randomUUID() }),
		remember: () => ({ v: 1, localId: randomUUID(), text: "x" }),
	};
	const written = () => [
		h.db.select().from(memoryProject).all().length,
		sessions().length,
		h.db.select().from(memoryDevice).all().length,
	];

	for (const [route, body] of Object.entries(bodies))
		test(`${route}: the private listener on loopback only, no foreign page`, async () => {
			const c = route === "connect" ? null : await computer();
			const before = written();
			const send = (headers: Record<string, string>) =>
				post(route, body(), c?.token, headers);
			expect((await send({ "x-neo-listener": "" })).statusCode).toBe(404);
			expect((await send({ "x-neo-listener": "tunnel" })).statusCode).toBe(404);
			expect((await send({ "x-test-ingress": "1" })).statusCode).toBe(404);
			peer = "192.168.1.20"; // the LAN port
			expect((await send({})).statusCode).toBe(404);
			peer = "127.0.0.1";
			expect(
				(await send({ origin: "https://evil.example.com" })).statusCode,
			).toBe(403);
			const get = await app.inject({
				method: "GET",
				url: `${MEMORY_DEVICE_PATH}/${route}`,
				headers: { "x-neo-listener": "internal" },
			});
			expect(get.statusCode).toBe(405);
			expect(written()).toEqual(before);
		});

	test("no token, another kind of token, a removed computer and an ended token are refused with nothing written", async () => {
		const gone = await computer("gone");
		memory.devices.remove(gone.device);
		const ended = await computer("ended");
		const endedRow = tokens.authenticate(ended.token);
		tokens.revoke(endedRow?.id ?? "");
		const make = (kind: "mcp" | "drop-upload" | "memory-device") =>
			tokens.create({
				kind,
				name: `other-${kind}`,
				ceiling: "read",
				allowShell: false,
				lifetime: "none",
			}).token;
		const before = written();
		const refused: [string | undefined, number][] = [
			[undefined, 401],
			["neo_nonsense", 401],
			[ended.token, 401],
			[gone.token, 401],
			[make("mcp"), 403],
			[make("drop-upload"), 403],
			// a token of the right kind that belongs to no computer
			[make("memory-device"), 403],
		];
		let n = 0;
		for (const [token, status] of refused)
			for (const route of ["hello", "answer", "rows"]) {
				const res = await post(route, bodies[route]?.(), token, {
					// one address each, so the pause after failures does not answer instead
					"x-test-ip": `100.64.1.${++n}`,
				});
				expect(res.statusCode, `${route} ${token?.slice(0, 8)}`).toBe(status);
			}
		expect(written()).toEqual(before);
	});

	test("after five wrong tokens further wrong ones pause; a good token from the same address is still served", async () => {
		const c = await computer();
		const removed = await computer("tower");
		memory.devices.remove(removed.device);
		for (let i = 0; i < 4; i++)
			expect(
				(await post("hello", bodies.hello?.(), "neo_wrong")).statusCode,
			).toBe(401);
		// a removed computer behind the same address goes on asking
		expect(
			(await post("hello", bodies.hello?.(), removed.token)).statusCode,
		).toBe(401);
		for (const token of ["neo_wrong", removed.token, undefined]) {
			const res = await post("hello", bodies.hello?.(), token);
			expect(res.statusCode).toBe(429);
			expect(res.json()).toEqual({ error: "later", retryAfter: 900 });
			expect(res.headers["retry-after"]).toBe("900");
		}
		for (let i = 0; i < 3; i++)
			expect((await post("hello", bodies.hello?.(), c.token)).statusCode).toBe(
				200,
			);
		// and the good one does not lift the pause of the wrong ones
		expect(
			(await post("hello", bodies.hello?.(), "neo_wrong")).statusCode,
		).toBe(429);
		h.now.value += 16 * 60_000;
		expect(
			(await post("hello", bodies.hello?.(), "neo_wrong")).statusCode,
		).toBe(401);
	});

	test("a code is good once; after five wrong tries even the right one waits", async () => {
		const request = (code: string) => ({
			v: 1,
			code,
			name: "laptop",
			platform: "linux",
		});
		const { code } = memory.devices.invite();
		expect((await post("connect", request(code))).statusCode).toBe(200);
		expect((await post("connect", request(code))).json()).toEqual({
			error: "code",
		});
		const next = memory.devices.invite().code;
		for (let i = 0; i < 4; i++)
			expect((await post("connect", request("AAAA-AAAA"))).statusCode).toBe(
				401,
			);
		expect((await post("connect", request(next))).statusCode).toBe(429);
		// the code is still open for another address
		expect(
			(await post("connect", request(next), undefined, { "x-test-ip": "b" }))
				.statusCode,
		).toBe(200);
		expect(h.db.select().from(memoryDevice).all()).toHaveLength(2);
		expect(
			h.db
				.select()
				.from(audit)
				.all()
				.map((a) => [a.action, a.target]),
		).toEqual([
			["memory.device.connect", "laptop"],
			["memory.device.connect", "laptop"],
		]);
	});

	test("codes cannot be guessed from many addresses either", async () => {
		const request = (code: string) => ({
			v: 1,
			code,
			name: "laptop",
			platform: "linux",
		});
		const { code } = memory.devices.invite();
		for (let i = 0; i < 30; i++)
			await post("connect", request("AAAA-AAAA"), undefined, {
				"x-test-ip": `100.64.2.${i}`,
			});
		expect(
			(await post("connect", request(code), undefined, { "x-test-ip": "z" }))
				.statusCode,
		).toBe(429);
	});

	test("a body over 2 MiB, one that is no JSON and one with an unknown field get a code only", async () => {
		const c = await computer();
		const localId = await folder(c);
		const big = await post(
			"rows",
			`{"v":1,"x":"${"a".repeat(MEMORY_BODY_MAX)}"}`,
			c.token,
		);
		expect(big.statusCode).toBe(413);
		expect(big.json()).toEqual({ error: "too-large" });
		for (const body of [
			`{"v":1, ${MARKER}`,
			{ v: 1, localId, session: "s", rows: [], [MARKER]: 1 },
			{ v: 2, localId, session: "s", rows: [] },
		]) {
			const res = await post("rows", body, c.token);
			expect(res.statusCode).toBe(400);
			expect(res.json()).toEqual({ error: "invalid" });
		}
		const type = await post("rows", MARKER, c.token, {
			"content-type": "text/plain",
		});
		expect(type.statusCode).toBe(415);
		expect(logged.join("")).not.toContain(MARKER);
		await nothingStored();
	});
});

describe("before and without a Yes", () => {
	test("a folder is a name: a path in it is refused and nothing is written", async () => {
		const c = await computer();
		for (const name of ["/home/someone/app", "..", "C:\\work"]) {
			const res = await post(
				"hello",
				{ v: 1, folders: [{ localId: randomUUID(), name }] },
				c.token,
			);
			expect(res.statusCode).toBe(400);
		}
		// no path, remote or count before a Yes
		const res = await post(
			"answer",
			{
				v: 1,
				localId: randomUUID(),
				name: "app",
				answer: "later",
				repository: "https://example.com/demo/app",
			},
			c.token,
		);
		expect(res.statusCode).toBe(400);
		expect(h.db.select().from(memoryProject).all()).toEqual([]);
	});

	test("a computer hears only about its own folders", async () => {
		const a = await computer("a");
		const b = await computer("b");
		const localId = await folder(a);
		const res = await post(
			"hello",
			{ v: 1, folders: [{ localId, name: "other" }] },
			b.token,
		);
		expect(res.json()).toEqual({
			projects: [
				{ localId, answer: null, older: null, revision: 0, now: h.now.value },
			],
			countNo: true,
		});
	});

	// a folder answered No is named no more, so a change made in the app has to reach its computer without being asked for
	test("hello tells of this computer's other folders that send, and of no name", async () => {
		const c = await computer();
		const sends = await folder(c, "yes");
		const facts = await folder(c, "facts");
		const blocked = await folder(c, "yes");
		await folder(c, "no");
		await folder(c, "later");
		await folder(await computer("tower"), "yes");
		const project = memory.projects.gate(c.device, blocked);
		if (!project.allowed) throw new Error("not allowed");
		memory.projects.block(project.projectId, true);
		const open = randomUUID();
		const res = await post(
			"hello",
			{ v: 1, folders: [{ localId: open, name: "app" }] },
			c.token,
		);
		const reply = res.json() as HelloReply;
		expect(reply.projects.map((p) => p.localId)).toEqual([open]);
		expect(reply.others?.map((p) => [p.localId, p.answer]).sort()).toEqual(
			[
				[sends, "yes"],
				[facts, "facts"],
			].sort(),
		);
		expect(res.body).not.toContain('"name"');

		// what was named is not told twice, and with nothing left the field is absent
		const again = await post(
			"hello",
			{
				v: 1,
				folders: [sends, facts].map((localId) => ({ localId, name: "app" })),
			},
			c.token,
		);
		expect(again.json()).not.toHaveProperty("others");
	});

	test("rows are answered with stop, and neither stored nor logged", async () => {
		const c = await computer();
		const unknown = randomUUID();
		for (const [localId, answer] of [
			[unknown, null],
			[await folder(c, "later"), "later"],
			[await folder(c, "facts"), "facts"],
			[await folder(c, "no"), "no"],
		] as const) {
			const res = await rows(c, localId, [message("u1", MARKER)], "s1", {
				title: MARKER,
			});
			expect(res.statusCode).toBe(200);
			expect(res.json()).toEqual({ stop: true, answer });
		}
		await nothingStored();
		expect(h.db.$client.serialize().includes(MARKER)).toBe(false);
		expect(logged.join("")).not.toContain(MARKER);
	});
});

describe("an Only facts folder", () => {
	/** A second start with something to draw with; the model itself is never asked here. */
	async function drawing() {
		const state = { ready: "ready" as "ready" | "no-key" | "limit" | "off" };
		await app.close();
		app = await start({
			draw: {
				apiKey: () => "test-key",
				usage: {
					reserveMemory: () => ({ settle() {}, drop() {} }),
					sourceMonthMicros: () => 0,
				},
				model: {
					ready: () => state.ready,
					keyed: () => state.ready !== "no-key",
					affords: () => true,
					draw: async () => ({ ok: true, facts: [] }),
				},
			},
		});
		return state;
	}
	const waiting = () => h.db.select().from(memoryPending).all();

	test("is refused without a key, over the limit and switched off, and nothing is written", async () => {
		const state = await drawing();
		const c = await computer();
		const localId = await folder(c, "facts");
		for (const ready of ["no-key", "limit", "off"] as const) {
			state.ready = ready;
			const res = await rows(c, localId, [message("u1", MARKER)]);
			expect(res.json()).toEqual({ stop: true, answer: "facts" });
		}
		expect(waiting()).toEqual([]);
		expect(await filesBelow(`${h.disk}-pending`)).toEqual([]);
		await nothingStored();
	});

	test("has its rows wait sealed: no session, no raw file, no index, no export, no log", async () => {
		await drawing();
		const c = await computer();
		const localId = await folder(c, "facts");
		const seen: string[] = [];
		memory.onStored((session) => seen.push(session.id));
		const res = await rows(c, localId, [message("u1", MARKER)], undefined, {
			title: `title ${MARKER}`,
		});
		expect(res.json()).toEqual({ stored: 1, known: 0 });
		expect((await rows(c, localId, [message("u1", MARKER)])).json()).toEqual({
			stored: 0,
			known: 1,
		});
		await nothingStored();
		expect(seen).toEqual([]);
		expect(h.db.select().from(memoryDraw).all()).toEqual([]);
		expect(waiting()).toMatchObject([{ rows: 1, deviceId: c.device }]);
		expect(await filesBelow(`${h.disk}-pending`)).toHaveLength(1);
		expect((await bytesBelow(h.dir)).toString("latin1")).not.toContain(MARKER);
		expect(logged.join("\n")).not.toContain(MARKER);
		const hello = await post(
			"hello",
			{ v: 1, folders: [{ localId, name: "app" }] },
			c.token,
		);
		expect(hello.json()).toMatchObject({
			projects: [{ answer: "facts", take: true }],
		});
	});

	test("nothing of it waits once the answer is No", async () => {
		await drawing();
		const c = await computer();
		const localId = await folder(c, "facts");
		await rows(c, localId, [message("u1", MARKER)]);
		await post("answer", { v: 1, localId, name: "app", answer: "no" }, c.token);
		const res = await rows(c, localId, [message("u2", MARKER)]);
		expect(res.json()).toEqual({ stop: true, answer: "no" });
		await memory.draw.queue.tick();
		expect(await filesBelow(`${h.disk}-pending`)).toEqual([]);
		expect(memory.pending.lost()).toBe(1);
	});
});

describe("the summary and remember", () => {
	const ask = (c: Computer, localId: string) =>
		post("summary", { v: 1, localId }, c.token);
	const remember = (
		c: Computer,
		localId: string,
		text: string,
		extra: Record<string, unknown> = {},
	) =>
		post("remember", { v: 1, localId, text, by: "command", ...extra }, c.token);
	const facts = () => h.db.select().from(memoryFact).all();

	test("a Yes folder keeps what the owner asked for as said, and is told it at the next start", async () => {
		const c = await computer();
		const localId = await folder(c);
		await rows(c, localId, [message("u1")], "s1");
		const empty = (await ask(c, localId)).json();
		expect(empty.text).toBe("");
		const project = empty.project as string;
		const kept = await remember(c, localId, "the hose is in the shed", {
			session: "s1",
			by: "command",
		});
		expect(kept.json()).toMatchObject({ outcome: "added" });
		expect(facts()).toMatchObject([
			{
				projectId: project,
				level: "owner",
				origin: "command",
				sessionId: sessions()[0]?.id,
				number: 1,
				deviceId: c.device,
			},
		]);
		const told = (await ask(c, localId)).json();
		expect(told).toMatchObject({ project });
		expect(told.text).toContain("the hose is in the shed");
		expect(
			(await remember(c, localId, "The hose is in the shed")).json(),
		).toMatchObject({ outcome: "known" });
	});

	test("an Only facts folder too, whether or not neod can draw now", async () => {
		const c = await computer();
		const localId = await folder(c, "facts");
		const kept = await remember(c, localId, "the gate sticks", {
			kind: "open",
			by: "command",
		});
		expect(kept.json()).toMatchObject({ outcome: "added" });
		expect(facts()).toMatchObject([
			{ kind: "open", level: "owner", sessionId: null, deviceId: c.device },
		]);
		expect((await ask(c, localId)).json().text).toContain("the gate sticks");
	});

	test("Claude's own call is said only with the typed sentence, and tells that", async () => {
		const c = await computer();
		const localId = await folder(c);
		const quote = "We keep the hose in the shed, please note that.";
		await remember(c, localId, "We keep a hose in our shed", {
			by: "claude",
			quote,
		});
		// a wording the sentence does not carry, and a plugin that does not say who asks
		await remember(c, localId, "The shed may be emptied", {
			by: "claude",
			quote,
		});
		await remember(c, localId, "The gate may stay open", { by: undefined });
		expect(facts()).toMatchObject([
			{ level: "said", origin: "claude" },
			{ level: "guess", origin: "claude" },
			{ level: "guess", origin: "claude" },
		]);
		const told = (await ask(c, localId)).json().text;
		expect(told).toContain(quote);
		expect(told).not.toContain("a hose in our shed");
		expect(told).not.toContain("emptied");
		expect(told).not.toContain("gate");
	});

	test("what the owner deleted stays deleted, until they type it again", async () => {
		const c = await computer();
		const localId = await folder(c);
		const quote = "We keep the hose in the shed, please note that.";
		const made = await remember(c, localId, "Hose in the shed", {
			by: "claude",
			quote,
		});
		memory.facts.delete([made.json().id]);
		expect(
			(
				await remember(c, localId, "Hose in the shed", { by: "claude", quote })
			).json(),
		).toMatchObject({ outcome: "deleted", id: null });
		expect(
			(await remember(c, localId, quote, { by: "command" })).json(),
		).toMatchObject({ outcome: "added" });
	});

	test.each(["no", "later", null] as const)(
		"a folder answered %s: an empty summary, and remember stops",
		async (answer) => {
			const c = await computer();
			const localId = answer === null ? randomUUID() : await folder(c, answer);
			expect((await ask(c, localId)).json()).toEqual({ text: "" });
			expect((await remember(c, localId, "not kept")).json()).toEqual({
				stop: true,
				answer,
			});
			expect(facts()).toEqual([]);
		},
	);

	test("a blocked project: the same", async () => {
		const c = await computer();
		const localId = await folder(c);
		h.db.update(memoryProject).set({ blocked: true }).run();
		expect((await ask(c, localId)).json()).toEqual({ text: "" });
		expect((await remember(c, localId, "not kept")).json()).toEqual({
			stop: true,
			answer: "no",
		});
		expect(facts()).toEqual([]);
	});

	test("a key in it stores nothing and says so; nothing of it is logged", async () => {
		const c = await computer();
		const localId = await folder(c);
		const res = await remember(c, localId, `the token is ${TOKEN}`);
		expect(res.json()).toEqual({ id: null, outcome: "secret" });
		expect((await remember(c, localId, "x".repeat(501))).statusCode).toBe(400);
		expect(facts()).toEqual([]);
		expect(logged.join("\n")).not.toContain(TOKEN);
	});
});

describe("receiving", () => {
	test("rows are stored once and counted; title, times and waiting are kept", async () => {
		const c = await computer();
		const localId = await folder(c);
		const seen: string[] = [];
		memory.onStored((session) => seen.push(session.id));
		const list = [{ ...message("u1"), at: h.now.value - 5000 }, message("u2")];
		const res = await rows(c, localId, list, "claude-session-1", {
			title: "Fix the build",
			waiting: 7,
		});
		expect(res.json()).toEqual({ stored: 2, known: 0 });
		expect((await rows(c, localId, list)).json()).toEqual({
			stored: 0,
			known: 2,
		});
		expect(sessions()).toHaveLength(1);
		expect(sessions()[0]).toMatchObject({
			externalId: "claude-session-1",
			title: "Fix the build",
			startedAt: h.now.value - 5000,
			lastAt: h.now.value,
			rows: 2,
			deviceId: c.device,
		});
		expect(await stored()).toEqual(list);
		expect(h.db.select().from(memoryDevice).get()).toMatchObject({
			waiting: 7,
			lastSeenAt: h.now.value,
		});
		expect(seen).toEqual([sessions()[0]?.id]);
		// a title alone renames; it makes no session
		await rows(c, localId, [], "claude-session-1", { title: "Another" });
		await rows(c, localId, [], "claude-session-2", { title: "Empty" });
		expect(sessions().map((s) => s.title)).toEqual(["Another"]);
	});

	test("a delivery says when the session is due for facts, and whether a person typed in it", async () => {
		const c = await computer();
		const localId = await folder(c);
		const due = () => h.db.select().from(memoryDraw).all();
		await rows(c, localId, [message("u1")]);
		expect(due()).toMatchObject([
			{ interactive: true, nextAt: h.now.value + 20 * 60_000 },
		]);
		h.now.value += 60_000;
		await rows(c, localId, [message("u2")], undefined, { interactive: false });
		await rows(c, localId, [message("u3")]);
		expect(due()).toMatchObject([
			{ interactive: false, nextAt: h.now.value + 20 * 60_000 },
		]);
		// only "no person typed" can be said, never that one did
		const res = await rows(c, localId, [message("u4")], undefined, {
			interactive: true,
		});
		expect(res.statusCode).toBe(400);
	});

	test("the mark of a typed row is kept, and a computer cannot say anything else about it", async () => {
		const c = await computer();
		const localId = await folder(c);
		const list = [{ ...message("u1"), typed: true as const }, message("u2")];
		await rows(c, localId, list);
		expect(await stored()).toEqual(list);
		const res = await rows(c, localId, [{ ...message("u3"), typed: false }]);
		expect(res.statusCode).toBe(400);
	});

	test("secrets the computer let through do not reach the disk or the database", async () => {
		const c = await computer(TOKEN);
		const localId = randomUUID();
		await post("hello", { v: 1, folders: [{ localId, name: TOKEN }] }, c.token);
		await post(
			"answer",
			{
				v: 1,
				localId,
				name: TOKEN,
				answer: "yes",
				folder: `~/${TOKEN}`,
				repository: `https://example.com/demo/${TOKEN}`,
			},
			c.token,
		);
		const res = await rows(
			c,
			localId,
			[
				message("u1", `the token is ${TOKEN}`),
				{
					uuid: "u2",
					at: h.now.value,
					kind: "command",
					text: `export TOKEN=${TOKEN}`,
					output: `token=${TOKEN}`,
					file: `/tmp/${TOKEN}`,
				},
				{
					uuid: "u3",
					at: h.now.value,
					kind: "change",
					file: "/x/.env",
					text: "PLAIN=plainvalue",
				},
			],
			"s1",
			{ title: `about ${TOKEN}` },
		);
		expect(res.json()).toEqual({ stored: 3, known: 0 });
		const everything = JSON.stringify(await stored());
		expect(everything).toContain("[secret removed:");
		expect(everything).not.toContain(TOKEN);
		expect(everything).not.toContain("plainvalue");
		expect(h.db.$client.serialize().includes(TOKEN)).toBe(false);
		expect((await bytesBelow(h.dir)).includes(TOKEN)).toBe(false);
		expect(logged.join("")).not.toContain(TOKEN);
	});

	test("a row of an unknown kind, a thinking block or a read with output refuses the delivery", async () => {
		const c = await computer();
		const localId = await folder(c);
		for (const bad of [
			{ uuid: "x", at: 1, kind: "thinking", text: "hm" },
			{ uuid: "x", at: 1, kind: "image", text: "…" },
			{ uuid: "x", at: 1, kind: "read", text: "", file: "a", output: "body" },
			{ ...message("x"), attachment: "body" },
		]) {
			const res = await rows(c, localId, [message("u1"), bad]);
			expect(res.statusCode).toBe(400);
		}
		await nothingStored();
	});

	for (const [change, how] of [
		[
			"the computer's answer becomes No",
			(c: Computer, id: string) =>
				memory.projects.setAnswer(id, c.device, "no"),
		],
		[
			"the project gets No on all computers",
			(_c: Computer, id: string) => memory.projects.block(id, true),
		],
	] as const)
		test(`${change} while a delivery is written: nothing of it counts`, async () => {
			const c = await computer();
			const localId = await folder(c);
			await rows(c, localId, [message("u1")]);
			const before = await bytesBelow(h.disk);
			during = () => how(c, sessions()[0]?.projectId ?? "");
			const res = await rows(c, localId, [message("u2", MARKER)], undefined, {
				title: "late",
			});
			during = undefined;
			expect(res.json()).toEqual({ stop: true, answer: "no" });
			expect(sessions()[0]).toMatchObject({ rows: 1, title: "" });
			expect(await bytesBelow(h.disk)).toEqual(before);
			expect((await stored()).map((r) => r.uuid)).toEqual(["u1"]);
		});

	test("No while the very first delivery is written leaves no session", async () => {
		const c = await computer();
		const localId = await folder(c);
		during = () => {
			const id = sessions()[0]?.projectId ?? "";
			memory.projects.setAnswer(id, c.device, "no");
		};
		expect((await rows(c, localId, [message("u1")])).json()).toEqual({
			stop: true,
			answer: "no",
		});
		expect(sessions()).toEqual([]);
		expect(await filesBelow(h.disk)).toEqual([]);
	});

	test("access removed while a delivery is written: nothing of it counts", async () => {
		const c = await computer();
		const localId = await folder(c);
		during = () => void memory.devices.remove(c.device);
		const res = await rows(c, localId, [message("u1")]);
		expect(res.statusCode).toBe(403);
		expect(res.json()).toEqual({ error: "forbidden" });
		expect(sessions()).toEqual([]);
	});

	test("ten sessions at once, then all of them again: nothing lost, nothing double", async () => {
		const c = await computer();
		const localId = await folder(c);
		const send = () =>
			Promise.all(
				Array.from({ length: 10 }, (_, i) =>
					rows(
						c,
						localId,
						[message(`a${i}`), message(`b${i}`)],
						`claude-${i % 8}`,
					),
				),
			);
		const first = (await send()).map((r) => r.json());
		expect(first.reduce((sum, r) => sum + r.stored, 0)).toBe(20);
		const second = (await send()).map((r) => r.json());
		expect(second.reduce((sum, r) => sum + r.stored, 0)).toBe(0);
		expect(second.reduce((sum, r) => sum + r.known, 0)).toBe(20);
		expect(sessions()).toHaveLength(8);
		expect(sessions().reduce((sum, s) => sum + s.rows, 0)).toBe(20);
	});

	test("a session taken up on a second computer is that computer's own part, without doubles", async () => {
		const a = await computer("a");
		const b = await computer("b");
		const repo = "https://example.com/demo/app";
		const onA = await folder(a, "yes", repo);
		await rows(a, onA, [message("u1"), message("u2")]);
		const onB = await folder(b, "yes", repo);
		const res = await rows(b, onB, [
			message("u1"),
			message("u2"),
			message("u3"),
		]);
		expect(res.json()).toEqual({ stored: 1, known: 2 });
		// and a transcript that got shorter sends what neod already has
		expect((await rows(a, onA, [message("u3")])).json()).toEqual({
			stored: 0,
			known: 1,
		});
		expect(sessions().map((s) => [s.deviceId, s.rows])).toEqual([
			[a.device, 2],
			[b.device, 1],
		]);
		expect((await stored(1)).map((r) => r.uuid)).toEqual(["u3"]);
		// what one computer sent, and "keep or delete?", are exactly its rows
		memory.projects.setAnswer(sessions()[0]?.projectId ?? "", b.device, "no");
		expect(
			h.db
				.select()
				.from(memoryAnswer)
				.all()
				.map((e) => [e.deviceId, e.keepPending]),
		).toEqual([
			[a.device, false],
			[b.device, true],
		]);
	});

	test("disk full: 'later' with a waiting time, nothing told, and the next try stores it", async () => {
		const c = await computer();
		const localId = await folder(c);
		diskFull = true;
		const res = await rows(c, localId, [message("u1", MARKER)]);
		expect(res.statusCode).toBe(503);
		expect(res.json()).toEqual({ error: "later", retryAfter: 300 });
		expect(res.headers["retry-after"]).toBe("300");
		expect(sessions()).toEqual([]);
		expect(logged.join("")).not.toContain(MARKER);
		diskFull = false;
		expect((await rows(c, localId, [message("u1", MARKER)])).json()).toEqual({
			stored: 1,
			known: 0,
		});
		expect((await stored()).map((r) => r.text)).toEqual([MARKER]);
	});

	test("NAS gone: 'later', and the session file stays readable", async () => {
		h.neoShare();
		const c = await computer();
		const localId = await folder(c);
		await memory.raw.moveTo("nas");
		await rows(c, localId, [message("u1")]);
		h.nas.state.gone = true;
		const res = await rows(c, localId, [message("u2")]);
		expect(res.statusCode).toBe(503);
		expect(res.json().error).toBe("later");
		h.nas.state.gone = false;
		expect((await stored()).map((r) => r.uuid)).toEqual(["u1"]);
		expect((await rows(c, localId, [message("u2")])).json()).toEqual({
			stored: 1,
			known: 0,
		});
	});
});

describe("output that is not kept", () => {
	test("is marked in what is stored, also from a plugin that sends no mark", async () => {
		const c = await computer();
		const localId = await folder(c);
		const command = (uuid: string, text: string, output?: string) => ({
			uuid,
			at: h.now.value,
			kind: "command",
			text,
			...(output === undefined ? {} : { output }),
		});
		await rows(c, localId, [
			command("u1", "cat .env", "KEY=plainvalue"),
			command("u2", "cat .env"),
			command("u3", "ls", "a.txt"),
		]);
		const have = await stored();
		expect(have.map((row) => [row.output, row.outputLeftOut])).toEqual([
			[undefined, true],
			[undefined, true],
			["a.txt", undefined],
		]);
	});
});

describe("how much at once", () => {
	test("too much from one computer is 'later' with the time to wait, not an error that counts", async () => {
		await app.close();
		app = await start({ limits: { deviceRequests: 3 } });
		const c = await computer();
		const hello = () => post("hello", { v: 1, folders: [] }, c.token);
		for (let i = 0; i < 3; i++) expect((await hello()).statusCode).toBe(200);
		for (let i = 0; i < 8; i++) {
			const res = await hello();
			expect(res.statusCode).toBe(429);
			expect(res.json()).toEqual({ error: "later", retryAfter: 60 });
			expect(res.headers["retry-after"]).toBe("60");
		}
		h.now.value += 60_000;
		expect((await hello()).statusCode).toBe(200);
	});

	test("bytes count too, and so does everything from one address", async () => {
		await app.close();
		app = await start({
			limits: { deviceBytes: 2000, addressRequests: 6 },
		});
		const c = await computer();
		const localId = await folder(c);
		const res = await rows(c, localId, [message("u1", "word ".repeat(600))]);
		expect(res.statusCode).toBe(429);
		await nothingStored();
		// connect and answer came before; four more reach the six of the address
		for (let i = 0; i < 4; i++)
			expect(
				(await post("hello", { v: 1, folders: [] }, c.token)).statusCode,
			).toBe(200);
		const other = await post("connect", {
			v: 1,
			code: memory.devices.invite().code,
			name: "other",
			platform: "linux",
		});
		expect(other.statusCode).toBe(429);
	});
});

describe("when neod cannot take anything", () => {
	test("a database that knows computers without a list: every route is 'later' until confirmed", async () => {
		const c = await computer();
		const localId = await folder(c);
		await app.close();
		await rm(`${h.disk}-deletions`, { recursive: true });
		app = await start();
		const code = memory.devices.invite().code;
		for (const [route, body, token] of [
			["connect", { v: 1, code, name: "new", platform: "linux" }, undefined],
			["hello", { v: 1, folders: [] }, c.token],
			["answer", { v: 1, localId, name: "app", answer: "yes" }, c.token],
			[
				"rows",
				{ v: 1, localId, session: "s1", rows: [message("u1")] },
				c.token,
			],
		] as const) {
			const res = await post(route, body, token);
			expect(res.statusCode, route).toBe(503);
			expect(res.json()).toEqual({ error: "later", retryAfter: 300 });
		}
		await nothingStored();
		expect(h.db.select().from(memoryDevice).all()).toHaveLength(1);
		// a stranger still hears only that they are not known
		expect((await post("hello", { v: 1, folders: [] })).statusCode).toBe(401);
		memory.receiving.confirm();
		expect((await rows(c, localId, [message("u1")])).json()).toEqual({
			stored: 1,
			known: 0,
		});
	});

	test("a nearly full disk: rows are 'later', and the state says why", async () => {
		await app.close();
		let free = 1000;
		app = await start({
			statfs: async () => ({ bsize: 1, blocks: 10 ** 12, bavail: free }),
		});
		const c = await computer();
		const localId = await folder(c);
		const res = await rows(c, localId, [message("u1")]);
		expect(res.statusCode).toBe(503);
		expect(res.json().error).toBe("later");
		await nothingStored();
		expect(await memory.receiving.state()).toEqual({
			open: false,
			reason: "disk-full",
		});
		free = 10 ** 11;
		expect((await rows(c, localId, [message("u1")])).json()).toEqual({
			stored: 1,
			known: 0,
		});
		expect(await memory.receiving.state()).toEqual({
			open: true,
			reason: null,
		});
		// what neod has already is answered also when there is no room
		free = 1000;
		expect((await rows(c, localId, [message("u1")])).json()).toEqual({
			stored: 0,
			known: 1,
		});
	});

	/** The share answers only when let go: every look at it hangs until then. */
	function hangingNas() {
		const mounted = h.nas.ensureMounted;
		let release = () => {};
		const let_go = new Promise<void>((resolve) => {
			release = resolve;
		});
		h.nas.ensureMounted = async (name: string) => {
			await let_go;
			return mounted(name);
		};
		return () => {
			h.nas.ensureMounted = mounted;
			release();
		};
	}

	for (const what of ["a look at the share", "a write"] as const)
		test(`${what} that hangs on the NAS: 'later' after the limit, and nothing else waits`, async () => {
			h.neoShare();
			await app.close();
			let hang: Promise<void> | null = null;
			app = await start({
				nasLimitMs: 300,
				write: async (handle, data, position) => {
					await hang;
					await handle.write(data, 0, data.length, position);
				},
			});
			const c = await computer();
			const localId = await folder(c);
			await memory.raw.moveTo("nas");
			let release = () => {};
			if (what === "a write")
				hang = new Promise<void>((resolve) => {
					release = resolve;
				});
			else release = hangingNas();
			const first = await rows(c, localId, [message("u1")]);
			expect(first.statusCode).toBe(503);
			expect(first.json().error).toBe("later");
			// the next one does not wait for it, and other requests do not notice
			const since = performance.now();
			expect((await rows(c, localId, [message("u1")])).statusCode).toBe(503);
			expect(performance.now() - since).toBeLessThan(250);
			expect(
				(await post("hello", { v: 1, folders: [] }, c.token)).statusCode,
			).toBe(200);
			expect((await memory.receiving.state()).reason).toBe("nas-away");
			release();
			hang = null;
			await new Promise((r) => setTimeout(r, 100));
			expect((await rows(c, localId, [message("u1")])).json()).toEqual({
				stored: 1,
				known: 0,
			});
			expect((await stored()).map((r) => r.uuid)).toEqual(["u1"]);
		});

	test("a hanging NAS does not hold up the start", async () => {
		h.neoShare();
		const c = await computer();
		const localId = await folder(c);
		await memory.raw.moveTo("nas");
		await rows(c, localId, [message("u1")]);
		const { id, projectId } = sessions()[0] ?? { id: "", projectId: "" };
		memory.places.save({
			...memory.places.state(),
			moving: { location: "disk" },
		});
		await app.close();
		createDecisionLog(`${h.disk}-deletions`).record({
			kind: "session",
			project: projectId,
			id,
			at: h.now.value,
		});
		const release = hangingNas();
		const since = performance.now();
		app = await start({ nasLimitMs: 300 });
		expect(performance.now() - since).toBeLessThan(2000);
		expect(sessions()).toEqual([]);
		expect(
			(await post("hello", { v: 1, folders: [] }, c.token)).statusCode,
		).toBe(200);
		release();
	});
});

describe("at the start", () => {
	test("what was deleted and came back is gone before a request is answered", async () => {
		const c = await computer();
		const localId = await folder(c);
		await rows(c, localId, [message("u1")]);
		const { projectId } = sessions()[0] ?? { projectId: "" };
		await app.close();
		createDecisionLog(`${h.disk}-deletions`).record({
			kind: "project",
			id: projectId,
			at: h.now.value,
		});
		app = await start();
		expect(h.db.select().from(memoryProject).all()).toEqual([]);
		expect(sessions()).toEqual([]);
	});
});

describe("a deleted conversation", () => {
	/** What neod answers to rows it had already: the computer moves on. */
	const had = (known: number) => ({ stored: 0, known });
	const gone = async (session: string) => {
		expect(sessions().map((s) => s.externalId)).not.toContain(session);
	};

	test("is not taken again, with its old rows or new ones; others still are", async () => {
		const c = await computer();
		const site = await folder(c);
		await rows(c, site, [message("u1")], "deleted-1");
		const [{ projectId } = { projectId: "" }] = sessions();
		await memory.removal.delete({ by: "project", project: projectId });
		await gone("deleted-1");

		const again = await rows(c, site, [message("u1")], "deleted-1");
		expect(again.statusCode).toBe(200);
		expect(again.json()).toEqual(had(1));
		const more = await rows(c, site, [message("u2")], "deleted-1", {
			title: "back again",
		});
		expect(more.json()).toEqual(had(1));
		const title = await rows(c, site, [], "deleted-1", { title: "back" });
		expect(title.json()).toEqual(had(0));
		await nothingStored();

		const other = await rows(c, site, [message("u3")], "kept-1");
		expect(other.json()).toEqual({ stored: 1, known: 0 });
	});

	test("stays deleted after a restart, and for a project that was forgotten and answered anew", async () => {
		const c = await computer();
		const site = await folder(c);
		await rows(c, site, [message("u1")], "deleted-1");
		const [{ projectId } = { projectId: "" }] = sessions();
		await memory.removal.forget(projectId);
		await app.close();
		app = await start();

		const anew = await folder(c);
		const again = await rows(c, anew, [message("u1")], "deleted-1");
		expect(again.json()).toEqual(had(1));
		await nothingStored();
	});

	test("by age stays deleted too", async () => {
		const c = await computer();
		const site = await folder(c);
		await rows(c, site, [message("u1")], "old-1");
		await memory.removal.deleteBefore(h.now.value + 1);

		const again = await rows(c, site, [message("u1")], "old-1");
		expect(again.json()).toEqual(had(1));
		await nothingStored();
	});

	test("is one computer's: another computer's conversation of the same id is stored", async () => {
		const laptop = await computer("laptop");
		const tower = await computer("tower");
		const here = await folder(laptop);
		await rows(laptop, here, [message("u1")], "same-id");
		await memory.removal.delete({ by: "device", device: laptop.device });

		const there = await folder(tower);
		const sent = await rows(tower, there, [message("u1")], "same-id");
		expect(sent.json()).toEqual({ stored: 1, known: 0 });
		expect(sessions().map((s) => s.deviceId)).toEqual([tower.device]);
	});
});
