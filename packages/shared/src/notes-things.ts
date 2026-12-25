import { z } from "zod";
import { DbThingValue, ThingKind } from "./notes-db-types.js";

// neod's own things as Notes shows them (database columns today; mentions and cards later): `notes.things.*`.

/**
 * `gone`: neod has no such thing any more. `hidden`: its app is closed on the network the request comes from. `unknown`:
 * nothing can be said just now.
 */
export const NOTES_THING_STATES = [
	"running",
	"stopped",
	"problem",
	"failed",
	"gone",
	"hidden",
	"unknown",
] as const;
export type NotesThingState = (typeof NOTES_THING_STATES)[number];

/** The machine id of this server itself. */
export const SELF_THING_ID = "this-server";

export const NOTES_THINGS_LIMITS = { found: 50, refs: 200 } as const;

export const NotesThingRef = z.strictObject({
	kind: ThingKind,
	id: DbThingValue.shape.id,
});
export type NotesThingRef = z.infer<typeof NotesThingRef>;

export const NotesThingsSearchInput = z.strictObject({
	query: z.string().max(200),
	/** Absent or empty: every kind. */
	kinds: z.array(ThingKind).max(20).optional(),
});
export type NotesThingsSearchInput = z.infer<typeof NotesThingsSearchInput>;

export const NotesThingsStatusInput = z.strictObject({
	refs: z.array(NotesThingRef).max(NOTES_THINGS_LIMITS.refs),
});
export type NotesThingsStatusInput = z.infer<typeof NotesThingsStatusInput>;

/** A line of a live card: a word for it, and either text or a time (shown in the reader's own words). */
export interface NotesThingFact {
	label: string;
	value?: string;
	at?: number;
}

export interface NotesThing {
	kind: z.infer<typeof ThingKind>;
	id: string;
	/** The name it has now; null when it is not told (gone, hidden, unknown): then the stored name is shown. */
	name: string | null;
	state: NotesThingState;
	/** The state in words, such as "Partly running". */
	word: string;
	/** Where "Open" leads; null when there is nothing to open. */
	href: string | null;
	/** What a live card shows below the name, from the same list as the state. */
	facts?: NotesThingFact[];
	/** Seconds since this was read; only when the newest read has not answered in time. */
	age?: number;
}

export interface NotesThingsFound {
	things: NotesThing[];
	/** Kinds that are not listed because their app is closed on this network. */
	hidden: z.infer<typeof ThingKind>[];
	/** Kinds that could not be read just now. */
	unavailable: z.infer<typeof ThingKind>[];
}
