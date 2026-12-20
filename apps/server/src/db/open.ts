import { closeSync, openSync } from "node:fs";
import Database from "better-sqlite3";
import {
	type BetterSQLite3Database,
	drizzle,
} from "drizzle-orm/better-sqlite3";
import * as schema from "./schema.js";

export type Db = BetterSQLite3Database<typeof schema> & {
	$client: Database.Database;
};

export function openDb(path: string): Db {
	// The file holds the password hash, the CSRF secret and session token hashes. Create it 0600 before SQLite does
	// (the umask only narrows this), and its -wal/-shm files take the mode of the main file.
	if (path !== ":memory:") closeSync(openSync(path, "a", 0o600));
	const client = new Database(path);
	client.pragma("journal_mode = WAL");
	client.pragma("busy_timeout = 5000");
	client.pragma("synchronous = NORMAL");
	client.pragma("secure_delete = ON");
	client.pragma("foreign_keys = ON");
	return drizzle(client, { schema });
}
