import { describe, expect, it } from "vitest";
import { joinHits, passageOf, type Ranked } from "./join.js";
import type { Lang } from "./language.js";

const hit = (
	session: string,
	score: number,
	lang: Lang = "en",
	number = 1,
	part = 0,
): Ranked => ({ session, number, part, lang, score });

const names = (hits: Ranked[]) => hits.map((h) => h.session);

/** Twelve German pieces above one English one, as a German-heavy index answers. */
const german = [
	...Array.from({ length: 12 }, (_, i) => hit(`de${i}`, 0.9 - i / 100, "de")),
	hit("en", 0.5, "en"),
];

describe("joinHits", () => {
	it("puts a piece in both lists before one in one list", () => {
		const joined = joinHits(
			[[hit("meaning-only", 0.9), hit("both", 0.8)]],
			[hit("words-only", 7), hit("both", 5)],
		);
		expect(names(joined)[0]).toBe("both");
		expect(joined[0]?.score).toBeCloseTo(2 / 62, 10);
	});

	it("lets an English-only hit stand among the first three with balance", () => {
		const joined = joinHits([german], [], { balance: true });
		expect(names(joined).slice(0, 3)).toContain("en");
	});

	it("keeps the meaning order unless balance is asked for", () => {
		expect(names(joinHits([german], []))).toEqual(names(german));
	});

	it("takes the languages in turns, the better score first, unclear in all three", () => {
		const list = [
			hit("d1", 0.9, "de"),
			hit("d2", 0.8, "de"),
			hit("u", 0.7, "unclear"),
			hit("e1", 0.6, "en"),
			hit("c1", 0.5, "code"),
		];
		// turn 1: d1 (de), u (first of en and of code); turn 2: d2, e1, c1
		expect(names(joinHits([list], [], { balance: true }))).toEqual([
			"d1",
			"u",
			"d2",
			"e1",
			"c1",
		]);
	});

	it("gives no key twice, and keys differ by session, number and part", () => {
		const a = [hit("s", 3, "unclear", 1, 0), hit("s", 2, "en", 1, 1)];
		const b = [hit("s", 9, "en", 2, 0), hit("s", 8, "en", 1, 1)];
		const joined = joinHits([a, b], [a[0] as Ranked, b[0] as Ranked]);
		const keys = joined.map((h) => `${h.session}/${h.number}/${h.part}`);
		expect([...keys].sort()).toEqual(["s/1/0", "s/1/1", "s/2/0"]);
	});

	it("gives words alone in their order, at most `most`", () => {
		const words = Array.from({ length: 250 }, (_, i) => hit(`w${i}`, 250 - i));
		expect(names(joinHits([], words)).slice(0, 3)).toEqual(["w0", "w1", "w2"]);
		expect(joinHits([], words)).toHaveLength(200);
		expect(joinHits([], words, { most: 5 })).toHaveLength(5);
		expect(joinHits([], [])).toEqual([]);
	});

	it("keeps what else a hit carries", () => {
		const [first] = joinHits([], [{ ...hit("a", 1), text: "kept" }]);
		expect(first?.text).toBe("kept");
	});
});

const marked = ({ text, marks }: ReturnType<typeof passageOf>) =>
	marks.map(([start, end]) => text.slice(start, end));

describe("passageOf", () => {
	it("marks whole words, ignoring case and diacritics", () => {
		const passage = passageOf(
			"Ärger: the ARGER and arger, not Argerlich or xarger.",
			["arger"],
		);
		expect(marked(passage)).toEqual(["Ärger", "ARGER", "arger"]);
		expect(marked(passageOf("größer Café", ["cafe"]))).toEqual(["Café"]);
		expect(
			marked(passageOf("Cafe\u0301 au lait".normalize("NFD"), ["café"])),
		).toEqual(["Cafe\u0301".normalize("NFD")]);
	});

	it("marks the parts of a name joined by underscores, as the word search finds them", () => {
		const text = "set max_old_space to 4096, then old again";
		expect(marked(passageOf(text, ["old"]))).toEqual(["old", "old"]);
		expect(marked(passageOf(text, ["max_old_space"]))).toEqual([
			"max_old_space",
		]);
	});

	it("keeps marks inside the text, at most 200", () => {
		const text = "a ".repeat(1000);
		const passage = passageOf(text, ["a"], 2000);
		expect(passage.marks).toHaveLength(200);
		for (const [start, end] of passage.marks) {
			expect(start).toBeLessThan(end);
			expect(end).toBeLessThanOrEqual(passage.text.length);
		}
	});

	it("is at most 300 characters and holds the first mark", () => {
		const filler = "nothing to see here ".repeat(100);
		for (const text of [
			`${filler}needle ${filler}`,
			`needle ${filler}`,
			`${filler}needle`,
			`${"😀".repeat(500)} needle ${"😀".repeat(500)}`,
			`${"x".repeat(1000)} needle ${"y".repeat(1000)}`,
		]) {
			const passage = passageOf(text, ["needle"]);
			expect(passage.text.length).toBeLessThanOrEqual(300);
			expect(text).toContain(passage.text);
			expect(marked(passage)[0]).toBe("needle");
			expect(/^[\udc00-\udfff]|[\ud800-\udbff]$/.test(passage.text)).toBe(
				false,
			);
		}
	});

	it("cuts a marked word that is longer than the passage", () => {
		const long = "q".repeat(800);
		const passage = passageOf(`see ${long} end`, [long]);
		expect(passage.text.length).toBeLessThanOrEqual(300);
		expect(passage.marks).toHaveLength(1);
		expect(passage.marks[0]?.[1]).toBeLessThanOrEqual(passage.text.length);
	});

	it("gives the beginning when nothing matches, the whole when it is short", () => {
		expect(passageOf("short text", ["absent"])).toEqual({
			text: "short text",
			marks: [],
		});
		const long = "word ".repeat(200);
		const passage = passageOf(long, []);
		expect(passage.marks).toEqual([]);
		expect(passage.text.length).toBeLessThanOrEqual(300);
		expect(long.startsWith(passage.text)).toBe(true);
		expect(passage.text.endsWith("word ")).toBe(true);
	});
});
