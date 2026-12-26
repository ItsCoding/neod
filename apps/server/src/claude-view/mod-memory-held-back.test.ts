// neod holds a connection back where the same computer said No or "Only facts" over another one. The plugin keeps the
// person's Yes, sends and writes nothing of the project, says once where to decide, and goes on by itself once neod no
// longer holds. It never takes the older answer for one the person gave here. Made-up values only.

import { describe, expect, it } from "vitest";
import {
	answered,
	append,
	type Computer,
	claudeCode,
	computer,
	DIR,
	type ModelCall,
	Neod,
	OLDER,
	OPTIONS,
	pass,
	ROOT,
	SESSION,
	START,
	write,
} from "./mod-memory-harness.js";

const CURRENT = `${DIR}/${SESSION}.jsonl`;
const MINUTE = 60_000;
const EARLIER = START - 86_400_000;
const LONG = "Page the list of plants, twenty at a time, newest first. ".repeat(
	8,
);

let serial = 0;
const uuid = () =>
	`dddddddd-0000-4000-8000-${String(++serial).padStart(12, "0")}`;
const row = (pc: Computer, type: string, extra: object) => ({
	type,
	uuid: uuid(),
	timestamp: new Date(pc.now).toISOString(),
	cwd: ROOT,
	sessionId: SESSION,
	isSidechain: false,
	...extra,
});
/** A turn that did something, told apart by `mark`. */
const work = (pc: Computer, mark: string) => {
	const tool = `toolu_${uuid()}`;
	const said = (content: object[]) =>
		row(pc, "assistant", {
			message: { id: `msg_${uuid()}`, role: "assistant", content },
		});
	return [
		row(pc, "user", {
			origin: { kind: "human" },
			promptSource: "typed",
			message: { role: "user", content: `${mark} ${LONG}` },
		}),
		said([
			{ type: "tool_use", id: tool, name: "Bash", input: { command: "ls" } },
		]),
		row(pc, "user", {
			message: {
				role: "user",
				content: [{ type: "tool_result", tool_use_id: tool, content: "ok" }],
			},
			toolUseResult: { stdout: "ok", stderr: "" },
		}),
		said([{ type: "text", text: `${mark} done. ${LONG}` }]),
	];
};

const SEEN = { asked: "Asked.", done: "Seen.", learned: "", next: "" };
const echo = (call: ModelCall) =>
	answered(
		"notes" in call.schema.properties
			? {
					notes: [
						{
							kind: "found",
							title: "Seen",
							text: [...new Set(call.prompt.match(/[A-Z]+_MARK\d/g))].join(" "),
							files: [],
						},
					],
					session: SEEN,
				}
			: SEEN,
	);

const holdOf = (answer: "no" | "facts" | "blocked") =>
	answer === "blocked" ? { answer } : { answer, at: EARLIER };

/** A computer answered Yes, with notes, which neod holds back from the start where `held` is given. */
async function open(held?: "no" | "facts" | "blocked") {
	const pc = computer();
	pc.replies = ["Yes", "No, only from now on"];
	const neod = new Neod();
	neod.notes = true;
	neod.drawing = true;
	if (held) neod.heldBack = holdOf(held);
	pc.model = echo;
	const start = async (options: Record<string, unknown> = OPTIONS) => {
		const claude = claudeCode(pc, neod, options);
		await claude.start();
		await claude.turn("answer");
		await pass(pc, 2 * MINUTE);
		return claude;
	};
	const claude = await start();
	const turn = async (mark: string, by = claude) => {
		await by.turnStart();
		append(
			pc,
			CURRENT,
			work(pc, mark)
				.map((r) => `${JSON.stringify(r)}\n`)
				.join(""),
		);
		await by.turn("answer");
		await pass(pc, 2 * MINUTE);
	};
	return { pc, neod, claude, start, turn };
}

/** What left the computer of the project, by where it went. */
const delivered = (neod: Neod) =>
	neod.paths().filter((p) => ["rows", "notes", "activity"].includes(p));
const lines = (pc: Computer) =>
	pc.logs.filter((line) => line.includes("neod holds"));
const WORDS = {
	no: ["said No", "Memory, Computers"],
	facts: ["said Only facts", "Memory, Computers"],
	blocked: ["No on all computers", "Memory, Projects"],
};
const answerOf = (pc: Computer) =>
	Object.values(
		JSON.parse(pc.store.get("projects")?.value ?? "{}") as Record<
			string,
			{ answer: string; closed?: unknown }
		>,
	)[0];
const holds = (neod: Neod, from = 0) =>
	neod.sent
		.slice(from)
		.filter((s) => s.url.endsWith("/hello"))
		.flatMap((s) => (JSON.parse(s.body) as { holds?: unknown[] }).holds ?? []);
const noted = (neod: Neod) =>
	neod.noted
		.flatMap((r) => r.notes ?? [])
		.map((n) => n.text)
		.join(" ");

describe.each(["no", "facts", "blocked"] as const)(
	"held back: %s",
	(answer) => {
		it("keeps the Yes, sends and writes nothing, and says it once", async () => {
			const s = await open(answer);
			await s.turn("A_MARK1");
			await s.turn("A_MARK2");
			expect(delivered(s.neod)).toEqual([]);
			expect(s.pc.modelCalls).toEqual([]);
			expect(lines(s.pc)).toHaveLength(1);
			for (const words of WORDS[answer])
				expect(lines(s.pc)[0]).toContain(words);
			expect(answerOf(s.pc)).toMatchObject({ answer: "yes" });
			expect(answerOf(s.pc)?.closed).toBeUndefined();
			expect(s.neod.refused).toEqual([]);
		});

		it("goes on by itself once neod no longer holds, without a new answer", async () => {
			const s = await open(answer);
			await s.turn("B_MARK1");
			const asked = s.pc.asked.length;
			const from = s.neod.sent.length;
			// an hour in which nothing happens: asked now and then, and nothing else
			await pass(s.pc, 60 * MINUTE);
			const hellos = s.neod.paths().slice(from);
			expect(new Set(hellos)).toEqual(new Set(["hello"]));
			expect(hellos.length).toBeLessThanOrEqual(5);
			s.neod.release();
			await pass(s.pc, 20 * MINUTE);
			await s.turn("B_MARK2");
			expect(JSON.stringify(s.neod.all())).toContain("B_MARK2");
			expect(noted(s.neod)).toContain("B_MARK2");
			// what was written while it was held stays on the computer
			expect(s.neod.bytes()).not.toContain("B_MARK1");
			expect(s.pc.asked).toHaveLength(asked);
		});

		it("says nothing a second time after a restart, and no No in its holds", async () => {
			const s = await open(answer);
			const again = await s.start();
			await s.turn("C_MARK1", again);
			// connected anew: everything remembered is said again, and there is nothing to say
			const from = s.neod.sent.length;
			await s.start({
				...OPTIONS,
				memory_token: "neo_second_token_0123456789",
			});
			expect(holds(s.neod, from)).toEqual([]);
			expect(lines(s.pc)).toHaveLength(1);
			expect(delivered(s.neod)).toEqual([]);
		});
	},
);

describe.each([
	["no", true],
	["blocked", true],
	["facts", false],
] as const)(
	"the question about older sessions after a hold (%s) the computer never heard of",
	(answer, told) => {
		it(`${told ? "says" : "does not say"} that it includes what was written under a No`, async () => {
			const s = await open();
			write(s.pc, `${DIR}/${OLDER}.jsonl`, "{}\n", EARLIER);
			await s.turn("E_MARK1");
			// it began and ended while nothing was heard here
			s.neod.heldBack = holdOf(answer);
			s.neod.release();
			s.pc.replies = ["No, only from now on"];
			const asked = s.pc.asked.length;
			await s.start();
			const question = s.pc.asked
				.slice(asked)
				.find((q) => q.question.startsWith("Send the older"))?.question;
			expect(question).toContain("before your Yes");
			if (told)
				expect(question).toContain(
					"This includes what was written while you had said No.",
				);
			else expect(question).not.toContain("you had said No");
		});
	},
);

describe.each([
	["No", "no"],
	["Only facts, no full conversation", "facts"],
] as const)("answered %s, connected again, answered Yes", (label, answer) => {
	const SECOND = "neo_second_token_0123456789";
	const THIRD = "neo_third_token_0123456789";

	it("is held until neod no longer holds, and says no %s of it again", async () => {
		const pc = computer();
		pc.replies = [label];
		const neod = new Neod();
		neod.notes = true;
		pc.model = echo;
		const session = async (token: string) => {
			const claude = claudeCode(pc, neod, { ...OPTIONS, memory_token: token });
			await claude.start();
			await claude.turn("answer");
			await pass(pc, 2 * MINUTE);
			return claude;
		};
		await session(OPTIONS.memory_token);
		// connected again: what is remembered is said once more, and then answered anew
		const claude = await session(SECOND);
		expect(holds(neod).map((h) => (h as { answer: string }).answer)).toContain(
			answer,
		);
		neod.heldBack = { answer, at: EARLIER };
		pc.replies = ["Yes", "No, only from now on"];
		await claude.command();
		await pass(pc, 2 * MINUTE);
		expect(answerOf(pc)).toMatchObject({ answer: "yes" });
		const from = neod.sent.length;
		const after = await session(THIRD);
		expect(holds(neod, from)).toEqual([]);
		await after.turnStart();
		append(
			pc,
			CURRENT,
			work(pc, "H_MARK1")
				.map((r) => `${JSON.stringify(r)}\n`)
				.join(""),
		);
		await after.turn("answer");
		await pass(pc, 2 * MINUTE);
		expect(delivered(neod)).not.toContain("notes");
		expect(JSON.stringify(neod.all())).not.toContain("H_MARK1");
		neod.release();
		await pass(pc, 20 * MINUTE);
		await after.turnStart();
		append(
			pc,
			CURRENT,
			work(pc, "H_MARK2")
				.map((r) => `${JSON.stringify(r)}\n`)
				.join(""),
		);
		await after.turn("answer");
		await pass(pc, 2 * MINUTE);
		expect(JSON.stringify(neod.all())).toContain("H_MARK2");
		expect(noted(neod)).toContain("H_MARK2");
		expect(neod.bytes()).not.toContain("H_MARK1");
		expect(answerOf(pc)).toMatchObject({ answer: "yes" });
		expect(neod.refused).toEqual([]);
	});
});

describe("held back while the session runs", () => {
	it("hears it from the reply to its rows, stops, and records no answer", async () => {
		const s = await open();
		await s.turn("D_MARK1");
		s.neod.onRows = () => {
			s.neod.heldBack = { answer: "no", at: EARLIER };
		};
		await s.turn("D_MARK2");
		s.neod.onRows = undefined;
		expect(JSON.stringify(s.neod.all())).not.toContain("D_MARK2");
		expect(answerOf(s.pc)).toMatchObject({ answer: "yes" });
		expect(answerOf(s.pc)?.closed).toBeUndefined();
		expect(lines(s.pc)).toHaveLength(1);
		const from = s.neod.sent.length;
		await s.turn("D_MARK3");
		expect(
			s.neod
				.paths()
				.slice(from)
				.filter((p) => p !== "hello"),
		).toEqual([]);
		s.neod.release();
		await pass(s.pc, 20 * MINUTE);
		await s.turn("D_MARK4");
		expect(JSON.stringify(s.neod.all())).toContain("D_MARK4");
		// written before the hold was known, too: the Yes began anew after it
		expect(JSON.stringify(s.neod.all())).not.toContain("D_MARK2");
		expect(s.neod.bytes()).not.toContain("D_MARK3");
	});

	it("changes nothing in Agent files, and asks nobody", async () => {
		const s = await open("facts");
		const asked = s.pc.asked.length;
		const from = s.neod.sent.length;
		expect(
			await s.claude.tool("agent_files_write", {
				name: "plan.md",
				text: "G_MARK1",
			}),
		).toContain("Memory, Computers");
		expect(s.pc.asked).toHaveLength(asked);
		expect(s.neod.paths().slice(from)).not.toContain("mcp");
		expect(s.neod.bytes()).not.toContain("G_MARK1");
	});

	it("sends nothing the model hands it under an earlier No, and a thing to remember under Only facts", async () => {
		const s = await open("no");
		const from = s.neod.sent.length;
		await s.claude.tool("memory_remember", { text: "E_MARK1 is so" });
		await s.claude.remember("E_MARK2 is so");
		expect(s.neod.bytes()).not.toContain("E_MARK");
		expect(s.neod.paths().slice(from)).not.toContain("remember");
		s.neod.heldBack = { answer: "facts", at: EARLIER };
		await s.turn("F_MARK1");
		await s.claude.remember("E_MARK3 is so");
		expect(s.neod.bytes()).toContain("E_MARK3");
	});
});
