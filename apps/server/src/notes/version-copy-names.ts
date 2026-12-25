import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { setting } from "../db/schema.js";

// Which pages and versions the lists of copied versions name, for each storage a pass has seen. A share can be away for
// longer than a deletion is remembered: what a list still names is not forgotten, so its copy goes once the share is back.

const KEY = "notes.versionCopies.named";

export interface Named {
	pages: string[];
	versions: string[];
}

function all(db: Db): Record<string, Named> {
	const value = db
		.select()
		.from(setting)
		.where(eq(setting.key, KEY))
		.get()?.value;
	return value && typeof value === "object"
		? (value as Record<string, Named>)
		: {};
}

export function namedInCopies(db: Db): {
	pages: Set<string>;
	versions: Set<string>;
} {
	const lists = Object.values(all(db));
	return {
		pages: new Set(lists.flatMap((named) => named.pages)),
		versions: new Set(lists.flatMap((named) => named.versions)),
	};
}

/** What the list of the storage `storage` names; `keep`: also what was noted for it before. */
export function noteNamed(
	db: Db,
	storage: string,
	named: Named,
	at: number,
	keep = false,
): void {
	const lists = all(db);
	const before = keep ? lists[storage] : undefined;
	const value = {
		...lists,
		[storage]: {
			pages: [...new Set([...(before?.pages ?? []), ...named.pages])],
			versions: [...new Set([...(before?.versions ?? []), ...named.versions])],
		},
	};
	if (JSON.stringify(value) === JSON.stringify(lists)) return;
	db.insert(setting)
		.values({ key: KEY, value, updatedAt: at })
		.onConflictDoUpdate({
			target: setting.key,
			set: { value, updatedAt: at },
		})
		.run();
}
