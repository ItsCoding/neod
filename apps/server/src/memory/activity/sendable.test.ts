import { randomUUID } from "node:crypto";
import type { MemoryTimelineEntry } from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { memoryAnswer, memoryDevice, memoryProject } from "../../db/schema.js";
import { makeStorage, type StorageHarness } from "../test-support.js";
import { createSendable } from "./sendable.js";

// What of a session, a commit or a pull request may still go to a model, by what its computer answers for the project now.

type Answer = "yes" | "facts" | "later" | "no" | null;

let h: StorageHarness;
beforeEach(async () => {
	h = await makeStorage();
	h.db
		.insert(memoryProject)
		.values({ id: "p1", name: "garden", createdAt: 1 })
		.run();
});
afterEach(async () => {
	await h.cleanup();
});

/** A computer and what it answers for each of its folders of the project. */
function computer(id: string, ...answers: Answer[]) {
	h.db
		.insert(memoryDevice)
		.values({
			id,
			name: id,
			platform: "linux",
			tokenId: `t-${id}`,
			createdAt: 1,
		})
		.run();
	for (const answer of answers)
		h.db
			.insert(memoryAnswer)
			.values({
				projectId: "p1",
				deviceId: id,
				localId: randomUUID(),
				answer,
			})
			.run();
	return id;
}

const sendable = (entry: MemoryTimelineEntry) => createSendable(h.db)(entry);

const session = (device: string): MemoryTimelineEntry => ({
	kind: "session",
	at: 1,
	lastAt: 2,
	project: "p1",
	device,
	session: "s1",
	key: "claude-1",
	title: "Raise the beds",
	tokens: 10,
	model: null,
	late: null,
});
const commit = (device: string): MemoryTimelineEntry => ({
	kind: "commit",
	at: 1,
	project: "p1",
	device,
	session: null,
	key: null,
	sha: "a".repeat(40),
	added: 5,
	removed: 2,
	files: 1,
	subject: "feat: boards",
	branch: "main",
	byClaude: true,
	late: null,
});
const pr = (device: string | null): MemoryTimelineEntry => ({
	kind: "pr",
	at: 1,
	project: "p1",
	device,
	session: null,
	key: null,
	number: 4,
	url: "https://github.com/example-user/garden/pull/4",
	title: "Cedar boards",
	state: "open",
	late: null,
});
const ofComputer = (device: string) => [
	session(device),
	commit(device),
	pr(device),
];

describe("what a computer gave", () => {
	test("goes as it is while it says Yes", () => {
		for (const entry of ofComputer(computer("d1", "yes", "yes")))
			expect(sendable(entry)).toBe(entry);
	});

	test.each([
		["No", ["no"]],
		["Ask later", ["later"]],
		["not answered", [null]],
		["no answer at all", []],
		["No for one of its folders", ["yes", "no"]],
	] as [string, Answer[]][])("stays home with %s", (_, answers) => {
		for (const entry of ofComputer(computer("d1", ...answers)))
			expect(sendable(entry)).toBeNull();
	});

	test.each([
		["Only facts", ["facts"]],
		["Only facts for one of its folders", ["yes", "facts"]],
	] as [string, Answer[]][])(
		"goes without the words of its sessions with %s",
		(_, answers) => {
			const device = computer("d1", ...answers);
			expect(sendable(session(device))).toMatchObject({ title: "" });
			expect(sendable(commit(device))).toMatchObject({
				subject: null,
				branch: null,
				added: 5,
			});
			expect(sendable(pr(device))).toMatchObject({
				number: 4,
				title: null,
				url: null,
			});
		},
	);

	test("stays home while the project is blocked, whatever it answered", () => {
		const device = computer("d1", "yes");
		h.db
			.update(memoryProject)
			.set({ blocked: true })
			.where(eq(memoryProject.id, "p1"))
			.run();
		for (const entry of ofComputer(device)) expect(sendable(entry)).toBeNull();
	});

	test("goes without its words once the computer, connected again, says Only facts", () => {
		const before = computer("d1", "yes");
		const after = computer("d2", "facts");
		h.db.update(memoryDevice).set({ installation: "one machine" }).run();
		for (const [device, decidedAt] of [
			[before, 1],
			[after, 2],
		] as const)
			h.db
				.update(memoryAnswer)
				.set({ decidedAt })
				.where(eq(memoryAnswer.deviceId, device))
				.run();
		expect(sendable(session(before))).toMatchObject({ title: "" });
		expect(sendable(commit(before))).toMatchObject({
			subject: null,
			branch: null,
		});
		expect(sendable(pr(before))).toMatchObject({ title: null, url: null });
	});

	test("is judged by its own computer alone", () => {
		computer("d1", "yes");
		computer("d2", "no");
		expect(sendable(commit("d1"))).not.toBeNull();
		expect(sendable(commit("d2"))).toBeNull();
	});
});

describe("what is not asked about here", () => {
	test("goes as it is: what GitHub told, the owner's note, a fact (it has its own check)", () => {
		computer("d1", "no");
		const note: MemoryTimelineEntry = {
			kind: "note",
			at: 1,
			id: "n1",
			project: "p1",
			text: "Buy screws",
		};
		const fact: MemoryTimelineEntry = {
			kind: "fact",
			at: 1,
			id: "f1",
			project: "p1",
			factKind: "decision",
			level: "seen",
			text: "The beds are cedar",
		};
		for (const entry of [pr(null), note, fact])
			expect(sendable(entry)).toBe(entry);
	});
});
