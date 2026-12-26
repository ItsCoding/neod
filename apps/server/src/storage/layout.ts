import { hostname as osHostname } from "node:os";
import {
	boxFolderFromHostname,
	EMPTY_STORAGE_LAYOUT,
	LayoutBox,
	NeoError,
	StorageLayout,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { setting } from "../db/schema.js";

// The storage rule's one setting row, `storage.layout` (docs/storage-order.md): which share is "neod's share", which is the "Home
// share", the display names of shares and the folder of each box below the neo share. No table: the row holds only names.
//
// Reading never writes. A host that never saved a layout has no roles, so no default changes there. The folder of this host
// (`boxFolders.local`) is made from the host name when it is missing, and stored with the first save.

export const LAYOUT_KEY = "storage.layout";

/** The stored layout, or the empty one when there is none or the row is not a layout (an older or damaged row never blocks anything). */
function readStored(db: Db): StorageLayout {
	const row = db
		.select()
		.from(setting)
		.where(eq(setting.key, LAYOUT_KEY))
		.get();
	const parsed = StorageLayout.safeParse(row?.value);
	return parsed.success ? parsed.data : structuredClone(EMPTY_STORAGE_LAYOUT);
}

/** The layout as the rest of neod reads it: `boxFolders.local` is defaulted from the host name when it is not stored (not written). */
export function readLayout(db: Db, hostname: () => string): StorageLayout {
	const stored = readStored(db);
	if (stored.boxFolders.local !== undefined) return stored;
	return {
		...stored,
		boxFolders: {
			...stored.boxFolders,
			local: uniqueFolder(
				boxFolderFromHostname(hostname()),
				Object.values(stored.boxFolders),
			),
		},
	};
}

const put = (db: Db, value: StorageLayout, now: number): void => {
	db.insert(setting)
		.values({ key: LAYOUT_KEY, value, updatedAt: now })
		.onConflictDoUpdate({ target: setting.key, set: { value, updatedAt: now } })
		.run();
};

/**
 * Stores a layout. Refused, with the row left as it was: a value that is not a layout, a role or name on a share that is not in
 * `shares`, one share in both roles.
 */
export function writeLayout(
	db: Db,
	next: StorageLayout,
	shares: string[],
	now: number,
): StorageLayout {
	const parsed = StorageLayout.safeParse(next);
	if (!parsed.success)
		throw new NeoError(
			"INVALID",
			parsed.error.issues[0]?.message ?? "This is not a storage layout",
		);
	const layout = parsed.data;
	const known = new Set(shares);
	for (const name of [
		layout.neoShare,
		layout.homeShare,
		...Object.keys(layout.labels),
	])
		if (name !== null && !known.has(name))
			throw new NeoError("NOT_FOUND", `There is no NAS share ${name}`);
	put(db, layout, now);
	return layout;
}

/** `writeLayout` for a layout the owner edited: the folder of this host is stored with it (made from the host name when missing). */
export function saveLayout(
	db: Db,
	hostname: () => string,
	next: StorageLayout,
	shares: string[],
	now: number,
): StorageLayout {
	const local =
		next.boxFolders.local ?? readLayout(db, hostname).boxFolders.local;
	return writeLayout(
		db,
		{
			...next,
			boxFolders: local ? { ...next.boxFolders, local } : next.boxFolders,
		},
		shares,
		now,
	);
}

/**
 * Stores the folder of this host below the neo share when it is not stored yet, before the host is renamed: it is made from the
 * host name, so a new name would move where the backups of this server are looked for. A row that is not a layout stays as it
 * is, and the rename is refused rather than writing over it.
 */
export function pinLocalBoxFolder(
	db: Db,
	hostname: () => string,
	now: number,
): void {
	const row = db
		.select()
		.from(setting)
		.where(eq(setting.key, LAYOUT_KEY))
		.get();
	if (row && !StorageLayout.safeParse(row.value).success)
		throw new NeoError(
			"CONFLICT",
			"The stored storage layout cannot be read, so the folder of this server's backups cannot be kept. Nothing was renamed.",
		);
	if (readStored(db).boxFolders.local !== undefined) return;
	put(db, readLayout(db, hostname), now);
}

/** `base`, or `base-2`, `base-3`, ... within 31 characters, the first one not in `taken`. */
function uniqueFolder(base: string, taken: string[]): string {
	if (!taken.includes(base)) return base;
	for (let n = 2; ; n += 1) {
		const suffix = `-${n}`;
		const candidate = `${base.slice(0, 31 - suffix.length).replace(/-+$/, "")}${suffix}`;
		if (!taken.includes(candidate)) return candidate;
	}
}

/**
 * The folder of another box below the neo share, made once (at its adoption, or when its NAS is set up) and kept: renaming a box
 * never renames its folder. Each box has its own; this host's folder (stored or not) counts as taken. Roles and names stay as they are.
 */
export function assignBoxFolder(
	db: Db,
	box: string,
	name: string,
	now: number,
	hostname: () => string = osHostname,
): string {
	const id = LayoutBox.safeParse(box);
	if (!id.success) throw new NeoError("INVALID", "This is not a box id");
	const stored = readStored(db);
	const existing = stored.boxFolders[id.data];
	if (existing !== undefined) return existing;
	const taken = Object.values(readLayout(db, hostname).boxFolders);
	const folder = uniqueFolder(boxFolderFromHostname(name), taken);
	put(
		db,
		{ ...stored, boxFolders: { ...stored.boxFolders, [id.data]: folder } },
		now,
	);
	return folder;
}

/** A removed share keeps no role and no display name. Writes nothing when it had neither. */
export function clearShareRoles(db: Db, share: string, now: number): void {
	const row = db
		.select()
		.from(setting)
		.where(eq(setting.key, LAYOUT_KEY))
		.get();
	if (!row) return;
	const stored = readStored(db);
	const hasLabel = Object.hasOwn(stored.labels, share);
	if (stored.neoShare !== share && stored.homeShare !== share && !hasLabel)
		return;
	const { [share]: _gone, ...labels } = stored.labels;
	put(
		db,
		{
			...stored,
			neoShare: stored.neoShare === share ? null : stored.neoShare,
			homeShare: stored.homeShare === share ? null : stored.homeShare,
			labels,
		},
		now,
	);
}
