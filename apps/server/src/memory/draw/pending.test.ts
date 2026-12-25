import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { MemoryRow } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { memoryPending, memoryProject } from "../../db/schema.js";
import { MemoryLater } from "../errors.js";
import { createFactKeys } from "../keys.js";
import {
	filesBelow,
	makeStorage,
	NOW,
	row,
	type StorageHarness,
} from "../test-support.js";
import { wireMemory } from "../wiring.js";
import { createPending, type Pending } from "./pending.js";

// Made-up rows only.

const DAY = 86_400_000;

let h: StorageHarness;
let dir: string;
beforeEach(async () => {
	h = await makeStorage();
	dir = join(h.dir, "memory-pending");
	for (const id of ["p1", "p2"])
		h.db.insert(memoryProject).values({ id, name: "demo", createdAt: 1 }).run();
});
afterEach(async () => {
	await h.cleanup();
});

const make = (options: Partial<Parameters<typeof createPending>[0]> = {}) =>
	createPending({
		db: h.db,
		keys: createFactKeys(h.secrets),
		dir,
		clock: h.clock,
		...options,
	});
const key = (over: Partial<Parameters<Pending["append"]>[0]> = {}) => ({
	project: "p1",
	device: "d1",
	external: "claude-1",
	interactive: true,
	...over,
});
const rows = () => h.db.select().from(memoryPending).all();
const only = () => rows()[0]?.id as string;
const texts = async (pending: Pending, id = only()) =>
	(await pending.read(id)).map((r) => [r.number, r.text]);

test("with Memory switched off no text stays waiting", () => {
	const dir = join(h.dir, "memory-off");
	mkdirSync(`${dir}-pending`, { recursive: true });
	writeFileSync(join(`${dir}-pending`, "p1"), "rows that wait");
	expect(wireMemory(false, dir, {} as never)).toBeUndefined();
	expect(existsSync(`${dir}-pending`)).toBe(false);
});

describe("what waits for its facts", () => {
	test("is a sealed file, 0600, and the row holds no text", async () => {
		const pending = make();
		await expect(
			pending.append(key(), [row("u1", "zzmarker one"), row("u2", "two")]),
		).resolves.toEqual({ stored: 2, known: 0 });
		const path = join(dir, "p1", only());
		expect((await stat(path)).mode & 0o777).toBe(0o600);
		expect((await readFile(path)).toString("latin1")).not.toContain("zzmarker");
		expect(JSON.stringify(rows())).not.toContain("zzmarker");
		expect(rows()).toMatchObject([
			{
				projectId: "p1",
				deviceId: "d1",
				externalId: "claude-1",
				rows: 2,
				firstAt: NOW,
				lastAt: NOW,
			},
		]);
		expect(await texts(pending)).toEqual([
			[1, "zzmarker one"],
			[2, "two"],
		]);
	});

	test("goes on with the same session, and the same rows again are known", async () => {
		const pending = make();
		await pending.append(key(), [row("u1")]);
		h.now.value += 1000;
		await expect(
			pending.append(key(), [row("u1"), row("u2"), row("u2")]),
		).resolves.toEqual({ stored: 1, known: 2 });
		expect(rows()).toMatchObject([
			{ rows: 2, firstAt: NOW, lastAt: NOW + 1000 },
		]);
		// another computer's part of the same session is its own
		await pending.append(key({ device: "d2" }), [row("u1")]);
		expect(rows()).toHaveLength(2);
	});

	test("once no person typed in it, that stays", async () => {
		const pending = make();
		await pending.append(key({ interactive: false }), [row("u1")]);
		await pending.append(key(), [row("u2")]);
		expect(rows()[0]?.interactive).toBe(false);
	});

	test("after drawing no file is left, and the rows are still known", async () => {
		const pending = make();
		await pending.append(key(), [row("u1")]);
		await pending.finish(only(), 1, () => {});
		expect(await filesBelow(dir)).toEqual([]);
		expect(rows()).toMatchObject([{ rows: 0, bytes: 0 }]);
		await expect(pending.append(key(), [row("u1")])).resolves.toEqual({
			stored: 0,
			known: 1,
		});
		expect(await filesBelow(dir)).toEqual([]);
		// what comes later waits from then on
		h.now.value += DAY;
		await pending.append(key(), [row("u9")]);
		expect(rows()).toMatchObject([{ rows: 1, firstAt: h.now.value }]);
		expect(await texts(pending)).toEqual([[1, "text of u9"]]);
	});

	test("rows that came while the model read stay for the next call", async () => {
		const pending = make();
		await pending.append(key(), [row("u1")]);
		await pending.append(key(), [row("u2")]);
		await pending.finish(only(), 1, () => {});
		expect(await texts(pending)).toEqual([[1, "text of u2"]]);
		expect(rows()[0]?.rows).toBe(1);
	});

	test("a crash before the facts are in leaves the file to be drawn once more", async () => {
		const pending = make();
		await pending.append(key(), [row("u1")]);
		await expect(
			pending.finish(only(), 1, () => {
				throw new Error("power cut");
			}),
		).rejects.toThrow("power cut");
		const after = make();
		await after.sweep();
		expect(await texts(after)).toEqual([[1, "text of u1"]]);
	});

	test("a crash after the facts and before the delete: the sweep removes the file", async () => {
		const pending = make();
		await pending.append(key(), [row("u1")]);
		h.db.update(memoryPending).set({ rows: 0 }).run();
		await writeFile(join(dir, "p1", "leftover.next"), "half");
		await writeFile(join(dir, "p1", "no-row"), "x");
		await make().sweep();
		expect(await filesBelow(dir)).toEqual([]);
	});

	test("a row whose file is gone holds nothing any more", async () => {
		const pending = make();
		await pending.append(key(), [row("u1")]);
		h.db.update(memoryPending).set({ rows: 1 }).run();
		const id = only();
		await pending.drop([id], "drawn");
		h.db.update(memoryPending).set({ rows: 1 }).run();
		await pending.sweep();
		expect(rows()[0]?.rows).toBe(0);
	});

	test("after 30 days the ids of drawn rows are forgotten", async () => {
		const pending = make();
		await pending.append(key(), [row("u1")]);
		await pending.finish(only(), 1, () => {});
		h.now.value += 30 * DAY + 1;
		await pending.sweep();
		expect(rows()).toEqual([]);
	});

	test("a full disk leaves no half file and no row", async () => {
		const full = make({
			write: async (path, data) => {
				await writeFile(path, data.subarray(0, 3));
				throw Object.assign(new Error("zz no space"), { code: "ENOSPC" });
			},
		});
		await expect(full.append(key(), [row("u1")])).rejects.toBeInstanceOf(
			MemoryLater,
		);
		expect(await filesBelow(dir)).toEqual([]);
		expect(rows()).toEqual([]);
	});

	test("a key that is gone makes what waits unreadable and it goes", async () => {
		const pending = make();
		await pending.append(key(), [row("u1")]);
		createFactKeys(h.secrets).remove("p1");
		await expect(pending.read(only())).rejects.toThrow();
		await pending.drop([only()], "lost");
		expect(await filesBelow(dir)).toEqual([]);
		expect(pending.lost()).toBe(1);
	});

	test("drop counts what is lost, not what the owner deletes", async () => {
		const pending = make();
		await pending.append(key(), [row("u1")]);
		await pending.append(key({ project: "p2" }), [row("u1")]);
		const [first, second] = rows().map((r) => r.id) as [string, string];
		await pending.drop([first], "lost");
		await pending.drop([second], "deleted");
		await pending.drop([first], "lost");
		expect(pending.lost()).toBe(1);
		expect(await filesBelow(dir)).toEqual([]);
	});

	test("what went without facts is noted by project until it was seen or the project goes", async () => {
		const pending = make();
		const lose = async (project: string) => {
			await pending.append(key({ project }), [
				row(`${project}-${h.now.value}`),
			]);
			await pending.drop(
				rows()
					.filter((r) => r.rows > 0)
					.map((r) => r.id),
				"lost",
			);
		};
		await lose("p1");
		h.now.value += DAY;
		await lose("p1");
		await lose("p2");
		expect(pending.lostOf("p1")).toEqual({ sessions: 2, at: h.now.value });
		pending.understood("p1");
		expect(pending.lostOf("p1")).toBeNull();
		await pending.removeFor({ forget: "p2" });
		expect(pending.lostOf("p2")).toBeNull();
		expect(pending.lost()).toBe(3);
	});

	test("rows dropped while they were drawn store nothing", async () => {
		const pending = make();
		await pending.append(key(), [row("u1")]);
		const id = only();
		await pending.drop([id], "drawn");
		let stored = false;
		await pending.finish(id, 1, () => {
			stored = true;
		});
		expect(stored).toBe(false);
	});

	test("deletions reach it: a project, a computer, an age, everything", async () => {
		const pending = make();
		const fill = async () => {
			await pending.append(key(), [row(`a${h.now.value}`)]);
			await pending.append(key({ device: "d2" }), [row(`b${h.now.value}`)]);
			await pending.append(key({ project: "p2" }), [row(`c${h.now.value}`)]);
		};
		const left = () =>
			rows()
				.map((r) => `${r.projectId} ${r.deviceId}`)
				.sort();
		await fill();
		await pending.removeFor({ by: "project", project: "p1", devices: ["d2"] });
		expect(left()).toEqual(["p1 d1", "p2 d1"]);
		await pending.removeFor({ by: "device", device: "d1" });
		expect(left()).toEqual([]);
		await fill();
		await pending.removeFor({ by: "project", project: "p1" });
		expect(left()).toEqual(["p2 d1"]);
		h.now.value += 200 * DAY;
		await pending.append(key(), [row("young")]);
		await pending.removeFor({ by: "age", months: 6 });
		expect(left()).toEqual(["p1 d1"]);
		await pending.removeFor({ forget: "p1" });
		expect(await filesBelow(dir)).toEqual([]);
		await fill();
		await pending.removeFor({ by: "everything" });
		expect(left()).toEqual([]);
		expect(await filesBelow(dir)).toEqual([]);
	});

	test("a typed row and a cut one come back as they were", async () => {
		const pending = make();
		const list: MemoryRow[] = [
			{ ...row("u1"), typed: true },
			{ ...row("u2"), cut: true, lane: "a1" },
		];
		await pending.append(key(), list);
		expect(await pending.read(only())).toEqual(
			list.map((r, i) => ({ ...r, number: i + 1 })),
		);
	});
});
