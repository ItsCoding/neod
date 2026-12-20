import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { setting } from "../db/schema.js";
import type { VmResticPort } from "./vm-restic.js";

// Where VM backups and disk exports go (state encryption, review 5 I1; spec section 5). A change of the state lock or of the Docker
// backup repository must never stop a backup that worked before:
//   - a ready repository                  -> restic (encrypted on the share)
//   - no lock, repository never set up    -> the plain folder as before, and Home says that it is not encrypted
//   - no lock, repository set up but down -> a refusal (the owner wants encryption; a share that is down is today's refusal too)
//   - the state lock is configured        -> never a plain folder: a refusal with the reason

export type VmDestination =
	| { kind: "repository"; mount: string; repoDir: string; image: string }
	| { kind: "folder" }
	| { kind: "refused"; reason: string };

export const LOCK_REFUSAL =
	"The state lock is configured, so VM backups and exports are never saved as plain folders on the NAS.";

export function decideDestination(input: {
	locked: boolean;
	/** The port's answer; null when this host has no Docker backups. */
	repo: Awaited<ReturnType<VmResticPort["repo"]>> | null;
	/**
	 * Backups were made into a repository before. The owner who moves the Docker backups' target leaves the new repository
	 * "not set up" until it is initialised: a host that had encrypted backups does not go back to plain folders meanwhile.
	 */
	hasSnapshots?: boolean;
}): VmDestination {
	const { locked, repo } = input;
	if (repo?.ok)
		return {
			kind: "repository",
			mount: repo.mount,
			repoDir: repo.repoDir,
			image: repo.image,
		};
	if (locked)
		return {
			kind: "refused",
			reason: `${LOCK_REFUSAL} ${
				repo
					? repo.reason
					: "This host has no Docker backups, so there is no backup repository: set it up first."
			}`,
		};
	if (repo && (repo.configured || input.hasSnapshots))
		return { kind: "refused", reason: repo.reason };
	return { kind: "folder" };
}

const KIND_KEY = "vm_backup.target_kind";
const MOVED_KEY = "vm_backup.moved_notice";

type Kind = "folder" | "repository";

function read<T>(db: Db, key: string): T | null {
	const row = db.select().from(setting).where(eq(setting.key, key)).get();
	return row ? (row.value as T) : null;
}

function write(db: Db, key: string, value: unknown, now: number): void {
	db.insert(setting)
		.values({ key, value, updatedAt: now })
		.onConflictDoUpdate({ target: setting.key, set: { value, updatedAt: now } })
		.run();
}

/** The kind of target the last look at the destination found (`folder` or `repository`), or null before the first. */
export const lastKind = (db: Db): Kind | null => read<Kind>(db, KIND_KEY);

export const setLastKind = (db: Db, kind: Kind, now: number): void =>
	write(db, KIND_KEY, kind, now);

/** The one-time notice that VM backups moved from the folder to the repository (null: none, or the owner has seen it). */
export const movedNotice = (db: Db): { mount: string; at: number } | null =>
	read<{ mount: string; at: number }>(db, MOVED_KEY);

export const setMovedNotice = (
	db: Db,
	notice: { mount: string; at: number },
	now: number,
): void => write(db, MOVED_KEY, notice, now);

export function clearMovedNotice(db: Db): void {
	db.delete(setting).where(eq(setting.key, MOVED_KEY)).run();
}
