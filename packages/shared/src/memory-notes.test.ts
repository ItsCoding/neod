import { describe, expect, test } from "vitest";
import {
	MEMORY_NOTE_FILES_MAX,
	MEMORY_NOTE_SUMMARY_MAX,
	MEMORY_NOTE_TEXT_MAX,
	MEMORY_NOTE_TITLE_MAX,
	MEMORY_NOTES_PER_REQUEST,
	MemoryNote,
	MemoryNoteKind,
	MemoryRunningSummary,
	memoryNoteKeyName,
	NotesRequest,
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

describe("a delivery of notes", () => {
	const uuid = "0b0c7e9e-6c4b-4a8b-9a54-0d5c8f2f6a11";
	const request = {
		v: 1,
		localId: uuid,
		session: "ext-1",
		notes: [{ id: uuid, at: 1, kind: "found", title: "t", text: "x" }],
		summary: {
			id: uuid,
			at: 1,
			asked: "a",
			done: "",
			learned: "",
			next: "",
		},
	};

	test("takes notes, a summary, or both", () => {
		expect(NotesRequest.safeParse(request).success).toBe(true);
		const { notes, summary, ...bare } = request;
		expect(NotesRequest.safeParse(bare).success).toBe(true);
	});

	test("is strict and bounded", () => {
		const [note] = request.notes;
		const bad = [
			{ ...request, project: "p1" },
			{ ...request, v: 2 },
			{
				...request,
				notes: Array(MEMORY_NOTES_PER_REQUEST + 1).fill(note),
			},
			{ ...request, notes: [{ ...note, id: "1" }] },
			{ ...request, notes: [{ ...note, by: "neod" }] },
			{ ...request, notes: [{ ...note, text: "" }] },
			{ ...request, notes: [{ ...note, first: "a row" }] },
			{ ...request, summary: { ...request.summary, session: "s1" } },
		];
		for (const value of bad)
			expect(NotesRequest.safeParse(value).success).toBe(false);
	});
});

test("the notes of a project have a key of their own", () => {
	expect(memoryNoteKeyName("p1")).toBe("memory/notes/p1");
});
