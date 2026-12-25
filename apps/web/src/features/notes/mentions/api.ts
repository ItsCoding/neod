// `notes.mentions.*`, reached through `NotesApi.mentions` so that tests can hand in a fake.
import type { NotesNaming, NotesNamingInput } from "@neo/shared";
import { trpcClient } from "@/lib/trpc";

export type NotesMentionsApi = {
	naming(input: NotesNamingInput): Promise<NotesNaming>;
};

export const trpcMentionsApi: NotesMentionsApi = {
	naming: (input) => trpcClient.notes.mentions.naming.query(input),
};

export const namingKey = (input: NotesNamingInput) =>
	["notes", "naming", input.kind, input.ref] as const;
