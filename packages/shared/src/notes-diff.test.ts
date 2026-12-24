import { describe, expect, it } from "vitest";
import {
	DIFF_ATTRIBUTES_KEY,
	DIFF_KEY,
	DIFF_WAS_KEY,
	type DiffNode,
	diffPages,
} from "./notes-diff.js";

// biome-ignore lint/suspicious/noExplicitAny: test data is the editor's untyped tree
type N = any;

const t = (text: string, marks: object = {}) => ({ text, ...marks });
const p = (text: string, attrs: object = {}): N => ({
	type: "p",
	...attrs,
	children: [t(text)],
});
const el = (type: string, children: N[], attrs: object = {}): N => ({
	type,
	...attrs,
	children,
});
const link = (url: string, text: string) => el("a", [t(text)], { url });
const img = (url: string, attrs: object = {}) =>
	el("img", [t("")], { url, ...attrs });
const row = (...cells: string[]) =>
	el(
		"tr",
		cells.map((c) => el("td", [p(c)])),
	);

const DIFF_KEYS = [DIFF_KEY, DIFF_ATTRIBUTES_KEY, DIFF_WAS_KEY];

/** The page as it was (`before`) or is (`after`), read back out of the merged tree. */
function project(nodes: N[], side: "before" | "after"): N[] {
	const skip = side === "before" ? "added" : "removed";
	return nodes
		.filter((n) => n[DIFF_KEY] !== skip)
		.map((n) => {
			const out: N = { ...n };
			if (side === "before") {
				for (const key of n[DIFF_ATTRIBUTES_KEY] ?? []) delete out[key];
				Object.assign(out, n[DIFF_WAS_KEY] ?? {});
			}
			for (const key of DIFF_KEYS) delete out[key];
			if (n.children) out.children = project(n.children, side);
			return out;
		});
}

/** Text and types: `id` dropped, empty texts dropped, neighbours with the same marks joined. */
function normal(nodes: N[]): N[] {
	const out: N[] = [];
	for (const node of nodes) {
		const { id: _id, ...n } = node;
		if (typeof n.text === "string") {
			if (n.text === "") continue;
			const last = out.at(-1);
			const marks = (x: N) =>
				JSON.stringify(
					Object.entries(x)
						.filter(([k]) => k !== "text")
						.sort(),
				);
			if (last && typeof last.text === "string" && marks(last) === marks(n))
				last.text += n.text;
			else out.push({ ...n });
		} else out.push({ ...n, children: normal(n.children ?? []) });
	}
	return out;
}

function reconstructs(before: N[], after: N[]) {
	const { content } = diffPages(before, after);
	expect(normal(project(content, "before"))).toEqual(normal(before));
	expect(normal(project(content, "after"))).toEqual(normal(after));
}

const marks = (nodes: DiffNode[]) =>
	(nodes as N[]).map((n) => n[DIFF_KEY] as string);
const leaves = (node: N) =>
	node.children.map((c: N) => [c[DIFF_KEY], c.text ?? c.type]);

describe("diffPages", () => {
	it("marks an unchanged page as same", () => {
		const page = [p("one"), el("h2", [t("two")])];
		const result = diffPages(page, structuredClone(page));
		expect(marks(result.content)).toEqual(["same", "same"]);
		expect(result.summary).toEqual({ added: 0, removed: 0, changed: 0 });
		expect((result.content[0] as N).children[0][DIFF_KEY]).toBe("same");
	});

	it("shows one changed word as a change inside the block", () => {
		const result = diffPages(
			[p("buy green paint today")],
			[p("buy red paint today")],
		);
		expect(marks(result.content)).toEqual(["changed"]);
		expect(leaves(result.content[0])).toEqual([
			["same", "buy "],
			["removed", "green"],
			["added", "red"],
			["same", " paint today"],
		]);
		expect(result.summary).toEqual({ added: 0, removed: 0, changed: 1 });
	});

	it("keeps removed before added, in reading order, over several words", () => {
		const result = diffPages(
			[p("we will meet on monday at noon")],
			[p("we will meet next friday at noon")],
		);
		expect(leaves(result.content[0])).toEqual([
			["same", "we will meet "],
			["removed", "on monday"],
			["added", "next friday"],
			["same", " at noon"],
		]);
	});

	it("shows added and removed blocks, removed first", () => {
		const result = diffPages(
			[p("alpha"), p("bravo"), p("delta")],
			[p("alpha"), p("charlie new line"), p("delta"), p("echo")],
		);
		expect(marks(result.content)).toEqual([
			"same",
			"removed",
			"added",
			"same",
			"added",
		]);
		expect(result.summary).toEqual({ added: 2, removed: 1, changed: 0 });
	});

	it("counts a word that only became bold as changed, and says what", () => {
		const result = diffPages(
			[p("very good")],
			[el("p", [t("very "), t("good", { bold: true })])],
		);
		const word = (result.content[0] as N).children[1];
		expect(word).toEqual({
			text: "good",
			bold: true,
			[DIFF_KEY]: "changed",
			[DIFF_ATTRIBUTES_KEY]: ["bold"],
			[DIFF_WAS_KEY]: {},
		});
		expect(result.summary.changed).toBe(1);
	});

	it.each([
		["heading level", el("h1", [t("Plan")]), el("h2", [t("Plan")]), "type"],
		[
			"ticked",
			p("milk", { checked: false }),
			p("milk", { checked: true }),
			"checked",
		],
		[
			"colour",
			el("callout", [t("x y")], { background: "red" }),
			el("callout", [t("x y")], { background: "blue" }),
			"background",
		],
		[
			"indent",
			p("item", { indent: 1, listStyleType: "disc" }),
			p("item", { indent: 2, listStyleType: "disc" }),
			"indent",
		],
		[
			"language",
			el("code_block", [el("code_line", [t("a")])], { lang: "js" }),
			el("code_block", [el("code_line", [t("a")])], { lang: "ts" }),
			"lang",
		],
	])("marks a changed %s as changed and names it", (_, a, b, key) => {
		const result = diffPages([a], [b]);
		expect(marks(result.content)).toEqual(["changed"]);
		const block = result.content[0] as N;
		expect(block[DIFF_ATTRIBUTES_KEY]).toEqual([key]);
		expect(result.summary).toEqual({ added: 0, removed: 0, changed: 1 });
		reconstructs([a], [b]);
	});

	it("does not count an id as a change", () => {
		const result = diffPages([p("a", { id: "x" })], [p("a", { id: "y" })]);
		expect(marks(result.content)).toEqual(["same"]);
	});

	it("compares tables by row and cell", () => {
		const before = [el("table", [row("a", "b"), row("c", "d")])];
		const after = [el("table", [row("a", "b"), row("c", "e"), row("f", "g")])];
		const result = diffPages(before, after);
		const table = result.content[0] as N;
		expect(marks(table.children)).toEqual(["same", "changed", "added"]);
		expect(marks(table.children[1].children)).toEqual(["same", "changed"]);
		expect(result.summary).toEqual({ added: 1, removed: 0, changed: 1 });
		reconstructs(before, after);
	});

	it("shows an added table column as added cells", () => {
		const before = [el("table", [row("a", "c"), row("d", "f")])];
		const after = [el("table", [row("a", "new", "c"), row("d", "more", "f")])];
		const table = diffPages(before, after).content[0] as N;
		expect(marks(table.children[0].children)).toEqual([
			"same",
			"added",
			"same",
		]);
		reconstructs(before, after);
	});

	it("compares containers by their children", () => {
		const columns = (right: string) => [
			el("column_group", [
				el("column", [p("left")], { width: "50%" }),
				el("column", [p(right)], { width: "50%" }),
			]),
		];
		const group = diffPages(
			columns("old words here"),
			columns("new words here"),
		).content[0] as N;
		expect(marks(group.children)).toEqual(["same", "changed"]);
		expect(marks(group.children[1].children)).toEqual(["changed"]);
	});

	it("shows a changed picture as removed and added", () => {
		const result = diffPages([img("/a.png")], [img("/b.png")]);
		expect(marks(result.content)).toEqual(["removed", "added"]);
		reconstructs([img("/a.png")], [img("/b.png")]);
	});

	it("shows a changed caption as a change of the picture", () => {
		const a = [img("/a.png", { caption: [t("old")] })];
		const b = [img("/a.png", { caption: [t("new")] })];
		const result = diffPages(a, b);
		expect((result.content[0] as N)[DIFF_ATTRIBUTES_KEY]).toEqual(["caption"]);
		reconstructs(a, b);
	});

	it("compares links as inline elements", () => {
		const a = [
			el("p", [t("see "), link("https://example.com/a", "the plan"), t("")]),
		];
		const b = [
			el("p", [t("see "), link("https://example.com/b", "the plan"), t("")]),
		];
		const block = diffPages(a, b).content[0] as N;
		const changed = block.children.find((c: N) => c.type === "a");
		expect(changed[DIFF_KEY]).toBe("changed");
		expect(changed[DIFF_ATTRIBUTES_KEY]).toEqual(["url"]);
		reconstructs(a, b);
		reconstructs([p("see the plan")], b);
	});

	it("handles elements it does not know", () => {
		const chip = {
			type: "later",
			neoInline: true,
			neoVoid: true,
			value: 1,
			children: [t("")],
		};
		const a = [el("p", [t("on "), chip, t("")])];
		const b = [el("p", [t("on "), { ...chip, value: 2 }, t("")])];
		reconstructs(a, b);
		expect(marks(diffPages(a, b).content)).toEqual(["changed"]);
	});

	it("marks a database block that shows another view or filter as changed", () => {
		const block = (viewId: string, more: object = {}) => ({
			type: "database",
			neoVoid: true,
			databaseId: "database0001",
			viewId,
			...more,
			children: [t("")],
		});
		const a = [block("one")];
		const b = [block("two", { extra: { match: "all", conditions: [] } })];
		reconstructs(a, b);
		const [out] = diffPages(a, b).content as N[];
		expect(out?.neoDiffAttributes).toEqual(["extra", "viewId"]);
		expect(out?.neoDiffWas).toEqual({ viewId: "one" });
	});

	it("never modifies its inputs, and shares no object with them", () => {
		const before = [el("table", [row("a b c", "d")], { colSizes: [1, 2] })];
		const after = [el("table", [row("a x c", "d")], { colSizes: [1, 3] })];
		const copies = structuredClone([before, after]);
		const { content } = diffPages(before, after);
		(content[0] as N).colSizes.push(9);
		(content[0] as N)[DIFF_WAS_KEY].colSizes.push(9);
		expect([before, after]).toEqual(copies);
	});

	it("ignores marks of its own that came in with a page", () => {
		const result = diffPages(
			[p("a", { [DIFF_KEY]: "removed" })],
			[p("a", { [DIFF_WAS_KEY]: { type: "h1" } })],
		);
		expect(result.content[0]).toEqual({
			type: "p",
			[DIFF_KEY]: "same",
			children: [{ text: "a", [DIFF_KEY]: "same" }],
		});
	});
});

describe("diffPages with hostile input", () => {
	it.each([
		undefined,
		null,
		3,
		"text",
		{},
		[null, 1, "x", []],
		[{}],
		[{ children: 4 }],
	])("takes %j", (bad) => {
		expect(() => diffPages(bad, [p("a")])).not.toThrow();
		expect(() => diffPages([p("a")], bad)).not.toThrow();
	});

	it("leaves prototype keys harmless", () => {
		const page = JSON.parse(
			'[{"type":"p","__proto__":{"polluted":1},"constructor":2,"children":[{"text":"a","__proto__":{"bold":true}}]}]',
		);
		const { content } = diffPages(page, page);
		expect(({} as N).polluted).toBeUndefined();
		expect(Object.getPrototypeOf(content[0])).toBe(Object.prototype);
		expect((content[0] as N).constructor).toBe(2);
		expect((content[0] as N).children[0].bold).toBeUndefined();
	});

	const deep = (levels: number, text: string) => {
		let node: N = p(text);
		for (let i = 0; i < levels; i++) node = el("toggle", [node]);
		return node;
	};

	it("compares whole blocks only when nested too deep", () => {
		const result = diffPages(
			[p("keep"), deep(100_000, "a")],
			[p("keep"), deep(100_000, "b")],
		);
		expect(result.coarse).toBe(true);
		expect(marks(result.content)).toEqual(["same", "removed", "added"]);
	}, 30_000);

	it("survives attributes nested too deep, and cycles", () => {
		let value: N = 1;
		for (let i = 0; i < 100_000; i++) value = [value];
		expect(() =>
			diffPages([p("a", { value })], [p("a", { value })]),
		).not.toThrow();
		const cycle: N = el("p", []);
		cycle.children.push(cycle);
		expect(() => diffPages([cycle], [cycle])).not.toThrow();
	}, 30_000);

	it("takes a million nodes", () => {
		const many = (text: string) => [
			el(
				"p",
				Array.from({ length: 1_000_000 }, () => t(text)),
			),
		];
		const result = diffPages(many("a"), many("b"));
		expect(result.coarse).toBe(true);
		expect(marks(result.content)).toEqual(["removed", "added"]);
	}, 60_000);

	it("takes a huge text in one block", () => {
		const a = [p("a same ".repeat(300_000))];
		const b = [p("b same ".repeat(300_000))];
		const started = performance.now();
		const { content } = diffPages(a, b);
		expect(performance.now() - started).toBeLessThan(5000);
		expect(normal(project(content, "before"))).toEqual(normal(a));
		expect(normal(project(content, "after"))).toEqual(normal(b));
	}, 30_000);

	it("takes many words under a very large mark", () => {
		const color = "x".repeat(1_000_000);
		const page = (word: string) => [
			el("p", [t(`${word} same `.repeat(20_000), { color })]),
		];
		const started = performance.now();
		diffPages(page("a"), page("b"));
		expect(performance.now() - started).toBeLessThan(5000);
	}, 30_000);

	const big = (seed: string) =>
		Array.from({ length: 3000 }, (_, i) =>
			p(Array.from({ length: 40 }, (_, w) => `${seed}${i}x${w}`).join(" ")),
		);

	it("is quick on two 3000-block pages that differ everywhere", () => {
		const a = big("a");
		const b = big("b");
		const started = performance.now();
		const result = diffPages(a, b);
		expect(performance.now() - started).toBeLessThan(5000);
		expect(result.summary).toEqual({ added: 3000, removed: 3000, changed: 0 });
	}, 30_000);

	it("still pairs 3000 blocks that each changed by a word", () => {
		const a = big("a");
		const b = structuredClone(a);
		for (const block of b) block.children[0].text += " more";
		const started = performance.now();
		const result = diffPages(a, b);
		expect(performance.now() - started).toBeLessThan(5000);
		expect(result.summary).toEqual({ added: 0, removed: 0, changed: 3000 });
	}, 30_000);

	it("compares whole blocks only over 3000 blocks", () => {
		const page = (word: string) => [
			...big("same").slice(0, 3000),
			p(`one ${word} three`),
		];
		const result = diffPages(page("two"), page("2"));
		expect(result.coarse).toBe(true);
		expect(result.summary).toEqual({ added: 1, removed: 1, changed: 0 });
		expect(diffPages(big("a"), big("a")).coarse).toBe(false);
	}, 30_000);

	it("gives up fine detail, not correctness, when the budget is spent", () => {
		const a = [p("one two three"), p("four five six")];
		const b = [p("one 2 three"), p("four 5 six")];
		const { content } = diffPages(a, b, { work: 0 });
		expect(normal(project(content, "before"))).toEqual(normal(a));
		expect(normal(project(content, "after"))).toEqual(normal(b));
	});
});

/** Seeded (mulberry32): a failure names its seed. */
function random(seed: number) {
	let a = seed;
	const next = () => {
		a = (a + 0x6d2b79f5) | 0;
		let x = Math.imul(a ^ (a >>> 15), 1 | a);
		x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
		return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
	};
	const int = (n: number) => Math.floor(next() * n);
	const pick = <T>(list: T[]) => list[int(list.length)] as T;
	return { int, pick, chance: (c: number) => next() < c };
}
type Random = ReturnType<typeof random>;

const WORDS = [
	"a",
	"b",
	"tea",
	"the",
	" ",
	"  ",
	",",
	".",
	"日本",
	"👩‍🌾",
	"é",
];
const text = (r: Random) =>
	Array.from({ length: r.int(6) }, () => r.pick(WORDS)).join(r.pick(["", " "]));
const leaf = (r: Random) =>
	t(text(r), r.chance(0.2) ? { [r.pick(["bold", "italic"])]: true } : {});
const inline = (r: Random): N[] => {
	const out: N[] = [leaf(r)];
	for (let i = r.int(3); i > 0; i--)
		out.push(
			r.chance(0.3)
				? link(
						r.pick(["https://example.com/1", "https://example.com/2"]),
						text(r),
					)
				: leaf(r),
		);
	return out;
};
const block = (r: Random, depth: number): N => {
	const kind = depth > 2 ? r.int(3) : r.int(7);
	const many = (make: () => N) => Array.from({ length: 1 + r.int(3) }, make);
	if (kind === 1)
		return img(r.pick(["/a", "/b"]), r.chance(0.3) ? { width: r.int(3) } : {});
	if (kind === 3)
		return el(
			"table",
			many(() =>
				el(
					"tr",
					many(() => el(r.pick(["td", "th"]), [block(r, 3)])),
				),
			),
		);
	if (kind === 4)
		return el(
			"column_group",
			many(() =>
				el(
					"column",
					many(() => block(r, depth + 1)),
				),
			),
		);
	if (kind === 5)
		return el(
			"code_block",
			many(() => el("code_line", [t(text(r))])),
		);
	return el(
		r.pick(["p", "h1", "h2", "toggle", "callout", "blockquote"]),
		inline(r),
		r.chance(0.2)
			? { [r.pick(["indent", "checked"])]: r.pick([1, 2, true]) }
			: {},
	);
};

/** Some edits of the kind people make, on a copy. */
function edit(r: Random, nodes: N[], depth = 0): N[] {
	const out: N[] = [];
	for (const node of structuredClone(nodes) as N[]) {
		if (r.chance(0.08)) continue;
		if (r.chance(0.08))
			out.push(typeof node.text === "string" ? leaf(r) : block(r, 2));
		if (typeof node.text === "string") {
			if (r.chance(0.25)) node.text = `${text(r)}${node.text.slice(r.int(3))}`;
			if (r.chance(0.1)) node.bold = !node.bold;
		} else {
			if (r.chance(0.05)) node.indent = r.int(3);
			if (r.chance(0.05) && node.type === "p") node.type = "h1";
			node.children = edit(r, node.children, depth + 1);
			if (node.children.length === 0) node.children = [t("")];
		}
		out.push(node);
	}
	return out;
}

describe("diffPages on random pages", () => {
	it("gives before back without the added parts, after without the removed ones", () => {
		for (let seed = 1; seed <= 600; seed++) {
			const r = random(seed);
			const page = () => Array.from({ length: r.int(8) }, () => block(r, 0));
			const before = page();
			const after = r.chance(0.15) ? page() : edit(r, before);
			const work = r.chance(0.1) ? r.int(200) : undefined;
			const { content } = diffPages(before, after, { work });
			expect(normal(project(content, "before")), `seed ${seed}`).toEqual(
				normal(before),
			);
			expect(normal(project(content, "after")), `seed ${seed}`).toEqual(
				normal(after),
			);
		}
	}, 30_000);
});

describe("what the owner cannot see", () => {
	it("is no change: the `_id` a paste leaves in the stored page", () => {
		// as stored after pasting lines: every block with the first one's id twice; the editor that pasted gave new ones
		const line = (text: string, more: Record<string, unknown>) => ({
			type: "p",
			children: [{ text }],
			...more,
		});
		const kept = [0, 1, 2].map((i) => line(`line ${i}`, { id: "a", _id: "a" }));
		const now = [
			line("line 0", { id: "a" }),
			line("line 1 edited", { id: "b" }),
			line("line 2", { id: "c" }),
		];
		expect(diffPages(kept, now).summary).toEqual({
			added: 0,
			removed: 0,
			changed: 1,
		});
	});
});
