// Coloured and aligned text, keys, scripts and date chips, where a page is read.

import { NOTES_YJS_CONTENT_KEY } from "@neo/shared";
import { slateNodesToInsertDelta, yTextToSlateElement } from "@slate-yjs/core";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { textOfSlate } from "../assistant/tools/notes-text.js";
import { plainTextOf } from "./sync.js";

type Node = { text?: string; children?: Node[]; [key: string]: unknown };

const t = (text: string, more: object = {}): Node => ({ text, ...more });
const inline = (type: string, source: string): Node => ({
	type,
	neoInline: true,
	neoVoid: true,
	children: [t(source)],
});
const p = (...children: Node[]): Node => ({ type: "p", children });

const page: Node[] = [
	p(
		t("sow "),
		inline("date", "2027-02-15"),
		t(" the "),
		t("red", { textColor: "red", textBg: "gray" }),
		t(" beans, "),
		inline("inline_equation", "n"),
		t(" of them, "),
		t("Ctrl", { kbd: true }),
		t(" H"),
		t("2", { subscript: true }),
	),
	{ type: "p", align: "center", textColor: "blue", children: [t("middle")] },
];

const docOf = () => {
	const doc = new Y.Doc();
	doc
		.get(NOTES_YJS_CONTENT_KEY, Y.XmlText)
		.applyDelta(slateNodesToInsertDelta(page as never) as never);
	return doc;
};

const LINE = "sow 2027-02-15 the red beans, n of them, Ctrl H2";

describe("styled text and things in a line, where a page is read", () => {
	it("is one line in the search text", () => {
		expect(plainTextOf(docOf())).toBe(`${LINE}\nmiddle`);
	});

	it("is read by the Assistant and tokens, with nothing hidden", () => {
		const content = yTextToSlateElement(
			docOf().get(NOTES_YJS_CONTENT_KEY, Y.XmlText),
		).children;
		const { text } = textOfSlate(content as never, 10_000);
		for (const word of ["sow ", "2027-02-15", "red", "Ctrl", "middle"])
			expect(text).toContain(word);
	});
});
