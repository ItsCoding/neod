import { describe, expect, it } from "vitest";
import {
	type Computer,
	claudeCode,
	computer,
	DIR,
	Neod,
	pass,
	ROOT,
	SESSION,
	START,
	write,
} from "./mod-memory-harness.js";

// What a folder answered No reports: token sums per hour and model, and nothing that says which folder. Made-up data only.
const HOUR = 3_600_000;
const OTHER = "33333333-3333-4333-8333-333333333333";
const SAYS = "neod counts its tokens per hour and model, without saying where.";
const SWITCH = "Switch it off in neod: Memory, Storage and settings.";

const usage = (model = "claude-opus-5-6") => ({
	turnId: "turn-1",
	index: 0,
	answer: "",
	toolUses: [],
	stopReason: "end_turn",
	usage: {
		model,
		input_tokens: 10,
		output_tokens: 20,
		cache_read_input_tokens: 30,
		cache_creation_input_tokens: 40,
	},
});

async function begin(pc: Computer, neod: Neod, session = SESSION) {
	const claude = claudeCode(pc, neod, undefined, session);
	await claude.start();
	await pass(pc, 90_000);
	let index = 0;
	const step = (model?: string) =>
		claude.step({ turnId: "turn-1", index: index++ }, usage(model));
	const turn = async () => {
		await claude.turn();
		await pass(pc, 1_000);
	};
	return { claude, step, turn };
}

async function session(replies: string[], countNo = true) {
	const pc = Object.assign(computer(), { replies: [...replies] });
	const neod = new Neod();
	neod.countNo = countNo;
	return { pc, neod, ...(await begin(pc, neod)) };
}

const waiting = (pc: Computer) =>
	[...pc.store].flatMap(([key, held]) =>
		(key === "counts.open" && held.value !== "[]") ||
		key.startsWith("counts.send.")
			? [key]
			: [],
	);
const sums = (neod: Neod) => neod.counted.flatMap((batch) => batch.hours);
const total = (neod: Neod) => sums(neod).reduce((n, row) => n + row.input, 0);
const countBodies = (neod: Neod) =>
	neod.sent
		.filter((sent) => sent.url.endsWith("/counts"))
		.map((sent) => sent.body)
		.join("\n");

describe("a folder answered No", () => {
	it("sends sums per hour and model, and nothing that says where", async () => {
		const { pc, neod, step, turn } = await session(["No"]);
		await step();
		await step();
		await turn();
		expect(sums(neod)).toEqual([
			{
				hour: Math.floor(START / HOUR) * HOUR,
				model: "claude-opus-5-6",
				input: 20,
				output: 40,
				cacheRead: 60,
				cacheWrite: 80,
			},
		]);
		const localId = [...neod.answers.keys()][0] as string;
		for (const told of [localId, SESSION, ROOT, "garden", "turn-1", "cost"])
			expect(countBodies(neod)).not.toContain(told);
		expect(neod.activity.size).toBe(0);
		expect(neod.rows.size).toBe(0);
		expect(pc.ran).toEqual([]);
		expect(neod.refused).toEqual([]);
		expect(waiting(pc)).toEqual([]);
	});

	it("a model name neod would not take is 'other'", async () => {
		const { neod, step, turn } = await session(["No"]);
		await step("example-model /home/user");
		await turn();
		expect(sums(neod).map((row) => row.model)).toEqual(["other"]);
	});

	it("an unanswered folder and Ask later send nothing", async () => {
		for (const replies of [[], ["Ask later"]]) {
			const { pc, neod, step, turn } = await session(replies);
			await step();
			await turn();
			expect(neod.paths()).not.toContain("counts");
			expect(waiting(pc)).toEqual([]);
		}
	});

	it("an older neod, or the switch off: nothing is noted or sent", async () => {
		const { pc, neod, step, turn } = await session(["No"], false);
		await step();
		await turn();
		expect(neod.paths()).not.toContain("counts");
		expect(waiting(pc)).toEqual([]);
		expect(pc.logs.join("\n")).not.toContain(SAYS);
	});

	it("switched off: what waits is dropped", async () => {
		const { pc, neod, step, turn } = await session(["No"]);
		neod.lose = "counts";
		await step();
		await turn();
		expect(waiting(pc)).not.toEqual([]);
		neod.countNo = false;
		neod.counted = [];
		await step();
		await turn();
		await pass(pc, HOUR);
		expect(neod.counted).toEqual([]);
		expect(waiting(pc)).toEqual([]);
	});

	it("sends the same batch again when the reply was lost", async () => {
		const { pc, neod, step, turn } = await session(["No"]);
		neod.lose = "counts";
		await step();
		await turn();
		await pass(pc, HOUR);
		const batches = neod.sent
			.filter((sent) => sent.url.endsWith("/counts"))
			.map((sent) => (JSON.parse(sent.body) as { batch: string }).batch);
		expect(batches.length).toBeGreaterThan(1);
		expect(new Set(batches).size).toBe(1);
		expect(total(neod)).toBe(10);
		expect(waiting(pc)).toEqual([]);
	});

	it("two sessions at once lose nothing", async () => {
		const pc = Object.assign(computer(), { replies: ["No"] });
		const neod = new Neod();
		neod.countNo = true;
		const one = await begin(pc, neod);
		const two = await begin(pc, neod, OTHER);
		await Promise.all([one.step(), two.step(), one.step(), two.step()]);
		await one.turn();
		await two.turn();
		expect(total(neod)).toBe(40);
	});

	it("says it in the question and after the No, only while on", async () => {
		const on = await session(["No"]);
		expect(on.pc.asked[0]?.question).toContain(`sent. ${SAYS}`);
		expect(on.pc.logs.join("\n")).toContain(`${SAYS} ${SWITCH}`);
		const off = await session(["No"], false);
		expect(off.pc.asked[0]?.question).toContain(
			"No: No conversation from this project is sent.\n",
		);
		expect(off.pc.asked[0]?.question).not.toContain(SAYS);
	});

	it("a No from before is said once, before anything is counted", async () => {
		const { pc, neod } = await session(["No"], false);
		neod.countNo = true;
		// nobody would read the line here, so nothing is counted yet
		pc.interactive = false;
		const unseen = await begin(pc, neod, OTHER);
		await unseen.step();
		await unseen.turn();
		expect(neod.counted).toEqual([]);
		pc.interactive = true;
		const seen = await begin(pc, neod);
		await seen.step();
		await seen.turn();
		await begin(pc, neod);
		expect(pc.logs.filter((line) => line.includes(SAYS))).toHaveLength(1);
		expect(pc.logs.join("\n")).toContain(SWITCH);
		expect(total(neod)).toBe(10);
	});

	it("a Yes turned No sends nothing with a name afterwards", async () => {
		const { neod, step, turn } = await session(["Yes", "No, only from now on"]);
		neod.decide("no");
		await turn();
		const before = neod.sent.length;
		await step();
		await turn();
		const after = neod.sent
			.slice(before)
			.map((sent) => sent.url.split("/").at(-1));
		expect(after).toContain("counts");
		expect(after).not.toContain("activity");
		expect(after).not.toContain("rows");
		expect(total(neod)).toBe(10);
	});

	it("once neod has the No, the folder is named no more: not by name, not by id", async () => {
		const { neod, step, turn, claude } = await session(["No"]);
		const localId = [...neod.answers.keys()][0] as string;
		const before = neod.sent.length;
		await step();
		await turn();
		await turn();
		// a later start in the same folder
		await claude.start();
		await turn();
		const after = neod.sent.slice(before);
		expect(after.map((sent) => sent.url.split("/").at(-1))).toContain("counts");
		for (const { body } of after) {
			expect(body).not.toContain(localId);
			expect(body).not.toContain("garden");
		}
	});

	it("a No turned Yes in neod is still heard", async () => {
		const { pc, neod, turn } = await session(["No"]);
		write(pc, `${DIR}/${SESSION}.jsonl`, "");
		neod.decide("yes");
		await turn();
		await pass(pc, HOUR);
		write(
			pc,
			`${DIR}/${SESSION}.jsonl`,
			`${JSON.stringify({ type: "user", uuid: "aaaaaaaa-0000-4000-8000-000000000001", timestamp: new Date(pc.now).toISOString(), cwd: ROOT, origin: { kind: "human" }, message: { role: "user", content: "SAID-AFTER-THE-YES" } })}\n`,
		);
		await turn();
		await pass(pc, HOUR);
		expect(neod.bytes()).toContain("SAID-AFTER-THE-YES");
	});
});
