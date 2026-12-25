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

const inFile = (pc: Computer) => {
	const file = pc.files.get(FILE);
	return file && new TextDecoder().decode(file.bytes);
};
const inStore = (pc: Computer) =>
	JSON.parse(pc.store.get("installation")?.value ?? "null") as string | null;

/** Everything the person or the model was shown. */
const shown = (pc: Computer) =>
	JSON.stringify([pc.logs, pc.toasts, pc.asked, pc.filled, pc.appended]);

describe("the id of this installation", () => {
	it("is the one the command that connected the computer wrote", async () => {
		const pc = computer();
		const neod = new Neod();
		write(pc, FILE, `${ID}\n`);
		pc.replies = ["Yes"];
		await session(pc, neod);
		expect(said(neod).length).toBeGreaterThan(0);
		expect(new Set(said(neod))).toEqual(new Set([ID]));
		expect(inStore(pc)).toBeNull();
		expect(shown(pc)).not.toContain(ID);
		expect(neod.refused).toEqual([]);
	});

	it("without that file is made once, 128 random bits, and kept in the plugin's store", async () => {
		const pc = computer();
		const neod = new Neod();
		pc.replies = ["Yes"];
		await session(pc, neod);
		const id = inStore(pc) ?? "";
		expect(id).toMatch(/^[0-9a-f]{32}$/);
		await session(pc, neod);
		expect(inStore(pc)).toBe(id);
		expect(said(neod).length).toBeGreaterThan(1);
		expect(new Set(said(neod))).toEqual(new Set([id]));
		expect(shown(pc)).not.toContain(id);
		expect(inFile(pc)).toBeUndefined();
		const other = computer();
		const elsewhere = new Neod();
		other.replies = ["Yes"];
		await session(other, elsewhere);
		expect(inStore(other)).not.toBe(id);
	});

	it("is not taken from a file that holds none", async () => {
		const pc = computer();
		const neod = new Neod();
		write(pc, FILE, "something else");
		pc.replies = ["Yes"];
		await session(pc, neod);
		expect(new Set(said(neod))).toEqual(new Set([inStore(pc)]));
		expect(inFile(pc)).toBe("something else");
		expect(neod.refused).toEqual([]);
	});
});
