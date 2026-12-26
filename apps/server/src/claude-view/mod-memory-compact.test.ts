// Before a compaction what is not noted yet is noted, beside the compaction: what comes in time is in the text that is
// added after it, and where it does not, the text says that the last steps are missing. Made-up projects only.

import { describe, expect, it } from "vitest";
import {
	answered,
	type Computer,
	claudeCode,
	DIR,
	type ModelCall,
	pass,
} from "./mod-memory-harness.js";
import {
	LONG,
	MINUTE,
	noteCalls,
	notes,
	OTHER,
	say,
	session,
	summaryCalls,
	typed,
	work,
	write,
} from "./mod-memory-session.js";

type Session = Awaited<ReturnType<typeof session>>;

const MISSING = "The last steps before the compaction are not noted here yet.";
const appended = (pc: Computer) =>
	pc.appended.map((a) => a.message.content.map((c) => c.text).join(""));
/** A note titled by the newest turn it was asked of; the earlier titles in the prompt name older ones. */
const reply = (call: ModelCall) => {
	const turns = (call.prompt.match(/TURN\d+/g) ?? []).map((turn) =>
		Number(turn.slice(4)),
	);
	return answered({
		notes: [
			{
				kind: "change",
				title: `Note of TURN${Math.max(...turns)}`,
				text: "Something was changed.",
			},
		],
		session: { asked: "Page the list", done: "", learned: "", next: "" },
	});
};
/** A model that answers when the test says so. */
function held(s: Session) {
	const waiting: (() => void)[] = [];
	s.pc.model = (call) =>
		new Promise((resolve) => {
			waiting.push(() => resolve(reply(call)));
		});
	return { answer: () => waiting.shift()?.() };
}
/** A session with one turn noted, and a second turn that goes on. */
async function running(model = true) {
	const s = await session();
	s.pc.model = reply;
	await s.turn(work(s.pc, `TURN0 ${LONG}`));
	await pass(s.pc, MINUTE);
	const answers = model ? undefined : held(s);
	await s.claude.turnStart();
	write(s.pc, work(s.pc, `TURN1 ${LONG}`));
	return { ...s, answers };
}

describe("before a compaction", () => {
	it("the steps of the running turn are noted and given with the rest", async () => {
		const s = await running();
		await s.claude.compact({ trigger: "auto" });
		expect(noteCalls(s.pc)).toHaveLength(2);
		const [text] = appended(s.pc);
		expect(text).toContain("Note of TURN0");
		expect(text).toContain("Note of TURN1");
		expect(text).not.toContain(MISSING);
		await s.claude.turn();
		expect(noteCalls(s.pc)).toHaveLength(2);
	});

	it("the compaction is not held up, and says that the last steps are missing", async () => {
		const s = await running(false);
		const given = { messages: [{ role: "user", text: "summary" }] };
		const done = s.claude.compact({ trigger: "auto" }, given);
		await pass(s.pc, 1_800);
		expect(await done).toEqual(given);
		const [text] = appended(s.pc);
		expect(text).toContain("Note of TURN0");
		expect(text).not.toContain("Note of TURN1");
		expect(text).toContain(MISSING);
		// the call goes on, and its note is kept
		s.answers?.answer();
		await pass(s.pc, MINUTE);
		expect(notes(s.neod).map((n) => n.title)).toContain("Note of TURN1");
	});

	it("a call that is running is waited for, and the rest follows it", async () => {
		const s = await session();
		const model = held(s);
		await s.turn(work(s.pc, `TURN0 ${LONG}`));
		await s.claude.turnStart();
		write(s.pc, work(s.pc, `TURN1 ${LONG}`));
		const done = s.claude.compact({ trigger: "auto" });
		await pass(s.pc, 200);
		model.answer();
		await pass(s.pc, 200);
		model.answer();
		await pass(s.pc, 200);
		await done;
		const [text] = appended(s.pc);
		expect(text).toContain("Note of TURN0");
		expect(text).toContain("Note of TURN1");
		expect(text).not.toContain(MISSING);
	});

	it("the same steps are noted once, also where neod answers one of the two looks late", async () => {
		const s = await running();
		let release = () => {};
		let held: Promise<void> | undefined = new Promise<void>((resolve) => {
			release = resolve;
		});
		// the first question for the project's text waits, the others do not
		Object.defineProperty(s.neod, "slow", {
			configurable: true,
			get: () => {
				const once = held;
				held = undefined;
				return once;
			},
		});
		// the compaction itself takes a while: the looks for a note are the first to ask neod
		let give: (summary: object) => void = () => {};
		const summary = new Promise<object>((resolve) => {
			give = resolve;
		});
		const done = s.claude.compact({ trigger: "auto" }, summary);
		await pass(s.pc, 600);
		release();
		await pass(s.pc, 600);
		give({ messages: [] });
		await pass(s.pc, 3_000);
		await done;
		await pass(s.pc, MINUTE);
		expect(
			noteCalls(s.pc).filter((call) => call.prompt.includes("TURN1")),
		).toHaveLength(1);
	});

	it("says that steps are missing where they could not be sent", async () => {
		const s = await running();
		// another session of this computer is the one that sends, for the moment
		s.pc.store.set("sender", {
			value: JSON.stringify({ owner: "another", until: s.pc.now + 60_000 }),
			version: 99,
		});
		const done = s.claude.compact({ trigger: "auto" });
		await pass(s.pc, 3_000);
		await done;
		expect(appended(s.pc).join("\n")).toContain(MISSING);
	});

	it("an aborted one leaves what waits to be looked at later", async () => {
		const s = await session();
		s.pc.model = (call) =>
			"notes" in call.schema.properties
				? answered({
						notes: [{ kind: "change", title: "Paged the list", text: "Done." }],
						session: { asked: "", done: "", learned: "", next: "" },
					})
				: answered({ asked: "Page it", done: "", learned: "", next: "" });
		await s.turn(work(s.pc, `TURN0 ${LONG}`));
		const aborted = {
			// biome-ignore lint/suspicious/noThenProperty: a compaction that fails when it is waited for
			then: (_: unknown, reject: (why: Error) => void) =>
				reject(new Error("aborted")),
		};
		await expect(
			s.claude.compact({ trigger: "auto" }, aborted),
		).rejects.toThrow("aborted");
		await pass(s.pc, 11 * MINUTE);
		expect(summaryCalls(s.pc)).toHaveLength(1);
	});

	it("while neod is away the text says that steps are missing", async () => {
		const s = await running();
		s.neod.away = true;
		const done = s.claude.compact();
		await pass(s.pc, 1_800);
		await done;
		expect(appended(s.pc)[0]).toContain("Note of TURN0");
		expect(appended(s.pc)[0]).toContain(MISSING);
		expect(noteCalls(s.pc)).toHaveLength(1);
	});

	it("nothing is missing where nothing came since the last note", async () => {
		const s = await session();
		s.pc.model = reply;
		await s.turn(work(s.pc, `TURN0 ${LONG}`));
		await pass(s.pc, MINUTE);
		await s.claude.compact();
		expect(appended(s.pc)[0]).not.toContain(MISSING);
		expect(noteCalls(s.pc)).toHaveLength(1);
	});

	it("a decision replaced beside the compaction is not told beside the new one", async () => {
		const older = "The beds are stored in a plain text file.";
		const newer = "The beds are stored in a small database now.";
		const form = {
			text: "",
			notes: 0,
			decisions: 0,
			said: [] as object[],
			facts: [],
			own: [],
		};
		const s = await session({
			neod: (neod) => {
				neod.form = form;
			},
		});
		s.pc.model = (call) => {
			const replaced = call.prompt.split("</session>")[0]?.includes(newer);
			return answered({
				notes: [
					{
						kind: "decision",
						title: replaced ? "Beds in a database" : "Beds in a file",
						text: "Where the beds are kept.",
						quote: replaced ? newer : older,
						...(replaced ? { replaces: ["n1"] } : {}),
					},
				],
				session: { asked: "Store the beds", done: "", learned: "", next: "" },
			});
		};
		await s.turn([typed(s.pc, older), say(s.pc, "Done.")]);
		await pass(s.pc, MINUTE);
		const [first] = notes(s.neod);
		expect(first?.quote).toBe(older);
		// neod was asked before it had the newer one: it still says the older, under its number
		s.neod.form = {
			...form,
			said: [{ at: first?.at ?? 0, quote: older, number: 1 }],
		};
		await s.claude.turnStart();
		write(s.pc, [typed(s.pc, newer), say(s.pc, "Done.")]);
		await s.claude.compact({ trigger: "auto" });
		const [block] = appended(s.pc);
		expect(block).toContain(`"${newer}"`);
		expect(block).not.toContain(older);
	});

	it("a decision of an earlier session replaced beside the compaction is not told either", async () => {
		const older = "The beds are stored in a plain text file.";
		const newer = "The beds are stored in a small database now.";
		const form = {
			text: "",
			notes: 0,
			decisions: 1,
			said: [] as object[],
			facts: [],
			own: [],
		};
		const s = await session({
			neod: (neod) => {
				neod.form = form;
			},
		});
		const decided = (quote: string, replaces?: string[]) => () =>
			answered({
				notes: [
					{
						kind: "decision",
						title: "Where the beds are kept",
						text: "Where the beds are kept.",
						quote,
						...(replaces ? { replaces } : {}),
					},
				],
				session: { asked: "Store the beds", done: "", learned: "", next: "" },
			});
		s.pc.model = decided(older);
		await s.turn([typed(s.pc, older), say(s.pc, "Done.")]);
		await pass(s.pc, MINUTE);
		const [first] = notes(s.neod);
		s.neod.form = {
			...form,
			said: [{ at: first?.at ?? 0, quote: older, number: 1, note: first?.id }],
		};
		s.pc.now += MINUTE;
		const later = claudeCode(s.pc, s.neod, undefined, OTHER);
		await later.start();
		await later.prompt("go on");
		s.pc.model = decided(newer, ["n1"]);
		const before = s.pc.appended.length;
		await later.turnStart();
		write(
			s.pc,
			[
				typed(s.pc, newer, { sessionId: OTHER }),
				say(s.pc, "Done.", { sessionId: OTHER }),
			],
			`${DIR}/${OTHER}.jsonl`,
		);
		await later.compact({ trigger: "auto" });
		const block = appended(s.pc).slice(before).join("");
		expect(block).toContain(`"${newer}"`);
		expect(block).not.toContain(older);
	});

	it.each([
		["a precompute", { trigger: "precompute" }],
		["a subagent's own", { trigger: "auto", agentId: "a1" }],
	])("is not done for %s", async (_name, event) => {
		const s = await running();
		await s.claude.compact(event);
		expect(noteCalls(s.pc)).toHaveLength(1);
		expect(s.pc.appended).toEqual([]);
	});
});
