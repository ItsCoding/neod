import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MemoryRow } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createTokenService } from "../../api-tokens/service.js";
import {
	neoSelfPathsFromEnv,
	SELF_MOUNTS,
} from "../../backups/neo-self/paths.js";
import { runMigrations } from "../../db/migrate.js";
import { type Db, openDb } from "../../db/open.js";
import { memoryDevice } from "../../db/schema.js";
import { SecretStore } from "../../secrets/store.js";
import { memoryDirs } from "../location.js";
import { bytesBelow, filesBelow, NOW } from "../test-support.js";
import { createMemory, type Memory } from "../wiring.js";
import type { DrawModel } from "./model.js";
import { writeDrawSettings } from "./settings.js";
import type { DrawnFact } from "./types.js";

// The proof that the text of an "Only facts" session is gone once it is drawn or given up: in no file of Memory and in no
// byte of the database. A made-up marker stands for the conversation.

const MARKER = "zzMARKER-the-green-heron-815";
const HOUR = 3_600_000;

let dir: string;
let db: Db;
let memory: Memory;
let logged: string[];
const now = { value: NOW };
const dataKey = randomBytes(32);
const state = {
	ready: "ready" as ReturnType<DrawModel["ready"]>,
	key: true,
	fail: false,
};

const model: DrawModel = {
	ready: () => (state.key ? state.ready : "no-key"),
	keyed: () => state.key,
	affords: () => true,
	async draw(call) {
		if (state.fail) return { ok: false, code: "api" };
		const facts: DrawnFact[] = call.rows.map((row) => ({
			kind: "decision",
			text: row.text,
			quote: row.text,
			row: row.number,
			replaces: null,
		}));
		return { ok: true, facts };
	},
};

/** Memory over the same database file and folders: a second call is a restart. */
function start() {
	const clock = () => now.value;
	const made = createMemory({
		db,
		secrets: new SecretStore(db, dataKey, clock),
		tokens: createTokenService(db, clock),
		clock,
		dir: join(dir, "memory"),
		log: (message, detail) =>
			void logged.push(`${message} ${JSON.stringify(detail)}`),
		draw: {
			apiKey: () => (state.key ? "test-key" : undefined),
			usage: {
				reserveMemory: () => ({ settle() {}, drop() {} }),
				sourceMonthMicros: () => 0,
			},
			model,
		},
	});
	return made;
}

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "neo-memory-proof-"));
	db = openDb(join(dir, "neo.db"));
	runMigrations(db);
	logged = [];
	now.value = NOW;
	state.ready = "ready";
	state.key = true;
	state.fail = false;
	writeDrawSettings(
		db,
		{ on: true, model: "claude-sonnet-5-5", limitUsd: 10, chats: true },
		1,
	);
	memory = start();
});
afterEach(async () => {
	memory.stop();
	db.$client.close();
	await rm(dir, { recursive: true, force: true });
});

const local = randomUUID();
const pendingDir = () => memoryDirs(join(dir, "memory")).pending;
const rows: MemoryRow[] = [
	{ uuid: "u1", at: NOW, kind: "message", text: `We keep ${MARKER} here` },
];

/** An "Only facts" folder of a computer, with its rows waiting, and what shows that they can be read. */
async function wait() {
	db.insert(memoryDevice)
		.values({
			id: "dev1",
			name: "laptop",
			platform: "linux",
			tokenId: "tok1",
			createdAt: NOW,
		})
		.run();
	// the list of decisions starts with the first computer; nothing is sent without it
	memory.decisions.begin(NOW);
	memory.projects.answer("dev1", {
		v: 1,
		localId: local,
		name: "garden-planner",
		answer: "facts",
	});
	const gate = memory.projects.gate("dev1", local);
	if (!gate.allowed || gate.store !== "facts") throw new Error("no gate");
	await memory.pending.append(
		{
			project: gate.projectId,
			device: "dev1",
			external: "claude-1",
			interactive: true,
		},
		rows,
	);
	const [waiting] = memory.pending.list();
	// readable from the waiting file, so that "gone" means something
	const read = await memory.pending.read(waiting?.id as string);
	expect(read.map((r) => r.text).join()).toContain(MARKER);
	expect(await filesBelow(pendingDir())).toHaveLength(1);
	return gate.projectId;
}

/** No file below the Memory folders holds the marker, and no file waits. */
async function gone() {
	expect(await filesBelow(pendingDir())).toEqual([]);
	db.$client.pragma("wal_checkpoint(TRUNCATE)");
	const bytes = Buffer.concat([
		await bytesBelow(dir),
		await readFile(join(dir, "neo.db")),
		await readFile(join(dir, "neo.db-wal")).catch(() => Buffer.alloc(0)),
	]).toString("latin1");
	expect(bytes).not.toContain(MARKER);
	expect(bytes).not.toContain(MARKER.toLowerCase());
	expect(logged.join("\n")).not.toContain("MARKER");
}

const quiet = async () => {
	now.value += 20 * 60_000;
	await memory.draw.queue.tick();
};
const facts = () =>
	memory.facts.list({ projects: null, everywhere: true }).facts;

describe("the text of an Only facts session", () => {
	test("is gone after its facts are drawn, and they keep no quote", async () => {
		await wait();
		await quiet();
		expect(facts()).toMatchObject([
			{ quote: null, source: { type: "session", stored: false } },
		]);
		await gone();
	});

	test("is drawn once after a crash before the facts were in", async () => {
		await wait();
		const add = memory.facts.add;
		memory.facts.add = () => {
			throw new Error("power cut");
		};
		await quiet();
		expect(facts()).toEqual([]);
		memory.stop();
		memory.facts.add = add;
		memory = start();
		await quiet();
		expect(facts()).toHaveLength(1);
		await gone();
	});

	test("goes with the sweep after a crash between the facts and the delete", async () => {
		await wait();
		// as the crash leaves it: the facts and "drawn" are in the database, the file is still there
		db.$client.prepare("update memory_pending set rows = 0").run();
		memory.stop();
		memory = start();
		await memory.draw.queue.tick();
		await gone();
	});

	test("goes after 24 hours while the model keeps failing", async () => {
		await wait();
		state.fail = true;
		for (let hour = 0; hour < 25; hour++) {
			now.value += HOUR;
			await memory.draw.queue.tick();
		}
		expect(facts()).toEqual([]);
		expect(memory.pending.lost()).toBe(1);
		await gone();
	});

	test("goes at once when the key is removed", async () => {
		await wait();
		state.key = false;
		await memory.draw.queue.tick();
		await gone();
	});

	test("goes when the answer becomes No", async () => {
		await wait();
		memory.projects.answer("dev1", {
			v: 1,
			localId: local,
			name: "garden-planner",
			answer: "no",
		});
		await memory.draw.queue.tick();
		await gone();
	});

	test("waits outside every folder a backup reads", async () => {
		await wait();
		const source = await memory.backupSource();
		expect(pendingDir().startsWith(`${source}/`)).toBe(false);
		expect(pendingDir()).not.toBe(source);
		const paths = neoSelfPathsFromEnv({});
		const real = memoryDirs("/var/lib/neo/memory").pending;
		for (const mount of SELF_MOUNTS)
			if (mount.from !== "staged")
				expect(`${real}/`.startsWith(`${paths[mount.from]}/`), mount.id).toBe(
					false,
				);
	});
});
