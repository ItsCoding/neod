import type { HomePlacement } from "@neo/shared";
import { NeoError, NOTES_YJS_CONTENT_KEY } from "@neo/shared";
import { slateNodesToInsertDelta } from "@slate-yjs/core";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import * as Y from "yjs";
import { z } from "zod";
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
	size: "3x1",
};
const mem: HomePlacement = {
	id: "mem",
	kind: "memory",
	x: 3,
	y: 0,
	size: "6x1",
};
/** What the conversion of an old layout puts on top. */
const attention: HomePlacement = {
	id: "attention",
	kind: "attention",
	x: 0,
	y: 0,
	size: "row",
};
/** The same tile in the two columns of a phone. */
const phoneMem: HomePlacement = { ...mem, x: 0, size: "2x1" };

describe("home.layout", () => {
	test("a layout nobody saved is empty: every class shows its default", async () => {
		expect(await caller().home.layout.get()).toEqual({
			version: 2,
			classes: {},
		});
	});

	test("set stores one width class, get returns it, the other classes are untouched", async () => {
		await caller().home.layout.set({
			version: 2,
			widthClass: "desktop",
			placements: [cpu],
		});
		const out = await caller().home.layout.set({
			version: 2,
			widthClass: "phone",
			placements: [phoneMem],
		});
		expect(out.classes.desktop?.placements).toEqual([cpu]);
		expect(out.classes.phone?.placements).toEqual([phoneMem]);
		expect(out.classes.medium).toBeUndefined();
		expect(await caller().home.layout.get()).toEqual(out);
	});

	test("reset removes this class only", async () => {
		await caller().home.layout.set({
			version: 2,
			widthClass: "desktop",
			placements: [cpu],
		});
		await caller().home.layout.set({
			version: 2,
			widthClass: "phone",
			placements: [phoneMem],
		});
		const out = await caller().home.layout.reset({
			version: 2,
			widthClass: "desktop",
		});
		expect(out.classes.desktop).toBeUndefined();
		expect(out.classes.phone?.placements).toEqual([phoneMem]);
		expect(await caller().home.layout.get()).toEqual(out);
	});

	test("the record lives in the setting table under home.layout.v2:<owner>, one per owner", async () => {
		await caller().home.layout.set({
			version: 2,
			widthClass: "desktop",
			placements: [cpu],
		});
		await caller({}, "other").home.layout.set({
			version: 2,
			widthClass: "desktop",
			placements: [mem],
		});
		const keys = db
			.select()
			.from(setting)
			.all()
			.map((r) => r.key)
			.filter((k) => k.startsWith("home.layout"))
			.sort();
		expect(keys).toEqual(["home.layout.v2:other", "home.layout.v2:owner"]);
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
			caller().home.layout.set({
				version: 2,
				widthClass: "desktop",
				placements: many,
			}),
		).rejects.toThrow();
		await expect(
			caller().home.layout.set({
				version: 2,
				widthClass: "desktop",
				placements: [{ ...cpu, config: { note: "x".repeat(2100) } }],
			}),
		).rejects.toThrow();
		await expect(
			caller().home.layout.set({
				version: 2,
				widthClass: "desktop",
				placements: [{ ...cpu, kind: "nope" } as never],
			}),
		).rejects.toThrow();
		await expect(
			caller().home.layout.set({
				version: 2,
				widthClass: "desktop",
				placements: [cpu, { ...mem, id: cpu.id }],
			}),
		).rejects.toSatisfy((e) => code(e) === "INVALID");
		expect(await caller().home.layout.get()).toEqual({
			version: 2,
			classes: {},
		});
	});

	/** The row as the version before writes it (also what a restored backup brings back). */
	const storeOld = (classes: unknown, updatedAt = T0 - 1) => {
		const row = { value: { version: 1, classes }, updatedAt };
		db.insert(setting)
			.values({ key: "home.layout:owner", ...row })
			.onConflictDoUpdate({ target: setting.key, set: row })
			.run();
	};
	const rowValue = (key: string) =>
		db
			.select()
			.from(setting)
			.all()
			.find((r) => r.key === key)?.value;
	const storedValue = () => rowValue("home.layout.v2:owner");

	// An earlier version reads this row. Its reader, as released (`lenientHomeLayout` of v0.1.0-beta.10) and kept as it was:
	// nothing here comes from today's schemas.
	const releasedKinds = new Set(
		(
			"cpu memory disk-io network machines stacks backups disks reachability recent-events " +
			"top-processes top-containers hardware speed-test network-devices updates published-apps " +
			"sessions tailscale notes today drop assistant quick-actions web-apps system-info clock " +
			"network-globe connections traffic top-talkers"
		).split(" "),
	);
	const released = z.object({
		id: z.string().regex(/^[a-z0-9-]{1,40}$/),
		kind: z.string().refine((kind) => releasedKinds.has(kind)),
		x: z.number().int().min(0).max(7),
		y: z.number().int().min(0).max(999),
		size: z.enum(["1x1", "2x1", "1x2", "2x2", "row"]),
		config: z
			.record(z.string(), z.unknown())
			.refine(
				(value) =>
					new TextEncoder().encode(JSON.stringify(value)).length <= 2048,
			)
			.optional(),
	});
	const releasedReader = (value: unknown) => {
		const out = {
			version: 1,
			classes: {} as Record<string, { placements: unknown[] }>,
		};
		if (typeof value !== "object" || value === null) return out;
		const classes = (value as { classes?: unknown }).classes;
		if (typeof classes !== "object" || classes === null) return out;
		for (const widthClass of ["desktop", "medium", "phone"]) {
			const entry = (classes as Record<string, unknown>)[widthClass];
			const list =
				typeof entry === "object" && entry !== null
					? (entry as { placements?: unknown }).placements
					: undefined;
			if (!Array.isArray(list)) continue;
			const seen = new Set<string>();
			const placements: unknown[] = [];
			for (const item of list) {
				const parsed = released.safeParse(item);
				if (!parsed.success || seen.has(parsed.data.id)) continue;
				seen.add(parsed.data.id);
				placements.push(parsed.data);
				if (placements.length === 60) break;
			}
			out.classes[widthClass] = { placements };
		}
		return out;
	};

	test("after saves and resets the released reader still gives the old layout", async () => {
		const old = {
			desktop: {
				placements: [
					{ id: "cpu-1", kind: "cpu", x: 0, y: 0, size: "1x1" },
					{ id: "mem", kind: "memory", x: 1, y: 0, size: "2x1" },
					{ id: "t", kind: "today", x: 0, y: 1, size: "2x2" },
					{ id: "n", kind: "notes", x: 2, y: 1, size: "1x2", config: { a: 1 } },
				],
			},
			medium: {
				placements: [{ id: "d", kind: "disks", x: 0, y: 0, size: "row" }],
			},
			phone: {
				placements: [{ id: "c", kind: "clock", x: 1, y: 3, size: "1x1" }],
			},
		};
		storeOld(old);
		const before = releasedReader(rowValue("home.layout:owner"));
		expect(before).toEqual({ version: 1, classes: old });
		await caller().home.layout.set({
			version: 2,
			widthClass: "desktop",
			placements: [{ ...mem, x: 6 }],
		});
		for (const widthClass of ["desktop", "medium", "phone"] as const)
			await caller().home.layout.reset({ version: 2, widthClass });
		expect(rowValue("home.layout:owner")).toEqual({ version: 1, classes: old });
		expect(releasedReader(rowValue("home.layout:owner"))).toEqual(before);
		// the reset counts here, although the old row still holds all of it
		expect(await caller().home.layout.get()).toEqual({
			version: 2,
			classes: {},
		});
	});

	/** A desktop and a phone layout in the old row, then a new desktop layout saved by this version. */
	const bothThenNewDesktop = async () => {
		storeOld({
			desktop: {
				placements: [{ id: "cpu-1", kind: "cpu", x: 0, y: 0, size: "1x1" }],
			},
			phone: {
				placements: [{ id: "mem", kind: "memory", x: 0, y: 0, size: "1x1" }],
			},
		});
		await caller().home.layout.set({
			version: 2,
			widthClass: "desktop",
			placements: [{ ...cpu, x: 6 }],
		});
	};
	const movedPhone = {
		placements: [{ id: "mem", kind: "memory", x: 1, y: 0, size: "1x1" }],
	};
	/** `movedPhone` as it is read here: "Needs attention" on top, the rest a row down. */
	const movedPhoneHere = {
		placements: [
			attention,
			{ id: "mem", kind: "memory", x: 1, y: 1, size: "1x1" },
		],
	};

	test("Needs attention hidden here stays hidden when an earlier version changed that class", async () => {
		await bothThenNewDesktop();
		await caller().home.layout.set({
			version: 2,
			widthClass: "phone",
			placements: [phoneMem],
		});
		// the earlier version has no such tile to speak of
		const old = rowValue("home.layout:owner") as {
			classes: Record<string, unknown>;
		};
		storeOld({ ...old.classes, phone: movedPhone }, T0 + 1);
		expect((await caller().home.layout.get()).classes.phone).toEqual(
			movedPhone,
		);
	});

	test("a class an earlier version changed is taken from it, the others stay as they were here", async () => {
		await bothThenNewDesktop();
		// the earlier version moves a tile on the phone: it writes its whole row, the desktop as it was before the update
		const old = rowValue("home.layout:owner") as {
			classes: Record<string, unknown>;
		};
		storeOld({ ...old.classes, phone: movedPhone }, T0 + 1);
		const read = await caller().home.layout.get();
		expect(read.classes.desktop?.placements).toEqual([{ ...cpu, x: 6 }]);
		expect(read.classes.phone).toEqual(movedPhoneHere);
		// the next save here keeps both
		await caller().home.layout.set({
			version: 2,
			widthClass: "medium",
			placements: [cpu],
		});
		const after = await caller().home.layout.get();
		expect(after.classes.desktop?.placements).toEqual([{ ...cpu, x: 6 }]);
		expect(after.classes.phone).toEqual(movedPhoneHere);
	});

	test("a reset on an earlier version resets that class here too, and no other", async () => {
		await bothThenNewDesktop();
		const old = rowValue("home.layout:owner") as {
			classes: Record<string, unknown>;
		};
		storeOld({ desktop: old.classes.desktop }, T0 + 1);
		const read = await caller().home.layout.get();
		expect(read.classes.phone).toBeUndefined();
		expect(read.classes.desktop?.placements).toEqual([{ ...cpu, x: 6 }]);
	});

	test("a change made here after that wins over what the earlier version had saved", async () => {
		await bothThenNewDesktop();
		storeOld({ phone: movedPhone }, T0 + 1);
		await caller().home.layout.set({
			version: 2,
			widthClass: "phone",
			placements: [phoneMem],
		});
		expect((await caller().home.layout.get()).classes.phone).toEqual({
			placements: [phoneMem],
		});
	});

	test("the times of the two rows do not matter: a clock that was ahead hides nothing", async () => {
		storeOld(
			{
				desktop: {
					placements: [{ id: "cpu-1", kind: "cpu", x: 0, y: 0, size: "1x1" }],
				},
			},
			T0 + 3_600_000,
		);
		await caller().home.layout.set({
			version: 2,
			widthClass: "desktop",
			placements: [{ ...cpu, x: 6 }],
		});
		expect(
			(await caller().home.layout.get()).classes.desktop?.placements,
		).toEqual([{ ...cpu, x: 6 }]);
		await caller().home.layout.reset({ version: 2, widthClass: "desktop" });
		expect((await caller().home.layout.get()).classes).toEqual({});
	});

	test("a damaged old row takes nothing away", async () => {
		await bothThenNewDesktop();
		db.update(setting)
			.set({ value: "not a layout" })
			.where(eq(setting.key, "home.layout:owner"))
			.run();
		const read = await caller().home.layout.get();
		expect(Object.keys(read.classes).sort()).toEqual(["desktop", "phone"]);
	});

	test("a page from before the update cannot reset either", async () => {
		await bothThenNewDesktop();
		const before = storedValue();
		for (const version of [undefined, 1, 3])
			await expect(
				caller().home.layout.reset({
					...(version === undefined ? {} : { version }),
					widthClass: "desktop",
				}),
			).rejects.toSatisfy(
				(e) =>
					code(e) === "INVALID" &&
					(e as Error).message.includes(
						"neod was updated. Reload the page to change the layout.",
					),
			);
		expect(storedValue()).toEqual(before);
	});

	test("a stored layout from another version loses the kinds this one does not know", async () => {
		storeOld({
			desktop: {
				placements: [
					{ ...cpu, size: "1x1" },
					{ id: "z", kind: "from-the-future", x: 0, y: 1, size: "1x1" },
				],
			},
		});
		expect(
			(await caller().home.layout.get()).classes.desktop?.placements,
		).toEqual([attention, { ...cpu, y: 1 }]);
	});

	test("an old layout is read in the new columns, and the first save writes all of it that way", async () => {
		storeOld({
			desktop: {
				placements: [{ id: "mem", kind: "memory", x: 1, y: 0, size: "2x1" }],
			},
		});
		const desktop = { placements: [attention, { ...mem, y: 1 }] };
		expect(await caller().home.layout.get()).toEqual({
			version: 2,
			classes: { desktop },
		});
		await caller().home.layout.set({
			version: 2,
			widthClass: "phone",
			placements: [phoneMem],
		});
		expect(storedValue()).toEqual({
			version: 2,
			classes: {
				desktop,
				phone: { placements: [phoneMem] },
			},
			// the old row's classes as they were at this save, to tell later what an earlier version changed
			from: {
				desktop: {
					placements: [{ id: "mem", kind: "memory", x: 1, y: 0, size: "2x1" }],
				},
			},
		});
	});

	test("a page from before the update cannot save: its positions count other columns", async () => {
		await caller().home.layout.set({
			version: 2,
			widthClass: "desktop",
			placements: [mem],
		});
		const before = storedValue();
		for (const version of [undefined, 1, 3])
			await expect(
				caller().home.layout.set({
					...(version === undefined ? {} : { version }),
					widthClass: "desktop",
					placements: [cpu],
				}),
			).rejects.toSatisfy(
				(e) =>
					code(e) === "INVALID" &&
					(e as Error).message.includes(
						"neod was updated. Reload the page to change the layout.",
					),
			);
		expect(storedValue()).toEqual(before);
	});

	test("a tile that ends outside the columns of its class is refused", async () => {
		for (const [widthClass, placement] of [
			["desktop", { ...mem, x: 7 }],
			["medium", { ...cpu, size: "12x1" }],
			["phone", { ...cpu, size: "3x1" }],
		] as const)
			await expect(
				caller().home.layout.set({
					version: 2,
					widthClass,
					placements: [placement],
				}),
			).rejects.toSatisfy((e) => code(e) === "INVALID");
		expect(storedValue()).toBeUndefined();
	});

	test("owner only: no session reads nothing, and an API token or the Assistant cannot change the layout", async () => {
		await expect(caller({ session: null }).home.layout.get()).rejects.toSatisfy(
			(e) => code(e) === "UNAUTHENTICATED",
		);
		await expect(
			caller({ apiToken: { id: "t", name: "t" } } as never).home.layout.set({
				version: 2,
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
			version: 2,
			widthClass: "medium",
			placements: [cpu],
		});
		await caller().home.layout.reset({ version: 2, widthClass: "medium" });
		const rows = db.select().from(audit).all();
		expect(rows.map((r) => [r.action, r.target, r.actor])).toEqual([
			["home.layout.set", "medium", "owner"],
			["home.layout.reset", "medium", "owner"],
		]);
		await expect(
			caller({ csrf: { valid: () => false } } as never).home.layout.set({
				version: 2,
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
