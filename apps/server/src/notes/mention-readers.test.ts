// Everywhere the content of a page is read, a mention is its name, in its line, never empty and never an id; a card is
// the name of its thing.
import {
	DIFF_KEY,
	diffPages,
	mentionElement,
	NOTES_YJS_CONTENT_KEY,
	thingCardElement,
} from "@neo/shared";
import { slateNodesToInsertDelta, yTextToSlateElement } from "@slate-yjs/core";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { textOfSlate } from "../assistant/tools/notes-text.js";
import {
	parseBackup,
	serializeBackup,
} from "./backup-format.js";
import { plainTextOf } from "./sync.js";
import { replaceBlocks } from "./version-restore.js";
import { canonicalContent } from "./versions.js";

const UUID = "0b1f7f7e-0000-4000-8000-000000000001";
const page = (name = "build-vm") => [
	{
		type: "p",
		children: [
			{ text: "Builds happen on " },
			mentionElement("machine", UUID, name),
			{ text: " as in " },
			mentionElement("page", "abcdefghijkl", "Photo server"),
			{ text: "." },
		],
	},
	thingCardElement("backup", "item-77", "Photos nightly"),
];

const LINE = "Builds happen on build-vm as in Photo server.";

const docOf = (blocks: unknown[]) => {
	const doc = new Y.Doc();
	doc
		.get(NOTES_YJS_CONTENT_KEY, Y.XmlText)
		.applyDelta(slateNodesToInsertDelta(blocks as never) as never, {
			sanitize: false,
		});
	return doc;
};
const contentOf = (doc: Y.Doc) => doc.get(NOTES_YJS_CONTENT_KEY, Y.XmlText);
const read = (doc: Y.Doc) =>
	yTextToSlateElement(contentOf(doc)).children as unknown[];

describe("mentions and cards, where a page is read", () => {
	it("are their names in the search text, in the line", () => {
		const text = plainTextOf(docOf(page()));
		expect(text).toBe(`${LINE}\nPhotos nightly`);
	});

	it("are their names in what the Assistant and tokens read", () => {
		const { text } = textOfSlate(read(docOf(page())), 10_000);
		expect(text).toBe(`${LINE}\nPhotos nightly`);
		expect(text).not.toContain(UUID);
		expect(text).not.toContain("item-77");
	});

	it("go into the JSON backup as they are", () => {
		const content = read(docOf(page()));
		const file = parseBackup(
			serializeBackup({
				id: "abcdefghijkl",
				title: "x",
				parentId: null,
				ancestors: [],
				tags: [],
				createdAt: null,
				updatedAt: null,
				trashedAt: null,
				content,
				files: [],
			}),
		);
		expect(file.ok && file.file.content).toEqual(
			JSON.parse(canonicalContent(content)),
		);
	});

	it("are marked in a comparison and come back by a restore", () => {
		const { content, summary } = diffPages(page("build-vm"), page("mail-vm"));
		expect(summary).toEqual({ added: 0, removed: 0, changed: 1 });
		expect(JSON.stringify(content)).toContain(`"${DIFF_KEY}":"added"`);
		const doc = docOf(page("mail-vm"));
		doc.transact(() => replaceBlocks(contentOf(doc), page("build-vm")));
		expect(JSON.parse(canonicalContent(read(doc)))).toEqual(
			JSON.parse(canonicalContent(page("build-vm"))),
		);
	});
});
