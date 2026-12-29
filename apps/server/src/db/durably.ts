import type { Db } from "./open.js";

/**
 * Runs a write with the database's sync at its strictest (`synchronous = FULL`), so that a power cut right after it does not take it
 * back: for the few rows that must be on disk before anything depends on them. Only these writes pay for the sync; the setting of the
 * database is not changed. One connection and a synchronous driver: nothing else runs on it while this does.
 */
export function durably<T>(db: Db, write: () => T): T {
	const client = db.$client;
	const before = client.pragma("synchronous", { simple: true });
	if (before === 2 || before === 3) return write();
	client.pragma("synchronous = FULL");
	try {
		return write();
	} finally {
		client.pragma(`synchronous = ${before}`);
	}
}
