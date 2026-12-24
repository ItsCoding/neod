import { join } from "node:path";
import { gt } from "drizzle-orm";
import type { Conversations } from "../backups/neo-self/paths.js";
import { memorySession } from "../db/schema.js";
import { MemoryLater } from "./errors.js";
import { createLocations, type LocationDeps, RAW_MARKER } from "./location.js";
import type { Memory } from "./wiring.js";

// The conversations a backup of neod takes: the sealed files, where they are now. The search index, its model and the list
// of deletions are in folders of their own and stay out.

/**
 * Null: none are stored. Throws when they cannot be read in full now (the share is away, a move or a restore is under way);
 * the backup then says that it lacks them.
 */
export function conversationsForBackup(
	deps: LocationDeps,
	/** Absent while the feature is off: what it stored is still backed up. */
	memory: () => Pick<Memory, "backupSource" | "places"> | undefined,
): () => Promise<Conversations | null> {
	return async () => {
		const stored = deps.db
			.select({ id: memorySession.id })
			.from(memorySession)
			.where(gt(memorySession.rows, 0))
			.limit(1)
			.get();
		if (!stored) return null;
		const running = memory();
		const places = running?.places ?? createLocations(deps);
		const { at, moving } = places.state();
		// some of them are at the other place already
		if (moving) throw new MemoryLater(60);
		const dir = running ? await running.backupSource() : await places.root(at);
		return {
			dir,
			mark: at.location === "nas" ? join(dir, RAW_MARKER) : null,
		};
	};
}
