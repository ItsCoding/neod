// The `notes.db.*` procedures. The page talks to `NotesDbApi` (reached through `NotesApi.db`), so tests can hand it a fake.
import type {
	DbEntry,
	DbFileRef,
	NoteNode,
	NotesDbApplied,
	NotesDbApplyInput,
	NotesDbCreateInput,
	NotesDbEntriesInput,
	NotesDbEntryInput,
	NotesDbEvent,
	NotesDbIdInput,
	NotesDbInfo,
	NotesDbPage,
	NotesDbPlanTypeInput,
	NotesDbTypePlan,
	NotesDbWatchInput,
} from "@neo/shared";
import { trpcClient } from "@/lib/trpc";
import { uploadNoteFile } from "../editor/upload";

export type NotesDbWatcher = {
	onEvent(event: NotesDbEvent): void;
	/** Whether the live connection is there. */
	onOnline(online: boolean): void;
};

export type NotesDbApi = {
	create(input: NotesDbCreateInput): Promise<NoteNode>;
	get(input: NotesDbIdInput): Promise<NotesDbInfo>;
	entries(input: NotesDbEntriesInput): Promise<NotesDbPage>;
	/** One entry, also a deleted one. */
	entry(input: NotesDbEntryInput): Promise<DbEntry>;
	change(input: NotesDbApplyInput): Promise<NotesDbApplied>;
	planType(input: NotesDbPlanTypeInput): Promise<NotesDbTypePlan>;
	/** The entry's page, made if it has none. */
	openPage(input: NotesDbEntryInput): Promise<{ pageId: string }>;
	/** Adds a file to the database's note, for a cell. */
	upload(databaseId: string, file: File): Promise<DbFileRef>;
	/** Returns what ends the watch. */
	watch(input: NotesDbWatchInput, watcher: NotesDbWatcher): () => void;
};

/**
 * Not on the server yet (part D2b), named by the shared types. TODO: use `trpcClient.notes.db` for these two as well and
 * drop this.
 */
type Later = {
	openPage: { mutate(input: NotesDbEntryInput): Promise<{ pageId: string }> };
	watch: {
		subscribe(
			input: NotesDbWatchInput,
			handlers: {
				onData(event: NotesDbEvent): void;
				onStarted(): void;
				onError(): void;
				onConnectionStateChange(change: {
					state: string;
					error?: unknown;
				}): void;
			},
		): { unsubscribe(): void };
	};
};
const later = () => (trpcClient.notes as unknown as { db: Later }).db;

export const trpcNotesDbApi: NotesDbApi = {
	create: (input) => trpcClient.notes.db.create.mutate(input),
	get: (input) => trpcClient.notes.db.get.query(input),
	entries: (input) => trpcClient.notes.db.entries.query(input),
	entry: (input) => trpcClient.notes.db.entry.query(input),
	// The router takes the commands as unknown and checks them itself; its answer types them a little looser.
	change: (input) =>
		trpcClient.notes.db.change.mutate(input) as Promise<NotesDbApplied>,
	planType: (input) => trpcClient.notes.db.planType.query(input),
	openPage: (input) => later().openPage.mutate(input),
	upload: async (databaseId, file) => {
		const info = await uploadNoteFile(databaseId, file);
		return { fileId: info.fileId, name: info.name };
	},
	watch: (input, watcher) => {
		const subscription = later().watch.subscribe(input, {
			onData: (event) => {
				watcher.onOnline(true);
				watcher.onEvent(event);
			},
			onStarted: () => watcher.onOnline(true),
			// An answer of the server, not a lost connection: that is what the state below says.
			onError: () => {},
			onConnectionStateChange: (change) => {
				if (change.state === "connecting" && change.error)
					watcher.onOnline(false);
				if (change.state === "pending") watcher.onOnline(true);
			},
		});
		return () => subscription.unsubscribe();
	},
};
