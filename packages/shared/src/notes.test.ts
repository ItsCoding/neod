import { describe, expect, test } from "vitest";
import { FeatureId } from "./features.js";
import {
	MAX_TAGS_PER_NOTE,
	NOTES_LIMITS,
	NoteCreateInput,
	NoteId,
	NoteKind,
	NoteMoveInput,
	NoteNode,
	NoteSearchInput,
	NoteTag,
	NoteTags,
	NoteTitle,
	normaliseTag,
} from "./notes.js";

describe("NoteId", () => {
	test("twelve lowercase letters and digits", () => {
		expect(NoteId.safeParse("abcdefghij12").success).toBe(true);
		for (const bad of [
			"",
			"abcdefghij1",
			"abcdefghij123",
			"ABCDEFGHIJ12",
			"abcdefghij1_",
			"../etc/pass",
			"abcdefghij1\n",
		])
			expect(NoteId.safeParse(bad).success, bad).toBe(false);
	});
});

describe("NoteKind", () => {
	test("folder or page", () => {
		expect(NoteKind.safeParse("folder").success).toBe(true);
		expect(NoteKind.safeParse("page").success).toBe(true);
		expect(NoteKind.safeParse("note").success).toBe(false);
	});
});

describe("NoteTitle", () => {
	test("1 to 200 characters, trimmed, plain text", () => {
		expect(NoteTitle.parse("  Shopping  ")).toBe("Shopping");
		expect(NoteTitle.safeParse("a".repeat(200)).success).toBe(true);
		expect(NoteTitle.safeParse("a".repeat(201)).success).toBe(false);
		expect(NoteTitle.safeParse("").success).toBe(false);
		expect(NoteTitle.safeParse("   ").success).toBe(false);
	});

	test("control, bidi and line separator characters are refused", () => {
		for (const bad of ["a\nb", "a\u0000b", "a‮b", "a b", "a​b"])
			expect(NoteTitle.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
	});
});

describe("NoteTag", () => {
	test("lowercase, starts with a letter or digit, up to 32 characters", () => {
		for (const ok of ["a", "0", "to do", "a_b-c", "a".repeat(32)])
			expect(NoteTag.safeParse(ok).success, ok).toBe(true);
		for (const bad of [
			"",
			"A",
			" a",
			"_a",
			"-a",
			"a".repeat(33),
			"a.b",
			"a/b",
			"a\nb",
		])
			expect(NoteTag.safeParse(bad).success, bad).toBe(false);
	});

	test("normaliseTag trims, lowercases and collapses spaces", () => {
		expect(normaliseTag("  To   Do ")).toBe("to do");
	});
});

describe("NoteTags", () => {
	test("normalises, removes duplicates and keeps the order", () => {
		expect(NoteTags.parse([" Work", "work", "Home  Lab", "a"])).toEqual([
			"work",
			"home lab",
			"a",
		]);
	});

	test("accepts 20 tags and refuses the 21st", () => {
		const tags = (n: number) => Array.from({ length: n }, (_, i) => `t${i}`);
		expect(MAX_TAGS_PER_NOTE).toBe(20);
		expect(NoteTags.safeParse(tags(20)).success).toBe(true);
		expect(NoteTags.safeParse(tags(21)).success).toBe(false);
	});

	test("refuses a bad tag", () => {
		expect(NoteTags.safeParse(["ok", "no/pe"]).success).toBe(false);
	});
});

describe("NoteNode", () => {
	const node = {
		id: "abcdefghij12",
		parentId: null,
		kind: "page",
		title: "Hello",
		sort: 0,
		tags: ["a"],
		createdAt: 1,
		updatedAt: 2,
		trashedAt: null,
		fullWidth: false,
	};

	test("parses a full node", () => {
		expect(NoteNode.parse(node)).toEqual(node);
	});

	test("refuses a bad parent id and a negative time", () => {
		expect(NoteNode.safeParse({ ...node, parentId: "x" }).success).toBe(false);
		expect(NoteNode.safeParse({ ...node, createdAt: -1 }).success).toBe(false);
	});
});

describe("router inputs", () => {
	test("create needs a kind and a title", () => {
		expect(
			NoteCreateInput.safeParse({ parentId: null, kind: "page", title: "x" })
				.success,
		).toBe(true);
		expect(
			NoteCreateInput.safeParse({ parentId: null, kind: "page", title: "" })
				.success,
		).toBe(false);
	});

	test("move takes a non-negative integer index", () => {
		const base = { id: "abcdefghij12", parentId: null };
		expect(NoteMoveInput.safeParse({ ...base, index: 0 }).success).toBe(true);
		expect(NoteMoveInput.safeParse({ ...base, index: -1 }).success).toBe(false);
		expect(NoteMoveInput.safeParse({ ...base, index: 1.5 }).success).toBe(
			false,
		);
	});

	test("search takes a short query and an optional tag", () => {
		expect(NoteSearchInput.safeParse({ query: "milk" }).success).toBe(true);
		expect(
			NoteSearchInput.safeParse({ query: "milk", tag: "Shop" }).success,
		).toBe(true);
		expect(NoteSearchInput.safeParse({ query: "a".repeat(201) }).success).toBe(
			false,
		);
	});
});

describe("NOTES_LIMITS", () => {
	test("sane, ordered limits", () => {
		expect(NOTES_LIMITS.maxUpdateBytes).toBeGreaterThan(0);
		expect(NOTES_LIMITS.maxDocBytes).toBeGreaterThan(
			NOTES_LIMITS.maxUpdateBytes,
		);
		expect(NOTES_LIMITS.compactAfterUpdates).toBeGreaterThan(1);
		expect(NOTES_LIMITS.maxFileBytes).toBeGreaterThan(0);
		expect(NOTES_LIMITS.maxFilesPerMinute).toBe(50);
	});
});

describe("feature flag", () => {
	test("notes is a feature id", () => {
		expect(FeatureId.safeParse("notes").success).toBe(true);
	});
});
