import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
	cp,
	mkdir,
	readdir,
	readFile,
	rm,
	stat,
	truncate,
	writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { AttentionItem } from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createTokenService } from "../api-tokens/service.js";
import { type Db, openDb } from "../db/open.js";
import {
	memoryDevice,
	memoryImported,
	memoryList,
	memoryProject,
	memorySession,
	setting,
} from "../db/schema.js";
import { SecretStore } from "../secrets/store.js";
import { ANSWERS_LOOK_MS } from "./after-restore.js";
import { createLists } from "./lists.js";
import { givenBy } from "./search.js";
import {
	filesBelow,
	makeStorage,
	row,
	type StorageHarness,
} from "./test-support.js";
import { createMemory, type Memory, type MemoryDeps } from "./wiring.js";

// A restore of neod while the files of Memory went on living: an older database (and, once they are part of the backup, the
// backup's copy of the files in `<dir>-restored`) beside files that are newer, deleted, missing or out of reach.

let h: StorageHarness;
let opened: Db[];
let memories: Memory[];
beforeEach(async () => {
	h = await makeStorage();
	h.neoShare();
	opened = [];
	memories = [];
});
afterEach(async () => {
	for (const memory of memories) {
		memory.stop();
		await memory.restore.run();
	}
	for (const db of opened) db.$client.close();
	await h.cleanup();
});

function start(db: Db = h.db, extra: Partial<MemoryDeps> = {}) {
	const memory = createMemory({
		db,
		secrets: new SecretStore(db, h.key, h.clock),
		tokens: createTokenService(db, h.clock),
		clock: h.clock,
		dir: h.disk,
		nas: h.nas,
		hostname: () => "neo-host",
		...extra,
	});
	memories.push(memory);
	return memory;
}

const restoredDir = () => `${h.disk}-restored`;
const listDir = () => `${h.disk}-deletions`;
const nasFolder = () => join(h.nasRoot, "nas1", "box1", "memory");
type Session = { id: string; projectId: string };
const fileIn = (root: string, s: Session) =>
	join(root, s.projectId, `${s.id}.mem`);

/** A connected computer with one project that says Yes, and a way to open sessions in it. */
function computer(memory: Memory, db: Db = h.db) {
	const { device } = memory.devices.connect({
		name: "laptop",
		platform: "linux",
	});
	const localId = randomUUID();
	memory.projects.answer(device, {
		v: 1,
		localId,
		name: "app",
		answer: "yes",
	});
	const gate = memory.projects.gate(device, localId);
	const project = gate.allowed ? gate.projectId : "";
	return {
		project,
		async session(...uuids: string[]) {
			const id = randomUUID();
			db.insert(memorySession)
				.values({
					id,
					projectId: project,
					deviceId: device,
					externalId: randomUUID(),
					title: `title ${uuids[0] ?? id}`,
					startedAt: h.now.value,
					lastAt: h.now.value,
				})
				.run();
			const s = { id, projectId: project };
			if (uuids.length > 0) await add(memory, s, ...uuids);
			return s;
		},
	};
}

const add = (memory: Memory, s: Session, ...uuids: string[]) =>
	memory.raw.append(
		s,
		uuids.map((uuid) => row(uuid)),
	);

const rowOf = (db: Db, s: Session) =>
	db.select().from(memorySession).where(eq(memorySession.id, s.id)).get();

const texts = async (memory: Memory, s: Session) =>
	(await memory.raw.read(s, 1, 500)).map((r) => r.uuid);

interface Backup {
	db: Buffer;
	/** The backup's copy of the conversations, when they are part of it. */
	files: string;
}

/** The database as it is now and, beside it, a copy of the folder the conversations are in. */
async function backup(memory: Memory, db: Db = h.db): Promise<Backup> {
	const bytes = db.$client.serialize();
	const files = join(h.dir, `snapshot-${randomUUID()}`);
	await mkdir(files, { recursive: true });
	const { at } = memory.places.state();
	const root = at.location === "nas" ? nasFolder() : h.disk;
	if (existsSync(root)) await cp(root, files, { recursive: true });
	return { db: bytes, files };
}

/** What a restore leaves: the older database and, with `files`, the backup's copy in the folder the swap fills. */
async function restore(
	copy: Backup,
	options: { files?: boolean; extra?: Partial<MemoryDeps> } = {},
) {
	await rm(restoredDir(), { recursive: true, force: true });
	if (options.files ?? true)
		await cp(copy.files, restoredDir(), { recursive: true });
	const path = join(h.dir, `restored-${opened.length}.db`);
	await writeFile(path, copy.db);
	const db = openDb(path);
	opened.push(db);
	return { db, memory: start(db, options.extra) };
}

/** Memory with its conversations on the NAS. */
async function onNas() {
	const memory = start();
	const c = computer(memory);
	await memory.raw.moveTo("nas");
	return { memory, c };
}

describe("with the conversations on the NAS", () => {
	test("only what is missing there is put back, and nothing there is written over", async () => {
		const { memory, c } = await onNas();
		const lost = await c.session("a1", "a2");
		const kept = await c.session("b1");
		const copy = await backup(memory);
		await rm(fileIn(nasFolder(), lost));
		const before = await stat(fileIn(nasFolder(), kept));

		const again = await restore(copy);
		expect(await again.memory.restore.run()).toBe(true);

		expect(await texts(again.memory, lost)).toEqual(["a1", "a2"]);
		expect(await texts(again.memory, kept)).toEqual(["b1"]);
		const after = await stat(fileIn(nasFolder(), kept));
		expect([after.ino, after.mtimeMs]).toEqual([before.ino, before.mtimeMs]);
		// the backup's copy is done with
		expect(await readdir(restoredDir())).toEqual([]);
		expect(again.memory.receiving.open()).toBe(true);
		expect(await filesBelow(h.disk)).toEqual([]);
	});

	test("a list that waited in the backup does not come back", async () => {
		const memory = start();
		// with a conversation: by the backup's copy of it neod knows that the database was put back
		await computer(memory).session("a1");
		h.db
			.insert(memoryDevice)
			.values({
				id: "listed",
				name: "laptop",
				platform: "darwin",
				tokenId: "token-listed",
				createdAt: 1,
			})
			.run();
		createLists({ db: h.db, clock: () => 1 }).put("listed", [
			{
				name: "pump",
				label: "~/work/pump",
				answer: "yes",
				older: true,
				sessions: 1,
				notes: 3,
			},
		]);
		const copy = await backup(memory);
		const again = await restore(copy);
		expect(again.db.select().from(memoryList).all()).toEqual([]);
	});

	test("a note's number given since the backup is not given again", async () => {
		const { memory, c } = await onNas();
		h.db
			.insert(memoryProject)
			.values({ id: "none-yet", name: "shed", createdAt: 1 })
			.run();
		const number = (of: Memory, project = c.project) =>
			of.running.numberOf(project, randomUUID());
		expect(number(memory)).toBe(1);
		const copy = await backup(memory);
		// given after the backup: a session still open may hold them in its text
		const later = number(memory);
		const first = number(memory, "none-yet");

		const again = await restore(copy);
		expect(number(again.memory)).toBeGreaterThan(later + 1000);
		expect(number(again.memory, "none-yet")).toBeGreaterThan(first + 1000);
	});

	test("a file that is longer than the backup's stays, and its newer rows count again", async () => {
		const { memory, c } = await onNas();
		const s = await c.session("a1");
		const copy = await backup(memory);
		h.now.value += 1000;
		await add(memory, s, "a2", "a3");
		const newer = await readFile(fileIn(nasFolder(), s));

		const again = await restore(copy);
		expect(rowOf(again.db, s)?.rows).toBe(1);
		await again.memory.restore.run();

		expect(await readFile(fileIn(nasFolder(), s))).toEqual(newer);
		expect(rowOf(again.db, s)).toMatchObject({
			rows: 3,
			bytes: newer.length,
		});
		// a computer goes on: nothing is cut, what neod has is known
		expect(await add(again.memory, s, "a3", "a4")).toEqual({
			stored: 1,
			known: 1,
		});
		expect(await texts(again.memory, s)).toEqual(["a1", "a2", "a3", "a4"]);
	});

	test("the same holds when the backup has no conversations in it (as today)", async () => {
		const { memory, c } = await onNas();
		const s = await c.session("a1");
		const copy = await backup(memory);
		await add(memory, s, "a2");

		const again = await restore(copy, { files: false });
		expect(again.memory.receiving.open()).toBe(false);
		await again.memory.restore.run();

		expect(await texts(again.memory, s)).toEqual(["a1", "a2"]);
		expect(again.memory.receiving.open()).toBe(true);
	});

	test("what was deleted or forgotten after the backup stays deleted", async () => {
		const { memory, c } = await onNas();
		const stays = await c.session("a1");
		const goes = await c.session("b1");
		const other = computer(memory);
		const forgotten = await other.session("c1");
		const copy = await backup(memory);
		await memory.removal.forget(other.project);
		h.db
			.update(memorySession)
			.set({ lastAt: 0 })
			.where(eq(memorySession.id, goes.id))
			.run();
		await memory.removal.delete({ by: "age", months: 6 });

		const again = await restore(copy);
		await again.memory.restore.run();

		expect(rowOf(again.db, goes)).toBeUndefined();
		expect(rowOf(again.db, forgotten)).toBeUndefined();
		expect(
			again.db
				.select()
				.from(memoryProject)
				.where(eq(memoryProject.id, other.project))
				.get(),
		).toBeUndefined();
		expect(await filesBelow(nasFolder())).toEqual([
			".neo-memory",
			`${stays.projectId}/${stays.id}.mem`,
		]);
		expect(await readdir(restoredDir())).toEqual([]);
	});

	test("what was imported and deleted after the backup stays deleted, and is not taken again", async () => {
		const { memory, c } = await onNas();
		const imported = (of: Memory, key: string, project: string) =>
			of.running.addImported([
				{
					key,
					project,
					device: "laptop-of-the-import",
					external: "",
					at: h.now.value,
					content: {
						note: { kind: "found", title: "The pump", text: "It hums." },
					},
				},
			]);
		const other = computer(memory);
		for (const [key, project] of [
			["by-hand", c.project],
			["all-imported", c.project],
			["forgotten", other.project],
		] as const)
			expect(imported(memory, key, project).stored).toBe(1);
		const idOf = (key: string) =>
			h.db
				.select()
				.from(memoryImported)
				.where(eq(memoryImported.importKey, key))
				.get()?.id as string;
		const copy = await backup(memory);
		memory.deleteNotes([idOf("by-hand")]);
		expect(memory.claudeMem.remove(c.project)).toBe(1);
		await memory.removal.forget(other.project);

		const again = await restore(copy);
		await again.memory.restore.run();

		expect(again.db.select().from(memoryImported).all()).toEqual([]);
		for (const key of ["by-hand", "all-imported"])
			expect(imported(again.memory, key, c.project)).toMatchObject({
				stored: 0,
				deleted: 1,
			});
	});

	test("a NAS that does not answer loses nothing, and it is finished later", async () => {
		const { memory, c } = await onNas();
		const lost = await c.session("a1");
		const newer = await c.session("b1");
		const copy = await backup(memory);
		await add(memory, newer, "b2");
		await rm(fileIn(nasFolder(), lost));
		h.nas.state.gone = true;

		const again = await restore(copy);
		expect(await again.memory.restore.run()).toBe(false);

		expect(again.memory.restore.pending()).toBe(true);
		expect(again.memory.receiving.open()).toBe(false);
		expect(await again.memory.receiving.state()).toEqual({
			open: false,
			reason: "nas-away",
		});
		expect(await filesBelow(restoredDir())).toContain(
			`${lost.projectId}/${lost.id}.mem`,
		);
		expect(rowOf(again.db, lost)?.rows).toBe(1);
		expect(rowOf(again.db, newer)?.rows).toBe(1);
		await expect(again.memory.startMove("disk")).rejects.toMatchObject({
			code: "CONFLICT",
		});
		await expect(again.memory.raw.moveTo("disk")).rejects.toThrow();
		await expect(again.memory.backupSource()).rejects.toThrow();

		h.nas.state.gone = false;
		expect(await again.memory.receiving.state()).toEqual({
			open: false,
			reason: "restoring",
		});
		expect(await again.memory.restore.run()).toBe(true);
		expect(await texts(again.memory, lost)).toEqual(["a1"]);
		expect(await texts(again.memory, newer)).toEqual(["b1", "b2"]);
		expect(await again.memory.receiving.state()).toEqual({
			open: true,
			reason: null,
			confirmKeep: { keepMonths: 12 },
		});
	});

	test("once neod runs it tries again by itself, and nothing is removed by age before", async () => {
		const { memory, c } = await onNas();
		const old = await c.session("a1");
		h.db
			.update(memorySession)
			.set({ lastAt: 0 })
			.where(eq(memorySession.id, old.id))
			.run();
		const copy = await backup(memory);
		// a row since: by the files the conversation is not old at all
		h.now.value += 1000;
		await add(memory, old, "a2");
		h.nas.state.gone = true;
		const again = await restore(copy, { extra: { restoreRetryMs: 5 } });

		again.memory.start();
		await new Promise((resolve) => setTimeout(resolve, 60));
		expect(rowOf(again.db, old)).toBeDefined();
		h.nas.state.gone = false;
		await expect.poll(() => again.memory.receiving.open()).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 60));

		// the row that was written after the backup counts before the keep time is looked at
		again.memory.receiving.confirmKeep();
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(await texts(again.memory, old)).toEqual(["a1", "a2"]);
	});

	test("neod started again while it was still open goes on with it", async () => {
		const { memory, c } = await onNas();
		const one = await c.session("a1");
		const two = await c.session("b1");
		const copy = await backup(memory);
		await rm(fileIn(nasFolder(), one));
		await rm(fileIn(nasFolder(), two));
		h.nas.state.gone = true;
		const first = await restore(copy);
		await first.memory.restore.run();
		h.nas.state.gone = false;

		// the second file does not make it; a half one is left behind
		let writes = 0;
		const broken = start(first.db, {
			write: async (handle, data, position) => {
				if (++writes > 1) {
					await handle.write(data, 0, 3, position);
					throw new Error("cut off");
				}
				await handle.write(data, 0, data.length, position);
			},
		});
		expect(await broken.restore.run()).toBe(false);
		expect(broken.receiving.open()).toBe(false);
		// and a leftover of an earlier attempt, as a killed process leaves it
		await mkdir(dirname(fileIn(nasFolder(), two)), { recursive: true });
		await writeFile(`${fileIn(nasFolder(), two)}.part`, "half");

		const last = start(first.db);
		expect(last.restore.pending()).toBe(true);
		expect(await last.restore.run()).toBe(true);
		expect(await texts(last, one)).toEqual(["a1"]);
		expect(await texts(last, two)).toEqual(["b1"]);
		expect(
			(await filesBelow(nasFolder())).filter((f) => f.endsWith(".part")),
		).toEqual([]);
	});

	test("what the owner deletes while it is still open goes from the backup's copy too", async () => {
		const { memory, c } = await onNas();
		const goes = await c.session("a1");
		const copy = await backup(memory);
		await rm(fileIn(nasFolder(), goes));
		h.nas.state.gone = true;
		const again = await restore(copy);
		await again.memory.restore.run();

		await again.memory.removal.delete({ by: "everything" });
		expect(
			(await filesBelow(restoredDir())).filter((f) => f.endsWith(".mem")),
		).toEqual([]);
		h.nas.state.gone = false;
		await again.memory.restore.run();
		expect(existsSync(fileIn(nasFolder(), goes))).toBe(false);
	});

	test("a shorter file there is left as it is", async () => {
		const { memory, c } = await onNas();
		const s = await c.session("a1", "a2");
		const copy = await backup(memory);
		await truncate(fileIn(nasFolder(), s), 10);

		const again = await restore(copy);
		await again.memory.restore.run();

		expect((await stat(fileIn(nasFolder(), s))).size).toBe(10);
		expect(rowOf(again.db, s)?.rows).toBe(2);
	});

	test("a row whose file is nowhere stays when the list of deletions is there", async () => {
		const { memory, c } = await onNas();
		const s = await c.session("a1");
		const copy = await backup(memory);
		await add(memory, await c.session(), "x1");
		await rm(fileIn(nasFolder(), s));

		const again = await restore(copy, { files: false });
		await again.memory.restore.run();

		expect(rowOf(again.db, s)?.rows).toBe(1);
		expect(await texts(again.memory, s)).toEqual([]);
	});

	test("says how many listed conversations have no content, until it is confirmed", async () => {
		const { memory, c } = await onNas();
		const gone = [await c.session("a1"), await c.session("b1")];
		await c.session("c1");
		// a conversation that never held a row has no content to lose
		await c.session();
		const copy = await backup(memory);
		for (const s of gone) await rm(fileIn(nasFolder(), s));
		// the host was lost too: no record of neod's own is left beside the list
		await rm(listDir(), { recursive: true });

		// the run that was restored did not hold the conversations
		const again = await restore(copy, { files: false });
		await again.memory.restore.run();
		const said = { keepMonths: 12, lost: 2 };
		expect(await again.memory.receiving.state()).toMatchObject({
			confirmKeep: said,
		});
		expect(await start(again.db).receiving.state()).toMatchObject({
			confirmKeep: said,
		});
		again.memory.receiving.confirmKeep();
		expect((await again.memory.receiving.state()).confirmKeep).toBeUndefined();
		expect(
			(await start(again.db).receiving.state()).confirmKeep,
		).toBeUndefined();
	});

	test("says nothing of missing content when the backup put all of it back", async () => {
		const { memory, c } = await onNas();
		const s = await c.session("a1");
		const copy = await backup(memory);
		await rm(fileIn(nasFolder(), s));
		const again = await restore(copy);
		await again.memory.restore.run();
		expect((await again.memory.receiving.state()).confirmKeep).toEqual({
			keepMonths: 12,
		});
	});
});

/** A restore on a machine that has lost the list of deletions: one conversation is gone there, one is in its place. */
async function withoutList(where: "nas" | "disk") {
	const memory = start();
	const c = computer(memory);
	if (where === "nas") await memory.raw.moveTo("nas");
	const lost = await c.session("a1");
	const kept = await c.session("b1");
	const copy = await backup(memory);
	const root = where === "nas" ? nasFolder() : h.disk;
	await rm(fileIn(root, lost));
	await rm(listDir(), { recursive: true });
	return { copy, lost, kept, root };
}

describe("without the list of deletions", () => {
	for (const where of ["nas", "disk"] as const) {
		test(`${where}: the owner is asked, and until then nothing is put back and no row goes`, async () => {
			const { copy, lost, kept, root } = await withoutList(where);
			const again = await restore(copy);

			expect(await again.memory.restore.run()).toBe(false);

			expect(again.memory.restore.asking()).toBe(true);
			expect(existsSync(fileIn(root, lost))).toBe(false);
			expect(rowOf(again.db, lost)?.rows).toBe(1);
			expect(rowOf(again.db, kept)?.rows).toBe(1);
			expect(await again.memory.receiving.state()).toEqual({
				open: false,
				reason: "list-missing",
				askPutBack: true,
			});
			// the answers are confirmed: the question still keeps receiving closed
			again.memory.receiving.confirm();
			expect(again.memory.receiving.open()).toBe(false);
			expect(await again.memory.receiving.state()).toEqual({
				open: false,
				reason: "put-back",
				askPutBack: true,
			});
		});

		test(`${where}: yes puts back what is missing and writes over nothing`, async () => {
			const { copy, lost, kept, root } = await withoutList(where);
			const again = await restore(copy);
			await again.memory.restore.run();
			const before = await stat(fileIn(root, kept));

			again.memory.restore.answer(true);
			expect(await again.memory.restore.run()).toBe(true);

			expect(await texts(again.memory, lost)).toEqual(["a1"]);
			const after = await stat(fileIn(root, kept));
			expect([after.ino, after.mtimeMs]).toEqual([before.ino, before.mtimeMs]);
			expect(await readdir(restoredDir())).toEqual([]);
			// the keep time is asked about beside the list
			expect(await again.memory.receiving.state()).toEqual({
				open: false,
				reason: "list-missing",
				confirmKeep: { keepMonths: 12 },
			});
			again.memory.receiving.confirm();
			expect(again.memory.receiving.open()).toBe(true);
		});

		test(`${where}: no leaves the files and takes the rows without a file out`, async () => {
			const { copy, lost, kept, root } = await withoutList(where);
			const again = await restore(copy);
			await again.memory.restore.run();

			// the search index hears which rows go, before they do
			const told: string[] = [];
			again.memory.removal.onRemove(({ sessions }) => {
				expect(rowOf(again.db, lost)).toBeDefined();
				told.push(...sessions.map((s) => s.id));
			});
			again.memory.restore.answer(false);
			expect(await again.memory.restore.run()).toBe(true);

			expect(told).toEqual([lost.id]);
			expect(rowOf(again.db, lost)).toBeUndefined();
			expect(rowOf(again.db, kept)?.rows).toBe(1);
			expect(existsSync(fileIn(root, lost))).toBe(false);
			expect(existsSync(fileIn(root, kept))).toBe(true);
			expect(await readdir(restoredDir())).toEqual([]);
			expect(again.memory.restore.asking()).toBe(false);
		});
	}

	test("it asks again after a restart, and an answer given holds over one", async () => {
		const { copy, lost } = await withoutList("nas");
		const again = await restore(copy);
		await again.memory.restore.run();

		const second = start(again.db);
		await second.restore.run();
		expect(second.restore.asking()).toBe(true);
		expect(rowOf(again.db, lost)?.rows).toBe(1);

		// answered, and neod ends before it is done
		h.nas.state.gone = true;
		second.restore.answer(true);
		expect(await second.restore.run()).toBe(false);
		h.nas.state.gone = false;
		const third = start(again.db);
		expect(await third.restore.run()).toBe(true);
		expect(third.restore.asking()).toBe(false);
		expect(await texts(third, lost)).toEqual(["a1"]);
	});

	test("a NAS that is away loses nothing: the question comes when it answers, and the answer waits for it", async () => {
		const { copy, lost, root } = await withoutList("nas");
		h.nas.state.gone = true;
		const again = await restore(copy);

		expect(await again.memory.restore.run()).toBe(false);
		expect(again.memory.restore.asking()).toBe(false);
		expect(() => again.memory.restore.answer(true)).toThrow();
		again.memory.receiving.confirm();
		expect(await again.memory.receiving.state()).toEqual({
			open: false,
			reason: "nas-away",
		});
		expect(rowOf(again.db, lost)?.rows).toBe(1);
		expect(existsSync(restoredDir())).toBe(true);

		h.nas.state.gone = false;
		await again.memory.restore.run();
		expect(again.memory.restore.asking()).toBe(true);
		h.nas.state.gone = true;
		again.memory.restore.answer(true);
		expect(await again.memory.restore.run()).toBe(false);
		expect(await again.memory.receiving.state()).toEqual({
			open: false,
			reason: "nas-away",
		});
		h.nas.state.gone = false;
		expect(await again.memory.restore.run()).toBe(true);
		expect(existsSync(fileIn(root, lost))).toBe(true);
	});

	test("with nothing to put back it does not ask", async () => {
		const { memory, c } = await onNas();
		const s = await c.session("a1");
		const copy = await backup(memory);
		await rm(listDir(), { recursive: true });
		const again = await restore(copy);

		expect(await again.memory.restore.run()).toBe(true);

		expect(again.memory.restore.asking()).toBe(false);
		expect(rowOf(again.db, s)?.rows).toBe(1);
		expect(() => again.memory.restore.answer(false)).toThrow();
	});

	test("a backup without conversations asks nothing and takes no row out", async () => {
		const { copy, lost } = await withoutList("nas");
		const again = await restore(copy, { files: false });

		expect(await again.memory.restore.run()).toBe(true);

		expect(again.memory.restore.asking()).toBe(false);
		expect(rowOf(again.db, lost)?.rows).toBe(1);
	});
});

describe("the keep time that comes back", () => {
	const DAYS = 24 * 60 * 60_000;
	const pause = () => new Promise((resolve) => setTimeout(resolve, 40));

	test("deletes nothing until the owner has confirmed it, also after a restart", async () => {
		const { memory, c } = await onNas();
		const old = await c.session("a1");
		memory.keep.setMonths(3);
		const copy = await backup(memory);
		// the only change since the backup: the owner keeps everything now
		memory.keep.setMonths(null);
		h.now.value += 200 * DAYS;

		const again = await restore(copy);
		again.memory.start();
		await expect.poll(() => again.memory.restore.pending()).toBe(false);
		await pause();
		expect(rowOf(again.db, old)).toBeDefined();
		expect(await again.memory.receiving.state()).toEqual({
			open: true,
			reason: null,
			confirmKeep: { keepMonths: 3 },
		});

		const next = start(again.db);
		next.start();
		await pause();
		expect(rowOf(again.db, old)).toBeDefined();
		expect(next.restore.keepHeld()).toBe(true);

		next.receiving.confirmKeep();
		await expect.poll(() => rowOf(again.db, old)).toBeUndefined();
		expect(await next.receiving.state()).toEqual({ open: true, reason: null });
		expect(start(again.db).restore.keepHeld()).toBe(false);
	});

	test("cannot be confirmed while the conversations are still being put back", async () => {
		const { memory, c } = await onNas();
		await c.session("a1");
		const copy = await backup(memory);
		h.nas.state.gone = true;
		const again = await restore(copy);
		await again.memory.restore.run();

		expect(() => again.memory.receiving.confirmKeep()).toThrow();
		expect((await again.memory.receiving.state()).confirmKeep).toBeUndefined();
		expect(again.memory.restore.keepHeld()).toBe(true);
	});
});

describe("where the conversations are", () => {
	test("a backup made before the move does not send neod back to its own disk", async () => {
		const memory = start();
		const c = computer(memory);
		const s = await c.session("a1");
		const copy = await backup(memory);
		await memory.raw.moveTo("nas");
		await add(memory, s, "a2");

		const again = await restore(copy);
		expect(again.memory.places.state().at.location).toBe("nas");
		await again.memory.restore.run();
		expect(await texts(again.memory, s)).toEqual(["a1", "a2"]);
		expect(await filesBelow(h.disk)).toEqual([]);
	});

	test("old places of a backup are not cleaned again", async () => {
		const { memory, c } = await onNas();
		const s = await c.session("a1");
		const share = memory.places.state().at;
		// a backup taken while the NAS still held files that were to be removed
		memory.places.save({ at: { location: "disk" }, leftover: share });
		const bytes = h.db.$client.serialize();
		memory.places.save({ at: share });

		const again = await restore(
			{ db: bytes, files: join(h.dir, "none") },
			{ files: false },
		);
		await again.memory.restore.run();
		await again.memory.raw.resume();

		expect(existsSync(fileIn(nasFolder(), s))).toBe(true);
		expect(again.memory.places.state()).toEqual({ at: share });
	});

	test("on a machine without the folder beside the database, a move in the backup is not gone on with", async () => {
		const { memory, c } = await onNas();
		await c.session("a1");
		const share = memory.places.state().at;
		memory.places.save({
			at: share,
			moving: { location: "disk" },
			leftover: { location: "disk" },
		});
		const bytes = h.db.$client.serialize();
		await rm(listDir(), { recursive: true });

		const again = await restore(
			{ db: bytes, files: join(h.dir, "none") },
			{ files: false },
		);
		expect(again.memory.places.state()).toEqual({ at: share });
	});

	test("a start without a restore is not taken as one", async () => {
		const { c } = await onNas();
		await c.session("a1");
		h.nas.state.gone = true;
		const next = start();
		expect(next.restore.pending()).toBe(false);
		expect(next.restore.keepHeld()).toBe(false);
	});

	test("a damaged record of neod's own counts as none", async () => {
		const { memory, c } = await onNas();
		const s = await c.session("a1");
		await writeFile(join(listDir(), "state.json"), "{not json");
		const next = start();
		await next.restore.run();
		expect(next.places.state().at.location).toBe("nas");
		expect(await texts(next, s)).toEqual(["a1"]);
		expect(memory.places.state().at.location).toBe("nas");
	});
});

describe("with the conversations on neod's own disk", () => {
	test("what is missing is put back and what is newer stays", async () => {
		const memory = start();
		const c = computer(memory);
		const lost = await c.session("a1");
		const newer = await c.session("b1");
		const copy = await backup(memory);
		await add(memory, newer, "b2");
		await rm(fileIn(h.disk, lost));

		const again = await restore(copy);
		await again.memory.restore.run();

		expect(await texts(again.memory, lost)).toEqual(["a1"]);
		expect(await texts(again.memory, newer)).toEqual(["b1", "b2"]);
	});
});

describe("what a backup reads", () => {
	test("the folder a restore fills is neod's own from the start, and stays", async () => {
		const memory = start();
		expect(await readdir(restoredDir())).toEqual([]);
		const c = computer(memory);
		await c.session("a1");
		const again = await restore(await backup(memory));
		await again.memory.restore.run();
		// the root swap would make a missing one root's, and neod could not read it
		expect((await stat(restoredDir())).isDirectory()).toBe(true);
	});

	test("is the folder the conversations are in", async () => {
		const memory = start();
		expect(await memory.backupSource()).toBe(h.disk);
		const c = computer(memory);
		await c.session("a1");
		await memory.raw.moveTo("nas");
		expect(await memory.backupSource()).toBe(nasFolder());
		h.nas.state.gone = true;
		await expect(memory.backupSource()).rejects.toThrow();
	});

	test("the count of writes holds nothing but a number", async () => {
		const memory = start();
		const c = computer(memory);
		await c.session("a1");
		const value = h.db
			.select()
			.from(setting)
			.where(eq(setting.key, "memory.writes"))
			.get()?.value;
		expect(value).toBe(1);
		const state = await readFile(join(listDir(), "state.json"), "utf8");
		expect(state).not.toContain("title");
		expect(state).not.toContain("text of");
	});
});

describe("the answers after a restore", () => {
	const installation = "a".repeat(32);
	/** A connection of one computer, with an answer for one folder. */
	const connected = (memory: Memory, localId: string) => {
		const { device } = memory.devices.connect({
			name: "laptop",
			platform: "linux",
			installation,
		});
		return {
			device,
			say(answer: "yes" | "no") {
				h.now.value += 1000;
				memory.projects.answer(device, {
					v: 1,
					localId,
					name: "app",
					answer,
				});
			},
		};
	};

	test("a No said after the backup holds once the computer says it again, over the older Yes", async () => {
		const memory = start();
		const localId = randomUUID();
		const old = connected(memory, localId);
		old.say("yes");
		const gate = memory.projects.gate(old.device, localId);
		const project = gate.allowed ? gate.projectId : "";
		const copy = await backup(memory);
		const later = connected(memory, localId);
		later.say("no");
		expect(givenBy(h.db, project, old.device)).toBe("nothing");

		const again = await restore(copy);
		await again.memory.restore.run();
		// what the database of the backup knows
		expect(givenBy(again.db, project, old.device)).toBe("all");
		// the computer is added anew, and says what it remembers
		const third = connected(again.memory, localId);
		again.memory.projects.hold(third.device, [
			{ localId, answer: "no", revision: 2, age: 500 },
		]);
		expect(givenBy(again.db, project, old.device)).toBe("nothing");
	});

	test("are to be looked through, which Home says for two weeks", async () => {
		const memory = start();
		computer(memory);
		const lines = () =>
			memory.attention().map(({ id, href }) => ({ id, href }));
		expect(memory.restore.lookAtAnswers()).toBe(false);
		expect(lines()).toEqual([]);
		const copy = await backup(memory);
		await computer(memory).session("a1");

		const again = await restore(copy);
		await again.memory.restore.run();
		expect(again.memory.restore.lookAtAnswers()).toBe(true);
		expect(again.memory.attention()).toMatchObject([
			{ id: "memory-restore-answers", href: "/memory/computers" },
		]);
		for (const item of again.memory.attention())
			expect(AttentionItem.safeParse(item).success).toBe(true);
		h.now.value += ANSWERS_LOOK_MS;
		expect(again.memory.attention()).toEqual([]);
	});
});
