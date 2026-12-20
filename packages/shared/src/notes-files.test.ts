import { describe, expect, test } from "vitest";
import { NOTES_LIMITS } from "./notes.js";
import {
	NOTES_FILE_LIMITS,
	NoteFileId,
	NoteFileInfo,
	NoteStatus,
	NotesStatus,
	NotesStorageSettings,
	noteFileUrl,
} from "./notes-files.js";

describe("notes files types", () => {
	test("file ids are 12 characters of [a-z0-9]", () => {
		expect(NoteFileId.safeParse("abcdefghij12").success).toBe(true);
		for (const bad of [
			"",
			"abc",
			"ABCDEFGHIJ12",
			"abcdefghij1/",
			"../abcdefghi",
			"abcdefghij123",
		])
			expect(NoteFileId.safeParse(bad).success).toBe(false);
	});

	test("the file info needs a name within the limit", () => {
		const ok = {
			fileId: "abcdefghij12",
			name: "a.png",
			size: 3,
			mime: "image/png",
			url: noteFileUrl("abcdefghij12"),
		};
		expect(NoteFileInfo.safeParse(ok).success).toBe(true);
		expect(
			NoteFileInfo.safeParse({
				...ok,
				name: "x".repeat(NOTES_FILE_LIMITS.maxNameLength + 1),
			}).success,
		).toBe(false);
		expect(ok.url).toBe("/api/notes/files/abcdefghij12");
	});

	test("the storage choice is a mount name or null", () => {
		expect(NotesStorageSettings.safeParse({ share: null }).success).toBe(true);
		expect(NotesStorageSettings.safeParse({ share: "nas" }).success).toBe(true);
		expect(NotesStorageSettings.safeParse({ share: "../x" }).success).toBe(
			false,
		);
	});

	test("the status object parses", () => {
		expect(
			NotesStatus.safeParse({
				storage: { kind: "local", share: null, warning: "w", freeBytes: null },
				backup: { lastOk: null, lastError: null, pending: 0 },
				filesBytes: 0,
			}).success,
		).toBe(true);
	});
});

describe("one source for the limits", () => {
	test("the file limits are the notes limits", () => {
		expect(NOTES_FILE_LIMITS.maxFileBytes).toBe(NOTES_LIMITS.maxFileBytes);
		expect(NOTES_FILE_LIMITS.maxFilesPerMinute).toBe(
			NOTES_LIMITS.maxFilesPerMinute,
		);
	});

	test("the old status name is the same schema", () => {
		expect(NoteStatus).toBe(NotesStatus);
	});
});
