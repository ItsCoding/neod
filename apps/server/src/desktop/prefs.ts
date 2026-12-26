import { DesktopPrefs, defaultDesktopPrefs, Regional } from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { setting } from "../db/schema.js";

const KEY = "desktop";
/**
 * The date and time form has a row of its own, so that the preferences row stays one that reads without knowing of it
 * (the schema is strict).
 */
const REGIONAL_KEY = "desktop.regional";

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

const stored = (db: Db, key: string): unknown =>
	db.select().from(setting).where(eq(setting.key, key)).get()?.value;

/** The stored preferences; a missing row reads as the defaults, an entry that no longer validates is dropped. */
export function readDesktopPrefs(db: Db): DesktopPrefs {
	const regional = Regional.safeParse(stored(db, REGIONAL_KEY));
	return {
		...lenientDesktopPrefs(stored(db, KEY)),
		regional: regional.success ? regional.data : defaultDesktopPrefs().regional,
	};
}

export function writeDesktopPrefs(
	db: Db,
	{ regional, ...layout }: DesktopPrefs,
	now: number,
): void {
	const store = (key: string, value: unknown) =>
		db
			.insert(setting)
			.values({ key, value, updatedAt: now })
			.onConflictDoUpdate({
				target: setting.key,
				set: { value, updatedAt: now },
			})
			.run();
	db.$client.transaction(() => {
		store(KEY, layout);
		store(REGIONAL_KEY, regional);
	})();
}

/** The hash of the custom wallpaper in use, or null. */
export function customWallpaperOf(prefs: DesktopPrefs): string | null {
	return prefs.wallpaper.kind === "custom" ? prefs.wallpaper.hash : null;
}
