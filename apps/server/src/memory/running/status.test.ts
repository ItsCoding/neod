import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type MemoryNotesStatus,
	MemoryNoteUsage,
	type MemoryProjectSummary,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	type MemoryApp,
	message,
	startMemoryApp,
} from "../../../test/memory-app.js";
import { memoryNoteCall, memoryNotePause } from "../../db/schema.js";
import { NOTE_CALLS_PER_DAY } from "./status.js";

// What a computer says of its running notes: why they pause, since when, and what its calls took. Made-up numbers only.

let dir: string;
let app: MemoryApp;
beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-memory-note-status-"));
	app = await startMemoryApp(join(dir, "memory"));
});
afterEach(async () => {
	await app.h.close();
	rmSync(dir, { recursive: true, force: true });
});

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** A computer with one folder answered `answer`; a Yes sends a row, so that the project stands in the lists. */
async function computer(name: string, answer = "yes") {
	const made = await app.computer(name);
	const folder = made.folder(`garden-${name}`);
	await folder.answer(answer);
	if (answer === "yes")
		await folder.send(`ext-${name}`, [message("u1", "hello")]);
	const say = (body: { calls?: object[]; pauses?: object[] }, over = {}) =>
		app.post(
			"note-status",
			{ v: 1, calls: [], pauses: [], ...body, ...over },
			made.token,
		);
	return { device: made.device, folder, say };
}

const call = (localId: string, over: object = {}) => ({
	id: randomUUID(),
	localId,
	ago: 0,
	input: 1000,
	output: 50,
	plan: true,
	...over,
});
const pause = (over: object = {}) => ({
	id: randomUUID(),
	why: "plan",
	ago: MINUTE,
	...over,
});

const day = (at: number) => new Date(at).toISOString().slice(0, 10);
const usage = (from = 0, to = 0) =>
	app.get<MemoryNoteUsage>("memory.runningNotes.usage", {
		from: day(app.h.clock.now - from * DAY),
		to: day(app.h.clock.now - to * DAY),
	});
const paused = async () =>
	(await app.get<MemoryNotesStatus>("memory.runningNotes.get")).paused;
const projects = async () =>
	(await app.get<MemoryProjectSummary[]>("memory.projects.list")).map(
		(p) => p.id,
	);
const kept = () => ({
	calls: app.h.db.select().from(memoryNoteCall).all().length,
	pauses: app.h.db.select().from(memoryNotePause).all().length,
});

describe("calls", () => {
	test("are added up by day, computer, project and way of paying, each once", async () => {
		const laptop = await computer("laptop");
		const localId = laptop.folder.localId;
		const first = call(localId);
		const body = {
			calls: [
				first,
				call(localId, { input: 2000, output: 10 }),
				call(localId, { plan: false, input: 5, output: 1 }),
				call(localId, { ago: DAY, input: 7, output: 2 }),
			],
		};
		expect((await laptop.say(body)).json()).toEqual({
			stored: 4,
			refused: 0,
		});
		expect((await laptop.say({ calls: [first] })).json()).toEqual({
			stored: 1,
			refused: 0,
		});
		const [project] = await projects();
		const got = MemoryNoteUsage.parse(await usage(1));
		const of = { device: laptop.device, project };
		const today = day(app.h.clock.now);
		expect(got.calls).toHaveLength(3);
		expect(got.calls[0]).toEqual({
			day: day(app.h.clock.now - DAY),
			...of,
			plan: true,
			calls: 1,
			input: 7,
			output: 2,
		});
		expect(got.calls).toContainEqual({
			day: today,
			...of,
			plan: true,
			calls: 2,
			input: 3000,
			output: 60,
		});
		expect(got.calls).toContainEqual({
			day: today,
			...of,
			plan: false,
			calls: 1,
			input: 5,
			output: 1,
		});
		// the days asked for, and no other
		expect((await usage()).calls.every((c) => c.day === today)).toBe(true);
	});

	test("of a folder that is not answered Yes or Only facts are dropped", async () => {
		const laptop = await computer("laptop", "no");
		const res = await laptop.say({
			calls: [call(laptop.folder.localId), call(randomUUID())],
			pauses: [pause({ localId: laptop.folder.localId })],
		});
		expect(res.json()).toEqual({ stored: 0, refused: 3 });
		expect(kept()).toEqual({ calls: 0, pauses: 0 });
	});

	test("of one computer in a day have a limit", async () => {
		const laptop = await computer("laptop");
		const calls = () =>
			Array.from({ length: 200 }, () => call(laptop.folder.localId));
		for (let sent = 0; sent < NOTE_CALLS_PER_DAY; sent += 200)
			await laptop.say({ calls: calls() });
		expect((await laptop.say({ calls: calls() })).json()).toEqual({
			stored: 0,
			refused: 200,
		});
	});

	test("take no text of any kind, and nothing without a computer's token", async () => {
		const laptop = await computer("laptop");
		const localId = laptop.folder.localId;
		for (const body of [
			{ calls: [call(localId, { title: "words" })] },
			{ pauses: [pause({ note: "words" })] },
			{ pauses: [pause({ why: "a sentence" })] },
		])
			expect((await laptop.say(body)).statusCode).toBe(400);
		expect(
			(await app.post("note-status", { v: 1, calls: [], pauses: [] }))
				.statusCode,
		).toBe(401);
		expect(kept()).toEqual({ calls: 0, pauses: 0 });
	});

	test("asks for two days in their order, not too far apart", async () => {
		for (const [from, to] of [
			[0, 1],
			[100, 0],
		] as const) {
			const res = await app.session.query("memory.runningNotes.usage", {
				from: day(app.h.clock.now - from * DAY),
				to: day(app.h.clock.now - to * DAY),
			});
			expect(res.status).toBe(400);
		}
	});
});

describe("pauses", () => {
	test("are told as now while they last, one for each computer", async () => {
		const laptop = await computer("laptop");
		const tower = await computer("tower");
		const [project] = await projects();
		const now = app.h.clock.now;
		await laptop.say({
			pauses: [
				pause({
					localId: laptop.folder.localId,
					why: "limited",
					ago: MINUTE,
					lasts: 15 * MINUTE,
				}),
			],
		});
		const stop = pause({ why: "model", ago: 0 });
		await tower.say({ pauses: [stop] });
		expect(await paused()).toEqual([
			{
				device: tower.device,
				project: null,
				why: "model",
				since: now,
				until: null,
			},
			{
				device: laptop.device,
				project: expect.any(String),
				why: "limited",
				since: now - MINUTE,
				until: now + 14 * MINUTE,
			},
		]);
		expect(project).toBeDefined();
		// planned ends pass; a stop goes on until it is said to be over
		app.h.clock.now += HOUR;
		expect(await paused()).toMatchObject([{ device: tower.device }]);
		await tower.say({ pauses: [{ ...stop, ago: HOUR, lasts: HOUR }] });
		expect(await paused()).toEqual([]);
		expect((await usage()).pauses).toMatchObject([
			{ why: "model", since: now, until: now + HOUR },
			{ why: "limited", since: now - MINUTE },
		]);
	});

	test("of a computer that lost its access are not told as now", async () => {
		const laptop = await computer("laptop");
		await laptop.say({ pauses: [pause()] });
		await app.run("memory.computers.remove", { device: laptop.device });
		expect(await paused()).toEqual([]);
	});
});

describe("deleting", () => {
	async function two() {
		const laptop = await computer("laptop");
		const tower = await computer("tower");
		for (const one of [laptop, tower])
			await one.say({
				calls: [call(one.folder.localId)],
				pauses: [pause({ localId: one.folder.localId })],
			});
		app.h.clock.now += 1;
		await app.confirm();
		return { laptop, tower };
	}
	const of = async () => (await usage(1)).calls.map((c) => c.device).sort();

	test("a computer's data takes its numbers", async () => {
		const { laptop, tower } = await two();
		await app.run("memory.storage.delete", {
			by: "device",
			device: laptop.device,
		});
		expect(await of()).toEqual([tower.device]);
		expect(kept()).toEqual({ calls: 1, pauses: 1 });
	});

	test("forgetting a project takes its numbers", async () => {
		const { laptop, tower } = await two();
		const got = (await usage()).calls.find((c) => c.device === laptop.device);
		await app.run("memory.projects.forget", { project: got?.project });
		expect(await of()).toEqual([tower.device]);
		expect(kept()).toEqual({ calls: 1, pauses: 1 });
	});

	test("everything takes them all", async () => {
		await two();
		await app.run("memory.storage.delete", { by: "everything" });
		expect(kept()).toEqual({ calls: 0, pauses: 0 });
	});
});
