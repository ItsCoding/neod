import type { NotesStatus } from "@neo/shared";
import { type Attachments, createAttachments } from "./attachments.js";
import {
	type BackupDeps,
	type BackupWriter,
	createBackupWriter,
} from "./backup.js";
import {
	createDatabaseCopies,
	type DatabaseCopies,
} from "./database-copies.js";
import {
	freeBytes,
	type NotesRoot,
	type NotesStorageDeps,
	resolveNotesRoot,
} from "./storage.js";
import { createVersionCopies, type VersionCopies } from "./version-copies.js";
import { createNoteVersions } from "./versions.js";

export interface NotesStatusDeps extends NotesStorageDeps {
	attachments: Pick<Attachments, "filesBytes">;
	backup: Pick<BackupWriter, "status">;
	/** The copies of page versions: their failure shows as one of the backup's. */
	copies?: Pick<VersionCopies, "lastError">;
	/** The copies of databases, the same way. */
	databaseCopies?: Pick<DatabaseCopies, "lastError">;
}

/** What the `status` procedure of the notes router returns (spec N2.4). Never throws. */
export async function notesStatus(deps: NotesStatusDeps): Promise<NotesStatus> {
	const resolved = await resolveNotesRoot(deps);
	const backup = deps.backup.status();
	return {
		storage: {
			kind: resolved.kind,
			share: resolved.share ?? null,
			warning: resolved.warning ?? null,
			freeBytes: resolved.root ? await freeBytes(resolved.root) : null,
		},
		backup: {
			...backup,
			lastError:
				backup.lastError ??
				deps.copies?.lastError() ??
				deps.databaseCopies?.lastError() ??
				null,
		},
		filesBytes: deps.attachments.filesBytes(),
	};
}

export interface NotesFilesServiceDeps extends NotesStorageDeps {
	clock: () => number;
	tree: BackupDeps["tree"];
	content: BackupDeps["content"];
	/** Overrides for the limits and the timings (tests). */
	attachments?: Partial<Parameters<typeof createAttachments>[0]>;
	backup?: Partial<BackupDeps>;
}

export interface NotesFilesService {
	resolveRoot(): Promise<NotesRoot>;
	attachments: Attachments;
	backup: BackupWriter;
	/** The kept versions of pages, copied into the same storage (`start` and `stop` are the app's). */
	copies: VersionCopies;
	/** The copies of databases in the same storage (`start` and `stop` are the app's). */
	databaseCopies: DatabaseCopies;
	status(): Promise<NotesStatus>;
}

/**
 * The attachment store, the JSON backup writer, the copies of page versions and the status function over one storage root. The controller
 * wires the route (`registerNotesFiles`), the router's `status`, the note changes (`backup.schedule(id)`) and the
 * shutdown (`backup.flushAll()`).
 */
export function createNotesFilesService(
	deps: NotesFilesServiceDeps,
): NotesFilesService {
	const resolveRoot = () => resolveNotesRoot(deps);
	const attachments = createAttachments({
		db: deps.db,
		clock: deps.clock,
		root: resolveRoot,
		...deps.attachments,
	});
	const backup = createBackupWriter({
		tree: deps.tree,
		content: deps.content,
		files: attachments,
		root: resolveRoot,
		clock: deps.clock,
		...deps.backup,
	});
	const copies = createVersionCopies({
		db: deps.db,
		versions: createNoteVersions({ db: deps.db, clock: deps.clock }),
		tree: deps.tree,
		files: attachments,
		deleted: deps.backup?.deleted ?? { has: () => false },
		root: resolveRoot,
		backup,
		clock: deps.clock,
		onError: deps.backup?.onError,
	});
	const databaseCopies = createDatabaseCopies({
		db: deps.db,
		tree: deps.tree,
		files: attachments,
		deleted: deps.backup?.deleted ?? { has: () => false },
		root: resolveRoot,
		backup,
		clock: deps.clock,
		onError: deps.backup?.onError,
	});
	return {
		resolveRoot,
		attachments,
		backup,
		copies,
		databaseCopies,
		status: () =>
			notesStatus({ ...deps, attachments, backup, copies, databaseCopies }),
	};
}
