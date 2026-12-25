import { StoreError } from "./store.js";

/** What an error of SQLite says about the file, as a `StoreError`; any other error as it came. */
export function fromSqlite(error: unknown): unknown {
	const { code } = (error ?? {}) as { code?: unknown };
	if (typeof code !== "string") return error;
	if (code === "SQLITE_FULL") return new StoreError("STORE_NO_SPACE");
	if (code.startsWith("SQLITE_CORRUPT") || code === "SQLITE_NOTADB")
		return new StoreError("STORE_DAMAGED");
	return error;
}
