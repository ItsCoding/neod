import type { NotesStatus } from "@neo/shared";
import { type Attachments, createAttachments } from "./attachments.js";
import {
	type BackupDeps,
	type BackupWriter,
	createBackupWriter,
} from "./backup.js";
import {
	freeBytes,
	type NotesRoot,
	type NotesStorageDeps,
	resolveNotesRoot,
} from "./storage.js";

export interface NotesStatusDeps extends NotesStorageDeps {
	attachments: Pick<Attachments, "filesBytes">;
	backup: Pick<BackupWriter, "status">;
}

/** What the `status` procedure of the notes router returns (spec N2.4). Never throws. */
export async function notesStatus(deps: NotesStatusDeps): Promise<NotesStatus> {
	const resolved = await resolveNotesRoot(deps);
	return {
		storage: {
			kind: resolved.kind,
			share: resolved.share ?? null,
			warning: resolved.warning ?? null,
			freeBytes: resolved.root ? await freeBytes(resolved.root) : null,
		},
		backup: deps.backup.status(),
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
	status(): Promise<NotesStatus>;
}

/**
 * The attachment store, the JSON backup writer and the status function over one storage root. The controller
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
	return {
		resolveRoot,
		attachments,
		backup,
		status: () => notesStatus({ ...deps, attachments, backup }),
	};
}
