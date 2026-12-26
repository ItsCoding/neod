import type { MemoryRow } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { chunkText, cutRow } from "./cut.js";

/** A small seeded generator, so that a failure can be repeated. */
function randomOf(seed: number) {
	let state = seed;
	return (below: number) => {
		state = (state * 1103515245 + 12345) % 2147483648;
		return Math.floor((state / 2147483648) * below);
	};
}

const BITS = [
	"a",
	"word",
	" ",
	"  ",
	"\n",
	"\n\n",
	"\r\n",
	"# ",
	"## Title\n",
	"ü",
	"😀",
	"𝒳",
	".",
	"{",
];

function randomText(seed: number) {
	const random = randomOf(seed);
	const bits: string[] = [];
	const length = random(3000);
	// some seeds without spaces and line breaks, so that the cut has to fall inside a word
	const pool = seed % 3 === 0 ? ["😀", "a", "𝒳"] : BITS;
	for (let i = 0; i < length; i++)
		bits.push(pool[random(pool.length)] as string);
	return bits.join("");
}

/** True when the pieces stand in the text in their order, without a gap between two of them. */
function covered(text: string, pieces: string[]) {
	let end = 0;
	let from = 0;
	for (const piece of pieces) {
		const at = text.lastIndexOf(piece, end);
		if (at < from) return false;
		from = at;
		end = Math.max(end, at + piece.length);
	}
	return end === text.length;
}

const splitPair = /^[\udc00-\udfff]|[\ud800-\udbff]$/;

const row = (more: Partial<MemoryRow>): MemoryRow => ({
	uuid: "u1",
	at: 1,
	kind: "message",
	text: "hello",
	...more,
});

describe("chunkText", () => {
	it("keeps every character of the input at least once", () => {
		for (let seed = 1; seed <= 200; seed++) {
			const text = randomText(seed);
			for (const options of [undefined, { max: 40, overlap: 8 }]) {
				const pieces = chunkText(text, options);
				expect(covered(text, pieces), `seed ${seed}`).toBe(true);
			}
		}
	});

	it("gives no piece longer than 1200", () => {
		for (let seed = 1; seed <= 100; seed++)
			for (const piece of chunkText(randomText(seed).repeat(3)))
				expect(piece.length).toBeLessThanOrEqual(1200);
		expect(chunkText("x".repeat(5000))[0]).toHaveLength(1200);
	});

	it("never splits a surrogate pair", () => {
		const texts = ["😀".repeat(2000), `a${"😀".repeat(2000)}`];
		for (let seed = 1; seed <= 100; seed++) texts.push(randomText(seed));
		for (const text of texts)
			for (const max of [1200, 41, 40, 7])
				for (const piece of chunkText(text, { max, overlap: 9 }))
					expect(splitPair.test(piece)).toBe(false);
	});

	it("gives no piece for an empty text", () => {
		expect(chunkText("")).toEqual([]);
	});
});

describe("cutRow", () => {
	it("cuts a message as it is, counted from 0", () => {
		const text = "The service does not start after the update. ".repeat(80);
		const pieces = cutRow(row({ text }));
		expect(pieces.map((p) => p.text)).toEqual(chunkText(text));
		expect(pieces.map((p) => p.part)).toEqual(pieces.map((_, i) => i));
		expect(pieces.every((p) => p.meaning && p.lang === "en")).toBe(true);
	});

	it("gives words for all pieces of a 64,000 character output and meaning for four", () => {
		const output = Array.from({ length: 1000 }, (_, i) =>
			`${i} ${"log line ".repeat(10)}`.slice(0, 63),
		).join("\n");
		const pieces = cutRow(
			row({ kind: "command", text: "journalctl -u neo", output }),
		);
		const out = pieces.slice(1);
		expect(pieces[0]).toMatchObject({
			text: "journalctl -u neo",
			meaning: true,
		});
		expect(out.map((p) => p.text)).toEqual(chunkText(output));
		expect(out.length).toBeGreaterThan(40);
		expect(out.filter((p) => p.meaning).map((p) => p.part)).toEqual([
			1,
			2,
			out.length - 1,
			out.length,
		]);
	});

	it("gives meaning to all of an output of four pieces or fewer", () => {
		const output = "line of output\n".repeat(250);
		const pieces = cutRow(row({ kind: "command", text: "ls", output }));
		expect(pieces.length).toBeGreaterThan(2);
		expect(pieces.length).toBeLessThanOrEqual(5);
		expect(pieces.every((p) => p.meaning)).toBe(true);
	});

	it("keeps a command whose output was left out", () => {
		const pieces = cutRow(
			row({ kind: "command", text: "cat .env", outputLeftOut: true }),
		);
		expect(pieces.map((p) => p.text)).toEqual(["cat .env"]);
	});

	it("gives a read's path without meaning", () => {
		expect(
			cutRow(row({ kind: "read", text: "", file: "src/app/main.ts" })),
		).toEqual([
			expect.objectContaining({
				part: 0,
				text: "src/app/main.ts",
				meaning: false,
			}),
		]);
	});

	it("keeps the end of a read's path that is longer than a piece", () => {
		const file = `${"d/".repeat(1500)}name.ts`;
		const pieces = cutRow(row({ kind: "read", text: "", file }));
		expect(pieces).toHaveLength(1);
		expect(pieces[0]?.text).toHaveLength(1200);
		expect(file.endsWith(pieces[0]?.text ?? "-")).toBe(true);
	});

	it("carries a change's file path", () => {
		const text = "const answer = 42;\n".repeat(200);
		const pieces = cutRow(row({ kind: "change", text, file: "src/answer.ts" }));
		expect(pieces.length).toBeGreaterThan(1);
		expect(pieces[0]?.text.startsWith("src/answer.ts\nconst answer")).toBe(
			true,
		);
	});

	it("leaves out blank pieces and gives nothing for a row without a word to keep", () => {
		expect(cutRow(row({ text: "  \n\n " }))).toEqual([]);
		expect(cutRow(row({ kind: "read", text: "" }))).toEqual([]);
		const output = `${" ".repeat(3000)}end`;
		const pieces = cutRow(row({ kind: "command", text: "x", output }));
		expect(pieces.map((p) => p.part)).toEqual(pieces.map((_, i) => i));
		expect(pieces.every((p) => p.text.trim() !== "")).toBe(true);
	});
});
