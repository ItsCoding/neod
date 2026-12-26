import { randomUUID } from "node:crypto";
import type { MemoryCheckItem, MemoryCheckKind, MemoryFact } from "@neo/shared";
import { and, eq, isNull } from "drizzle-orm";
import { lastPlanned } from "../../backups/time.js";
import type { Db } from "../../db/open.js";
import {
	memoryCheckItem,
	memoryFact,
	memoryPage,
	memoryParagraph,
	memoryProject,
	memorySession,
	setting,
} from "../../db/schema.js";
import type { Facts } from "../facts/store.js";
import type { Flags } from "./check-mine.js";
import type { PageRow, Pages } from "./store.js";

// The weekly check: what the owner may want to look at, found by looking only. No model is asked, nothing is sent and it
// costs nothing. An item holds ids, never a word; it is listed only while what it says is still so, and goes with what it
// names. Disagreements with the owner's own sentences are not here: the night's run finds those (`check-mine.ts`).

export type WeeklyKind = Exclude<MemoryCheckKind, "page-vs-own" | "drops-held">;

/** A night's drops of a project's paragraphs that were not applied. The newest takes the place of an older one. */
export function noteHeldDrops(
	db: Db,
	project: string,
	count: number,
	now: number,
): void {
	db.delete(memoryCheckItem)
		.where(
			and(
				eq(memoryCheckItem.kind, "drops-held"),
				eq(memoryCheckItem.ref, project),
			),
		)
		.run();
	db.insert(memoryCheckItem)
		.values({
			id: randomUUID(),
			kind: "drops-held",
			ref: project,
			ref2: String(count),
			foundAt: now,
		})
		.run();
}

export interface Found {
	kind: WeeklyKind;
	ref: string;
	ref2: string | null;
}

export interface WeeklyDeps {
	db: Db;
	facts: Pick<Facts, "list" | "get">;
	pages: Pick<Pages, "rows" | "paragraphs">;
	/** The note of a page; null: it is in the trash or deleted. */
	note(noteId: string): { title: string } | null;
}

/** A decision or preference nobody looked at for this long. */
const STALE_MS = 180 * 86_400_000;
/** When the next check is counted from. */
const FROM_KEY = "memory.pages.weekly";

function currentFacts(facts: Pick<Facts, "list">): MemoryFact[] {
	const all: MemoryFact[] = [];
	let cursor: string | undefined;
	do {
		const page = facts.list({
			projects: null,
			everywhere: true,
			state: "current",
			cursor,
			limit: 200,
		});
		all.push(...page.facts);
		cursor = page.cursor;
	} while (cursor !== undefined);
	return all;
}

export function weeklyItems(deps: WeeklyDeps & { now: number }): Found[] {
	const found: Found[] = [];
	const add = (kind: WeeklyKind, ref: string, ref2: string | null = null) =>
		void found.push({ kind, ref, ref2 });

	const facts = currentFacts(deps.facts);
	const current = new Set(facts.map((f) => f.id));
	for (const fact of facts) {
		if (fact.contradicts !== null && current.has(fact.contradicts))
			add("facts-disagree", fact.id, fact.contradicts);
		if (
			(fact.kind === "decision" || fact.kind === "preference") &&
			!fact.pinned &&
			fact.level !== "owner" &&
			deps.now - fact.happenedAt > STALE_MS
		)
			add("not-confirmed", fact.id);
	}

	const paragraphs = deps.pages.paragraphs({});
	const rows = deps.pages.rows().filter((row) => deps.note(row.noteId));
	const pages = new Set(rows.map((row) => row.id));
	const linked = new Set<string>();
	for (const paragraph of paragraphs)
		for (const to of paragraph.links) {
			if (!pages.has(to) || to === paragraph.page) continue;
			linked.add(to);
			linked.add(paragraph.page);
		}
	for (const row of rows)
		if (!linked.has(row.id) && paragraphs.some((p) => p.page === row.id))
			add("few-links", row.id);

	// a conversation that was kept and is not there any more: the keep time took it
	const sessions = new Set(
		deps.db
			.select({ id: memorySession.id })
			.from(memorySession)
			.all()
			.map((s) => s.id),
	);
	const gone = (id: string) => {
		const source = deps.facts.get(id)?.fact.source;
		return (
			source?.type === "session" &&
			source.stored &&
			!sessions.has(source.session)
		);
	};
	for (const paragraph of paragraphs)
		if (pages.has(paragraph.page) && paragraph.facts.every(gone))
			add("source-gone", paragraph.id);
	return found;
}

export interface Weekly {
	/** Every minute: the check runs on Mondays after the night's time, made up after downtime. */
	tick(): void;
	run(): void;
	/** What is not dismissed and still so. */
	list(): MemoryCheckItem[];
	/** False: there is no such item. */
	dismiss(id: string): boolean;
	/** Takes out what names a fact, a paragraph or a page that is gone. */
	prune(): void;
}

export function createWeekly(
	deps: WeeklyDeps & {
		clock: () => number;
		/** Page writing is switched on. */
		enabled(): boolean;
		/** The time of the night's run. */
		at(): string;
		/** The server's time zone; tests name one. */
		zone?: string;
		/** The disagreements the night's run found. */
		flags?: Pick<Flags, "all" | "right">;
	},
): Weekly {
	const { db, clock } = deps;
	const rows = () => db.select().from(memoryCheckItem).all();
	const key = (item: { kind: string; ref: string; ref2: string | null }) =>
		`${item.kind} ${item.ref} ${item.ref2 ?? ""}`;

	const exists = {
		fact: (id: string) =>
			db
				.select({ id: memoryFact.id })
				.from(memoryFact)
				.where(eq(memoryFact.id, id))
				.get() !== undefined,
		paragraph: (id: string) =>
			db
				.select({ id: memoryParagraph.id })
				.from(memoryParagraph)
				.where(eq(memoryParagraph.id, id))
				.get() !== undefined,
		page: (id: string) =>
			db
				.select({ id: memoryPage.id })
				.from(memoryPage)
				.where(and(eq(memoryPage.id, id), isNull(memoryPage.goneAt)))
				.get() !== undefined,
	};

	function named(row: typeof memoryCheckItem.$inferSelect): boolean {
		if (row.kind === "drops-held")
			return (
				db
					.select({ id: memoryProject.id })
					.from(memoryProject)
					.where(eq(memoryProject.id, row.ref))
					.get() !== undefined
			);
		if (row.kind === "facts-disagree")
			return exists.fact(row.ref) && exists.fact(row.ref2);
		if (row.kind === "not-confirmed") return exists.fact(row.ref);
		if (row.kind === "few-links") return exists.page(row.ref);
		return exists.paragraph(row.ref);
	}

	const remove = (id: string) =>
		void db.delete(memoryCheckItem).where(eq(memoryCheckItem.id, id)).run();

	function prune(): void {
		for (const row of rows()) if (!named(row)) remove(row.id);
	}

	const found = () => weeklyItems({ ...deps, now: clock() });

	function run(): void {
		const now = new Map(found().map((item) => [key(item), item]));
		db.transaction(() => {
			for (const row of rows()) {
				const still = now.delete(key(row));
				// a dismissed one is remembered as long as what it names is there. What a night noted is not looked for here
				if (!still && row.dismissedAt === null && row.kind !== "drops-held")
					remove(row.id);
			}
			for (const item of now.values())
				db.insert(memoryCheckItem)
					.values({
						id: randomUUID(),
						kind: item.kind,
						ref: item.ref,
						ref2: item.ref2 ?? "",
						foundAt: clock(),
					})
					.onConflictDoNothing()
					.run();
			prune();
		});
	}

	const pageOf = (row: PageRow | undefined) => {
		const note = row && deps.note(row.noteId);
		return row && note
			? { id: row.id, noteId: row.noteId, title: note.title }
			: null;
	};

	function fromWeek(): MemoryCheckItem[] {
		const open = rows().filter(
			(row) => row.dismissedAt === null && row.kind !== "drops-held",
		);
		if (open.length === 0) return [];
		const still = new Set(found().map(key));
		const pages = deps.pages.rows();
		const paragraphs = deps.pages.paragraphs({});
		return open
			.filter((row) => still.has(key(row)))
			.map((row) => {
				const paragraph = paragraphs.find((p) => p.id === row.ref);
				const on = row.kind === "few-links" ? row.ref : paragraph?.page;
				return {
					id: row.id,
					kind: row.kind as WeeklyKind,
					foundAt: row.foundAt,
					page: pageOf(pages.find((p) => p.id === on)),
					facts: factsOf([row.ref, row.ref2]),
					paragraph: paragraph
						? { id: paragraph.id, text: paragraph.text }
						: null,
					textHash: null,
				};
			});
	}

	const factsOf = (ids: string[]) =>
		ids.flatMap((id) => deps.facts.get(id)?.fact ?? []);

	/** The night's disagreements, which stand in the same list. */
	function disagreements(): MemoryCheckItem[] {
		const pages = deps.pages.rows();
		return (deps.flags?.all() ?? []).map((flag) => ({
			id: flag.id,
			kind: "page-vs-own" as const,
			foundAt: flag.foundAt,
			page: pageOf(pages.find((p) => p.id === flag.page)),
			facts: factsOf([flag.fact]),
			paragraph: null,
			textHash: flag.textHash,
		}));
	}

	/** What a night held back. */
	function held(): MemoryCheckItem[] {
		const pages = deps.pages.rows();
		return rows()
			.filter((row) => row.kind === "drops-held" && row.dismissedAt === null)
			.map((row) => ({
				id: row.id,
				kind: "drops-held" as const,
				foundAt: row.foundAt,
				page: pageOf(
					pages.find((p) => p.kind === "project" && p.project === row.ref),
				),
				facts: [],
				paragraph: null,
				textHash: null,
				project: row.ref,
				count: Number(row.ref2),
			}));
	}

	const list = (): MemoryCheckItem[] =>
		[...disagreements(), ...held(), ...fromWeek()].sort(
			(a, b) => b.foundAt - a.foundAt || a.id.localeCompare(b.id),
		);

	return {
		tick() {
			if (!deps.enabled()) return;
			const now = clock();
			const from = db
				.select()
				.from(setting)
				.where(eq(setting.key, FROM_KEY))
				.get()?.value;
			// a time later than now is of a clock that was ahead: counted from now
			const since = typeof from === "number" && from <= now ? from : null;
			const planned = lastPlanned(
				now,
				deps.at(),
				["mon"],
				deps.zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
			);
			const due = since !== null && planned !== null && planned > since;
			if (due) run();
			// switched on just now: the first check is on the next Monday
			if (due || since === null)
				db.insert(setting)
					.values({ key: FROM_KEY, value: now, updatedAt: now })
					.onConflictDoUpdate({
						target: setting.key,
						set: { value: now, updatedAt: now },
					})
					.run();
		},
		run,
		list,
		dismiss(id) {
			return (
				db
					.update(memoryCheckItem)
					.set({ dismissedAt: clock() })
					.where(eq(memoryCheckItem.id, id))
					.run().changes > 0 ||
				(deps.flags?.right(id) ?? false)
			);
		},
		prune,
	};
}
