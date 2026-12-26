import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { appendFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { AnswerRequest } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createTokenService } from "../api-tokens/service.js";
import { type Db, openDb } from "../db/open.js";
import { memoryAnswer, memoryProject } from "../db/schema.js";
import { SecretStore } from "../secrets/store.js";
import { makeStorage, type StorageHarness } from "./test-support.js";
import { createMemory, type Memory } from "./wiring.js";

// A restore is a database from a moment before, started again beside the list of decisions, which no backup holds.

let h: StorageHarness;
let restored: Db[];
beforeEach(async () => {
	h = await makeStorage();
	restored = [];
});
afterEach(async () => {
	for (const db of restored) db.$client.close();
	await h.cleanup();
});

function start(db: Db = h.db) {
	const tokens = createTokenService(db, h.clock);
	const memory = createMemory({
		db,
		secrets: new SecretStore(db, h.key, h.clock),
		tokens,
		clock: h.clock,
		dir: h.disk,
		nas: h.nas,
		hostname: () => "neo-host",
	});
	return { memory, tokens, db };
}

/** The database as it is now. */
const backup = (db: Db = h.db) => db.$client.serialize();
function restore(copy: Buffer) {
	const path = join(h.dir, `restored-${restored.length}.db`);
	writeFileSync(path, copy);
	const db = openDb(path);
	restored.push(db);
	return start(db);
}

const list = () => join(`${h.disk}-deletions`, "decisions.jsonl");

/** A connected computer with one folder that says Yes. */
function sending(memory: Memory) {
	const { device, token } = memory.devices.connect({
		name: "laptop",
		platform: "linux",
	});
	const localId = randomUUID();
	const say = (answer: AnswerRequest["answer"]) =>
		memory.projects.answer(device, { v: 1, localId, name: "app", answer });
	say("yes");
	const gate = memory.projects.gate(device, localId);
	return {
		device,
		token,
		localId,
		say,
		project: gate.allowed ? gate.projectId : "",
	};
}

describe("what was decided after the backup stays decided", () => {
	for (const answer of ["no", "facts", "later"] as const)
		test(`Yes, backup, then ${answer}`, () => {
			const { memory } = start();
			const c = sending(memory);
			const copy = backup();
			const after = c.say(answer);
			const again = restore(copy).memory;
			expect(again.projects.gate(c.device, c.localId)).toEqual({
				allowed: false,
				answer,
			});
			// the computer hears of it: the revision is at least the one it saw
			const [reply] = again.projects.hello(c.device, [
				{ localId: c.localId, name: "app" },
			]);
			expect(reply).toMatchObject({ answer, revision: after.revision });
			expect(again.receiving.open()).toBe(true);
		});

	test("a removed computer stays removed", () => {
		const { memory } = start();
		const c = sending(memory);
		const copy = backup();
		memory.devices.remove(c.device);
		const again = restore(copy);
		expect(again.memory.devices.active(c.device)).toBe(false);
		expect(again.tokens.authenticate(c.token)).toBeNull();
	});

	test("a computer whose token was ended in Settings stays removed too", () => {
		const { memory, tokens } = start();
		const c = sending(memory);
		const copy = backup();
		tokens.revoke(tokens.authenticate(c.token)?.id ?? "");
		// the next start notes it, as the panel's call does at once
		expect(start().memory.devices.active(c.device)).toBe(false);
		expect(restore(copy).tokens.authenticate(c.token)).toBeNull();
	});

	test("a block stays, and an end of it after the backup does not lift a block the backup holds", () => {
		const { memory } = start();
		const c = sending(memory);
		const open = backup();
		memory.projects.block(c.project, true);
		const blocked = backup();
		expect(restore(open).memory.projects.gate(c.device, c.localId)).toEqual({
			allowed: false,
			answer: "no",
		});
		memory.projects.block(c.project, false);
		// the list's last word is "unblocked": the older database is not blocked because of the earlier record
		expect(
			restore(open).memory.projects.gate(c.device, c.localId).allowed,
		).toBe(true);
		expect(restore(blocked).memory.projects.gate(c.device, c.localId)).toEqual({
			allowed: false,
			answer: "no",
		});
	});

	test("a block and its end that the backup does not hold start the Yes anew", () => {
		const { memory } = start();
		const c = sending(memory);
		const copy = backup();
		const before = memory.projects.gate(c.device, c.localId);
		// the computer is off: it hears of neither
		h.now.value += 3_600_000;
		memory.projects.block(c.project, true);
		h.now.value += 3_600_000;
		memory.projects.block(c.project, false);
		const ended = h.now.value;
		h.now.value += 3_600_000;
		const again = restore(copy).memory;
		const [reply] = again.projects.hello(c.device, [
			{ localId: c.localId, name: "app" },
		]);
		// what was written while it was blocked is older than this Yes
		expect(reply).toMatchObject({ answer: "yes", older: null, yesAt: ended });
		expect(before).toMatchObject({ allowed: true });
		if (before.allowed) expect(ended).toBeGreaterThan(before.yesAt ?? 0);
	});

	test("a Yes given again after a No survives a restart", () => {
		const { memory } = start();
		const c = sending(memory);
		c.say("no");
		c.say("yes");
		expect(start().memory.projects.gate(c.device, c.localId).allowed).toBe(
			true,
		);
	});

	test("what is applied again changes nothing", () => {
		const { memory } = start();
		const c = sending(memory);
		c.say("no");
		memory.projects.block(c.project, true);
		const rows = () => [
			h.db.select().from(memoryAnswer).all(),
			h.db.select().from(memoryProject).all(),
		];
		start();
		const once = rows();
		start();
		expect(rows()).toEqual(once);
	});
});

describe("a database that knows computers without a list to trust", () => {
	test("a new installation is open: nothing until the first computer, then a list with a start", async () => {
		const { memory } = start();
		expect(memory.receiving.open()).toBe(true);
		await expect(stat(list())).rejects.toThrow();
		sending(memory);
		expect(memory.receiving.open()).toBe(true);
		expect(start().memory.receiving.open()).toBe(true);
		expect(await memory.receiving.state()).toEqual({
			open: true,
			reason: null,
		});
	});

	test("the list is missing: closed until the owner confirms once", async () => {
		sending(start().memory);
		const copy = backup();
		await rm(`${h.disk}-deletions`, { recursive: true });
		const again = restore(copy);
		expect(again.memory.receiving.open()).toBe(false);
		expect(await again.memory.receiving.state()).toEqual({
			open: false,
			reason: "list-missing",
		});
		// what is decided while it is closed does not open it at the next start
		again.memory.projects.block(
			again.db.select().from(memoryProject).all()[0]?.id ?? "",
			true,
		);
		expect(start(again.db).memory.receiving.open()).toBe(false);
		again.memory.receiving.confirm();
		expect(again.memory.receiving.open()).toBe(true);
		expect(start(again.db).memory.receiving.open()).toBe(true);
	});

	test("the list is damaged in its last line: closed, and what can be read is applied", async () => {
		const { memory } = start();
		const c = sending(memory);
		const copy = backup();
		c.say("no");
		await appendFile(list(), '\n{"kind":"blocked","proj');
		const again = restore(copy).memory;
		expect(again.projects.gate(c.device, c.localId)).toEqual({
			allowed: false,
			answer: "no",
		});
		expect(await again.receiving.state()).toEqual({
			open: false,
			reason: "list-damaged",
		});
		again.receiving.confirm();
		expect(again.receiving.open()).toBe(true);
	});
});
