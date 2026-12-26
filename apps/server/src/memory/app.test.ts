import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	MemoryComputer,
	MemoryConversation,
	MemoryDeleteSize,
	MemoryOverview,
	MemoryProjectDetail,
	MemoryProjectSummary,
	MemoryReceiving,
	MemorySessionPage,
	MemoryStorage,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	type MemoryApp,
	message,
	startMemoryApp,
} from "../../test/memory-app.js";
import { kindOfProcedure } from "../access/map.js";
import {
	audit,
	memoryDevice,
	memoryProject,
	memorySession,
} from "../db/schema.js";

let dir: string;
let app: MemoryApp;
beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-memory-api-"));
	app = await startMemoryApp(join(dir, "memory"));
});
afterEach(async () => {
	await app.h.close();
	rmSync(dir, { recursive: true, force: true });
});

const list = () => app.get<MemoryProjectSummary[]>("memory.projects.list");
const detail = (project: string) =>
	app.get<MemoryProjectDetail>("memory.projects.get", { project });
const computers = () => app.get<MemoryComputer[]>("memory.computers.list");
const storage = () => app.get<MemoryStorage>("memory.storage.get");
const actions = () =>
	app.h.db
		.select()
		.from(audit)
		.all()
		.map((a) => a.action)
		.filter((a) => a.startsWith("memory."));

/** Two computers with one project each; the laptop's has two sessions. */
async function filled() {
	const laptop = await app.computer("laptop");
	const tower = await app.computer("tower");
	const code = laptop.folder("demo");
	await code.answer("yes", { folder: "~/code/demo" });
	await code.send("ext-1", [message("u1", "first", 2)], "The first one");
	await code.send("ext-2", [
		message("u1", "second", 1),
		{ ...message("u2", "reply", 1), kind: "answer" },
	]);
	const site = tower.folder("site");
	await site.answer("yes");
	await site.send("ext-3", [message("u1", "third", 400)], "An old one");
	const [a, b] = await list();
	return {
		laptop,
		tower,
		code,
		site,
		demo: (a?.name === "demo" ? a : b)?.id as string,
		other: (a?.name === "demo" ? b : a)?.id as string,
	};
}

describe("looking", () => {
	test("overview, projects, a project, its sessions and a conversation in pages", async () => {
		const { laptop, tower, demo, other } = await filled();
		expect(await app.get<MemoryOverview>("memory.overview")).toMatchObject({
			sessions: 3,
			projects: 2,
			computers: 2,
			oldestAt: expect.any(Number),
			waiting: [],
			keepOrDelete: [],
		});
		const projects = await list();
		expect(projects.map((p) => [p.id, p.name, p.sessions])).toEqual([
			[demo, "demo", 2],
			[other, "site", 1],
		]);
		const page = await detail(demo);
		expect(page.computers).toEqual([
			{
				device: laptop.device,
				answer: "yes",
				older: null,
				folder: "~/code/demo",
				sessions: 2,
				bytes: expect.any(Number),
				keepPending: false,
			},
		]);
		expect(page.latest.map((s) => [s.title, s.rows])).toEqual([
			["", 2],
			["The first one", 1],
		]);
		const sessions = await app.get<MemorySessionPage>(
			"memory.projects.sessions",
			{ project: demo },
		);
		expect(sessions).toEqual({ sessions: page.latest, next: null });
		const session = page.latest[0]?.id as string;
		const conversation = await app.get<MemoryConversation>(
			"memory.conversations.get",
			{ session },
		);
		expect(conversation).toMatchObject({
			session,
			project: demo,
			device: laptop.device,
			rows: [
				{ number: 1, text: "second" },
				{ number: 2, kind: "answer", text: "reply" },
			],
			next: null,
		});
		expect(
			await app.get("memory.conversations.get", { session, from: 2 }),
		).toMatchObject({ rows: [{ number: 2 }], next: null });
		await expect(
			app.get("memory.conversations.get", { session: "gone" }),
		).rejects.toThrow("NOT_FOUND");
		expect(
			(await computers()).map((c) => [c.name, c.sends, c.sessions]),
		).toEqual(
			expect.arrayContaining([
				["laptop", [demo], 2],
				["tower", [other], 1],
			]),
		);
		expect(tower.device).toBeTruthy();
	});

	test("a long conversation comes in pages that stay small", async () => {
		const { code, demo } = await filled();
		const long = Array.from({ length: 250 }, (_, i) => message(`n${i}`, "x"));
		await code.send("ext-long", long);
		const big = Array.from({ length: 60 }, (_, i) =>
			message(`b${i}`, "y".repeat(60_000)),
		);
		await code.send("ext-big", big.slice(0, 30));
		await code.send("ext-big", big.slice(30));
		const sessions = (await detail(demo)).latest;
		const of = (rows: number) =>
			sessions.find((s) => s.rows === rows)?.id as string;
		const first = await app.get<MemoryConversation>(
			"memory.conversations.get",
			{ session: of(250) },
		);
		expect([first.rows.length, first.next]).toEqual([200, 201]);
		const heavy = await app.get<MemoryConversation>(
			"memory.conversations.get",
			{ session: of(60) },
		);
		expect(heavy.rows.length).toBeLessThan(30);
		expect(heavy.next).toBe(heavy.rows.length + 1);
	});

	test("search is asked by POST and counts as looking", async () => {
		const got = await app.session.query("memory.search", { q: "secret word" });
		expect(got.status).not.toBe(200);
		expect(kindOfProcedure("memory.search", "mutation")).toBe("view");
		expect(kindOfProcedure("memory.warm", "mutation")).toBe("view");
		expect(kindOfProcedure("memory.storage.delete", "mutation")).toBe("change");
	});
});

describe("answers", () => {
	test("a waiting folder is answered in the app; No asks keep or delete", async () => {
		const laptop = await app.computer("laptop");
		const folder = laptop.folder("garden");
		await folder.hello();
		const waiting = (await app.get<MemoryOverview>("memory.overview")).waiting;
		expect(waiting).toEqual([
			{
				project: expect.any(String),
				name: "garden",
				devices: [laptop.device],
			},
		]);
		const project = waiting[0]?.project as string;
		await app.run("memory.projects.setAnswer", {
			project,
			device: laptop.device,
			answer: "yes",
		});
		await folder.send("ext-1", [message("u1", "hello")]);
		await app.run("memory.projects.setAnswer", {
			project,
			device: laptop.device,
			answer: "no",
		});
		expect(
			(await folder.send("ext-1", [message("u2", "more")])).json(),
		).toEqual({ stop: true, answer: "no" });
		const open = (await app.get<MemoryOverview>("memory.overview"))
			.keepOrDelete;
		expect(open).toEqual([
			{ project, name: "garden", devices: [laptop.device] },
		]);
		await app.run("memory.projects.keep", {
			project,
			devices: [laptop.device],
		});
		const after = await detail(project);
		expect(after.computers[0]).toMatchObject({
			answer: "no",
			keepPending: false,
			sessions: 1,
		});
		expect(actions()).toContain("memory.project.answer");
		expect(actions()).toContain("memory.project.keep");
	});

	test("No on all computers stops every one; a Yes for one afterwards is for that one only", async () => {
		const laptop = await app.computer("laptop");
		const tower = await app.computer("tower");
		const a = laptop.folder("demo");
		const b = tower.folder("demo");
		await a.answer("yes", { repository: "https://git.example.com/u/demo" });
		await b.answer("yes", { repository: "https://git.example.com/u/demo" });
		const [project] = await list();
		const id = project?.id as string;
		expect(project?.computers).toHaveLength(2);
		await app.run("memory.projects.block", { project: id, blocked: true });
		let page = await detail(id);
		expect([page.blocked, page.computers.map((c) => c.answer)]).toEqual([
			true,
			["no", "no"],
		]);
		await app.run("memory.projects.setAnswer", {
			project: id,
			device: tower.device,
			answer: "yes",
		});
		page = await detail(id);
		expect(page.blocked).toBe(false);
		expect(
			Object.fromEntries(page.computers.map((c) => [c.device, c.answer])),
		).toEqual({ [laptop.device]: "no", [tower.device]: "yes" });
		expect((await a.send("e1", [message("u1", "x")])).json()).toMatchObject({
			stop: true,
		});
		expect((await b.send("e2", [message("u1", "x")])).json()).toEqual({
			stored: 1,
			known: 0,
		});
	});
});

describe("computers", () => {
	test("more projects need the password, taking one back and removing access do not", async () => {
		const { laptop, tower, other } = await filled();
		const set = (projects: string[]) =>
			app.session.mutate("memory.computers.setGrants", {
				device: laptop.device,
				projects,
			});
		expect((await set([other])).status).toBe(403);
		const mine = async () =>
			(await computers()).find((c) => c.id === laptop.device);
		expect((await mine())?.granted).toEqual([]);
		await app.confirm();
		expect((await set([other])).status).toBe(200);
		expect((await mine())?.granted).toEqual([other]);
		expect((await set([])).status).toBe(200);
		await app.run("memory.computers.remove", { device: tower.device });
		// it stays in the list while something it sent is stored, marked as removed
		expect(
			(await computers()).map((c) => [c.name, c.removedAt === null]),
		).toEqual(
			expect.arrayContaining([
				["laptop", true],
				["tower", false],
			]),
		);
		expect((await app.get<MemoryOverview>("memory.overview")).computers).toBe(
			1,
		);
		await app.confirm();
		await app.run("memory.storage.delete", {
			by: "device",
			device: tower.device,
		});
		expect((await computers()).map((c) => c.name)).toEqual(["laptop"]);
		expect(app.h.db.select().from(memoryDevice).all()).toHaveLength(2);
		await expect(
			app.run("memory.computers.remove", { device: "nobody" }),
		).rejects.toThrow("NOT_FOUND");
	});
});

describe("storage and settings", () => {
	test("a project its computer could not look through is named while that is so", async () => {
		const { code } = await filled();
		await code.hello({ tooLarge: true });
		expect((await storage()).tooLarge).toEqual([
			{ project: "demo", computer: "laptop" },
		]);
		await code.answer("no");
		expect((await storage()).tooLarge).toBeUndefined();
		await code.answer("yes");
		await code.hello();
		expect((await storage()).tooLarge).toBeUndefined();
	});

	test("a project with rows that wait on their computer is named while that is so", async () => {
		const { code } = await filled();
		await code.hello({ waits: true });
		expect((await storage()).waits).toEqual([
			{ project: "demo", computer: "laptop" },
		]);
		expect((await storage()).tooLarge).toBeUndefined();
		await code.hello();
		expect((await storage()).waits).toBeUndefined();
	});

	test("sizes, the keep time and where it is", async () => {
		await filled();
		expect(await storage()).toEqual({
			sessions: 3,
			projects: 2,
			bytes: expect.any(Number),
			indexBytes: expect.any(Number),
			// filled in the background; `index-wiring.test.ts` has what it says
			index: expect.objectContaining({ paused: null, setAside: 0 }),
			freeBytes: expect.any(Number),
			nasFolder: null,
			settings: { keepMonths: 12, location: "disk" },
			move: null,
			rebuildPercent: null,
			exportPercent: null,
		});
		// nothing is older than 24 months: no password
		expect(
			await app.run("memory.storage.setKeep", { keepMonths: 24 }),
		).toMatchObject({ settings: { keepMonths: 24 } });
		// the old session would go now
		expect(await app.get("memory.storage.keepSize", { keepMonths: 3 })).toEqual(
			{
				sessions: 1,
				bytes: expect.any(Number),
				facts: 0,
				notes: 0,
				summaries: 0,
			},
		);
		const refused = await app.session.mutate("memory.storage.setKeep", {
			keepMonths: 3,
		});
		expect(refused.status).toBe(403);
		expect((await storage()).sessions).toBe(3);
		await app.confirm();
		expect(
			await app.run("memory.storage.setKeep", { keepMonths: 3 }),
		).toMatchObject({ sessions: 2, settings: { keepMonths: 3 } });
		expect(
			await app.run("memory.storage.setKeep", { keepMonths: null }),
		).toMatchObject({ settings: { keepMonths: null } });
	});

	test("deleting and forgetting need the password", async () => {
		const { demo, other } = await filled();
		const what = { by: "project", project: demo };
		const size = await app.get<MemoryDeleteSize>(
			"memory.storage.deleteSize",
			what,
		);
		expect(size.sessions).toBe(2);
		for (const [path, input] of [
			["memory.storage.delete", what],
			["memory.projects.forget", { project: other }],
		] as const) {
			expect((await app.session.mutate(path, input)).status).toBe(403);
		}
		expect((await storage()).sessions).toBe(3);
		await app.confirm();
		expect(await app.run("memory.storage.delete", what)).toEqual(size);
		await app.confirm();
		await app.run("memory.projects.forget", { project: other });
		expect((await list()).map((p) => [p.id, p.sessions])).toEqual([[demo, 0]]);
		expect(actions()).toEqual(
			expect.arrayContaining(["memory.delete", "memory.project.forget"]),
		);
	});

	test("moving: refused without a NAS; nothing to stop is fine", async () => {
		const res = await app.session.mutate("memory.storage.move", { to: "nas" });
		expect(res.status).toBe(400);
		expect(res.body.error.message).toBe("No NAS share is set up for neod");
		const there = await app.session.mutate("memory.storage.move", {
			to: "disk",
		});
		expect(there.status).toBe(409);
		await app.run("memory.storage.stopMove");
	});

	test("the export: a ticket behind the password, one download by the signed-in browser", async () => {
		await filled();
		expect(
			(await app.session.mutate("memory.storage.export", undefined)).status,
		).toBe(403);
		await app.confirm();
		const { url } = await app.run<{ url: string }>("memory.storage.export");
		expect(url).toMatch(/^\/api\/memory\/export\/[\w-]{20,}$/);
		const fetch = (cookie: string, extra: Record<string, string> = {}) =>
			app.h.app.inject({
				url,
				headers: {
					cookie,
					referer: "https://neo.test/",
					...extra,
				},
			});
		expect((await fetch("")).statusCode).toBe(401);
		expect(
			(
				await fetch(app.session.cookie, {
					referer: "https://elsewhere.example.com/",
				})
			).statusCode,
		).toBe(403);
		// another session of the owner has no right to this ticket
		expect((await fetch((await app.h.login()).cookie)).statusCode).toBe(404);
		const res = await fetch(app.session.cookie);
		expect(res.statusCode).toBe(200);
		expect(res.headers["content-type"]).toBe("application/zip");
		expect(res.headers["content-disposition"]).toMatch(
			/^attachment; filename="neo-memory-\d{4}-\d\d-\d\d\.zip"$/,
		);
		expect(res.headers["cache-control"]).toBe("no-store");
		expect(res.rawPayload.subarray(0, 4).toString("hex")).toBe("504b0304");
		expect(res.rawPayload.includes("third")).toBe(true);
		expect((await fetch(app.session.cookie)).statusCode).toBe(404);
		expect(actions()).toEqual(
			expect.arrayContaining(["memory.export", "memory.export.download"]),
		);
	});
});

// The connect line names the computer (the device route writes it); nothing of a project or a conversation.
test("no audit line holds a project's name or a text", async () => {
	const { demo } = await filled();
	await app.run("memory.projects.block", { project: demo, blocked: true });
	await app.confirm();
	await app.run("memory.storage.delete", { by: "everything" });
	const lines = JSON.stringify(app.h.db.select().from(audit).all());
	for (const word of ["demo", "site", "first", "third", "An old one"])
		expect(lines).not.toContain(word);
});

describe("after a restore", () => {
	/**
	 * neod on a new machine: the database knows a conversation of long ago that the disk does not have, the backup's copy
	 * of the files has it, and the list of deletions is gone.
	 */
	async function restored() {
		await app.h.close();
		const folder = join(dir, "after");
		mkdirSync(`${folder}-deletions`, { recursive: true });
		writeFileSync(
			join(`${folder}-deletions`, "state.json"),
			JSON.stringify({ v: 1, place: { at: { location: "disk" } }, writes: 3 }),
		);
		mkdirSync(join(`${folder}-restored`, "p1"), { recursive: true });
		writeFileSync(join(`${folder}-restored`, "p1", "s1.mem"), "sealed");
		app = await startMemoryApp(folder, {
			seed: (db) => {
				db.insert(memoryProject)
					.values({ id: "p1", name: "demo", createdAt: 1 })
					.run();
				db.insert(memoryDevice)
					.values({
						id: "d1",
						name: "laptop",
						platform: "linux",
						tokenId: "t1",
						createdAt: 1,
					})
					.run();
				db.insert(memorySession)
					.values({
						id: "s1",
						projectId: "p1",
						deviceId: "d1",
						externalId: "e1",
						startedAt: 1,
						lastAt: 1,
						rows: 1,
						bytes: 6,
					})
					.run();
			},
		});
		return join(folder, "p1", "s1.mem");
	}
	const state = () => app.get<MemoryReceiving>("memory.receiving.state");
	const sessions = () => app.h.db.select().from(memorySession).all();

	test("the question and the keep time are the owner's, with the password", async () => {
		const file = await restored();
		await expect.poll(async () => (await state()).askPutBack).toBe(true);
		const answer = () =>
			app.session.mutate("memory.receiving.putBack", { putBack: true });
		expect((await answer()).status).toBe(403);
		expect(existsSync(file)).toBe(false);
		await app.confirm();
		expect((await answer()).status).toBe(200);
		await expect.poll(() => existsSync(file)).toBe(true);
		await expect
			.poll(async () => (await state()).confirmKeep)
			.toEqual({ keepMonths: 12 });
		expect(actions()).toContain("memory.restore.putback");
		// asked once
		await app.confirm();
		expect((await answer()).status).not.toBe(200);

		// the conversation is older than the keep time: confirming deletes it, so it asks again
		expect(sessions()).toHaveLength(1);
		const confirmKeep = () =>
			app.session.mutate("memory.receiving.confirmKeep", undefined);
		expect((await confirmKeep()).status).toBe(403);
		expect(sessions()).toHaveLength(1);
		await app.confirm();
		expect((await confirmKeep()).status).toBe(200);
		await expect.poll(() => sessions()).toHaveLength(0);
		expect((await state()).confirmKeep).toBeUndefined();
		expect(actions()).toContain("memory.keep.confirm");
	});

	test("a keep time chosen anew is the confirmation", async () => {
		await restored();
		await expect.poll(async () => (await state()).askPutBack).toBe(true);
		// while files are still to be put back, nothing is deleted by age at the owner's word either
		await app.confirm();
		const early = await app.session.mutate("memory.storage.delete", {
			by: "age",
			months: 6,
		});
		expect(early.status).toBe(409);
		await app.confirm();
		await app.run("memory.receiving.putBack", { putBack: false });
		await expect.poll(() => sessions()).toHaveLength(0);
		await expect
			.poll(async () => (await state()).confirmKeep)
			.toEqual({ keepMonths: 12 });
		await app.run("memory.storage.setKeep", { keepMonths: null });
		expect((await state()).confirmKeep).toBeUndefined();
	});
});
