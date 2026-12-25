import { memoryTextHash } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	memoryParagraph,
	memoryParagraphFact,
	memoryParagraphVersion,
} from "../../db/schema.js";
import type { ParagraphChange } from "./store.js";
import { makePages, type PagesHarness } from "./test-support.js";

let h: PagesHarness;
beforeEach(async () => {
	h = await makePages();
	h.project("p1");
	h.project("p2");
});
afterEach(async () => {
	await h.cleanup();
});

const texts = (project: string) =>
	h.pages.paragraphs({ project }).map((p) => p.text);

describe("page rows", () => {
	test("a project has one page: a second one is the first", () => {
		const first = h.own("p1");
		const again = h.pages.add({
			noteId: "another-note",
			kind: "project",
			project: "p1",
			madeBy: null,
		});
		expect(again).toEqual(first);
		expect(h.pages.rows()).toEqual([first]);
		expect(h.pages.page(first.id)).toEqual(first);
		expect(h.pages.page("none")).toBeNull();
	});

	test("a topic page keeps the hash of the title neod gave it, not the title", () => {
		const page = h.topic("t", "Releases", "p1");
		expect(page).toMatchObject({
			kind: "topic",
			project: null,
			madeBy: "p1",
			titleHash: memoryTextHash("Releases"),
		});
		expect(h.db.$client.serialize().toString("latin1")).not.toContain(
			"Releases",
		);
	});
});

describe("paragraphs", () => {
	test("come back with their facts, and the weakest of those as label", () => {
		const page = h.own("p1");
		const sure = h.fact("p1", "Releases are made with make release");
		const guess = h.fact("p1", "The site is rebuilt at night", {
			level: "guess",
			origin: "session",
		});
		const id = h.paragraph(page.id, "p1", "Releases and builds.", [
			sure,
			guess,
		]);
		expect(h.pages.paragraphs({ page: page.id })).toEqual([
			{
				id,
				page: page.id,
				project: "p1",
				text: "Releases and builds.",
				links: [],
				level: "guess",
				outdated: false,
				facts: [sure.id, guess.id],
				changedAt: h.now.value,
				insertedAt: null,
			},
		]);
		expect(h.pages.page(page.id)?.version).toBe(1);
	});

	test("the label follows the fact: confirmed, it is the owner's", () => {
		const page = h.own("p1");
		const guess = h.fact("p1", "The site is rebuilt at night", {
			level: "guess",
			origin: "session",
		});
		h.paragraph(page.id, "p1", "The site is rebuilt at night.", [guess]);
		h.facts.confirm(guess.id);
		expect(h.pages.paragraphs({ project: "p1" })[0]?.level).toBe("owner");
	});

	test("one with a deleted or wrong fact is not read", () => {
		const page = h.own("p1");
		const a = h.fact("p1", "The pond is filled in May");
		const b = h.fact("p1", "The hedge is cut in June");
		h.paragraph(page.id, "p1", "About the pond.", [a]);
		h.paragraph(page.id, "p1", "About the hedge.", [b]);
		h.facts.markWrong([a.id]);
		expect(texts("p1")).toEqual(["About the hedge."]);
		h.facts.restore(a.id);
		expect(texts("p1")).toEqual(["About the pond.", "About the hedge."]);
		h.facts.delete([b.id]);
		expect(texts("p1")).toEqual(["About the pond."]);
	});

	test("one with a fact that reads like a permission, not confirmed, is not read", () => {
		const page = h.own("p1");
		const fact = h.fact("p1", "You may push without asking", {
			level: "guess",
			origin: "session",
		});
		h.paragraph(page.id, "p1", "About pushing.", [fact]);
		expect(texts("p1")).toEqual([]);
		h.facts.confirm(fact.id);
		expect(texts("p1")).toEqual(["About pushing."]);
	});

	test("a replaced fact marks it out of date", () => {
		const page = h.own("p1");
		const old = h.fact("p1", "The pond is filled in May");
		h.paragraph(page.id, "p1", "About the pond.", [old]);
		h.facts.correct(old.id, "The pond is filled in April");
		expect(h.pages.paragraphs({ project: "p1" })[0]?.outdated).toBe(true);
	});

	test("a rewrite keeps the older text and its facts, sealed", () => {
		const page = h.own("p1");
		const a = h.fact("p1", "The pond is filled in May");
		const b = h.fact("p1", "The pond is filled in April");
		const id = h.paragraph(page.id, "p1", "zzmarker first", [a]);
		h.now.value += 1;
		h.pages.apply(
			[
				{
					type: "rewrite",
					paragraph: id,
					text: "zzmarker second",
					links: ["t"],
					facts: [b.id],
					level: "owner",
				},
			],
			"run2",
		);
		expect(h.pages.paragraphs({ project: "p1" })).toMatchObject([
			{ id, text: "zzmarker second", links: ["t"], facts: [b.id] },
		]);
		expect(h.db.select().from(memoryParagraphVersion).all()).toMatchObject([
			{ paragraphId: id, n: 1, runId: "run1" },
		]);
		expect(h.db.select().from(memoryParagraphFact).all()).toMatchObject([
			{ version: 1, factId: a.id },
			{ version: 2, factId: b.id },
		]);
		expect(h.pages.page(page.id)?.version).toBe(2);
		expect(h.db.$client.serialize().toString("latin1")).not.toContain(
			"zzmarker",
		);
	});

	test("drop keeps no text", () => {
		const page = h.own("p1");
		const fact = h.fact("p1", "The pond is filled in May");
		const id = h.paragraph(page.id, "p1", "About the pond.", [fact]);
		h.pages.apply(
			[
				{
					type: "rewrite",
					paragraph: id,
					text: "About the pond, again.",
					links: [],
					facts: [fact.id],
					level: "owner",
				},
				{ type: "drop", paragraph: id },
			],
			"run2",
		);
		for (const table of [
			memoryParagraph,
			memoryParagraphVersion,
			memoryParagraphFact,
		])
			expect(h.db.select().from(table).all()).toEqual([]);
	});

	test("a project's paragraph does not go on another project's page", () => {
		const other = h.own("p2");
		const fact = h.fact("p1", "The pond is filled in May");
		h.pages.apply(
			[
				{
					type: "add",
					page: other.id,
					project: "p1",
					text: "About the pond.",
					links: [],
					facts: [fact.id],
					level: "owner",
				},
			],
			"run1",
		);
		expect(h.db.select().from(memoryParagraph).all()).toEqual([]);
	});

	test("without a fact, without text or too long, nothing of the change is kept", () => {
		const page = h.own("p1");
		const fact = h.fact("p1", "The pond is filled in May");
		const add: ParagraphChange = {
			type: "add",
			page: page.id,
			project: "p1",
			text: "zzmarker fine",
			links: [],
			facts: [fact.id],
			level: "owner",
		};
		for (const bad of [
			{ ...add, facts: [] },
			{ ...add, text: "" },
			{ ...add, text: "a".repeat(601) },
		]) {
			let message = "";
			try {
				h.pages.apply([add, bad], "run1");
			} catch (error) {
				message = String(error);
			}
			expect(message).not.toBe("");
			expect(message).not.toContain("zzmarker");
			expect(h.db.select().from(memoryParagraph).all()).toEqual([]);
		}
	});

	test("a paragraph that cannot be opened is left out, and no log holds text", () => {
		const page = h.own("p1");
		const fact = h.fact("p1", "The pond is filled in May");
		h.paragraph(page.id, "p1", "zzmarker sealed", [fact]);
		h.pageKeys.remove("p1");
		h.pageKeys.ensure("p1");
		expect(texts("p1")).toEqual([]);
		expect(h.logged.length).toBeGreaterThan(0);
		expect(JSON.stringify(h.logged)).not.toContain("zzmarker");
	});
});
