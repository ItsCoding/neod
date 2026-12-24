import type { ICloudAccountConfig, ICloudTarget } from "@neo/shared";
import {
	createFolderDriver,
	type FolderDriverDeps,
} from "../src/backups/folders/driver.js";
import { ICloudAccount } from "../src/backups/icloud/account.js";
import { ItemStore } from "../src/backups/items/store.js";
import type { Db } from "../src/db/open.js";
import { SecretStore } from "../src/secrets/store.js";

// Backup items as the app writes them, for the tests of what reads their rows: always through the driver, never a row made by
// hand (a row of another shape kept a reader green that found nothing on a real server).

const clock = () => 1_800_000_000_000;

/** Connects iCloud with these folders (`legacy`: the one folder of an account from before they were two). */
export function connectICloud(
	db: Db,
	folders: {
		drive?: ICloudTarget;
		photos?: ICloudTarget;
		legacy?: ICloudAccountConfig["legacy"];
	},
): void {
	const { drive = null, photos = null, legacy = null } = folders;
	new ICloudAccount(db, new SecretStore(db, Buffer.alloc(32, 1)), clock).create(
		{
			email: "user@example.com",
			drive,
			photos,
			legacy,
			content: {
				photos: photos !== null || legacy !== null,
				sharedLibrary: false,
				hidden: false,
				sharedAlbums: false,
				edited: false,
				drive: drive !== null || legacy !== null,
				driveFolders: [],
			},
			immich: null,
		},
		"a password",
		"",
	);
}

/** A backup of folders of this server. */
export function addFolderBackup(
	db: Db,
	name: string,
	paths: string[],
	excludes: string[] = [],
): Promise<string> {
	const deps: Pick<
		FolderDriverDeps,
		"clock" | "store" | "restic" | "realpath"
	> = {
		clock,
		store: new ItemStore(db),
		restic: { shareMount: () => null } as unknown as FolderDriverDeps["restic"],
		realpath: async (path) => path,
	};
	return createFolderDriver(deps as FolderDriverDeps).create(name, {
		paths,
		excludes,
	});
}
