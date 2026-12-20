import { DesktopPrefs, defaultDesktopPrefs } from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { setting } from "../db/schema.js";

const KEY = "desktop";

/**
 * Parses a stored value. Entries the schema got stricter about (an app override, a drawer folder) are dropped one by one
 * and the rest is kept; anything else that does not validate makes the whole value read as the defaults.
 */
export function lenientDesktopPrefs(value: unknown): DesktopPrefs {
	let current: unknown = value ?? {};
	// Each round removes at least one entry or stops, so the number of rounds is bounded by the (capped) entries.
	for (let round = 0; round < 600; round += 1) {
		const parsed = DesktopPrefs.safeParse(current);
		if (parsed.success) return parsed.data;
		const drop = droppable(current, parsed.error.issues);
		if (!drop) return defaultDesktopPrefs();
		current = drop;
	}
	return defaultDesktopPrefs();
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj =>
	typeof v === "object" && v !== null && !Array.isArray(v);

/** A copy of `value` without the override or folder the first issue points into, or null if it points elsewhere. */
function droppable(
	value: unknown,
	issues: readonly { path: readonly PropertyKey[] }[],
): unknown | null {
	if (!isObj(value)) return null;
	const path = issues[0]?.path ?? [];
	if (path[0] === "overrides" && isObj(value.overrides)) {
		const key = path[1];
		if (typeof key === "string" && key in value.overrides) {
			const { [key]: _gone, ...rest } = value.overrides;
			return { ...value, overrides: rest };
		}
		// an invalid key can be reported on the record itself
		return null;
	}
	if (
		path[0] === "placement" &&
		path[1] === "drawer" &&
		path[2] === "folders" &&
		typeof path[3] === "number" &&
		isObj(value.placement) &&
		isObj(value.placement.drawer) &&
		Array.isArray(value.placement.drawer.folders)
	) {
		const folders = value.placement.drawer.folders.filter(
			(_, i) => i !== path[3],
		);
		return {
			...value,
			placement: {
				...value.placement,
				drawer: { ...value.placement.drawer, folders },
			},
		};
	}
	return null;
}

/** The stored preferences; a missing row reads as the defaults, an entry that no longer validates is dropped. */
export function readDesktopPrefs(db: Db): DesktopPrefs {
	const row = db.select().from(setting).where(eq(setting.key, KEY)).get();
	return lenientDesktopPrefs(row?.value);
}

export function writeDesktopPrefs(
	db: Db,
	prefs: DesktopPrefs,
	now: number,
): void {
	db.insert(setting)
		.values({ key: KEY, value: prefs, updatedAt: now })
		.onConflictDoUpdate({
			target: setting.key,
			set: { value: prefs, updatedAt: now },
		})
		.run();
}

/** The hash of the custom wallpaper in use, or null. */
export function customWallpaperOf(prefs: DesktopPrefs): string | null {
	return prefs.wallpaper.kind === "custom" ? prefs.wallpaper.hash : null;
}
