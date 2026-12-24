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
	apply(input: NotesDbApplyInput): Promise<NotesDbApplied>;
	planType(input: NotesDbPlanTypeInput): Promise<NotesDbTypePlan>;
	/** The entry's page, made if it has none. */
	openPage(input: NotesDbEntryInput): Promise<{ pageId: string }>;
	/** Adds a file to the database's note, for a cell. */
	upload(databaseId: string, file: File): Promise<DbFileRef>;
	/** Returns what ends the watch. */
	watch(input: NotesDbWatchInput, watcher: NotesDbWatcher): () => void;
};

type Query<I, O> = { query(input: I): Promise<O> };
type Mutation<I, O> = { mutate(input: I): Promise<O> };

/**
 * The server's router, named by the shared types. TODO: once `notes.db` is part of `AppRouter` here, use
 * `trpcClient.notes.db` and drop these.
 */
type Router = {
	create: Mutation<NotesDbCreateInput, NoteNode>;
	get: Query<NotesDbIdInput, NotesDbInfo>;
	entries: Query<NotesDbEntriesInput, NotesDbPage>;
	entry: Query<NotesDbEntryInput, DbEntry>;
	apply: Mutation<NotesDbApplyInput, NotesDbApplied>;
	planType: Query<NotesDbPlanTypeInput, NotesDbTypePlan>;
	openPage: Mutation<NotesDbEntryInput, { pageId: string }>;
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
const router = () => (trpcClient.notes as unknown as { db: Router }).db;

export const trpcNotesDbApi: NotesDbApi = {
	create: (input) => router().create.mutate(input),
	get: (input) => router().get.query(input),
	entries: (input) => router().entries.query(input),
	entry: (input) => router().entry.query(input),
	apply: (input) => router().apply.mutate(input),
	planType: (input) => router().planType.query(input),
	openPage: (input) => router().openPage.mutate(input),
	upload: async (databaseId, file) => {
		const info = await uploadNoteFile(databaseId, file);
		return { fileId: info.fileId, name: info.name };
	},
	watch: (input, watcher) => {
		const subscription = router().watch.subscribe(input, {
			onData: (event) => {
				watcher.onOnline(true);
				watcher.onEvent(event);
			},
			onStarted: () => watcher.onOnline(true),
			onError: () => watcher.onOnline(false),
			onConnectionStateChange: (change) => {
				if (change.state === "connecting" && change.error)
					watcher.onOnline(false);
				if (change.state === "pending") watcher.onOnline(true);
			},
		});
		return () => subscription.unsubscribe();
	},
};
