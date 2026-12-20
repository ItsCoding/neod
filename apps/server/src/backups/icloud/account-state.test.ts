import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { runMigrations } from "../../db/migrate.js";
import { type Db, openDb } from "../../db/open.js";
import { setting } from "../../db/schema.js";
import { SecretStore } from "../../secrets/store.js";
import { ICloudAccount } from "./account.js";

// What is stored of the account may have been written by another release: after a rollback an older neo reads a code it does not
// know (`worker_start`). The rest of the state must survive that, and a later write must not lose the code.

let db: Db;
let account: ICloudAccount;
const KEY = "backups.icloud.account";

const settings = {
	email: "me@example.com",
	destination: { share: null, folder: "me" },
	content: {
		photos: true,
		sharedLibrary: true,
		hidden: true,
		sharedAlbums: true,
		edited: true,
		drive: true,
		driveFolders: [],
	},
	immich: null,
};

const written = {
	initialised: true,
	signIn: null,
	lastTest: {
		at: 5,
		error: { code: "worker_start_of_the_future", detail: "x" },
		driveFolders: null,
		sharedLibrary: null,
		sharedAlbums: null,
		immich: null,
	},
	lastRun: {
		at: 7,
		checked: 3,
		downloaded: 2,
		bytes: 9,
		skippedCount: 0,
		skipped: [{ path: "a", reason: "another_new_code" }],
		versionsBytes: null,
		notes: [],
		immich: {
			pending: null,
			error: { code: "worker_start_of_the_future", detail: "image missing" },
		},
	},
};

beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
	account = new ICloudAccount(
		db,
		new SecretStore(db, randomBytes(32), Date.now),
		Date.now,
	);
	account.create(settings as never, "pw", "");
	db.insert(setting).values({ key: KEY, value: written, updatedAt: 1 }).run();
});

describe("the stored state of the account", () => {
	it("keeps what it knows when a code is one of another release", () => {
		const state = account.state();
		expect(state.initialised).toBe(true);
		expect(state.lastRun).toMatchObject({ at: 7, downloaded: 2 });
		expect(state.lastRun?.immich?.error?.code).toBe("internal");
		expect(state.lastRun?.skipped[0]?.reason).toBe("internal");
		expect(state.lastTest?.error?.code).toBe("internal");
		expect(state.lastTest?.error?.detail).toBe("x");
	});

	it("writes the code it did not know back as it was", () => {
		account.patch({ initialised: false });
		const row = db.select().from(setting).where(eq(setting.key, KEY)).get()
			?.value as typeof written;
		expect(row.initialised).toBe(false);
		expect(row.lastRun.immich.error.code).toBe("worker_start_of_the_future");
		expect(row.lastTest.error.code).toBe("worker_start_of_the_future");
	});

	it("still starts new when the state is not a state at all", () => {
		db.update(setting)
			.set({ value: { initialised: "yes" } })
			.where(eq(setting.key, KEY))
			.run();
		expect(account.state()).toEqual({
			initialised: false,
			signIn: null,
			lastTest: null,
			lastRun: null,
		});
		account.patch({ initialised: true });
		expect(account.state().initialised).toBe(true);
	});
});
