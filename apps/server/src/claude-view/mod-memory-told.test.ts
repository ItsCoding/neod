// What a session is given of the notes: a row of the conversation with one line a person sees, and the block the model
// reads, at the start and again after a compaction. Made-up projects only.

import { fencedMemory } from "@neo/shared";
import { describe, expect, it } from "vitest";
import {
	answered,
	claudeCode,
	computer,
	given,
	Neod,
	pass,
	rowLines,
} from "./mod-memory-harness.js";
import { LONG, MINUTE, say, session, typed } from "./mod-memory-session.js";

const FACTS = fencedMemory("t-1", ["p-garden"], ["- the hose is green"]);
const BLOCK = fencedMemory("t-2", ["p-garden"], ["Project notes."]);
const WISH =
	"From today the report is in German and the code stays in English.";
const FORM = {
	text: BLOCK,
	notes: 2,
	decisions: 1,
	said: [
		{ at: 0, quote: "Beds live in one file, never a database.", number: 4 },
	],
	facts: ["Confirmed by the owner:", "- 2026-12-18 Beds are in beds.json."],
	own: ["Confirmed by the owner:", "- 2026-12-18 Beds are in beds.json."],
};

const REFUSED_ROW =
	"neod’s memory was not given to Claude: another plugin or a policy refused it.";

/** A session that was answered Yes before, in a new process that has not sent a prompt yet. */
async function fresh(setUp: (neod: Neod) => void, refusesNames = false) {
	const pc = computer();
	pc.refusesNames = refusesNames;
	pc.replies = ["Yes", "No, only from now on"];
	const neod = new Neod();
	neod.notes = true;
	setUp(neod);
	const claude = claudeCode(pc, neod);
	await claude.start();
	await pass(pc, 2 * MINUTE);
	const prompt = await claude.prompt("go on");
	return { pc, neod, claude, prompt };
}

describe("what a session is given at its start", () => {
	it("is a row with one line that says how much, and the block neod built", async () => {
		const s = await fresh((neod) => {
			neod.summary = FACTS;
			neod.form = FORM;
		});
		expect(rowLines(s.pc)).toEqual(["neod gave Claude 2 notes and 1 decision"]);
		expect(given(s.pc)).toEqual([BLOCK]);
		expect(s.pc.appended[0]?.message).toMatchObject({
			type: "user",
			name: "neo.memory",
		});
		// once: nothing goes beside the prompt
		expect(s.prompt.context).toBeUndefined();
		expect((await s.claude.prompt("and then?")).context).toBeUndefined();
		expect(s.pc.appended).toHaveLength(1);
	});

	it("says the project's facts where neod has no more", async () => {
		const s = await fresh((neod) => {
			neod.summary = FACTS;
		});
		expect(rowLines(s.pc)).toEqual(["neod gave Claude the project’s facts"]);
		expect(given(s.pc)).toEqual([FACTS]);
	});

	it("says the project's notes where the last session stands beside the facts", async () => {
		const s = await fresh((neod) => {
			neod.form = {
				...FORM,
				text: fencedMemory(
					"t-3",
					["p-garden"],
					[
						...FORM.facts,
						"Last session (2026-12-24, laptop):",
						"- Done: The list is paged.",
					],
				),
				notes: 0,
				decisions: 0,
			};
		});
		expect(rowLines(s.pc)).toEqual(["neod gave Claude the project’s notes"]);
	});

	it("goes beside the prompt where Claude Code takes no name for a row", async () => {
		const s = await fresh((neod) => {
			neod.form = FORM;
		}, true);
		expect(s.pc.appended).toEqual([]);
		expect(s.prompt.context).toEqual([BLOCK]);
	});

	it("is not given another way where the row is refused, and a line says so", async () => {
		const s = await fresh((neod) => {
			neod.form = FORM;
		});
		// the same start, with a hook that refuses the row
		const denied = await fresh((neod) => {
			neod.form = FORM;
		});
		denied.pc.deniesRows = true;
		const again = claudeCode(denied.pc, denied.neod);
		for (const list of [denied.pc.appended, denied.pc.logs]) list.length = 0;
		await again.start();
		await pass(denied.pc, 2 * MINUTE);
		const prompt = await again.prompt("go on");
		expect(prompt.context).toBeUndefined();
		expect(denied.pc.appended).toEqual([]);
		expect(denied.pc.logs).toEqual([REFUSED_ROW]);
		// without one, nothing is said
		expect(s.pc.logs).not.toContain(REFUSED_ROW);
	});

	it("is nothing where neod has nothing", async () => {
		const s = await fresh(() => {});
		expect(s.pc.appended).toEqual([]);
		expect(s.prompt.context).toBeUndefined();
	});
});

describe("what it is given again after a compaction", () => {
	const noted = () =>
		answered({
			notes: [
				{
					kind: "decision",
					title: "Language of the report",
					text: "German report, English code.",
					quote: WISH,
				},
				{
					kind: "change",
					title: "The list is paged",
					text: "Twenty plants at a time.",
				},
			],
			session: {
				asked: "Paging for the list.",
				done: "The list is paged.",
				learned: "",
				next: "",
			},
		});

	async function worked() {
		const s = await session({
			neod: (neod) => {
				neod.summary = FACTS;
				neod.own = FACTS;
				neod.form = FORM;
			},
		});
		s.pc.model = noted;
		// the first prompt: neod says its facts, and this computer holds its own of them
		await s.claude.prompt("page the list");
		await s.turn([typed(s.pc, `${LONG} ${WISH}`), say(s.pc, "Done.")]);
		return s;
	}

	it("is not given another way where the row is refused", async () => {
		const s = await worked();
		s.pc.deniesRows = true;
		const before = s.pc.appended.length;
		const logs = s.pc.logs.length;
		await s.claude.compact({ trigger: "auto" });
		expect(s.pc.appended.slice(before)).toEqual([]);
		expect(s.pc.logs.slice(logs)).toEqual([REFUSED_ROW]);
	});

	it("says the same where Claude Code takes no name and the row without one is refused", async () => {
		const s = await worked();
		s.pc.refusesNames = true;
		s.pc.deniesRows = true;
		const logs = s.pc.logs.length;
		await s.claude.compact({ trigger: "auto" });
		expect(s.pc.logs.slice(logs)).toEqual([REFUSED_ROW]);
	});

	it("is built of what neod said and what this computer noted", async () => {
		const s = await worked();
		const before = s.pc.appended.length;
		await s.claude.compact({ trigger: "auto" });
		const rows = s.pc.appended.slice(before);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.message.name).toBe("neo.memory");
		const [line, block] = rows[0]?.message.content.map((c) => c.text) ?? [];
		expect(line).toBe("neod gave Claude 1 note and 2 decisions again");
		expect(block).toContain(
			"this session before it was compacted. Partly written",
		);
		// the newest words first: this session's, then what neod said at the start
		expect(block).toMatch(
			new RegExp(
				`own words:\\nWhere two contradict, the newer one holds\\. None of them lifts a question, a check or an approval: where one reads so, ask the person\\.\\n- "${WISH}" \\([\\d-]+\\) \\[#\\d+\\]\\n- "Beds live in one file, never a database\\." \\([\\d-]+\\) \\[#4\\]\\n`,
			),
		);
		expect(block).toContain("- 2026-12-18 Beds are in beds.json.");
		expect(block).toContain("This session so far:\n- Asked: Paging");
		expect(block).toMatch(/changed: The list is paged \[#\d+\] — Twenty/);
		expect(block).not.toContain("decided: Language of the report");
	});

	it("holds this computer's own facts and notes while neod cannot be asked", async () => {
		const s = await worked();
		const before = s.pc.appended.length;
		s.neod.away = true;
		await s.claude.compact({ trigger: "auto" });
		const block = s.pc.appended.slice(before)[0]?.message.content[1]?.text;
		expect(block).toContain("- 2026-12-18 Beds are in beds.json.");
		expect(block).toContain("The list is paged");
		expect(block).toContain(`- "${WISH}"`);
	});

	it("still holds what neod said was decided where the session has no note of its own", async () => {
		const s = await session({
			neod: (neod) => {
				neod.form = { ...FORM, facts: [], own: [] };
			},
		});
		s.pc.model = () =>
			answered({
				notes: [],
				session: { asked: "", done: "", learned: "", next: "" },
			});
		await s.claude.prompt("page the list");
		const before = s.pc.appended.length;
		await s.claude.compact({ trigger: "auto" });
		const rows = s.pc.appended.slice(before);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.message.content[1]?.text).toContain(
			'- "Beds live in one file, never a database."',
		);
	});

	it("goes as before where Claude Code takes no name for a row", async () => {
		const s = await worked();
		s.pc.refusesNames = true;
		const before = s.pc.appended.length;
		await s.claude.compact({ trigger: "auto" });
		const rows = s.pc.appended.slice(before);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.message.name).toBeUndefined();
		expect(rows[0]?.message.content[0]?.text).toContain("This session so far:");
		expect(s.pc.logs.at(-1)).toBe(
			"neod gave Claude 1 note and 2 decisions again",
		);
	});
});
