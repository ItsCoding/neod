// Who can search the notes, and what each of them finds of databases. The words in the cells of a database are for the
// owner in the browser only: an API token and the Assistant cannot read them, so they do not find them either.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { entry, setup } from "../../test/notes-databases.js";
import type { ToolDef, ToolModule } from "../assistant/registry.js";
import { notesTools } from "../assistant/tools/notes.js";
import type { Context } from "../context.js";
import { tokenToolCtx } from "../mcp/adapter.js";
import { appRouter } from "../routers/index.js";

/**
 * Every place that searches the notes, or is the search. A new one fails this test: decide what it may find of databases,
 * test that below, and add it here.
 */
const KNOWN = {
	// The Assistant's `notes_search`, which API tokens call too (MCP): through the router, marked as theirs.
	"server/src/assistant/tools/notes.ts": 1,
	// The router: asks the databases for the owner only; the other two lines are the one query.
	"server/src/routers/notes.ts": 3,
	// Not a search: the name of its rule (who is shown Memory's pages, `notes-reserved.test.ts`).
	"server/src/routers/notes-reserved.ts": 1,
	// Not a search: its name in the list of what view only answers.
	"server/src/access/reads.ts": 1,
	// The search itself.
	"server/src/notes/store.ts": 1,
	"server/src/notes/databases.ts": 2,
	// The owner's browser. The home tile does not search: it shows one chosen note.
	"web/src/features/notes/queries.ts": 1,
};

const SEARCHES =
	/\bnotes\??\.search\b|\bstore\??\.search\b|\bidsWithText\b|instr\(plain_text/;
const APPS = join(import.meta.dirname, "../../..");

test("no caller of the notes search is left out of these tests", () => {
	const found: Record<string, number> = {};
	for (const root of ["server/src", "web/src"])
		for (const name of readdirSync(join(APPS, root), {
			recursive: true,
			encoding: "utf8",
		})) {
			if (!/\.tsx?$/.test(name) || /\.test\.|test-support/.test(name)) continue;
			const lines = readFileSync(join(APPS, root, name), "utf8")
				.split("\n")
				.filter((line) => SEARCHES.test(line));
			if (lines.length) found[`${root}/${name}`] = lines.length;
		}
	expect(found).toEqual(KNOWN);
});

/** A database whose title, column choice and one entry's cell have their own words; one entry has a page. */
async function world() {
	const t = await setup();
	const id = await t.make("empty");
	const notes = await t.column(id, "text", "Remark");
	const one = entry("Gutterentry", { values: { [notes]: "secretcell" } });
	await t.apply(id, { op: "entry.add", entry: one });
	const { pageId } = await t.dbs.openPage({ id, entryId: one.id });
	return { t, id, pageId };
}

const search = (context: Context) => (query: string) =>
	appRouter
		.createCaller(context)
		.notes.search({ query })
		.then((hits) => hits.map((n) => n.id).sort());

describe("what each caller finds", () => {
	test("the owner in the browser: cells, names of entries, the database's title", async () => {
		const { t, id, pageId } = await world();
		const find = search(t.context);
		expect(await find("secretcell")).toEqual([id]);
		expect(await find("gutterentry")).toEqual([id, pageId].sort());
		expect(await find("jobs")).toEqual([id]);
	});

	const outsiders: [string, (base: Context) => Context][] = [
		[
			"the Assistant",
			(base) => ({ ...base, assistant: { chatId: "chat" } }) as Context,
		],
		[
			"an API token",
			(base) =>
				({
					...base,
					apiToken: { id: "t1", name: "script" },
				}) as Context,
		],
	];
	test.each(outsiders)(
		"%s: no cell and no name that only the database holds; pages as ever",
		async (_name, as) => {
			const { t, id, pageId } = await world();
			const find = search(as(t.context));
			expect(await find("secretcell")).toEqual([]);
			expect(await find("gutterentry")).toEqual([pageId]);
			expect(await find("jobs")).toEqual([id]);
		},
	);

	test("notes_search as the Assistant and as a token calls it", async () => {
		const { t, id, pageId } = await world();
		let tool: ToolDef<never> | undefined;
		(notesTools as ToolModule)(
			{
				registerTool: (def: ToolDef<never>) => {
					if (def.name === "notes_search") tool = def;
				},
			} as never,
			{},
		);
		const assistant = {
			signal: new AbortController().signal,
			caller: appRouter.createCaller({
				...t.context,
				assistant: { chatId: "chat" },
			} as Context),
		};
		const base = {
			...t.context,
			services: {
				...t.context.services,
				apiTokens: { get: () => undefined, isActive: () => true },
			},
		} as unknown as Context;
		const token = tokenToolCtx(
			base,
			{ id: "t1", name: "script" },
			"call",
			new AbortController().signal,
		);
		for (const ctx of [assistant, token]) {
			const run = async (query: string) =>
				(await tool?.execute({ query } as never, ctx as never))?.text;
			expect(await run("secretcell")).toBe("Nothing found.");
			const hit = await run("gutterentry");
			expect(hit).toContain(pageId);
			expect(hit).not.toContain(id);
		}
	});
});
