import { appendFile, cp, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { memoryProject, memorySession } from "../db/schema.js";
import { applyDeletions, readDeletions, recordDeletion } from "./deletions.js";
import { createRawStore } from "./raw-store.js";
import {
	filesBelow,
	makeStorage,
	row,
	type StorageHarness,
} from "./test-support.js";

let h: StorageHarness;
let dir: string;
beforeEach(async () => {
	h = await makeStorage();
	dir = join(h.dir, "memory-deletions");
});
afterEach(async () => {
	await h.cleanup();
});

const store = () =>
	createRawStore({ db: h.db, keys: h.keys, places: h.places });
const apply = () => applyDeletions({ db: h.db, raw: store(), dir });
const sessionIds = () =>
	h.db
		.select()
		.from(memorySession)
		.all()
		.map((s) => s.id);
const projectIds = () =>
	h.db
		.select()
		.from(memoryProject)
		.all()
		.map((p) => p.id);

async function filled() {
	const s = store();
	const a = h.session("p1");
	const b = h.session("p1");
	const c = h.session("p2");
	for (const session of [a, b, c]) await s.append(session, [row("u1")]);
	return { a, b, c };
}

describe("the list of deletions", () => {
	test("holds ids only, 0600 in a 0700 folder, and nothing is made until something is deleted", async () => {
		await apply();
		await expect(stat(dir)).rejects.toThrow();
		recordDeletion(dir, { kind: "project", id: "p1" });
		recordDeletion(dir, { kind: "session", project: "p2", id: "s9" });
		const file = join(dir, "deletions.jsonl");
		expect((await stat(dir)).mode & 0o777).toBe(0o700);
		expect((await stat(file)).mode & 0o777).toBe(0o600);
		expect(
			(await readFile(file, "utf8"))
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line)),
		).toEqual([
			{ kind: "project", id: "p1" },
			{ kind: "session", project: "p2", id: "s9" },
		]);
		expect(() =>
			recordDeletion(dir, { kind: "project", id: "a name/with words" }),
		).toThrow();
		// whatever else a caller passes along is not written
		recordDeletion(dir, {
			kind: "project",
			id: "p3",
			name: "secret-project",
		} as never);
		expect(await readFile(file, "utf8")).not.toContain("secret-project");
	});

	test("a torn line costs neither the records before nor after it", async () => {
		recordDeletion(dir, { kind: "project", id: "p1" });
		await appendFile(join(dir, "deletions.jsonl"), '\n{"kind":"proj');
		recordDeletion(dir, { kind: "project", id: "p2" });
		expect(readDeletions(dir).map((d) => d.id)).toEqual(["p1", "p2"]);
		await writeFile(join(dir, "deletions.jsonl"), "");
		expect(readDeletions(dir)).toEqual([]);
	});

	test("what an older backup brought back is deleted again, the rows before anything can read them", async () => {
		const { a, c } = await filled();
		// the backup was made with everything there; the deletion came after it, and the list is not part of a backup
		const backup = join(h.dir, "backup");
		await cp(h.disk, backup, { recursive: true });
		recordDeletion(dir, { kind: "project", id: "p1" });
		recordDeletion(dir, { kind: "session", project: "p2", id: c.id });
		const done = apply();
		// synchronously: no request is answered in between
		expect(projectIds()).toEqual(["p2"]);
		expect(sessionIds()).toEqual([]);
		await done;
		expect(await filesBelow(h.disk)).toEqual([]);
		expect(h.keys.get("p1")).toBeNull();
		// a project whose conversations were deleted keeps its row and its key
		expect(h.keys.get("p2")).not.toBeNull();
		expect(
			h.db.select().from(memorySession).where(eq(memorySession.id, a.id)).get(),
		).toBeUndefined();
	});

	test("with the NAS away the rows and keys go now, the files at a later start", async () => {
		h.neoShare();
		await store().moveTo("nas");
		await filled();
		recordDeletion(dir, { kind: "project", id: "p1" });
		h.nas.state.gone = true;
		await apply();
		expect(projectIds()).toEqual(["p2"]);
		expect(h.keys.get("p1")).toBeNull();
		h.nas.state.gone = false;
		await apply();
		const left = await filesBelow(join(h.nasRoot, "nas1/box1/memory"));
		expect(left.filter((f) => f.startsWith("p1/"))).toEqual([]);
		expect(left).toHaveLength(2);
	});
});
