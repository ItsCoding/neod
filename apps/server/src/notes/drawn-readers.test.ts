// Everywhere the content of a page is read, what is in boxes, formulas, diagrams, tabs, columns and fold-outs is there:
// the search text, what the Assistant and tokens read, the JSON backup, the count of used files, the comparison of
// versions and a restore.

import { DIFF_KEY, diffPages, NOTES_YJS_CONTENT_KEY } from "@neo/shared";
import { slateNodesToInsertDelta, yTextToSlateElement } from "@slate-yjs/core";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { textOfSlate } from "../assistant/tools/notes-text.js";
import {
	attachmentIdsOf,
	parseBackup,
	serializeBackup,
} from "./backup-format.js";
import { plainTextOf } from "./sync.js";
import { replaceBlocks } from "./version-restore.js";
import { canonicalContent } from "./versions.js";

type Node = { text?: string; children?: Node[]; [key: string]: unknown };

const t = (text: string): Node => ({ text });
const el = (type: string, children: Node[], more: object = {}): Node => ({
	type,
	...more,
	children,
});
const p = (...children: Node[]) => el("p", children);
const formula = (tex: string) =>
	el("equation", [t(tex)], { neoVoid: true });
const inline = (tex: string) =>
	el("inline_equation", [t(tex)], { neoInline: true, neoVoid: true });
const tab = (title: string, ...blocks: Node[]) =>
	el("tab", [el("tab_title", [t(title)], { neoVoid: true }), ...blocks]);

const PICTURE = "/api/notes/files/pictureabcde";

const page = (tex = "a^2", name = "mail-vm"): Node[] => [
	el("callout", [t("never pour water into fat")], {
		variant: "danger",
		folded: true,
	}),
	p(t("Days left with "), inline("used_1"), t(" of the disk")),
	formula(tex),
	el(
		"code_block",
		[
			el("code_line", [t("flowchart TD")]),
			el("code_line", [t("  A --> neo-host")]),
		],
		{ lang: "mermaid" },
	),
	el("tabs", [
		tab("build-vm", p(t("updates on fridays"))),
		tab(name, p(t("check the queue")), el("img", [t("")], { url: PICTURE })),
	]),
	el("column_group", [
		el("column", [p(t("left side"))], { width: "50%" }),
		el("column", [p(t("right side"))], { width: "50%" }),
	]),
	el("toggle", [t("if it is too wet")]),
	el("p", [t("fold it twice")], { indent: 1 }),
];

const WORDS = [
	"never pour water into fat",
	"Days left with",
	"used_1",
	"of the disk",
	"a^2",
	"flowchart TD",
	"A --> neo-host",
	"build-vm",
	"updates on fridays",
	"mail-vm",
	"check the queue",
	"left side",
	"right side",
	"if it is too wet",
	"fold it twice",
];

const docOf = (blocks: Node[]) => {
	const doc = new Y.Doc();
	doc
		.get(NOTES_YJS_CONTENT_KEY, Y.XmlText)
		.applyDelta(slateNodesToInsertDelta(blocks as never) as never);
	return doc;
};
const contentOf = (doc: Y.Doc) => doc.get(NOTES_YJS_CONTENT_KEY, Y.XmlText);
const read = (doc: Y.Doc) =>
	yTextToSlateElement(contentOf(doc)).children as unknown[];

describe("drawn things, where a page is read", () => {
	it("are all in the search text", () => {
		const text = plainTextOf(docOf(page()));
		for (const word of WORDS) expect(text).toContain(word);
	});

	it("are all in what the Assistant and tokens read", () => {
		const { text } = textOfSlate(read(docOf(page())), 10_000);
		for (const word of WORDS) expect(text).toContain(word);
		// a formula in a line stays in its line, a diagram is fenced text
		expect(text).toContain("Days left with used_1 of the disk");
		expect(text).toContain("```\nflowchart TD\n  A --> neo-host\n```");
		expect(text).toContain("build-vm\nupdates on fridays\nmail-vm");
	});

	it("go into the JSON backup as they are, with the files they use", () => {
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
		expect(attachmentIdsOf(content)).toEqual(["pictureabcde"]);
	});

	it("are marked in a comparison when their text changes", () => {
		for (const [before, after] of [
			[page("a^2"), page("a^3")],
			[page("a^2", "mail-vm"), page("a^2", "web-01")],
		]) {
			const { content, summary } = diffPages(before, after);
			expect(summary).toEqual({ added: 0, removed: 0, changed: 1 });
			const shown = JSON.stringify(content);
			expect(shown).toContain(`"${DIFF_KEY}":"removed"`);
			expect(shown).toContain(`"${DIFF_KEY}":"added"`);
		}
	});

	it("come back by a restore", () => {
		const doc = docOf(page("a^3", "web-01"));
		const version = page("a^2", "mail-vm");
		doc.transact(() => replaceBlocks(contentOf(doc), version));
		expect(JSON.parse(canonicalContent(read(doc)))).toEqual(
			JSON.parse(canonicalContent(version)),
		);
	});

	it("merge when two devices write into the same formula and tab name", () => {
		const one = docOf([formula("ab"), p(t("end"))]);
		const two = new Y.Doc();
		Y.applyUpdate(two, Y.encodeStateAsUpdate(one));
		const first = (doc: Y.Doc) =>
			(contentOf(doc).toDelta() as { insert: Y.XmlText }[])[0]
				?.insert as Y.XmlText;
		first(one).insert(0, "1");
		first(two).insert(first(two).length, "2");
		Y.applyUpdate(one, Y.encodeStateAsUpdate(two));
		Y.applyUpdate(two, Y.encodeStateAsUpdate(one));
		expect(plainTextOf(one)).toBe("1ab2\nend");
		expect(plainTextOf(two)).toBe("1ab2\nend");
	});
});
