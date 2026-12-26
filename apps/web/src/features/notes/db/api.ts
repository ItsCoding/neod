// The `notes.db.*` procedures. The page talks to `NotesDbApi` (reached through `NotesApi.db`), so tests can hand it a fake.
import type {
	DbEntry,
	DbFileRef,
	NoteNode,
	NotesDbApplied,
	NotesDbApplyInput,
	NotesDbByPageInput,
	NotesDbCreateInput,
	NotesDbDeletedInput,
	NotesDbDeletedPage,
	NotesDbDiscardListInput,
	NotesDbEntriesInput,
	NotesDbEntryChange,
	NotesDbEntryInput,
	NotesDbEntryOfPage,
	NotesDbEvent,
	NotesDbFromListInput,
	NotesDbFromListResult,
	NotesDbIdInput,
	NotesDbInfo,
	NotesDbKeepVersionInput,
	NotesDbPage,
	NotesDbPlanTypeInput,
	NotesDbRange,
	NotesDbRangeInput,
	NotesDbReminders,
	NotesDbReminderTimeInput,
	NotesDbRestored,
	NotesDbRestoreVersionInput,
	NotesDbTickInput,
	NotesDbTypePlan,
	NotesDbVersionContent,
	NotesDbVersionInfo,
	NotesDbVersionInput,
	NotesDbWatchInput,
} from "@neo/shared";
import { onceAllowedMore } from "@/lib/allowed-more";
import { neoCode } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { uploadNoteFile } from "../editor/upload";

export type NotesDbWatcher = {
	onEvent(event: NotesDbEvent): void;
	/** Whether the live connection is there. */
	onOnline(online: boolean): void;
};

/** `notes.db.history.*`: kept columns and views, the changes of an entry and deleted entries. */
export type NotesDbHistoryApi = {
	entry(input: NotesDbEntryInput): Promise<NotesDbEntryChange[]>;
	deleted(input: NotesDbDeletedInput): Promise<NotesDbDeletedPage>;
	versions(input: NotesDbIdInput): Promise<NotesDbVersionInfo[]>;
	versionContent(input: NotesDbVersionInput): Promise<NotesDbVersionContent>;
	keepVersion(input: NotesDbKeepVersionInput): Promise<NotesDbVersionInfo>;
	restoreVersion(input: NotesDbRestoreVersionInput): Promise<NotesDbRestored>;
};

export type NotesDbApi = {
	history: NotesDbHistoryApi;
	create(input: NotesDbCreateInput): Promise<NoteNode>;
	/** A to-do list out of a check list, and what takes it back and brings it back again. */
	fromList(input: NotesDbFromListInput): Promise<NotesDbFromListResult>;
	discardList(input: NotesDbDiscardListInput): Promise<{ trashed: boolean }>;
	get(input: NotesDbIdInput): Promise<NotesDbInfo>;
	entries(input: NotesDbEntriesInput): Promise<NotesDbPage>;
	/** The entries of a calendar. */
	range(input: NotesDbRangeInput): Promise<NotesDbRange>;
	/** One entry, also a deleted one. */
	entry(input: NotesDbEntryInput): Promise<DbEntry>;
	/** Which entry a page belongs to. */
	entryByPage(input: NotesDbByPageInput): Promise<NotesDbEntryOfPage>;
	change(input: NotesDbApplyInput): Promise<NotesDbApplied>;
	/** Ticks or unticks an entry of a to-do list; answered as `change`. */
	tick(input: NotesDbTickInput): Promise<NotesDbApplied>;
	planType(input: NotesDbPlanTypeInput): Promise<NotesDbTypePlan>;
	/** What reminders go by: the time for dates without one, and whether anybody can get them. */
	reminders(): Promise<NotesDbReminders>;
	setReminderTime(input: NotesDbReminderTimeInput): Promise<NotesDbReminders>;
	/** The entry's page, made if it has none. */
	openPage(input: NotesDbEntryInput): Promise<{ pageId: string }>;
	/** Adds a file to the database's note, for a cell. */
	upload(databaseId: string, file: File): Promise<DbFileRef>;
	/** Returns what ends the watch. */
	watch(input: NotesDbWatchInput, watcher: NotesDbWatcher): () => void;
};

export const trpcNotesDbApi: NotesDbApi = {
	history: {
		entry: (input) => trpcClient.notes.db.history.entry.query(input),
		deleted: (input) => trpcClient.notes.db.history.deleted.query(input),
		versions: (input) => trpcClient.notes.db.history.versions.query(input),
		versionContent: (input) =>
			trpcClient.notes.db.history.versionContent.query(input),
		keepVersion: (input) =>
			trpcClient.notes.db.history.keepVersion.mutate(input),
		restoreVersion: (input) =>
			trpcClient.notes.db.history.restoreVersion.mutate(
				input,
			) as Promise<NotesDbRestored>,
	},
	create: (input) => trpcClient.notes.db.create.mutate(input),
	fromList: (input) => trpcClient.notes.db.fromList.mutate(input),
	discardList: (input) => trpcClient.notes.db.discardList.mutate(input),
	get: (input) => trpcClient.notes.db.get.query(input),
	entries: (input) => trpcClient.notes.db.entries.query(input),
	range: (input) => trpcClient.notes.db.range.query(input),
	entry: (input) => trpcClient.notes.db.entry.query(input),
	// The router takes the commands as unknown and checks them itself; its answer types them a little looser.
	change: (input) =>
		// Alone: a batch is one request, and its size and its failing are everybody's in it.
		trpcClient.notes.db.change.mutate(input, {
			context: { skipBatch: true },
		}) as Promise<NotesDbApplied>,
	tick: (input) =>
		trpcClient.notes.db.tick.mutate(input) as Promise<NotesDbApplied>,
	reminders: () => trpcClient.notes.db.reminders.query(),
	setReminderTime: (input) => trpcClient.notes.db.setReminderTime.mutate(input),
	planType: (input) => trpcClient.notes.db.planType.query(input),
	entryByPage: (input) => trpcClient.notes.db.entryByPage.query(input),
	openPage: (input) => trpcClient.notes.db.openPage.mutate(input),
	upload: async (databaseId, file) => {
		const info = await uploadNoteFile(databaseId, file);
		return { fileId: info.fileId, name: info.name };
	},
	watch: (input, watcher) => {
		let cancel = () => {};
		let subscription: { unsubscribe(): void };
		const open = () => {
			subscription = trpcClient.notes.db.watch.subscribe(input, {
				onData: (event: NotesDbEvent) => {
					watcher.onOnline(true);
					watcher.onEvent(event);
				},
				onStarted: () => watcher.onOnline(true),
				// An answer of the server, not a lost connection: that is what the state below says.
				onError: (error) => {
					// Refused by the access policy: watched again once this network may do more.
					if (neoCode(error) !== "FORBIDDEN") return;
					cancel = onceAllowedMore(
						() => {
							subscription.unsubscribe();
							open();
						},
						{ onReturn: true },
					);
				},
				onConnectionStateChange: (change) => {
					if (change.state === "connecting" && change.error)
						watcher.onOnline(false);
					if (change.state === "pending") watcher.onOnline(true);
				},
			});
		};
		open();
		return () => {
			cancel();
			subscription.unsubscribe();
		};
	},
};
