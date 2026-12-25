import { describe, expect, test } from "vitest";
import { fact } from "./facts-fixtures";
import {
	doubtOf,
	doubtText,
	historyOf,
	howSure,
	LEVELS,
	levelWhy,
	olderCost,
	sourceShort,
	tellLine,
	toldAtStart,
	unconfirmed,
} from "./facts-model";

describe("how sure", () => {
	test("written and said are You said; seen and guess have their own labels", () => {
		expect(howSure(fact({ level: "owner" }))).toBe("said");
		expect(howSure(fact({ level: "said" }))).toBe("said");
		expect(howSure(fact({ level: "seen" }))).toBe("seen");
		expect(howSure(fact({ level: "seen", quote: null }))).toBe("seen");
		expect(howSure(fact({ level: "guess" }))).toBe("guess");
		expect(LEVELS.said.label).toBe("You said");
		expect(LEVELS.seen.label).toBe("Seen in a conversation");
		expect(LEVELS.guess.label).toBe("Guess");
	});

	test("only what was said about a project is told at the start", () => {
		expect(toldAtStart(fact())).toBe(true);
		expect(toldAtStart(fact({ level: "owner" }))).toBe(true);
		expect(toldAtStart(fact({ level: "seen" }))).toBe(false);
		expect(toldAtStart(fact({ level: "guess" }))).toBe(false);
		expect(toldAtStart(fact({ state: "replaced" }))).toBe(false);
		expect(toldAtStart(fact({ project: null }))).toBe(false);
	});

	// "seen" also holds what was typed but too short or saying too little: the screen may not say it was not typed
	test("a seen fact says why it is not told until it is confirmed", () => {
		expect(tellLine(fact({ level: "seen" }))).toBe(
			"Claude is not told this at the start of a session until you confirm it, because neod could not make sure you said it.",
		);
		expect(levelWhy(fact({ level: "seen" }))).toBe(
			"neod found the sentence, but could not take it as your own words.",
		);
		// one the owner wrote is only "seen" after a newer fact was marked wrong
		for (const origin of ["app", "command"] as const)
			expect(levelWhy(fact({ level: "seen", origin }))).toBe(
				"It came back when a newer fact was marked wrong. Confirm it if it still holds.",
			);
		expect(levelWhy(fact({ level: "guess" }))).toContain("No sentence says");
		expect(
			doubtText(fact({ level: "seen", contradicts: "f-other" })),
		).toContain("Nothing you said supports it");
		expect(doubtText(fact({ contradicts: "f-other" }))).not.toContain(
			"Nothing you said",
		);
	});

	test("the sentence under a fact says why", () => {
		expect(tellLine(fact({ level: "owner" }))).toContain("Claude is told this");
		expect(tellLine(fact())).toBe(
			"Claude gets this as background until you confirm it.",
		);
		expect(levelWhy(fact())).toContain("You have not confirmed it");
		expect(tellLine(fact({ state: "wrong" }))).toContain("in the history");
		expect(tellLine(fact({ project: null }))).toContain("no project");
		expect(tellLine(fact({ project: null, origin: "assistant" }))).toContain(
			"not confirmed",
		);
		expect(tellLine(fact({ level: "guess" }))).toContain("marked as a guess");
		const address = fact({
			level: "said",
			text: "The docs stand at https://docs.example.com",
		});
		expect(toldAtStart(address)).toBe(false);
		expect(unconfirmed(address)).toBe(false);
		expect(tellLine(address)).toContain("until you confirm it");
		expect(tellLine(address)).toContain("an address");
		// what you wrote or confirmed is told as it is
		expect(toldAtStart(fact({ level: "owner", text: address.text }))).toBe(
			true,
		);
		expect(tellLine(fact({ level: "said", doubt: "permission" }))).toContain(
			"reads like a permission",
		);
		expect(toldAtStart(fact({ level: "said", doubt: "permission" }))).toBe(
			false,
		);
		expect(tellLine(fact({ level: "owner", title: "Tabs" }))).toContain(
			"your sentence",
		);
		expect(tellLine(fact({ title: "Tabs" }))).toBe(
			"Claude gets your sentence, not this title, as background until you confirm it.",
		);
		// only what somebody wrote is in the Assistant's list
		const loose = { project: null };
		expect(tellLine(fact({ ...loose, origin: "app" }))).toContain(
			"The Assistant knows it",
		);
		expect(tellLine(fact({ ...loose, origin: "chat" }))).toContain(
			"searches Memory",
		);
	});
});

describe("source", () => {
	test("says where a fact comes from", () => {
		expect(sourceShort(fact({ origin: "app" }))).toBe("You wrote it");
		expect(sourceShort(fact({ origin: "note" }))).toBe(
			"From the Assistant’s notes",
		);
		expect(sourceShort(fact({ origin: "assistant" }))).toBe(
			"The Assistant, from your words",
		);
		expect(sourceShort(fact({ origin: "assistant", level: "guess" }))).toBe(
			"Noted by the Assistant",
		);
		expect(sourceShort(fact({ origin: "claude" }))).toBe(
			"Claude, from your words",
		);
		expect(sourceShort(fact({ origin: "claude", level: "seen" }))).toBe(
			"Noted by Claude",
		);
		expect(
			sourceShort(
				fact({ origin: "session", level: "guess", source: { type: "none" } }),
			),
		).toBe("Noted by Claude");
		expect(sourceShort(fact({ origin: "chat" }))).toBe("Assistant chat");
		expect(sourceShort(fact({ origin: "command" }))).toBe("/neo-remember");
		expect(sourceShort(fact({ sourceTitle: "PDF export" }))).toBe("PDF export");
		expect(sourceShort(fact({ sourceTitle: null }))).toBe(
			"Conversation no longer kept",
		);
		expect(sourceShort(fact())).toBe("From a conversation");
		expect(
			sourceShort(
				fact({
					source: {
						type: "session",
						session: "s",
						number: 1,
						device: "d",
						stored: false,
					},
				}),
			),
		).toBe("Conversation not kept");
	});
});

test("only a fact that speaks against yours or asks for a permission waits for you", () => {
	expect(doubtOf(fact())).toBeNull();
	// what the server does not ask about is not asked about here
	expect(doubtOf(fact({ contradicts: "f-other" }))).toBeNull();
	expect(doubtOf(fact({ contradicts: "f-other", doubt: "contradicts" }))).toBe(
		"contradicts",
	);
	expect(doubtOf(fact({ doubt: "permission" }))).toBe("permission");
	expect(doubtOf(fact({ doubt: "permission", state: "wrong" }))).toBeNull();
});

test("the history runs from the newest to the oldest, whatever order it comes in", () => {
	const old = fact({ id: "a", state: "replaced", replacedBy: "b" });
	const middle = fact({
		id: "b",
		state: "replaced",
		replaces: "a",
		replacedBy: "c",
	});
	const newest = fact({ id: "c", replaces: "b" });
	expect(historyOf(middle, [old, newest]).map((f) => f.id)).toEqual([
		"c",
		"b",
		"a",
	]);
	expect(historyOf(newest, []).map((f) => f.id)).toEqual(["c"]);
});

test("the cost of older sessions is a range", () => {
	expect(olderCost(7.2, 16.7)).toBe("about $7 to $17");
	expect(olderCost(0.03, 0.07)).toBe("about $0.03 to $0.07");
	expect(olderCost(2.1, 1.8)).toBe("about $2");
	expect(olderCost(0.001, 0.002)).toBe("less than $0.01");
});
