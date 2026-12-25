// The id by which neod knows a computer again: made once, kept in a file of its own, said at hello and never shown. Made-up
// values only.

import { describe, expect, it } from "vitest";
import {
	type Computer,
	claudeCode,
	computer,
	DIR,
	HOME,
	Neod,
	SESSION,
	write,
} from "./mod-memory-harness.js";

const FILE = `${HOME}/.config/neo/installation`;
const ID = "0123456789abcdef0123456789abcdef";

/** A first session of a folder answered Yes; a second one after it says hello again. */
async function session(pc: Computer, neod: Neod) {
	pc.repo = null;
	write(pc, `${DIR}/${SESSION}.jsonl`, "");
	const claude = claudeCode(pc, neod);
	await claude.start();
	await claude.turn();
	return claude;
}

const said = (neod: Neod) =>
	neod.sent
		.filter((s) => s.url.endsWith("/hello"))
		.map((s) => JSON.parse(s.body).installation as string | undefined);

const kept = (pc: Computer) => {
	const file = pc.files.get(FILE);
	return file && new TextDecoder().decode(file.bytes);
};

/** Everything the person or the model was shown. */
const shown = (pc: Computer) =>
	JSON.stringify([pc.logs, pc.toasts, pc.asked, pc.filled, pc.appended]);

describe("the id of this installation", () => {
	it("is made once, 128 random bits, and said at every hello", async () => {
		const pc = computer();
		const neod = new Neod();
		pc.replies = ["Yes"];
		await session(pc, neod);
		const id = kept(pc)?.trim() ?? "";
		expect(id).toMatch(/^[0-9a-f]{32}$/);
		await session(pc, neod);
		expect(kept(pc)?.trim()).toBe(id);
		expect(said(neod).length).toBeGreaterThan(1);
		expect(new Set(said(neod))).toEqual(new Set([id]));
		expect(shown(pc)).not.toContain(id);
		expect(neod.refused).toEqual([]);
		const other = computer();
		const elsewhere = new Neod();
		other.replies = ["Yes"];
		await session(other, elsewhere);
		expect(kept(other)?.trim()).not.toBe(id);
	});

	it("is the one the command that connected the computer wrote", async () => {
		const pc = computer();
		const neod = new Neod();
		write(pc, FILE, ID);
		pc.replies = ["Yes"];
		await session(pc, neod);
		expect(new Set(said(neod))).toEqual(new Set([ID]));
		expect(kept(pc)).toBe(ID);
	});

	it("is left out, and the file left alone, where what stands there is none", async () => {
		const pc = computer();
		const neod = new Neod();
		write(pc, FILE, "something else");
		pc.replies = ["Yes"];
		await session(pc, neod);
		expect(said(neod).length).toBeGreaterThan(0);
		expect(new Set(said(neod))).toEqual(new Set([undefined]));
		expect(kept(pc)).toBe("something else");
		expect(neod.refused).toEqual([]);
	});
});
