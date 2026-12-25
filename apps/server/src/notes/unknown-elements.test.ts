// The server reads pages too (the search text, the JSON backup, the Assistant). A later version of neod adds elements it
// does not know: reading a page must survive them and keep them.

import { NOTES_YJS_CONTENT_KEY } from "@neo/shared";
import { slateNodesToInsertDelta } from "@slate-yjs/core";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { textOfSlate } from "../assistant/tools/notes-text.js";
import { parseBackup, serializeBackup } from "./backup-format.js";
import { createNoteContentSource } from "./readers.js";
import { plainTextOf } from "./sync.js";

const chip = {
	type: "later_chip",
	neoInline: true,
	neoVoid: true,
	data: { list: [1, 2], on: true },
	children: [{ text: "" }],
};
const PAGE = [
	{ type: "p", children: [{ text: "before " }, chip, { text: " after" }] },
	{ type: "later_box", neoVoid: true, ref: "a", children: [{ text: "" }] },
	{
		type: "later_group",
		children: [{ type: "p", children: [{ text: "grouped" }] }],
	},
	{
		type: "table",
		children: [
			{
				type: "tr",
				children: [
					{
						type: "td",
						children: [{ type: "p", children: [chip] }],
					},
				],
			},
		],
	},
	{ type: "later_text", children: [{ text: "later words" }] },
	// The block "Database": it names a database and a view, and a filter of this place.
	{
		type: "database",
		neoVoid: true,
		databaseId: "database0001",
		viewId: "viewaaaaaaaa",
		extra: {
			match: "all",
			conditions: [{ column: "areaaaaaaaaa", op: "is", value: "gardenaaaaaa" }],
		},
		children: [{ text: "" }],
	},
];

const page = () => {
	const doc = new Y.Doc();
	doc
		.get(NOTES_YJS_CONTENT_KEY, Y.XmlText)
		.applyDelta(slateNodesToInsertDelta(PAGE), { sanitize: false });
	return doc;
};

/** What the server reads from the stored page. */
const read = () =>
	createNoteContentSource({
		get: () => ({ kind: "page" }) as never,
		loadDoc: () => ({
			snapshot: Y.encodeStateAsUpdate(page()),
			upToSeq: 0,
			updates: [],
		}),
	}).slateJson("page00000001");

describe("a page with elements of a later version, read by the server", () => {
	it("is read with every element and attribute", async () => {
		expect(await read()).toEqual(PAGE);
	});

	it("gives its text to the search", () => {
		const text = plainTextOf(page());
		for (const words of ["before", "after", "grouped", "later words"])
			expect(text).toContain(words);
	});

	it("keeps them in the JSON backup", async () => {
		const content = (await read()) as unknown[];
		const parsed = parseBackup(
			serializeBackup({
				id: "page00000001",
				title: "Later",
				parentId: null,
				ancestors: [],
				tags: [],
				createdAt: 1,
				updatedAt: 2,
				trashedAt: null,
				content,
				files: [],
			}),
		);
		expect(parsed.ok && parsed.file.content).toEqual(content);
	});

	it("can be read by the Assistant", async () => {
		const { text } = textOfSlate(await read(), 10_000);
		for (const words of ["before", "after", "grouped", "later words"])
			expect(text).toContain(words);
	});
});
