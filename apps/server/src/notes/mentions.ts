import {
	type MentionKind,
	type NotesNamer,
	namedIn,
	PAGE_TARGET,
} from "@neo/shared";
import { and, eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { noteMention, noteMentionPage } from "../db/schema.js";
import type { NotesEvents } from "./events.js";
import { createNoteContentSource, createNoteTreeReader } from "./readers.js";
import type { NotesStore } from "./store.js";

// The index of which page names what ("Linked from", and the notes at a machine or a stack). It is made from the content of
// the pages alone: a change of a page's text marks it, a moment later its rows are written again; a start reads every page
// whose rows are older than its text, also all of them when the tables were emptied.

/** A page is read this long after its last change. */
const DELAY_MS = 1500;
/** The most pages or rows one answer lists. */
const MAX_NAMERS = 100;

export interface MentionIndex {
	/** Follows the changes and reads what is not indexed yet. */
	start(): void;
	stop(): void;
	/** True while the pages that were behind at the start are still being read. */
	reading(): boolean;
	/** Reads the changed pages now. */
	flush(): Promise<void>;
	/** The pages that name this and may be listed: not in the trash, also not through a folder, and not itself. */
	naming(kind: MentionKind, ref: string): NotesNamer[];
}

export function createMentionIndex(options: {
	db: Db;
	store: NotesStore;
	events: Pick<NotesEvents, "subscribe">;
	delayMs?: number;
	onError?: (what: string, error: unknown) => void;
}): MentionIndex {
	const { db, store, events, delayMs = DELAY_MS, onError } = options;
	const content = createNoteContentSource(store);
	const tree = createNoteTreeReader(store);
	const dirty = new Set<string>();
	let timer: NodeJS.Timeout | undefined;
	let off: (() => void) | undefined;
	let running: Promise<void> | undefined;
	/** The pages that were behind at the start and are not read yet. */
	const first = new Set<string>();

	/** How far into a page's updates its text goes now. */
	const seqOf = (id: string): number => {
		const state = store.loadDoc(id);
		return state.updates.reduce(
			(newest, update) => Math.max(newest, update.seq),
			state.upToSeq,
		);
	};

	async function index(id: string): Promise<void> {
		if (store.get(id)?.kind !== "page") return;
		const seq = seqOf(id);
		const named = namedIn((await content.slateJson(id)) ?? []);
		// Deleted for good while it was read.
		if (!store.get(id)) return;
		db.transaction((tx) => {
			tx.delete(noteMention).where(eq(noteMention.noteId, id)).run();
			tx.delete(noteMentionPage).where(eq(noteMentionPage.noteId, id)).run();
			for (const { kind, ref, snippet } of named)
				tx.insert(noteMention).values({ noteId: id, kind, ref, snippet }).run();
			tx.insert(noteMentionPage).values({ noteId: id, seq }).run();
		});
	}

	/** One page after the other, with the server answering in between. */
	async function drain(): Promise<void> {
		for (const id of dirty) {
			dirty.delete(id);
			if (!off) return;
			try {
				await index(id);
			} catch (error) {
				onError?.("a page could not be indexed", error);
			}
			first.delete(id);
			await new Promise<void>((resolve) => setImmediate(resolve));
		}
	}

	const flush = (): Promise<void> => {
		clearTimeout(timer);
		timer = undefined;
		running = (running ?? Promise.resolve()).then(drain);
		return running;
	};

	const soon = () => {
		clearTimeout(timer);
		timer = setTimeout(() => void flush(), delayMs);
		timer.unref();
	};

	/** Pages whose rows are older than their text, or that have none. */
	const stale = (): string[] =>
		db.$client
			.prepare(
				`select n.id from note n left join note_mention_page m on m.note_id = n.id
					where n.kind = 'page' and m.seq is not max(
						coalesce((select max(seq) from note_update u where u.note_id = n.id), 0),
						coalesce((select up_to_seq from note_snapshot s where s.note_id = n.id), 0))`,
			)
			.pluck()
			.all() as string[];

	/** The database cells that hold this thing or page: the database is what names it, by the row. */
	const rows = (kind: MentionKind, ref: string) => {
		const found = db.$client
			.prepare(
				`select e.database_id as id, e.title as title, e.data as data, d.schema as schema
				from note_entry e join note_database d on d.note_id = e.database_id
				where e.deleted_at is null and instr(e.data, ?) > 0
				order by e.database_id, e.sort`,
			)
			.all(JSON.stringify(ref)) as {
			id: string;
			title: string;
			data: string;
			schema: string;
		}[];
		return found.flatMap(({ id, title, data, schema }) => {
			try {
				const values = JSON.parse(data) as Record<string, unknown>;
				const { columns } = JSON.parse(schema) as {
					columns: { id: string; type: string }[];
				};
				const names = columns.some((column) => {
					const value = values[column.id];
					if (kind === PAGE_TARGET)
						return column.type === "page" && value === ref;
					const thing = value as { kind?: unknown; id?: unknown } | undefined;
					return (
						column.type === "thing" && thing?.kind === kind && thing.id === ref
					);
				});
				return names ? [{ id, snippet: `row “${title}”` }] : [];
			} catch {
				return [];
			}
		});
	};

	return {
		start() {
			if (off) return;
			off = events.subscribe((change) => {
				if (change.kind !== "content") return;
				for (const id of change.ids) dirty.add(id);
				soon();
			});
			try {
				for (const id of stale()) {
					dirty.add(id);
					first.add(id);
				}
			} catch (error) {
				onError?.("the pages could not be listed", error);
			}
			soon();
		},
		stop() {
			off?.();
			off = undefined;
			clearTimeout(timer);
			timer = undefined;
		},
		flush,
		reading: () => first.size > 0,
		naming(kind, ref) {
			const nodes = new Map(tree.nodes().map((node) => [node.id, node]));
			const live = (id: string) => nodes.get(id)?.trashedAt === null;
			if (kind === PAGE_TARGET && !live(ref)) return [];
			const text = db
				.select({ id: noteMention.noteId, snippet: noteMention.snippet })
				.from(noteMention)
				.where(and(eq(noteMention.kind, kind), eq(noteMention.ref, ref)))
				.all();
			const found = new Map<string, NotesNamer>();
			for (const { id, snippet } of [...text, ...rows(kind, ref)]) {
				const node = nodes.get(id);
				if (!node || !live(id) || found.has(id)) continue;
				if (kind === PAGE_TARGET && id === ref) continue;
				found.set(id, {
					id,
					title: node.title,
					folder:
						node.parentId === null
							? ""
							: (nodes.get(node.parentId)?.title ?? ""),
					snippet,
					updatedAt: node.updatedAt ?? 0,
				});
			}
			return [...found.values()]
				.sort((a, b) => b.updatedAt - a.updatedAt)
				.slice(0, MAX_NAMERS);
		},
	};
}
