import { MEMORY_UNTITLED_TOPIC, memoryTextHash } from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { memoryParagraph, memoryParagraphVersion } from "../../db/schema.js";
import { makePages, type PagesHarness } from "./test-support.js";

// What keeps paragraphs in step with their notes and with the facts.

let h: PagesHarness;
beforeEach(async () => {
	h = await makePages();
	h.project("p1");
	h.project("p2");
});
afterEach(async () => {
	await h.cleanup();
});

const row = (id: string) =>
	h.db.select().from(memoryParagraph).where(eq(memoryParagraph.id, id)).get();
const versions = (id: string) =>
	h.db
		.select()
		.from(memoryParagraphVersion)
		.where(eq(memoryParagraphVersion.paragraphId, id))
		.all();
const rewrite = (id: string, text: string, facts: string[], version: number) =>
	h.pages.apply(
		[
			{
				type: "rewrite",
				paragraph: id,
				version,
				text,
				links: [],
				facts,
				level: "owner",
			},
		],
		"run2",
	);
const readable = () => h.db.$client.serialize().toString("latin1");

describe("what a note should hold", () => {
	test("is every paragraph that is true, with whether its reference was seen", () => {
		const page = h.own("p1");
		const one = h.fact("p1", "Releases are made with make release");
		const two = h.fact("p1", "The site is rebuilt at night");
		const first = h.paragraph(page.id, "p1", "Releases.", [one]);
		const second = h.paragraph(page.id, "p1", "Builds.", [two]);
		h.pages.markInserted([first]);
		expect(h.pages.wanted(page.id)).toEqual([
			{ id: first, project: "p1", insertedAt: h.now.value },
			{ id: second, project: "p1", insertedAt: null },
		]);
		h.pages.unmarkInserted([first]);
		expect(h.pages.wanted(page.id)[0]?.insertedAt).toBeNull();
	});

	test("a reference stays while its paragraph is only hidden, not once it is dropped", () => {
		const page = h.own("p1");
		const fact = h.fact("p1", "Releases are made with make release");
		const hidden = h.paragraph(page.id, "p1", "Releases.", [fact]);
		const other = h.fact("p1", "The site is rebuilt at night");
		const dropped = h.paragraph(page.id, "p1", "Builds.", [other]);
		h.facts.markWrong([fact.id]);
		h.pages.apply([{ type: "drop", paragraph: dropped, version: 1 }], "run2");
		expect(h.pages.wanted(page.id)).toEqual([]);
		expect([...h.pages.kept()]).toEqual([hidden]);
	});
});

describe("facts that were deleted", () => {
	test("take the text of their paragraphs with them, and of older versions", () => {
		const page = h.own("p1");
		const one = h.fact("p1", "Releases are made with make release");
		const two = h.fact("p1", "The site is rebuilt at night");
		const id = h.paragraph(page.id, "p1", "MARKERfirstwording", [one]);
		rewrite(id, "MARKERsecondwording", [one.id, two.id], 1);
		h.facts.delete([one.id]);

		expect(h.pages.forgetFacts()).toEqual([page.id]);
		expect(h.pages.paragraphs({ page: page.id })).toEqual([]);
		// the older version rested on the fact alone, the newer one with another
		expect(versions(id)).toEqual([]);
		expect(h.pages.history(id).map((v) => v.text)).toEqual([""]);
		// what still holds is offered again
		expect(h.pages.unshown("p1")).toMatchObject([
			{ id, page: page.id, dropped: false, facts: [two.id] },
		]);
		// and a second time changes nothing
		const before = h.pages.page(page.id)?.version;
		expect(h.pages.forgetFacts()).toEqual([]);
		expect(h.pages.page(page.id)?.version).toBe(before);
	});

	test("a paragraph with none left goes, with its versions", () => {
		const page = h.own("p1");
		const one = h.fact("p1", "Releases are made with make release");
		const id = h.paragraph(page.id, "p1", "Releases.", [one]);
		rewrite(id, "Releases again.", [one.id], 1);
		h.facts.delete([one.id]);
		expect(h.pages.forgetFacts()).toEqual([page.id]);
		expect(row(id)).toBeUndefined();
		expect(versions(id)).toEqual([]);
	});

	test("an older version with a deleted fact goes, the current text stays", () => {
		const page = h.own("p1");
		const one = h.fact("p1", "Releases are made with make release");
		const two = h.fact("p1", "The site is rebuilt at night");
		const id = h.paragraph(page.id, "p1", "Releases.", [one]);
		rewrite(id, "Builds.", [two.id], 1);
		h.facts.delete([one.id]);
		h.pages.forgetFacts();
		expect(versions(id)).toEqual([]);
		expect(h.pages.paragraphs({ page: page.id }).map((p) => p.text)).toEqual([
			"Builds.",
		]);
	});

	test("a fact only marked wrong takes nothing away: the mark can be taken back", () => {
		const page = h.own("p1");
		const one = h.fact("p1", "Releases are made with make release");
		const id = h.paragraph(page.id, "p1", "Releases.", [one]);
		h.facts.markWrong([one.id]);
		expect(h.pages.forgetFacts()).toEqual([]);
		expect(h.pages.history(id)[0]?.text).toBe("Releases.");
	});
});

describe("versions of a paragraph", () => {
	test("restore puts the older text back and keeps the facts of that version", () => {
		const page = h.own("p1");
		const one = h.fact("p1", "Releases are made with make release");
		const two = h.fact("p1", "The site is rebuilt at night");
		const id = h.paragraph(page.id, "p1", "First.", [one]);
		rewrite(id, "Second.", [two.id], 1);
		expect(h.pages.history(id).map((v) => [v.n, v.text])).toEqual([
			[2, "Second."],
			[1, "First."],
		]);
		expect(h.pages.restoreVersion(id, 1)).toBe(page.id);
		const [now] = h.pages.paragraphs({ page: page.id });
		expect(now).toMatchObject({ text: "First.", facts: [one.id], version: 3 });
		expect(h.pages.history(id).map((v) => v.text)).toEqual([
			"First.",
			"Second.",
			"First.",
		]);
		expect(h.pages.restoreVersion(id, 9)).toBeNull();
		expect(h.pages.restoreVersion("none", 1)).toBeNull();
	});

	test("restoring a dropped paragraph makes it read again", () => {
		const page = h.own("p1");
		const one = h.fact("p1", "Releases are made with make release");
		const id = h.paragraph(page.id, "p1", "First.", [one]);
		h.pages.apply([{ type: "drop", paragraph: id, version: 1 }], "run2");
		expect(h.pages.restoreVersion(id, 1)).toBe(page.id);
		expect(h.pages.paragraphs({ page: page.id }).map((p) => p.text)).toEqual([
			"First.",
		]);
	});
});

describe("page rows", () => {
	test("a page whose note is gone is noted so and not listed", () => {
		const page = h.own("p1");
		h.pages.gone(page.id);
		expect(h.pages.rows()).toEqual([]);
		expect(h.pages.own("p1")?.goneAt).toBe(h.now.value);
	});

	test("a new title of neod's is remembered by its hash, with whose run gave it", () => {
		const page = h.topic("t", "Releases", "p1");
		h.pages.retitle(page.id, MEMORY_UNTITLED_TOPIC, "p2");
		expect(h.pages.page(page.id)).toMatchObject({
			titleHash: memoryTextHash(MEMORY_UNTITLED_TOPIC),
			madeBy: "p2",
		});
		h.pages.retitle(page.id, "Builds", null);
		expect(h.pages.page(page.id)?.madeBy).toBeNull();
		expect(readable()).not.toContain("Builds");
	});
});
