// The `notes.versions.*` procedures and their queries. The app talks to `NotesApi.versions`, so tests can hand it a fake.
import type {
	NotesVersionsSettings,
	NotesVersionsState,
	NoteVersionContent,
	NoteVersionInfo,
} from "@neo/shared";
import { trpcClient } from "@/lib/trpc";

export type NoteVersionsApi = {
	list(input: { noteId: string }): Promise<NoteVersionInfo[]>;
	get(input: { id: string }): Promise<NoteVersionContent>;
	keep(input: { id: string; name: string }): Promise<NoteVersionInfo>;
	unname(input: { id: string }): Promise<NoteVersionInfo>;
	/** `keptId` is the page as it was before (restoring that one undoes this); null when it had nothing on it. */
	restore(input: { id: string }): Promise<{ keptId: string | null }>;
	/** Of a page, or of a folder with everything below it. */
	count(input: { noteId: string }): Promise<{ count: number; named: number }>;
	settings(): Promise<NotesVersionsState>;
	setSettings(input: NotesVersionsSettings): Promise<unknown>;
};

export const trpcVersionsApi: NoteVersionsApi = {
	list: (input) => trpcClient.notes.versions.list.query(input),
	get: (input) => trpcClient.notes.versions.get.query(input),
	keep: (input) => trpcClient.notes.versions.keep.mutate(input),
	unname: (input) => trpcClient.notes.versions.unname.mutate(input),
	restore: (input) => trpcClient.notes.versions.restore.mutate(input),
	count: (input) => trpcClient.notes.versions.count.query(input),
	settings: () => trpcClient.notes.versions.settings.get.query(),
	setSettings: (input) => trpcClient.notes.versions.settings.set.mutate(input),
};

/** Under `["notes"]`, so that what changes the tree reads these again too. */
export const versionKeys = {
	all: ["notes", "versions"] as const,
	list: (noteId: string) => ["notes", "versions", "list", noteId] as const,
	get: (id: string) => ["notes", "versions", "get", id] as const,
	count: (noteId: string) => ["notes", "versions", "count", noteId] as const,
	settings: ["notes", "versions", "settings"] as const,
};
