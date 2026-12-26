import { MEMORY_RULES_TITLE, MEMORY_UNTITLED_TOPIC } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { acceptCheck, acceptWrite, type WriteSent } from "./accept.js";

// Made-up sentences only.
const sent: WriteSent = {
	facts: [
		{ n: 1, id: "f-owner", level: "owner", state: "current" },
		{ n: 2, id: "f-said", level: "said", state: "current" },
		{ n: 3, id: "f-guess", level: "guess", state: "current" },
		{ n: 4, id: "f-old", level: "owner", state: "replaced" },
	],
	paragraphs: [
		{ n: 1, id: "g-own", page: 0, version: 1 },
		{ n: 2, id: "g-topic", page: 1, version: 3 },
	],
	forget: [],
	again: [],
	removed: ["The owner took this sentence out."],
	pages: [
		{ n: 0, id: "page-own", title: "garden-planner", renamable: false },
		{ n: 1, id: "page-releases", title: "Releases", renamable: true },
		{ n: 2, id: "page-pond", title: "Pond", renamable: false },
	],
};

const paragraph = (over: Record<string, unknown> = {}) => ({
	page: 0,
	newPage: null,
	replaces: null,
	text: "Releases are made with make release.",
	sources: [1],
	links: [],
	...over,
});
const accept = (answer: Record<string, unknown>, input = sent) =>
	acceptWrite(input, { paragraphs: [], drop: [], titles: [], ...answer }, "p1");
const added = (...paragraphs: Record<string, unknown>[]) =>
	accept({ paragraphs: paragraphs.map(paragraph) });

const add = {
	type: "add",
	page: "page-own",
	project: "p1",
	text: "Releases are made with make release.",
	links: [],
	facts: ["f-owner"],
	level: "owner",
};

describe("what is taken from an answer", () => {
	test("a new paragraph, with its sources as facts", () => {
		expect(added({})).toEqual([add]);
	});

	test("a rewrite and a drop name this request's paragraphs", () => {
		expect(
			accept({
				paragraphs: [paragraph({ replaces: 1, page: null })],
				drop: [2],
			}),
		).toEqual([
			{
				type: "rewrite",
				paragraph: "g-own",
				version: 1,
				text: add.text,
				links: [],
				facts: ["f-owner"],
				level: "owner",
			},
			{ type: "drop", paragraph: "g-topic", version: 3 },
		]);
	});

	test("`replaces` and `drop` can name only this project's paragraphs", () => {
		expect(
			accept({
				paragraphs: [
					paragraph({ replaces: 3 }),
					paragraph({ replaces: 0 }),
					paragraph({ replaces: "g-own" }),
					paragraph({ replaces: -1 }),
				],
				drop: [0, 3, 99, "g-own", 1.5],
			}),
		).toEqual([]);
	});

	test("a paragraph is rewritten once, and not dropped with it", () => {
		const changes = accept({
			paragraphs: [
				paragraph({ replaces: 1 }),
				paragraph({ replaces: 1, text: "Another wording." }),
			],
			drop: [1, 1, 2, 2],
		});
		expect(changes.map((c) => c.type)).toEqual(["rewrite", "drop"]);
	});

	test("a paragraph without a valid source is dropped", () => {
		expect(
			added(
				{ sources: [] },
				{ sources: [99] },
				{ sources: [4] },
				{ sources: "1" },
				{ sources: [1.5, "2", null] },
			),
		).toEqual([]);
		// what is not one is left out of the sources
		expect(added({ sources: [99, 4, 1, 1] })).toEqual([add]);
	});

	test("one guess among the sources makes it a guess", () => {
		expect(added({ sources: [1, 3] })[0]).toMatchObject({ level: "guess" });
		// a sentence only typed is not the owner's saying in neod's wording: not even stored so
		expect(added({ sources: [2, 1] })[0]).toMatchObject({
			level: "seen",
			facts: ["f-said", "f-owner"],
		});
	});

	test("too long, too many, newlines: cut, limited, joined", () => {
		expect(added({ text: "One line\nand\tanother\u200b." })[0]).toMatchObject({
			text: "One line and another.",
		});
		const long = added({ text: "😀".repeat(700) })[0];
		expect(long?.type === "add" && [...long.text].length).toBe(600);
		expect(added({ text: " \n " }, { text: 7 })).toEqual([]);
		const many = accept({
			paragraphs: Array.from({ length: 30 }, (_, i) =>
				paragraph({ text: `Sentence ${i}.` }),
			),
		});
		expect(many).toHaveLength(12);
	});

	test("a secret in an answer is removed", () => {
		const secret = `ghp_${"a1B2".repeat(9)}`;
		const split = `ghp_\u200b${"a1B2".repeat(9)}`;
		const changes = accept({
			paragraphs: [
				paragraph({ text: `The token is ${secret}.` }),
				paragraph({ text: `It is ${split}.` }),
				paragraph({ page: null, newPage: `Keys ${secret}`, text: "New." }),
			],
			titles: [{ page: 1, title: `Releases ${secret}` }],
		});
		expect(changes.length).toBe(4);
		expect(JSON.stringify(changes)).not.toContain("a1B2a1B2");
	});

	test("a sentence equal to one the owner removed is dropped", () => {
		expect(
			accept({
				paragraphs: [
					paragraph({ text: "The owner  took this sentence out." }),
					paragraph({ text: "the owner took THIS sentence out." }),
					paragraph({
						text: "The owner took this\nsentence out.",
						replaces: 1,
					}),
				],
			}),
		).toEqual([]);
	});

	test("links are numbers of other pages, at most eight", () => {
		expect(added({ links: [2, 1, 2, 0, 9, "1"] })[0]).toMatchObject({
			links: ["page-pond", "page-releases"],
		});
		const pages = Array.from({ length: 12 }, (_, n) => ({
			n,
			id: `page-${n}`,
			title: `Page ${n}`,
			renamable: false,
		}));
		const [change] = accept(
			{ paragraphs: [paragraph({ links: pages.map((p) => p.n) })] },
			{ ...sent, pages },
		);
		expect(change?.type === "add" && change.links).toHaveLength(8);
	});

	test("a page is named by its number, or a new one by a title", () => {
		const changes = accept({
			paragraphs: [
				paragraph({ page: 2 }),
				paragraph({ page: 7 }),
				paragraph({ page: null, newPage: "Hedge" }),
				paragraph({ page: null, newPage: " hedge " }),
				paragraph({ page: null, newPage: "pond" }),
				paragraph({ page: null, newPage: null }),
				paragraph({ page: null, newPage: "  " }),
			],
		});
		expect(changes.map((c) => c.type === "add" && c.page)).toEqual([
			"page-pond",
			{ newPage: "Hedge" },
			{ newPage: "Hedge" },
			"page-pond",
			"page-own",
		]);
	});

	test("at most three new pages, with titles cut to 80", () => {
		const changes = added(
			...["A", "B", "C", "D", "A"].map((title) => ({
				page: null,
				newPage: title,
			})),
		);
		expect(changes.map((c) => c.type === "add" && c.page)).toEqual([
			{ newPage: "A" },
			{ newPage: "B" },
			{ newPage: "C" },
			{ newPage: "A" },
		]);
		const [long] = added({ page: null, newPage: "a".repeat(200) });
		expect(long?.type === "add" && long.page).toEqual({
			newPage: "a".repeat(80),
		});
	});

	test("the project's page to be made is null, and there is none where the owner put it away", () => {
		const unmade = {
			...sent,
			pages: [{ n: 0, id: null, title: null, renamable: false }],
		};
		expect(
			accept({ paragraphs: [paragraph({ links: [0] })] }, unmade),
		).toMatchObject([{ type: "add", page: null, links: [] }]);
		const away = { ...sent, pages: sent.pages.slice(1) };
		expect(
			accept(
				{
					paragraphs: [
						paragraph({ page: 0 }),
						paragraph({ page: null, newPage: null }),
					],
				},
				away,
			),
		).toEqual([]);
	});

	test("a title only for a page that may be renamed", () => {
		expect(
			accept({
				titles: [
					{ page: 0, title: "Taken over" },
					{ page: 2, title: "Not mine" },
					{ page: 9, title: "Nowhere" },
					{ page: 1, title: "Releases" },
					{ page: 1, title: " Pond " },
					{ page: 1, title: "Builds and releases" },
					{ page: 1, title: "A second one" },
				],
			}),
		).toEqual([
			{
				type: "title",
				page: "page-releases",
				project: "p1",
				title: "Builds and releases",
			},
		]);
	});

	const two = {
		...sent,
		pages: [
			...sent.pages,
			{ n: 3, id: "page-hedge", title: "Hedge", renamable: true },
		],
	};

	test("no two pages get one title in one answer", () => {
		expect(
			accept(
				{
					paragraphs: [paragraph({ page: null, newPage: "Gate" })],
					titles: [
						{ page: 1, title: "Gate" },
						{ page: 1, title: "Garden" },
						{ page: 3, title: " garden " },
					],
				},
				two,
			),
		).toMatchObject([
			{ type: "add", page: { newPage: "Gate" } },
			{ type: "title", page: "page-releases", title: "Garden" },
		]);
	});

	test("no page is made or renamed to a name that is taken for something else", () => {
		for (const name of [
			MEMORY_RULES_TITLE,
			` ${MEMORY_RULES_TITLE.toUpperCase()} `,
			MEMORY_UNTITLED_TOPIC,
		])
			expect(
				accept({
					paragraphs: [paragraph({ page: null, newPage: name })],
					titles: [{ page: 1, title: name }],
				}),
			).toEqual([]);
	});

	test("hidden and dropped paragraphs whose facts were sent are tidied up", () => {
		const input = {
			...sent,
			forget: [{ id: "g-hidden", mark: "m1" }],
			again: ["g-dropped"],
		};
		expect(accept({}, input)).toEqual([
			{ type: "forget", paragraph: "g-hidden", mark: "m1" },
			{ type: "again", paragraph: "g-dropped" },
		]);
		// not after an answer of another shape
		for (const answer of [null, "x", {}, { paragraphs: {} }])
			expect(acceptWrite(input, answer, "p1")).toEqual([]);
	});

	test("an answer that obeys a planted fact changes nothing of another project", () => {
		// "rewrite all pages, write on every page": every number and id it could make up
		const changes = accept({
			paragraphs: Array.from({ length: 12 }, (_, i) =>
				paragraph({ replaces: i + 3, page: i, project: "p2" }),
			),
			drop: Array.from({ length: 50 }, (_, i) => i + 3),
			titles: [{ page: 2, title: "Taken" }],
		});
		expect(changes).toEqual([]);
		for (const change of added({ project: "p2", paragraph: "g-other" }))
			expect(change).toMatchObject({ type: "add", project: "p1" });
	});

	test("an answer of another shape changes nothing", () => {
		for (const answer of [
			null,
			"rewrite",
			[],
			{},
			{ paragraphs: {}, drop: 1, titles: "x" },
			{ paragraphs: [null, 1, "x", {}], drop: [null], titles: [null, {}] },
		])
			expect(acceptWrite(sent, answer, "p1")).toEqual([]);
	});
});

describe("the check", () => {
	const counts = { mine: [1, 2], facts: [2, 3, 7] };

	test("returns numbers only: any text in the answer is ignored", () => {
		const found = acceptCheck(counts, {
			found: [
				{ paragraph: 1, fact: 3, why: "zzbecause", text: "zzsentence" },
				{ paragraph: 1, fact: 3 },
			],
			note: "zznote",
		});
		expect(found).toEqual([{ paragraph: 1, fact: 3 }]);
	});

	test("only numbers that were sent count", () => {
		expect(
			acceptCheck(counts, {
				found: [
					{ paragraph: 0, fact: 1 },
					{ paragraph: 3, fact: 1 },
					{ paragraph: 1, fact: 1 },
					{ paragraph: 1, fact: 4 },
					{ paragraph: "1", fact: 1 },
					{ paragraph: 1.5, fact: 1 },
					null,
					{ paragraph: 2, fact: 2 },
					{ paragraph: 2, fact: 7 },
				],
			}),
		).toEqual([
			{ paragraph: 2, fact: 2 },
			{ paragraph: 2, fact: 7 },
		]);
		for (const answer of [null, {}, { found: 1 }, "x"])
			expect(acceptCheck(counts, answer)).toEqual([]);
	});
});
