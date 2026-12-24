import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { setting } from "../db/schema.js";

// Which database files neod has written, for each storage a pass has seen. A share can be away for longer than a deletion
// is remembered: a database that is still named here is not forgotten, so its copy goes once the share is back (as
// version-copy-names.ts does for page versions).

const KEY = "notes.databases.copied";

export type Kind = "json" | "history";
/** Per storage and database: the hashes neod may have put there (two while a write is under way). */
export type Records = Record<
	string,
	Record<string, Partial<Record<Kind, string[]>>>
>;

export function copyRecords(db: Db): Records {
	const value = db.select().from(setting).where(eq(setting.key, KEY)).get()
		?.value as { version?: unknown; storages?: unknown } | undefined;
	return value?.version === 1 ? (value.storages as Records) : {};
}

export function saveCopyRecords(db: Db, storages: Records, at: number): void {
	const value = { version: 1, storages };
	db.insert(setting)
		.values({ key: KEY, value, updatedAt: at })
		.onConflictDoUpdate({
			target: setting.key,
			set: { value, updatedAt: at },
		})
		.run();
}

/** The databases a storage may still hold a file of. */
export function databasesInCopies(db: Db): Set<string> {
	return new Set(
		Object.values(copyRecords(db)).flatMap((databases) =>
			Object.entries(databases)
				.filter(([, files]) => Object.keys(files).length > 0)
				.map(([id]) => id),
		),
	);
}
