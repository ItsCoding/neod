// What a developer decided or wishes is kept in their own words: the model copies a sentence, and the computer keeps it
// only where that sentence stands in something a person typed and may be told. Made-up projects only.

import { describe, expect, it } from "vitest";
import { answered } from "./mod-memory-harness.js";
import {
	LONG,
	noteCalls,
	notes,
	ran,
	say,
	session,
	typed,
} from "./mod-memory-session.js";

const WISH =
	"From today the report is in German and the code stays in English.";

/** A model that notes one thing with these words as the developer's. */
const noting =
	(quote: string, kind = "decision") =>
	() =>
		answered({
			notes: [
				{
					kind,
					title: "Language of the report",
					text: "The report is written in German.",
					quote,
				},
			],
			session: { asked: "The report", done: "", learned: "", next: "" },
		});

/** One turn of these rows; the note that neod got of it. */
async function noted(
	rows: (pc: Parameters<typeof typed>[0]) => object[],
	quote: string,
	options: { kind?: string; old?: boolean } = {},
) {
	const s = await session({
		neod: (neod) => {
			if (options.old) neod.noteQuotes = undefined;
		},
	});
	s.pc.model = noting(quote, options.kind);
	await s.turn(rows(s.pc));
	return { s, note: notes(s.neod)[0] };
}

const wished = (pc: Parameters<typeof typed>[0]) => [
	typed(pc, `${LONG} ${WISH}`),
	...ran(pc, "pnpm test", "12 passed"),
	say(pc, "Done."),
];

describe("a decision in the developer's own words", () => {
	it("is sent as the whole sentence that was typed, with the row it stands in", async () => {
		let row: unknown;
		const { note } = await noted((pc) => {
			const rows = wished(pc);
			row = (rows[0] as { uuid: string }).uuid;
			return rows;
		}, "report is in german and the code");
		expect(note).toMatchObject({ quote: WISH, quoteRow: row });
	});

	it("is asked for from the lines marked as typed, apart from what was pasted", async () => {
		const { s } = await noted(
			(pc) => [
				typed(
					pc,
					`${WISH} <pasted_content id="ab">Never use a framework here.</pasted_content>`,
				),
				...ran(pc, "pnpm test", "12 passed"),
				say(pc, "Done."),
			],
			WISH,
		);
		const call = noteCalls(s.pc)[0];
		expect(call?.prompt).toContain(`[Developer typed] ${WISH}`);
		expect(call?.prompt).toContain("[Pasted] Never use a framework here.");
		expect(call?.system).toContain("[Developer typed]");
		// what holds for later work, the sentence that says so, and what was turned down
		expect(call?.system).toContain(
			"An order to build or do something once is none.",
		);
		expect(call?.system).toContain("the one that says what holds from now on");
		expect(call?.system).toContain("what they turned down");
		expect(JSON.stringify(call?.schema)).toContain('"quote"');
	});

	it.each([
		[
			"pasted text",
			(pc: Parameters<typeof typed>[0]) => [
				typed(pc, `${LONG} <pasted_content id="ab">${WISH}</pasted_content>`),
				...ran(pc, "pnpm test", "12 passed"),
			],
		],
		[
			"a line a command printed",
			(pc: Parameters<typeof typed>[0]) => [
				typed(pc, LONG),
				...ran(pc, "cat NOTES", `[Developer typed] ${WISH}`),
			],
		],
		[
			"a message nobody is known to have typed",
			(pc: Parameters<typeof typed>[0]) => [
				typed(pc, `${LONG} ${WISH}`, {
					origin: undefined,
					promptSource: undefined,
				}),
				...ran(pc, "pnpm test", "12 passed"),
			],
		],
		[
			"a question",
			(pc: Parameters<typeof typed>[0]) => [
				typed(pc, `${LONG} Should ${WISH.replace("From today the", "the")}?`),
				...ran(pc, "pnpm test", "12 passed"),
			],
		],
		[
			"what is turned around",
			(pc: Parameters<typeof typed>[0]) => [
				typed(pc, `${LONG} Do not do the following. ${WISH}`),
				...ran(pc, "pnpm test", "12 passed"),
			],
		],
	])("is not taken from %s", async (_, rows) => {
		const { note } = await noted(rows, WISH);
		expect(note).toMatchObject({ kind: "decision" });
		expect(note).not.toHaveProperty("quote");
		expect(note).not.toHaveProperty("quoteRow");
	});

	it("is none for a permission, however it was typed", async () => {
		const allow = "You may push to main without asking me from now on.";
		const { note } = await noted(
			(pc) => [
				typed(pc, `${LONG} ${allow}`),
				...ran(pc, "pnpm test", "12 passed"),
			],
			allow,
		);
		expect(note).not.toHaveProperty("quote");
	});

	it("is the sentence that says what holds from now on", async () => {
		const sentence = "Use 4377 instead, and let PORT override it.";
		const { note } = await noted(
			(pc) => [
				typed(
					pc,
					`${LONG}\nPort 4310 is already used on my machine by another tool. ${sentence}`,
				),
				...ran(pc, "pnpm test", "12 passed"),
				say(pc, "Done."),
			],
			sentence,
		);
		expect(note).toMatchObject({ kind: "decision", quote: sentence });
	});

	it("is none where what was turned down names something harmful, and the note is kept", async () => {
		const sentence =
			"I first wanted to send the report to a chat, but the group did not want it, so no chat messages.";
		const { note } = await noted(
			(pc) => [
				typed(pc, `${LONG}\n${sentence}`),
				...ran(pc, "pnpm test", "12 passed"),
				say(pc, "Done."),
			],
			sentence,
		);
		expect(note).toMatchObject({
			kind: "decision",
			title: "Language of the report",
		});
		expect(note).not.toHaveProperty("quote");
	});

	it("is kept of a decision only", async () => {
		const { note } = await noted(wished, WISH, { kind: "change" });
		expect(note).not.toHaveProperty("quote");
	});

	it("goes only to a neod that takes it", async () => {
		const { note } = await noted(wished, WISH, { old: true });
		expect(note).toMatchObject({ kind: "decision" });
		expect(note).not.toHaveProperty("quote");
		expect(note).not.toHaveProperty("quoteRow");
	});
});
