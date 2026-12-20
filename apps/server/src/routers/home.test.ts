import type { HomePlacement } from "@neo/shared";
import { NeoError, NOTES_YJS_CONTENT_KEY } from "@neo/shared";
import { slateNodesToInsertDelta } from "@slate-yjs/core";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import * as Y from "yjs";
import { appOfProcedure, kindOfProcedure } from "../access/map.js";
import type { Context } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit, setting } from "../db/schema.js";
import { createNotesEvents } from "../notes/events.js";
import { createNotesStore } from "../notes/store.js";
import { appRouter } from "./index.js";

const T0 = 1_800_000_000_000;
let db: ReturnType<typeof openDb>;
let features: string[];

beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
	features = ["home"];
});
afterEach(() => db.$client.close());

const ctx = (over: Partial<Context> = {}, ownerId = "owner"): Context =>
	({
		session: { id: "s1", ownerId, expiresAt: T0 + 3_600_000 },
		ip: "10.0.0.9",
		network: "lan",
		deps: {
			db,
			clock: () => T0,
			config: { features },
			auth: { isActive: () => true },
		},
		csrf: { valid: () => true },
		csrfHeader: "csrf",
		...over,
	}) as unknown as Context;

const caller = (over: Partial<Context> = {}, ownerId = "owner") =>
	appRouter.createCaller(ctx(over, ownerId));

const code = (error: unknown): string | undefined => {
	if (error instanceof NeoError) return error.code;
	const cause = (error as { cause?: unknown }).cause;
	return cause instanceof NeoError ? cause.code : undefined;
};

const cpu: HomePlacement = {
	id: "cpu-1",
	kind: "cpu",
	x: 0,
	y: 0,
	size: "1x1",
};
const mem: HomePlacement = {
	id: "mem",
	kind: "memory",
	x: 1,
	y: 0,
	size: "2x1",
};

describe("home.layout", () => {
	test("a layout nobody saved is empty: every class shows its default", async () => {
		expect(await caller().home.layout.get()).toEqual({
			version: 1,
			classes: {},
		});
	});

	test("set stores one width class, get returns it, the other classes are untouched", async () => {
		await caller().home.layout.set({
			widthClass: "desktop",
			placements: [cpu],
		});
		const out = await caller().home.layout.set({
			widthClass: "phone",
			placements: [mem],
		});
		expect(out.classes.desktop?.placements).toEqual([cpu]);
		expect(out.classes.phone?.placements).toEqual([mem]);
		expect(out.classes.medium).toBeUndefined();
		expect(await caller().home.layout.get()).toEqual(out);
	});

	test("reset removes this class only", async () => {
		await caller().home.layout.set({
			widthClass: "desktop",
			placements: [cpu],
		});
		await caller().home.layout.set({ widthClass: "phone", placements: [mem] });
		const out = await caller().home.layout.reset({ widthClass: "desktop" });
		expect(out.classes.desktop).toBeUndefined();
		expect(out.classes.phone?.placements).toEqual([mem]);
		expect(await caller().home.layout.get()).toEqual(out);
	});

	test("the record lives in the setting table under home.layout:<owner>, one per owner", async () => {
		await caller().home.layout.set({
			widthClass: "desktop",
			placements: [cpu],
		});
		await caller({}, "other").home.layout.set({
			widthClass: "desktop",
			placements: [mem],
		});
		const keys = db
			.select()
			.from(setting)
			.all()
			.map((r) => r.key)
			.filter((k) => k.startsWith("home.layout:"))
			.sort();
		expect(keys).toEqual(["home.layout:other", "home.layout:owner"]);
		expect(
			(await caller().home.layout.get()).classes.desktop?.placements,
		).toEqual([cpu]);
		expect(
			(await caller({}, "other").home.layout.get()).classes.desktop?.placements,
		).toEqual([mem]);
	});

	test("more than 60 placements, a settings blob over 2 KB, an unknown kind and a repeated id are refused", async () => {
		const many = Array.from({ length: 61 }, (_, i) => ({
			...cpu,
			id: `t-${i}`,
		}));
		await expect(
			caller().home.layout.set({ widthClass: "desktop", placements: many }),
		).rejects.toThrow();
		await expect(
			caller().home.layout.set({
				widthClass: "desktop",
				placements: [{ ...cpu, config: { note: "x".repeat(2100) } }],
			}),
		).rejects.toThrow();
		await expect(
			caller().home.layout.set({
				widthClass: "desktop",
				placements: [{ ...cpu, kind: "nope" } as never],
			}),
		).rejects.toThrow();
		await expect(
			caller().home.layout.set({
				widthClass: "desktop",
				placements: [cpu, { ...mem, id: cpu.id }],
			}),
		).rejects.toSatisfy((e) => code(e) === "INVALID");
		expect(await caller().home.layout.get()).toEqual({
			version: 1,
			classes: {},
		});
	});

	test("a stored layout from another version loses the kinds this one does not know", async () => {
		db.insert(setting)
			.values({
				key: "home.layout:owner",
				value: {
					version: 1,
					classes: {
						desktop: {
							placements: [
								cpu,
								{ id: "z", kind: "from-the-future", x: 0, y: 1, size: "1x1" },
							],
						},
					},
				},
				updatedAt: T0,
			})
			.run();
		expect(
			(await caller().home.layout.get()).classes.desktop?.placements,
		).toEqual([cpu]);
	});

	test("owner only: no session reads nothing, and an API token or the Assistant cannot change the layout", async () => {
		await expect(caller({ session: null }).home.layout.get()).rejects.toSatisfy(
			(e) => code(e) === "UNAUTHENTICATED",
		);
		await expect(
			caller({ apiToken: { id: "t", name: "t" } } as never).home.layout.set({
				widthClass: "desktop",
				placements: [cpu],
			}),
		).rejects.toSatisfy((e) => code(e) === "FORBIDDEN");
		await expect(
			caller({ assistant: { chatId: "c" } } as never).home.layout.reset({
				widthClass: "desktop",
			}),
		).rejects.toSatisfy((e) => code(e) === "FORBIDDEN");
	});

	test("changes are audited by class; a mutation needs the CSRF token", async () => {
		await caller().home.layout.set({
			widthClass: "medium",
			placements: [cpu],
		});
		await caller().home.layout.reset({ widthClass: "medium" });
		const rows = db.select().from(audit).all();
		expect(rows.map((r) => [r.action, r.target, r.actor])).toEqual([
			["home.layout.set", "medium", "owner"],
			["home.layout.reset", "medium", "owner"],
		]);
		await expect(
			caller({ csrf: { valid: () => false } } as never).home.layout.set({
				widthClass: "desktop",
				placements: [],
			}),
		).rejects.toSatisfy((e) => code(e) === "FORBIDDEN");
	});

	test("without the home feature the procedures are unavailable", async () => {
		features = [];
		await expect(caller().home.layout.get()).rejects.toSatisfy(
			(e) => code(e) === "UNAVAILABLE",
		);
	});
});

describe("home.noteText", () => {
	const store = () => createNotesStore(db, { clock: () => T0 });
	const withNotes = (
		s: ReturnType<typeof store>,
		over: Partial<Context> = {},
	) =>
		caller({
			services: { notes: { store: s, events: createNotesEvents() } },
			...over,
		} as never);
	const write = (s: ReturnType<typeof store>, id: string, nodes: unknown[]) => {
		const doc = new Y.Doc();
		doc
			.get(NOTES_YJS_CONTENT_KEY, Y.XmlText)
			.applyDelta(slateNodesToInsertDelta(nodes as never));
		s.appendUpdate(id, Y.encodeStateAsUpdate(doc));
	};
	beforeEach(() => {
		features = ["home", "notes"];
	});

	test("returns the text of a page the way the Assistant reads it", async () => {
		const s = store();
		const page = s.create({ parentId: null, kind: "page", title: "Shopping" });
		write(s, page.id, [
			{ type: "h1", children: [{ text: "Shopping" }] },
			{
				type: "p",
				children: [{ text: "Milk and " }, { text: "eggs", bold: true }],
			},
		]);
		const out = await withNotes(s).home.noteText({ id: page.id });
		expect(out).toEqual({ text: "# Shopping\nMilk and eggs", cut: false });
	});

	test("a page with no text yet is empty, not an error", async () => {
		const s = store();
		const page = s.create({ parentId: null, kind: "page", title: "New" });
		expect(await withNotes(s).home.noteText({ id: page.id })).toEqual({
			text: "",
			cut: false,
		});
	});

	test("a long page is cut to a tile's worth", async () => {
		const s = store();
		const page = s.create({ parentId: null, kind: "page", title: "Long" });
		write(s, page.id, [{ type: "p", children: [{ text: "x".repeat(5000) }] }]);
		const out = await withNotes(s).home.noteText({ id: page.id });
		expect(out.cut).toBe(true);
		expect(out.text.length).toBeLessThanOrEqual(2000);
	});

	test("a folder, a trashed page, a page below a trashed folder and an unknown id are not found", async () => {
		const s = store();
		const folder = s.create({ parentId: null, kind: "folder", title: "F" });
		const inside = s.create({ parentId: folder.id, kind: "page", title: "In" });
		const gone = s.create({ parentId: null, kind: "page", title: "Gone" });
		s.trash(gone.id);
		s.trash(folder.id);
		for (const id of [folder.id, inside.id, gone.id, "nopenopenope"])
			await expect(withNotes(s).home.noteText({ id })).rejects.toSatisfy(
				(e) => code(e) === "NOT_FOUND",
			);
	});

	test("needs a session, and the Notes feature", async () => {
		const s = store();
		const page = s.create({ parentId: null, kind: "page", title: "P" });
		await expect(
			withNotes(s, { session: null }).home.noteText({ id: page.id }),
		).rejects.toSatisfy((e) => code(e) === "UNAUTHENTICATED");
		features = ["home"];
		await expect(withNotes(s).home.noteText({ id: page.id })).rejects.toSatisfy(
			(e) => code(e) === "NOT_FOUND",
		);
	});

	test("reading is judged as reading Notes: the access map has it under notes, as a view", () => {
		expect(appOfProcedure("home.noteText")).toBe("notes");
		expect(kindOfProcedure("home.noteText", "query")).toBe("view");
	});
});
