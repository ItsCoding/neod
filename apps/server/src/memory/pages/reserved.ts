import { NoteId } from "@neo/shared";
import { eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../../db/open.js";
import { memoryPage, note, setting } from "../../db/schema.js";
import { segmentOf } from "../../notes/backup.js";

// Which notes are Memory's: only the owner sees them. Known by ids, never by a name: the four of the section (its folder,
// the two below it and "Rules for writing") and every page's note, with all that is below any of them, wherever the owner
// moved it. Read from the database alone, so that it holds also while the feature is off.

export const SECTION_KEY = "memory.pages.section";

export const SectionIds = z.strictObject({
	v: z.literal(1),
	root: NoteId,
	projects: NoteId,
	topics: NoteId,
	rules: NoteId,
});
export type SectionIds = Omit<z.infer<typeof SectionIds>, "v">;

export function readSectionIds(db: Db): SectionIds | null {
	const read = SectionIds.safeParse(
		db.select().from(setting).where(eq(setting.key, SECTION_KEY)).get()?.value,
	);
	if (!read.success) return null;
	const { v: _, ...ids } = read.data;
	return ids;
}

export interface Reserved {
	/** Every note of the section there is, trashed ones too. */
	ids(): Set<string>;
	/** Whether the note is in the section: itself or a folder above it. */
	holds(noteId: string): boolean;
	/** Whether the note or anything below it is: what is done to it is done to the section. */
	within(noteId: string): boolean;
	isRules(noteId: string): boolean;
	/**
	 * Of the four notes neod keeps in place (the section's folder, "Projects", "Topics", "Rules for writing"): whether this
	 * is one, or a folder with one below it. A page is none of them.
	 */
	fixed(noteId: string): "is" | "holds" | null;
	/**
	 * A message that may name a note of the section (a backup that failed names the page, or its file), without the name:
	 * for those who may not see the section.
	 */
	mask(message: string): string;
}

const MASKED = "A Memory page";

export function createReserved(db: Db): Reserved {
	const ids = () => {
		const section = readSectionIds(db);
		const named = section ? Object.values(section) : [];
		const roots = sql`select id from note where id in (select ${memoryPage.noteId} from ${memoryPage})${
			named.length > 0
				? sql` or id in (${sql.join(
						named.map((id) => sql`${id}`),
						sql`, `,
					)})`
				: sql``
		}`;
		return new Set(
			db
				.all<{ id: string }>(sql`
					with recursive sub(id) as (
						${roots}
						union
						select n.id from note n join sub on n.parent_id = sub.id
					)
					select id from sub`)
				.map((row) => row.id),
		);
	};

	/** The note and everything below it. */
	const branch = (noteId: string) =>
		db.all<{ id: string }>(sql`
			with recursive below(id) as (
				select id from note where id = ${noteId}
				union
				select n.id from note n join below on n.parent_id = below.id
			)
			select id from below`);

	return {
		ids,
		holds: (noteId) => ids().has(noteId),
		within(noteId) {
			const held = ids();
			if (held.size === 0) return false;
			return branch(noteId).some((row) => held.has(row.id));
		},
		fixed(noteId) {
			const section = readSectionIds(db);
			if (!section) return null;
			const kept = new Set(Object.values(section));
			if (kept.has(noteId)) return "is";
			return branch(noteId).some((row) => kept.has(row.id)) ? "holds" : null;
		},
		isRules: (noteId) => readSectionIds(db)?.rules === noteId,
		mask(message) {
			const held = ids();
			if (held.size === 0) return message;
			const titles = db
				.select({ title: note.title })
				.from(note)
				.where(inArray(note.id, [...held]))
				.all()
				.map((row) => row.title)
				.filter((title) => title.trim() !== "");
			// A character no title and no message has, so that a folder called "Memory" does not find itself in what is put in.
			let out = message;
			for (const title of titles) out = out.replaceAll(`"${title}"`, "\u0000");
			const low = out.toLowerCase();
			const still = titles.some(
				(title) =>
					low.includes(title.toLowerCase()) ||
					low.includes(segmentOf(title).toLowerCase()),
			);
			return still
				? `${MASKED} could not be copied`
				: out.replaceAll("\u0000", MASKED);
		},
	};
}
