import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import type { Db } from "./open.js";

// Resolves to apps/server/drizzle from both src/db and dist/db.
const migrationsFolder = fileURLToPath(
	new URL("../../drizzle", import.meta.url),
);

export function runMigrations(db: Db): void {
	migrate(db, { migrationsFolder });
}
