import { rm, writeFile } from "node:fs/promises";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createTokenService } from "../api-tokens/service.js";
import {
	memoryAnswer,
	memoryDevice,
	memoryGrant,
	memoryProject,
	memorySession,
} from "../db/schema.js";
import {
	filesBelow,
	makeStorage,
	NOW,
	row,
	type StorageHarness,
} from "./test-support.js";
import { createMemory, type Memory } from "./wiring.js";

const DAY = 86_400_000;

let h: StorageHarness;
let memory: Memory;

/** Memory over the same database and folders: a second call is a restart. */
const start = () =>
	createMemory({
		db: h.db,
		secrets: h.secrets,
		tokens: createTokenService(h.db, h.clock),
		clock: h.clock,
		dir: h.disk,
		nas: h.nas,
		hostname: () => "neo-host",
	});

beforeEach(async () => {
	h = await makeStorage();
	memory = start();
});
afterEach(async () => {
	memory.stop();
	await h.cleanup();
});

/** A stored session of a computer, `daysOld` days ago. */
async function stored(projectId: string, deviceId = "dev1", daysOld = 0) {
	h.db
		.insert(memoryDevice)
		.values({
			id: deviceId,
			name: deviceId,
			platform: "linux",
			tokenId: `token-${deviceId}`,
			createdAt: NOW,
		})
		.onConflictDoNothing()
		.run();
	const session = h.session(projectId, undefined, deviceId);
	await memory.raw.append(session, [
		{ ...row("u1", `text of ${session.id}`), at: NOW - daysOld * DAY },
	]);
	return session;
}
/** The computer's folder in the project, with its answer. */
const answer = (
	projectId: string,
	deviceId: string,
	value: "yes" | "no" = "yes",
	keepPending = false,
) =>
	h.db
		.insert(memoryAnswer)
		.values({
			projectId,
			deviceId,
			localId: `${projectId}-${deviceId}`,
			answer: value,
			keepPending,
		})
		.run();
const sessions = () =>
	h.db
		.select()
		.from(memorySession)
		.all()
		.map((s) => s.id)
		.sort();
const ids = (...list: { id: string }[]) => list.map((s) => s.id).sort();
const files = async () => await filesBelow(h.disk);
const fileOf = (s: { id: string; projectId: string }) =>
	`${s.projectId}/${s.id}.mem`;
const noted = () =>
	memory.decisions
		.read()
		.decisions.flatMap((d) => (d.kind === "session" ? [d.id] : []))
		.sort();

describe("deleting conversations", () => {
	test("by project: its conversations, files and key go; the project and its Yes stay", async () => {
		const a = await stored("p1");
		const b = await stored("p1");
		const other = await stored("p2");
		answer("p1", "dev1");
		const size = memory.removal.size({ by: "project", project: "p1" });
		expect(size.sessions).toBe(2);
		expect(size.bytes).toBeGreaterThan(0);
		expect(
			await memory.removal.delete({ by: "project", project: "p1" }),
		).toEqual(size);
		expect(sessions()).toEqual(ids(other));
		expect(await files()).toEqual([fileOf(other)]);
		expect(h.keys.get("p1")).toBeNull();
		expect(h.keys.get("p2")).not.toBeNull();
		expect(noted()).toEqual(ids(a, b));
		expect(h.db.select().from(memoryAnswer).all()).toMatchObject([
			{ projectId: "p1", answer: "yes" },
		]);
		expect(memory.removal.size({ by: "project", project: "p1" })).toEqual({
			sessions: 0,
			bytes: 0,
		});
	});

	test("by project and computer: exactly that computer's, and its question is answered", async () => {
		await stored("p1", "dev1");
		const kept = await stored("p1", "dev2");
		answer("p1", "dev1", "no", true);
		answer("p1", "dev2", "no", true);
		await memory.removal.delete({
			by: "project",
			project: "p1",
			devices: ["dev1"],
		});
		expect(sessions()).toEqual(ids(kept));
		expect(h.keys.get("p1")).not.toBeNull();
		expect(
			h.db
				.select()
				.from(memoryAnswer)
				.all()
				.map((a) => [a.deviceId, a.keepPending]),
		).toEqual([
			["dev1", false],
			["dev2", true],
		]);
	});

	test("by computer: everything it sent, in every project", async () => {
		await stored("p1", "dev1");
		await stored("p2", "dev1");
		const kept = await stored("p2", "dev2");
		await memory.removal.delete({ by: "device", device: "dev1" });
		expect(sessions()).toEqual(ids(kept));
		expect(await files()).toEqual([fileOf(kept)]);
	});

	test("by age: conversations that ended before that many months ago", async () => {
		await stored("p1", "dev1", 200);
		await stored("p2", "dev1", 100);
		const young = await stored("p1", "dev1", 20);
		expect(memory.removal.size({ by: "age", months: 6 }).sessions).toBe(1);
		await memory.removal.delete({ by: "age", months: 1 });
		expect(sessions()).toEqual(ids(young));
	});

	test("only the keep time's records say that facts stay", async () => {
		const aged = await stored("p1", "dev1", 400);
		const chosen = await stored("p2", "dev1");
		await memory.removal.deleteBefore(NOW - 300 * DAY);
		await memory.removal.delete({ by: "project", project: "p2" });
		const records = memory.decisions
			.read()
			.decisions.flatMap((d) =>
				d.kind === "session" ? [[d.id, d.facts]] : [],
			);
		expect(records).toEqual([
			[aged.id, "kept"],
			[chosen.id, undefined],
		]);
	});

	test("everything: every conversation, no project and no answer", async () => {
		await stored("p1");
		await stored("p2", "dev2");
		answer("p1", "dev1");
		await memory.removal.delete({ by: "everything" });
		expect(sessions()).toEqual([]);
		expect(await files()).toEqual([]);
		expect(h.db.select().from(memoryProject).all()).toHaveLength(2);
		expect(h.db.select().from(memoryAnswer).all()).toHaveLength(1);
	});

	test("noted first, then the index, then files and rows; in small steps", async () => {
		const made = [];
		for (let i = 0; i < 60; i++) made.push(await stored("p1"));
		const seen: { noted: number; rows: number; files: number; n: number }[] =
			[];
		const whole: string[][] = [];
		memory.removal.onRemove(async ({ projects, sessions: going }) => {
			if (projects.length) whole.push(projects);
			seen.push({
				noted: noted().length,
				rows: sessions().length,
				files: (await files()).length,
				n: going.length,
			});
		});
		await memory.removal.delete({ by: "everything" });
		// all are noted before the first one goes, so a restart goes on with all of them
		expect(seen[0]).toEqual({ noted: 60, rows: 60, files: 60, n: 25 });
		// at the end the projects that went as a whole, for what a listener holds of them beyond these sessions
		expect(seen.map((s) => s.n)).toEqual([25, 25, 10, 0]);
		expect(whole).toEqual([["p1"]]);
		expect(await files()).toEqual([]);
	});

	test("when it cannot be noted, nothing is deleted", async () => {
		const a = await stored("p1");
		// a file where the folder of the list should be
		await rm(memory.dirs.deletions, { recursive: true, force: true });
		await writeFile(memory.dirs.deletions, "");
		await expect(
			memory.removal.delete({ by: "everything" }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		await expect(memory.removal.forget("p1")).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		expect(sessions()).toEqual(ids(a));
		expect(await files()).toEqual([fileOf(a)]);
		expect(h.keys.get("p1")).not.toBeNull();
	});
});

describe("forgetting a project", () => {
	test("name, answers, grants, conversations, files and key: all of it", async () => {
		await stored("p1", "dev1");
		await stored("p1", "dev2");
		const other = await stored("p2");
		answer("p1", "dev1");
		h.db
			.insert(memoryGrant)
			.values({ deviceId: "dev2", projectId: "p1" })
			.run();
		await memory.removal.forget("p1");
		expect(
			h.db
				.select()
				.from(memoryProject)
				.all()
				.map((p) => p.id),
		).toEqual(["p2"]);
		expect(h.db.select().from(memoryAnswer).all()).toEqual([]);
		expect(h.db.select().from(memoryGrant).all()).toEqual([]);
		expect(sessions()).toEqual(ids(other));
		expect(await files()).toEqual([fileOf(other)]);
		expect(h.keys.get("p1")).toBeNull();
		expect(memory.decisions.read().decisions).toContainEqual(
			expect.objectContaining({ kind: "project", id: "p1" }),
		);
		await expect(memory.removal.forget("p1")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});
});

describe("a deletion that was interrupted", () => {
	test("goes on after a restart: rows, files and the key", async () => {
		const made = [];
		for (let i = 0; i < 30; i++) made.push(await stored("p1"));
		let calls = 0;
		memory.removal.onRemove(async () => {
			if (++calls === 2) throw new Error("power cut");
		});
		await expect(
			memory.removal.delete({ by: "project", project: "p1" }),
		).rejects.toThrow("power cut");
		expect(sessions()).toHaveLength(5);
		memory.stop();
		memory = start();
		// the rows are gone before the first request is answered
		expect(sessions()).toEqual([]);
		await memory.removal.finish();
		expect(await files()).toEqual([]);
		expect(h.keys.get("p1")).toBeNull();
	});

	test("without a restart the next round finishes it, the index first", async () => {
		const a = await stored("p1");
		let fail = true;
		const told: string[] = [];
		memory.removal.onRemove(async ({ sessions: going }) => {
			if (fail) throw new Error("index busy");
			told.push(...going.map((s) => s.id));
		});
		await expect(memory.removal.delete({ by: "everything" })).rejects.toThrow();
		fail = false;
		await memory.removal.finish();
		expect(told).toContain(a.id);
		expect(sessions()).toEqual([]);
		expect(await files()).toEqual([]);
	});

	test("files on a NAS that was away go when it answers again", async () => {
		h.neoShare();
		await memory.raw.moveTo("nas");
		const a = await stored("p1");
		const b = await stored("p1");
		h.nas.state.gone = true;
		await memory.removal.delete({
			by: "project",
			project: "p1",
		});
		expect(sessions()).toEqual([]);
		expect(h.keys.get("p1")).toBeNull();
		h.nas.state.gone = false;
		const nas = `${h.nasRoot}/nas1/box1/memory`;
		expect(await filesBelow(nas)).toContain(fileOf(a));
		await memory.removal.finish();
		expect(await filesBelow(nas)).toEqual([".neo-memory"]);
		expect(await filesBelow(nas)).not.toContain(fileOf(b));
	});

	test("a project that is being forgotten is forgotten after a restart", async () => {
		await stored("p1");
		answer("p1", "dev1");
		memory.removal.onRemove(async () => {
			throw new Error("power cut");
		});
		await expect(memory.removal.forget("p1")).rejects.toThrow();
		memory.stop();
		memory = start();
		await memory.removal.finish();
		expect(
			h.db.select().from(memoryProject).where(eq(memoryProject.id, "p1")).all(),
		).toEqual([]);
		expect(await files()).toEqual([]);
		expect(h.keys.get("p1")).toBeNull();
	});
});
