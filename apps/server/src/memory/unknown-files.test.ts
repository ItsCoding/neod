import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createTokenService } from "../api-tokens/service.js";
import { type Db, openDb } from "../db/open.js";
import { memorySession } from "../db/schema.js";
import { SecretStore } from "../secrets/store.js";
import {
	filesBelow,
	makeStorage,
	row,
	type StorageHarness,
} from "./test-support.js";
import { createMemory, type Memory, type MemoryDeps } from "./wiring.js";

// Files that neod does not know (a session without a row, a thing a person put there): nothing that moves, deletes or
// restores takes them with it, except the folder of a project that is deleted or forgotten.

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

const nasFolder = () => join(h.nasRoot, "nas1", "box1", "memory");
type Session = { id: string; projectId: string };
const fileIn = (root: string, s: Session) =>
	join(root, s.projectId, `${s.id}.mem`);

function computer(memory: Memory) {
	const { device } = memory.devices.connect({
		name: "laptop",
		platform: "linux",
	});
	const project = () => {
		const localId = randomUUID();
		memory.projects.answer(device, {
			v: 1,
			localId,
			name: "app",
			answer: "yes",
		});
		const gate = memory.projects.gate(device, localId);
		return gate.allowed ? gate.projectId : "";
	};
	const session = async (projectId: string, ...uuids: string[]) => {
		const id = randomUUID();
		h.db
			.insert(memorySession)
			.values({
				id,
				projectId,
				deviceId: device,
				externalId: randomUUID(),
				startedAt: h.now.value,
				lastAt: h.now.value,
			})
			.run();
		const s = { id, projectId };
		await memory.raw.append(
			s,
			uuids.map((uuid) => row(uuid)),
		);
		return s;
	};
	return { device, project, session };
}

const put = async (path: string, text = "not neod's") => {
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, text);
};

/** A session file without a row, a file in an unknown project's folder, and one a person put at the top. */
async function strangers(root: string, project: string) {
	const list = [
		join(root, project, `${randomUUID()}.mem`),
		join(root, "unknown-project", `${randomUUID()}.mem`),
		join(root, "read-me.txt"),
	];
	for (const path of list) await put(path);
	return list;
}
const there = (paths: string[]) => paths.map((path) => existsSync(path));
const relative = (root: string, paths: string[]) =>
	paths.map((path) => path.slice(root.length + 1)).sort();

async function filled() {
	const memory = start();
	const c = computer(memory);
	const p = c.project();
	const a = await c.session(p, "a1", "a2");
	return { memory, c, p, a };
}

describe("a move", () => {
	test("to the NAS takes what neod knows and leaves the rest, and says how much stayed", async () => {
		const { memory, a, p } = await filled();
		const left = await strangers(h.disk, p);

		const stayed = await memory.raw.moveTo("nas");

		expect(stayed).toEqual({ files: 3, bytes: 30 });
		expect(there(left)).toEqual([true, true, true]);
		expect(await filesBelow(h.disk)).toEqual(relative(h.disk, left));
		expect(existsSync(fileIn(nasFolder(), a))).toBe(true);
		expect((await memory.views.storage()).left).toEqual({
			files: 3,
			bytes: 30,
		});
	});

	test("removes a folder only when it is empty", async () => {
		const { memory, c, p } = await filled();
		const other = await c.session(c.project(), "b1");
		await put(join(h.disk, p, "note.txt"));

		await memory.raw.moveTo("nas");

		expect((await readdir(h.disk)).sort()).toEqual([p]);
		expect(existsSync(join(h.disk, other.projectId))).toBe(false);
	});

	test("with nothing unknown leaves nothing, and says nothing", async () => {
		const { memory } = await filled();
		expect(await memory.raw.moveTo("nas")).toEqual({ files: 0, bytes: 0 });
		expect(await filesBelow(h.disk)).toEqual([]);
		expect((await memory.views.storage()).left).toBeUndefined();
	});

	test("back to neod's own disk does the same on the NAS, and keeps the mark beside what stayed", async () => {
		const { memory, a, p } = await filled();
		await memory.raw.moveTo("nas");
		const left = await strangers(nasFolder(), p);

		expect(await memory.raw.moveTo("disk")).toEqual({ files: 3, bytes: 30 });

		expect(there(left)).toEqual([true, true, true]);
		expect(await filesBelow(nasFolder())).toEqual(
			[".neo-memory", ...relative(nasFolder(), left)].sort(),
		);
		expect(existsSync(fileIn(h.disk, a))).toBe(true);
	});

	test("that is stopped takes away its own copies and nothing else", async () => {
		const { memory, c, p } = await filled();
		await c.session(p, "b1");
		await memory.raw.moveTo("nas");
		await memory.raw.moveTo("disk");
		const left = await strangers(nasFolder(), p);
		const stop = new AbortController();

		await expect(
			memory.raw.moveTo("nas", () => stop.abort(), stop.signal),
		).rejects.toThrow();
		expect((await filesBelow(nasFolder())).length).toBeGreaterThan(4);
		await memory.raw.stopMove();

		expect(there(left)).toEqual([true, true, true]);
		expect(await filesBelow(nasFolder())).toEqual(
			[".neo-memory", ...relative(nasFolder(), left)].sort(),
		);
	});

	test("does not write over other content under a name it knows: that is set aside", async () => {
		const { memory, a } = await filled();
		await memory.raw.moveTo("nas");
		await memory.raw.moveTo("disk");
		await put(fileIn(nasFolder(), a), "something else entirely");

		await memory.raw.moveTo("nas");

		expect(await readFile(`${fileIn(nasFolder(), a)}.kept`, "utf8")).toBe(
			"something else entirely",
		);
		expect((await memory.raw.read(a, 1, 10)).map((r) => r.uuid)).toEqual([
			"a1",
			"a2",
		]);
	});

	test("an old place that was away is cleaned later the same way, deleted sessions included", async () => {
		const { memory, c, p, a } = await filled();
		const b = await c.session(p, "b1");
		await memory.raw.moveTo("nas");
		const left = await strangers(nasFolder(), p);
		// the move back switches, then the NAS goes away before its old files are removed
		await memory.raw.moveTo("disk", (progress) => {
			if (progress.doneBytes === progress.totalBytes) h.nas.state.gone = true;
		});
		// deleted while the old files are still there, and neod starts again without the NAS
		await memory.removal.delete({ by: "device", device: c.device });
		const next = start();
		await next.removal.finish();
		h.nas.state.gone = false;
		await next.raw.resume();

		expect(existsSync(fileIn(nasFolder(), a))).toBe(false);
		expect(existsSync(fileIn(nasFolder(), b))).toBe(false);
		expect(there(left)).toEqual([true, true, true]);
	});
});

describe("deleting", () => {
	test("a project's data takes its whole folder and key, and no other folder", async () => {
		const { memory, c, p, a } = await filled();
		const other = await c.session(c.project(), "b1");
		const left = await strangers(h.disk, p);

		await memory.removal.delete({ by: "project", project: p });

		expect(existsSync(join(h.disk, p))).toBe(false);
		expect(h.keys.get(p)).toBeNull();
		expect(existsSync(fileIn(h.disk, a))).toBe(false);
		expect(existsSync(fileIn(h.disk, other))).toBe(true);
		expect(there(left.slice(1))).toEqual([true, true]);
	});

	test("a project's data takes the folder also when no session of it is left", async () => {
		const { memory, p } = await filled();
		await memory.removal.delete({ by: "project", project: p });
		await put(join(h.disk, p, "later.mem"));

		await memory.removal.delete({ by: "project", project: p });

		expect(existsSync(join(h.disk, p))).toBe(false);
	});

	test("everything takes the folders of the projects neod knows", async () => {
		const { memory, p } = await filled();
		const left = await strangers(h.disk, p);

		await memory.removal.delete({ by: "everything" });

		expect(existsSync(join(h.disk, p))).toBe(false);
		expect(there(left.slice(1))).toEqual([true, true]);
	});

	test("forgetting a project takes its folder", async () => {
		const { memory, p } = await filled();
		const left = await strangers(h.disk, p);

		await memory.removal.forget(p);

		expect(existsSync(join(h.disk, p))).toBe(false);
		expect(there(left.slice(1))).toEqual([true, true]);
	});

	for (const [name, remove] of [
		[
			"by computer",
			(memory: Memory, device: string) =>
				memory.removal.delete({ by: "device", device }),
		],
		[
			"by computer within a project",
			(memory: Memory, device: string, project: string) =>
				memory.removal.delete({ by: "project", project, devices: [device] }),
		],
		[
			"by age",
			(memory: Memory) => memory.removal.delete({ by: "age", months: 3 }),
		],
		["by a keep round", (memory: Memory) => memory.keep.run()],
	] as const)
		test(`${name} takes only the files of what goes`, async () => {
			const { memory, c, p, a } = await filled();
			const left = await strangers(h.disk, p);
			h.db
				.update(memorySession)
				.set({ lastAt: 0 })
				.where(eq(memorySession.id, a.id))
				.run();

			await remove(memory, c.device, p);

			expect(existsSync(fileIn(h.disk, a))).toBe(false);
			expect(there(left)).toEqual([true, true, true]);
		});
});

describe("taking back after a restore", () => {
	/** A restore: the older database, and the backup's copy of the folder. */
	async function restored(more: (copy: string) => unknown) {
		const bytes = h.db.$client.serialize();
		const copy = `${h.disk}-restored`;
		await cp(h.disk, copy, { recursive: true });
		await more(copy);
		const path = join(h.dir, "restored.db");
		await writeFile(path, bytes);
		const db = openDb(path);
		opened.push(db);
		return start(db);
	}

	test("leaves what it does not know, and puts back what only the backup's copy still has", async () => {
		const { memory, c, p } = await filled();
		const gone = await c.session(p, "g1");
		await memory.removal.delete({ by: "device", device: c.device });
		const kept = await c.session(p, "k1");
		const left = await strangers(h.disk, p);
		const onlyInCopy = join(p, `${randomUUID()}.mem`);

		const again = await restored(async (copy) => {
			await put(join(copy, onlyInCopy), "from the backup");
			// noted as deleted: it stays deleted also when the copy has it
			await put(fileIn(copy, gone), "deleted before");
		});
		await again.restore.run();

		expect(there(left)).toEqual([true, true, true]);
		expect(await readFile(join(h.disk, onlyInCopy), "utf8")).toBe(
			"from the backup",
		);
		expect(existsSync(fileIn(h.disk, gone))).toBe(false);
		expect(existsSync(fileIn(h.disk, kept))).toBe(true);
		expect(await readdir(`${h.disk}-restored`)).toEqual([]);
	});

	test("puts no unknown file back when the owner says No", async () => {
		const { a } = await filled();
		const stranger = join(a.projectId, `${randomUUID()}.mem`);
		await rm(`${h.disk}-deletions`, { recursive: true });
		const again = await restored(async (copy) => {
			await put(join(copy, stranger));
			await rm(fileIn(h.disk, a));
		});
		await again.restore.run();
		again.restore.answer(false);
		await again.restore.run();

		expect(existsSync(join(h.disk, stranger))).toBe(false);
	});
});
