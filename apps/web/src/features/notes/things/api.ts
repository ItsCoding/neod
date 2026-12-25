// The `notes.things.*` procedures, reached through `NotesApi.things` so that tests can hand in a fake.
import type {
	NotesThing,
	NotesThingsFound,
	NotesThingsSearchInput,
	NotesThingsStatusInput,
} from "@neo/shared";
import { trpcClient } from "@/lib/trpc";

export type NotesThingsApi = {
	search(input: NotesThingsSearchInput): Promise<NotesThingsFound>;
	status(input: NotesThingsStatusInput): Promise<{ things: NotesThing[] }>;
};

export const trpcThingsApi: NotesThingsApi = {
	search: (input) => trpcClient.notes.things.search.query(input),
	// Alone: its address is long, and a batch would add others' to it.
	status: (input) =>
		trpcClient.notes.things.status.query(input, {
			context: { skipBatch: true },
		}),
};
