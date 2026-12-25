import { describe, expect, test } from "vitest";
import {
	MEMORY_NOTE_FILES_MAX,
	MEMORY_NOTE_SUMMARY_MAX,
	MEMORY_NOTE_TEXT_MAX,
	MEMORY_NOTE_TITLE_MAX,
	MemoryNote,
	MemoryNoteKind,
	MemoryRunningSummary,
	memoryNoteKeyName,
} from "./memory-notes.js";

const note = {
	id: "n1",
	project: "p1",
	session: "s1",
	device: "d1",
	by: "computer",
	kind: "found",
	title: "The list is paged",
	text: "The list asks for fifty at a time.",
	files: ["src/list.ts"],
	first: 1,
	last: 4,
	at: 1_800_000_000_000,
};
const summary = {
	id: "m1",
	project: "p1",
	session: "s1",
	device: "d1",
	by: "neod",
	asked: "Page the list",
	done: "Paged it",
	learned: "",
	next: "",
	at: 1_800_000_000_000,
};

describe("a note", () => {
	test("has one of five kinds", () => {
		expect(MemoryNoteKind.options).toEqual([
			"change",
			"found",
			"decision",
			"problem",
			"how-it-works",
		]);
	});

	test("is strict and bounded", () => {
		expect(MemoryNote.parse(note)).toEqual(note);
		const bad = [
			{ ...note, extra: 1 },
			{ ...note, by: "owner" },
			{ ...note, kind: "fact" },
			{ ...note, title: "a".repeat(MEMORY_NOTE_TITLE_MAX + 1) },
			{ ...note, text: "a".repeat(MEMORY_NOTE_TEXT_MAX + 1) },
			{ ...note, files: Array(MEMORY_NOTE_FILES_MAX + 1).fill("a") },
		];
		for (const value of bad)
			expect(MemoryNote.safeParse(value).success).toBe(false);
	});

	test("may have no rows", () => {
		expect(
			MemoryNote.safeParse({ ...note, first: null, last: null }).success,
		).toBe(true);
	});

	test("the limits are those of the plan", () => {
		expect([
			MEMORY_NOTE_TITLE_MAX,
			MEMORY_NOTE_TEXT_MAX,
			MEMORY_NOTE_FILES_MAX,
			MEMORY_NOTE_SUMMARY_MAX,
		]).toEqual([120, 600, 10, 300]);
	});
});

test("a session's summary is strict and each part bounded", () => {
	expect(MemoryRunningSummary.parse(summary)).toEqual(summary);
	for (const part of ["asked", "done", "learned", "next"])
		expect(
			MemoryRunningSummary.safeParse({
				...summary,
				[part]: "a".repeat(MEMORY_NOTE_SUMMARY_MAX + 1),
			}).success,
		).toBe(false);
});

test("the notes of a project have a key of their own", () => {
	expect(memoryNoteKeyName("p1")).toBe("memory/notes/p1");
});
