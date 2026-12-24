import { posix } from "node:path";
import {
	changeFavorites,
	FILE_FAVORITES_MAX,
	FileFavorite,
	type FileFavoritesChange,
	HOME_FOLDERS,
	ICloudTarget,
	NeoError,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/open.js";
import { backupItem, setting } from "../db/schema.js";

// Favorites of the Files sidebar: one setting row, the same for every device. Home, Documents, Downloads and Pictures until
// the owner changes them. iCloud Drive joins by itself once its folder is in the home folder, until the owner removed it
// once; that is remembered in the row.

export const FAVORITES_KEY = "files.favorites";

const Stored = z.object({
	/** Null: never changed. */
	favorites: z.array(FileFavorite).max(FILE_FAVORITES_MAX).nullable(),
	icloudRemoved: z.boolean(),
});
type Stored = z.infer<typeof Stored>;

function readStored(db: Db): Stored {
	const row = db
		.select()
		.from(setting)
		.where(eq(setting.key, FAVORITES_KEY))
		.get();
	const parsed = Stored.safeParse(row?.value);
	return parsed.success
		? parsed.data
		: { favorites: null, icloudRemoved: false };
}

const DriveOfAccount = z.looseObject({ drive: ICloudTarget.nullish() });

/** The folders of iCloud Drive that lie in the home folder. */
function icloudDriveFolders(db: Db, home: string): string[] {
	return db
		.select()
		.from(backupItem)
		.where(eq(backupItem.kind, "icloud"))
		.all()
		.flatMap((item) => {
			const drive = DriveOfAccount.safeParse(item.config).data?.drive;
			return drive?.place === "home" ? [posix.join(home, drive.folder)] : [];
		});
}

/**
 * The stored list with the home folder of today in it. It moves when a box is restored onto another account: the stored
 * list then holds the old one, which stays as an ordinary folder, to be removed like any other.
 */
function withHome(stored: FileFavorite[], home: string): FileFavorite[] {
	if (stored.some((f) => f.path === home)) return [...stored];
	const kept = stored.map((f) =>
		f.label === "Home"
			? { ...f, label: posix.basename(f.path).slice(0, 60) || "/" }
			: f,
	);
	return [{ path: home, label: "Home" }, ...kept].slice(0, FILE_FAVORITES_MAX);
}

const list = (db: Db, home: string, stored: Stored): FileFavorite[] => {
	const favorites = withHome(
		stored.favorites ?? [
			{ path: home, label: "Home" },
			...HOME_FOLDERS.map((name) => ({
				path: posix.join(home, name),
				label: name,
			})),
		],
		home,
	);
	if (!stored.icloudRemoved)
		for (const path of icloudDriveFolders(db, home))
			if (
				favorites.length < FILE_FAVORITES_MAX &&
				!favorites.some((f) => f.path === path)
			)
				favorites.push({ path, label: "iCloud Drive" });
	return favorites;
};

export const readFavorites = (db: Db, home: string): FileFavorite[] =>
	list(db, home, readStored(db));

/**
 * One change, made on the list as it is now: read and write happen in one go, so a change from another device a moment ago
 * is in it. Returns the number of folders afterwards.
 */
export function editFavorites(
	db: Db,
	home: string,
	change: FileFavoritesChange,
	now: number,
): number {
	const stored = readStored(db);
	const next = changeFavorites(list(db, home, stored), change);
	if (!next.some((f) => f.path === home))
		throw new NeoError("INVALID", "Home cannot be removed from Favorites");
	if (next.length > FILE_FAVORITES_MAX)
		throw new NeoError("INVALID", `Favorites are full (${FILE_FAVORITES_MAX})`);
	const value: Stored = {
		favorites: next,
		icloudRemoved:
			stored.icloudRemoved ||
			(change.op === "remove" &&
				icloudDriveFolders(db, home).includes(change.path)),
	};
	db.insert(setting)
		.values({ key: FAVORITES_KEY, value, updatedAt: now })
		.onConflictDoUpdate({ target: setting.key, set: { value, updatedAt: now } })
		.run();
	return next.length;
}
