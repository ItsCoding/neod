import { isDeepStrictEqual } from "node:util";
import {
	type ClassLayout,
	type HomeLayout,
	type HomePlacement,
	lenientHomeLayout,
	WidthClass,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { setting } from "../db/schema.js";

/** The `setting` row of one owner's Overview layout. */
export const homeLayoutKey = (ownerId: string): string =>
	`home.layout.v2:${ownerId}`;

/**
 * The row of version 1. It is read and never written: a rollback keeps the database, and the older neod must still find its
 * layout as it left it.
 */
export const oldHomeLayoutKey = (ownerId: string): string =>
	`home.layout:${ownerId}`;

const storedValue = (db: Db, key: string): unknown =>
	db.select().from(setting).where(eq(setting.key, key)).get()?.value;

/** The classes of a stored value as they are, unread; null when it holds none. */
const classesIn = (
	value: unknown,
	field: "classes" | "from" = "classes",
): Record<string, unknown> | null => {
	if (typeof value !== "object" || value === null) return null;
	const classes = (value as Record<string, unknown>)[field];
	return typeof classes === "object" && classes !== null
		? (classes as Record<string, unknown>)
		: null;
};

/**
 * The stored layout; a missing row is empty (every class shows its default), unknown kinds from another version are dropped.
 *
 * An older neod (after a rollback) changes the old row only. Each write here keeps a copy of that row's classes as they were
 * (`from`), so a class that differs from the copy was changed there since and is taken from there (absent: it was reset there).
 * Every other class is the one saved here. No clock is involved.
 */
export function readHomeLayout(db: Db, ownerId: string): HomeLayout {
	const row = storedValue(db, homeLayoutKey(ownerId));
	const old = storedValue(db, oldHomeLayoutKey(ownerId));
	if (row === undefined) return lenientHomeLayout(old);
	const layout = lenientHomeLayout(row);
	const now = classesIn(old);
	if (!now) return layout;
	const from = classesIn(row, "from") ?? {};
	const converted = lenientHomeLayout(old).classes;
	for (const widthClass of WidthClass.options) {
		if (isDeepStrictEqual(now[widthClass], from[widthClass])) continue;
		const ours = layout.classes[widthClass];
		const theirs = converted[widthClass];
		if (!theirs) delete layout.classes[widthClass];
		else
			layout.classes[widthClass] =
				ours && !ours.placements.some((p) => p.kind === "attention")
					? withoutAttention(theirs)
					: theirs;
	}
	return layout;
}

/** A converted class for an owner who hid "Needs attention": the older neod has no such tile, so its row says nothing of that. */
const withoutAttention = (layout: ClassLayout): ClassLayout => ({
	placements: layout.placements
		.filter((p) => p.kind !== "attention")
		.map((p) => ({ ...p, y: Math.max(0, p.y - 1) })),
});

function write(db: Db, ownerId: string, layout: HomeLayout, now: number) {
	const key = homeLayoutKey(ownerId);
	const from = classesIn(storedValue(db, oldHomeLayoutKey(ownerId))) ?? {};
	const value = { ...layout, from };
	db.insert(setting)
		.values({ key, value, updatedAt: now })
		.onConflictDoUpdate({
			target: setting.key,
			set: { value, updatedAt: now },
		})
		.run();
}

/** Replaces the placements of one width class; the other classes are untouched. Ids must be unique. */
export function setHomeLayoutClass(
	db: Db,
	ownerId: string,
	widthClass: WidthClass,
	placements: HomePlacement[],
	now: number,
): HomeLayout {
	const next = readHomeLayout(db, ownerId);
	next.classes[widthClass] = { placements };
	write(db, ownerId, next, now);
	return next;
}

/** The class shows its default layout again (its entry is removed); the other classes are untouched. */
export function resetHomeLayoutClass(
	db: Db,
	ownerId: string,
	widthClass: WidthClass,
	now: number,
): HomeLayout {
	const next = readHomeLayout(db, ownerId);
	delete next.classes[widthClass];
	write(db, ownerId, next, now);
	return next;
}
