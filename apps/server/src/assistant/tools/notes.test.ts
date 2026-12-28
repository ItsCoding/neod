import fastifyWebsocket from "@fastify/websocket";
import Fastify from "fastify";
import { afterEach, describe, expect, test } from "vitest";
import {
	callerFor,
	callTool,
	ownerContext,
	registryOf,
	riskOf,
	toolCtx,
} from "../../../test/assistant-tool-kit.js";
import { lanOf } from "../../../test/signin.js";
import { runMigrations } from "../../db/migrate.js";
import { openDb } from "../../db/open.js";
import { audit } from "../../db/schema.js";
import {
	createNotesEvents,
	type NotesChange,
	type NotesService,
} from "../../notes/events.js";
import { createNoteContentSource } from "../../notes/readers.js";
import { createNotesStore } from "../../notes/store.js";
import { registerNotesSync } from "../../notes/sync.js";
import { ToolFailure } from "../registry.js";
import { notesTools } from "./notes.js";

const T0 = 1_800_000_000_000;

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

/** The Notes service with its live editor, the real routers on top, and the notes tools on a registry. */
async function setup(features = ["home", "notes"]) {
	const db = openDb(":memory:");
	runMigrations(db);
	const clock = { now: T0 };
	const store = createNotesStore(db, { clock: () => clock.now });
	const events = createNotesEvents();
	const changes: NotesChange[] = [];
	events.subscribe((change) => changes.push(change));
	const service: NotesService = { store, events };
	const app = Fastify();
	await app.register(fastifyWebsocket);
	service.live = registerNotesSync(app, {
		auth: { validate: () => null } as never,
		networkOf: lanOf,
		store,
		events,
		policy: {} as never,
		audit: () => undefined,
		mayEdit: () => true,
		enabled: features.includes("notes"),
	});
	await app.ready();
	cleanup.push(async () => {
		await app.close();
		db.$client.close();
	});
	const owner = ownerContext({
		db,
		features,
		services: { notes: features.includes("notes") ? service : undefined },
	});
	const registry = registryOf(notesTools, { notes: service });
	const ctx = toolCtx(callerFor(owner));
	const reader = createNoteContentSource(store);
	const run = (name: string, input: unknown) =>
		callTool(registry, name, input, ctx);
	const text = async (name: string, input: unknown) =>
		(await run(name, input)).result.text;
	const failure = async (name: string, input: unknown): Promise<string> => {
		try {
			await run(name, input);
		} catch (error) {
			if (error instanceof ToolFailure) return error.message;
			throw error;
		}
		throw new Error("expected a ToolFailure");
	};
	const idOf = (reply: string) => /([a-z0-9]{12})/.exec(reply)?.[1] ?? "";
	return {
		db,
		store,
		service,
		registry,
		ctx,
		reader,
		changes,
		run,
		text,
		failure,
		idOf,
		page: async (title = "Plan", body?: string) =>
			idOf(
				await text("notes_create", { title, ...(body ? { text: body } : {}) }),
			),
		slate: async (id: string) =>
			(await reader.slateJson(id)) as Array<Record<string, unknown>> | null,
	};
}

describe("classes", () => {
	test("search and read are reads, create and edit are safe changes, delete always asks", async () => {
		const t = await setup();
		expect(t.registry.tools().map((tool) => [tool.name, tool.risk])).toEqual([
			["notes_create", "safe"],
			["notes_delete", "always"],
			["notes_edit", "safe"],
			["notes_read", "read"],
			["notes_search", "read"],
		]);
		expect(riskOf(t.registry, "notes_delete", { id: "abcdefghijkl" })).toBe(
			"always",
		);
	});

	test("there is no tool that deletes for good or empties the trash", async () => {
		const t = await setup();
		const names = t.registry.tools().map((tool) => tool.name);
		expect(names.filter((n) => /delete|purge|forever|empty/.test(n))).toEqual([
			"notes_delete",
		]);
	});
});

describe("create, read, search", () => {
	test("a page made with text is visible through the notes reader, with the blocks of the editor", async () => {
		const t = await setup();
		const reply = await t.text("notes_create", {
			title: "Trip",
			text: "# Packing\n- passport\n- [ ] tickets\nA closing line",
			tags: ["Travel", "travel", "Q4"],
		});
		const id = t.idOf(reply);
		expect(reply).toContain("Created page");
		const node = t.store.get(id);
		expect(node).toMatchObject({
			title: "Trip",
			kind: "page",
			tags: ["q4", "travel"],
		});
		const slate = await t.slate(id);
		expect(slate?.map((b) => b.type)).toEqual(["h1", "p", "p", "p"]);
		expect(slate?.[1]).toMatchObject({ listStyleType: "disc", indent: 1 });
		expect(slate?.[2]).toMatchObject({ listStyleType: "todo", checked: false });
		// the router's own audit row and event ran too (the tool goes through it)
		expect(
			t.db
				.select()
				.from(audit)
				.all()
				.some((r) => r.action === "notes.create" && r.target === id),
		).toBe(true);
		expect(t.changes.some((c) => c.kind === "tree" && c.ids.includes(id))).toBe(
			true,
		);
		expect(
			t.changes.some((c) => c.kind === "content" && c.ids.includes(id)),
		).toBe(true);
	});

	test("read gives the page back as Markdown, a folder as its contents, nothing as the top level", async () => {
		const t = await setup();
		const folder = t.idOf(
			await t.text("notes_create", { title: "Work", kind: "folder" }),
		);
		const id = t.idOf(
			await t.text("notes_create", {
				title: "Plan",
				parentId: folder,
				text: "# Goals\n- one\n> quote",
			}),
		);
		const page = await t.text("notes_read", { id });
		expect(page).toContain(`Page ${id} "Plan"`);
		expect(page).toContain("# Goals\n- one\n> quote");
		expect(await t.text("notes_read", { id: folder })).toContain(
			`${id} page "Plan"`,
		);
		const top = await t.text("notes_read", {});
		expect(top).toContain(`${folder} folder "Work"`);
		expect(top).not.toContain(`${id} page`);
	});

	test("an empty page reads as empty; a long page is cut and says so", async () => {
		const t = await setup();
		const empty = await t.page("Empty");
		expect(await t.text("notes_read", { id: empty })).toContain("(empty)");
		const long = await t.page("Long");
		for (let i = 0; i < 4; i += 1)
			await t.text("notes_edit", {
				id: long,
				text: `${"x".repeat(9_000)}${i}`,
			});
		const read = await t.text("notes_read", { id: long });
		expect(read).toContain("the rest is not shown");
		expect(read.length).toBeLessThan(31_000);
	});

	test("search finds a page by the words in its text, its title and its tag, with the folder path", async () => {
		const t = await setup();
		const folder = t.idOf(
			await t.text("notes_create", { title: "Work", kind: "folder" }),
		);
		const id = t.idOf(
			await t.text("notes_create", {
				title: "Roadmap",
				parentId: folder,
				text: "ship the quokka release",
				tags: ["plans"],
			}),
		);
		const byText = await t.text("notes_search", { query: "quokka" });
		expect(byText).toContain(`${id} page "Roadmap" [plans] in Work`);
		expect(await t.text("notes_search", { query: "roadmap" })).toContain(id);
		expect(await t.text("notes_search", { query: "", tag: "plans" })).toContain(
			id,
		);
		expect(await t.text("notes_search", { query: "nothing here" })).toBe(
			"Nothing found.",
		);
	});

	test("trashed notes are not found, read or edited", async () => {
		const t = await setup();
		const id = await t.page("Gone", "findable words");
		await t.run("notes_delete", { id });
		expect(await t.text("notes_search", { query: "findable" })).toBe(
			"Nothing found.",
		);
		expect(await t.failure("notes_read", { id })).toBe(
			"There is no such note.",
		);
		expect(await t.failure("notes_edit", { id, text: "more" })).toBe(
			"There is no such note.",
		);
	});

	test("a note below a trashed folder is treated as trashed", async () => {
		const t = await setup();
		const folder = t.idOf(
			await t.text("notes_create", { title: "F", kind: "folder" }),
		);
		const id = t.idOf(
			await t.text("notes_create", { title: "P", parentId: folder }),
		);
		await t.run("notes_delete", { id: folder });
		expect(await t.failure("notes_read", { id })).toBe(
			"There is no such note.",
		);
	});
});

describe("edit", () => {
	test("append adds to the end and replace swaps the text; both show in the reader and in search", async () => {
		const t = await setup();
		const id = await t.page("Doc", "first line");
		await t.text("notes_edit", { id, text: "# second" });
		expect((await t.slate(id))?.map((b) => b.type)).toEqual(["p", "h1"]);
		expect(await t.text("notes_search", { query: "second" })).toContain(id);
		const reply = await t.text("notes_edit", {
			id,
			text: "only this",
			mode: "replace",
		});
		expect(reply).toContain("text (replaced)");
		expect((await t.slate(id))?.map((b) => b.type)).toEqual(["p"]);
		expect(await t.text("notes_read", { id })).toContain("only this");
		expect(await t.text("notes_search", { query: "first" })).toBe(
			"Nothing found.",
		);
		expect(await t.text("notes_search", { query: "only" })).toContain(id);
	});

	test("the view of a written page compares its text as notes_read gives it", async () => {
		const t = await setup();
		const made = await t.run("notes_create", {
			title: "Doc",
			text: "first line",
		});
		expect(made.result.facts).toEqual({
			change: { path: "Doc", before: "", after: "first line" },
		});
		// all of a long page is compared, not only what notes_read gives at once
		const long = await t.run("notes_create", {
			title: "Long",
			text: "a line of the long page\n".repeat(400),
		});
		const longId = t.idOf(long.result.text);
		for (let i = 0; i < 3; i++)
			await t.run("notes_edit", {
				id: longId,
				text: "another line\n".repeat(1500),
			});
		const last = await t.run("notes_edit", { id: longId, text: "the end" });
		expect(last.result.facts?.change?.after.endsWith("the end")).toBe(true);
		const id = t.idOf(made.result.text);
		const edited = await t.run("notes_edit", { id, text: "# second" });
		expect(edited.result.facts).toEqual({
			change: {
				path: "Doc",
				before: "first line",
				after: "first line\n# second",
			},
		});
		expect(
			(await t.run("notes_edit", { id, title: "New" })).result.facts,
		).toBeUndefined();
		expect(
			(await t.run("notes_create", { title: "F", kind: "folder" })).result
				.facts,
		).toBeUndefined();
	});

	test("title and tags change through the router; nothing changes when the title is the same", async () => {
		const t = await setup();
		const id = await t.page("Old");
		expect(
			await t.text("notes_edit", { id, title: "New", tags: ["A", "b"] }),
		).toContain("title, tags");
		expect(t.store.get(id)).toMatchObject({ title: "New", tags: ["a", "b"] });
		expect(await t.text("notes_edit", { id, title: "New" })).toContain(
			"Nothing to change",
		);
	});

	test("refusals say what is wrong in a sentence", async () => {
		const t = await setup();
		const id = await t.page("Doc");
		const folder = t.idOf(
			await t.text("notes_create", { title: "F", kind: "folder" }),
		);
		expect(await t.failure("notes_edit", { id })).toBe(
			"Say what to change: title, tags or text.",
		);
		expect(
			await t.failure("notes_edit", { id, title: "New", mode: "replace" }),
		).toBe("mode needs text.");
		expect(await t.failure("notes_edit", { id: folder, text: "x" })).toBe(
			"A folder has no text.",
		);
		expect(
			await t.failure("notes_create", {
				title: "F2",
				kind: "folder",
				text: "x",
			}),
		).toBe("A folder has no text.");
		expect(
			await t.failure("notes_edit", { id: "aaaaaaaaaaaa", text: "x" }),
		).toBe("There is no such note.");
		expect(await t.failure("notes_create", { title: "   " })).toContain(
			"title",
		);
		expect(
			await t.failure("notes_edit", { id, title: "bad\u0007title" }),
		).toContain("plain");
	});

	test("input the schema refuses never reaches the tool", async () => {
		const t = await setup();
		await expect(
			t.run("notes_edit", { id: "../etc", text: "x" }),
		).rejects.toThrow();
		await expect(
			t.run("notes_edit", { id: "aaaaaaaaaaaa", text: "x".repeat(50_001) }),
		).rejects.toThrow();
		await expect(
			t.run("notes_create", { title: "x", kind: "file" }),
		).rejects.toThrow();
		await expect(t.run("notes_delete", {})).rejects.toThrow();
	});

	test("a created page whose text cannot be written says so and keeps the page", async () => {
		const t = await setup();
		t.service.live = undefined;
		const failure = await t.failure("notes_create", {
			title: "Half",
			text: "words",
		});
		expect(failure).toMatch(
			/^The page [a-z0-9]{12} was created, but editing text is not available\.$/,
		);
		expect(t.store.tree().some((n) => n.title === "Half")).toBe(true);
	});
});

describe("delete", () => {
	test("moves the note to the trash, where the owner can restore it; nothing is removed for good", async () => {
		const t = await setup();
		const id = await t.page("Doomed", "words");
		const { risk, result } = await t.run("notes_delete", { id });
		expect(risk).toBe("always");
		expect(result.text).toContain("to the trash");
		const node = t.store.get(id);
		expect(node?.trashedAt).not.toBeNull();
		expect(t.store.wasDeleted(id)).toBe(false);
		// the owner's own restore brings it back with its text
		await callerFor(
			ownerContext({
				db: t.db,
				features: ["home", "notes"],
				services: { notes: t.service },
			}),
		).notes.restore({ id });
		expect(await t.text("notes_read", { id })).toContain("words");
	});

	test("a folder takes what is in it", async () => {
		const t = await setup();
		const folder = t.idOf(
			await t.text("notes_create", { title: "F", kind: "folder" }),
		);
		const inside = t.idOf(
			await t.text("notes_create", { title: "In", parentId: folder }),
		);
		await t.run("notes_delete", { id: folder });
		expect(t.store.get(inside)?.trashedAt).not.toBeNull();
	});
});

describe("errors and Stop", () => {
	test("a feature that is off answers with the router's own sentence", async () => {
		const t = await setup(["home"]);
		expect(await t.failure("notes_search", { query: "x" })).toBe("Not found");
		expect(await t.failure("notes_create", { title: "x" })).toBe("Not found");
	});

	test("an unexpected error is not turned into a sentence", async () => {
		const t = await setup();
		const broken = toolCtx({
			notes: {
				tree: async () => {
					throw new Error("database is locked: secret-path");
				},
			},
		});
		await expect(
			callTool(t.registry, "notes_read", {}, broken),
		).rejects.toThrow("database is locked");
		await expect(
			callTool(t.registry, "notes_read", {}, broken),
		).rejects.not.toBeInstanceOf(ToolFailure);
	});

	test("a stopped run ends the call before it does anything", async () => {
		const t = await setup();
		t.ctx.abort();
		expect(await t.failure("notes_create", { title: "Late" })).toBe(
			"The run was stopped.",
		);
		expect(t.store.tree()).toEqual([]);
	});

	test("the tools write no audit row of their own (the turn writes one per call)", async () => {
		const t = await setup();
		await t.page("A", "b");
		expect(t.ctx.audits).toEqual([]);
	});
});

// Pinned byte for byte, as beta.10 wrote them (the ids are random).
describe("the sentences of notes_create and notes_edit", () => {
	test("are these, to the byte", async () => {
		const t = await setup();
		const made = await t.text("notes_create", {
			title: "Plan",
			text: "# Steps\n- one",
			tags: ["home"],
		});
		const id = t.idOf(made);
		const got = [
			made,
			await t.text("notes_edit", { id, text: "password: abcdefgh1234" }),
			await t.text("notes_edit", { id, text: "new body", mode: "replace" }),
			await t.text("notes_edit", {
				id,
				title: "Plan B",
				tags: ["house"],
				text: "more",
			}),
			await t.text("notes_edit", { id, title: "Plan B" }),
			await t.text("notes_create", { title: "Box", kind: "folder" }),
		].map((line) => line?.replace(/\b[a-z0-9]{12}\b/g, "<id>"));
		expect(got).toEqual([
			'Created page <id> "Plan".',
			'Changed text (added) of "Plan" (<id>).',
			'Changed text (replaced) of "Plan" (<id>).',
			'Changed title, tags, text (added) of "Plan" (<id>).',
			'Nothing to change in "Plan B" (<id>).',
			'Created folder <id> "Box".',
		]);
	});
});
