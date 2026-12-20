import {
	type HomeLayout,
	type HomePlacement,
	lenientHomeLayout,
	type WidthClass,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { setting } from "../db/schema.js";

/** The `setting` row of one owner's Overview layout. */
export const homeLayoutKey = (ownerId: string): string =>
	`home.layout:${ownerId}`;

/** The stored layout; a missing row is empty (every class shows its default), unknown kinds from another version are dropped. */
export function readHomeLayout(db: Db, ownerId: string): HomeLayout {
	const row = db
		.select()
		.from(setting)
		.where(eq(setting.key, homeLayoutKey(ownerId)))
		.get();
	return lenientHomeLayout(row?.value);
}

function write(db: Db, ownerId: string, layout: HomeLayout, now: number) {
	const key = homeLayoutKey(ownerId);
	db.insert(setting)
		.values({ key, value: layout, updatedAt: now })
		.onConflictDoUpdate({
			target: setting.key,
			set: { value: layout, updatedAt: now },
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
