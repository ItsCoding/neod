import { posix } from "node:path";
import {
	FILE_FAVORITES_MAX,
	FileFavorite,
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

const list = (db: Db, home: string, stored: Stored): FileFavorite[] => {
	const favorites = [
		...(stored.favorites ?? [
			{ path: home, label: "Home" },
			...HOME_FOLDERS.map((name) => ({
				path: posix.join(home, name),
				label: name,
			})),
		]),
	];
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

export function writeFavorites(
	db: Db,
	home: string,
	next: FileFavorite[],
	now: number,
): void {
	const kept = new Set(next.map((f) => f.path));
	if (!kept.has(home))
		throw new NeoError("INVALID", "Home cannot be removed from Favorites");
	const stored = readStored(db);
	const shown = new Set(list(db, home, stored).map((f) => f.path));
	const value: Stored = {
		favorites: next,
		icloudRemoved:
			stored.icloudRemoved ||
			icloudDriveFolders(db, home).some((p) => shown.has(p) && !kept.has(p)),
	};
	db.insert(setting)
		.values({ key: FAVORITES_KEY, value, updatedAt: now })
		.onConflictDoUpdate({ target: setting.key, set: { value, updatedAt: now } })
		.run();
}
