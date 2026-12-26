import { NeoError, type NoteNode } from "@neo/shared";
import type { Context } from "../context.js";
import { createReserved, type Reserved } from "../memory/pages/reserved.js";
import { authedProcedure } from "../trpc.js";

// Memory's part of Notes (its folder, its pages, "Rules for writing") is the owner's: an API token finds nothing of it, the
// owner's Assistant reads it and changes nothing. Every procedure of Notes is built from `notesProcedure`, and each has its
// rule here; one without a rule is refused to both. `notes-reserved.test.ts` fails when one is new.

type Target = string | null | undefined;
type Input = Record<string, unknown>;

interface Look {
	input: Input;
	ctx: Context;
}

type Rule =
	/** The router answers a token without the section (tree, search, status). */
	| { kind: "filtered" }
	/** No note is in the answer and none is changed. */
	| { kind: "none" }
	/** Where all of Notes is kept: neither a token's nor the Assistant's. */
	| { kind: "owner" }
	/** Shown or done on neod's screens only, across all notes: neither a token's nor the Assistant's. */
	| { kind: "screen" }
	/** Reads the notes named. */
	| { kind: "read"; at: (look: Look) => Target[] }
	/** Reads something of the whole folder named. */
	| { kind: "readBelow"; at: (look: Look) => Target[] }
	/** Changes the notes named, or adds to them. */
	| { kind: "write"; at: (look: Look) => Target[] }
	/** Changes the whole folder named. */
	| { kind: "writeBelow"; at: (look: Look) => Target[] };

const text = (value: unknown): Target =>
	typeof value === "string" ? value : undefined;
const by =
	(...keys: string[]) =>
	({ input }: Look) =>
		keys.map((key) => text(input[key]));
/** The page of a kept version, which the call names by the version's id. */
const ofVersion = ({ input, ctx }: Look) => {
	const id = text(input.id);
	return [id ? ctx.services.notes?.versions?.get(id)?.noteId : undefined];
};

const read = (at: (look: Look) => Target[]): Rule => ({ kind: "read", at });
const write = (at: (look: Look) => Target[]): Rule => ({ kind: "write", at });
const writeBelow: Rule = { kind: "writeBelow", at: by("id") };
const none: Rule = { kind: "none" };
const screen: Rule = { kind: "screen" };
const filtered: Rule = { kind: "filtered" };

export const NOTES_RULES: Readonly<Record<string, Rule>> = {
	"home.noteText": read(by("id")),
	"notes.tree": filtered,
	"notes.search": filtered,
	"notes.status": filtered,
	"notes.shares": none,
	"notes.chooseShare": { kind: "owner" },
	"notes.things.search": none,
	"notes.things.status": none,
	"notes.create": write(by("parentId")),
	"notes.rename": write(by("id")),
	"notes.setWidth": write(by("id")),
	"notes.setTags": write(by("id")),
	"notes.move": write(by("id", "parentId")),
	"notes.writable": write(by("id")),
	"notes.trash": writeBelow,
	"notes.restore": writeBelow,
	"notes.deleteForever": writeBelow,
	"notes.versions.list": read(by("noteId")),
	"notes.versions.get": read(ofVersion),
	"notes.versions.count": { kind: "readBelow", at: by("noteId") },
	"notes.versions.keep": write(ofVersion),
	"notes.versions.unname": write(ofVersion),
	"notes.versions.restore": write(ofVersion),
	"notes.versions.keepNow": write(by("noteId")),
	"notes.versions.settings.get": none,
	"notes.versions.settings.set": none,
	"notes.db.create": write(by("parentId")),
	"notes.db.get": read(by("id")),
	"notes.db.entries": read(by("id")),
	"notes.db.entry": read(by("id")),
	"notes.db.entryByPage": read(by("pageId")),
	"notes.db.watch": read(by("id")),
	"notes.db.planType": read(by("id")),
	"notes.db.change": write(by("id")),
	"notes.db.openPage": write(by("id")),
	"notes.db.range": read(by("id")),
	"notes.db.todos": screen,
	"notes.db.todosChanged": screen,
	"notes.db.reminders": screen,
	"notes.db.setReminderTime": screen,
	"notes.db.quickAdd": screen,
	"notes.db.fromList": screen,
	"notes.db.discardList": screen,
	"notes.db.tick": screen,
	"notes.mentions.naming": screen,
	"notes.db.history.entry": read(by("id")),
	"notes.db.history.deleted": read(by("id")),
	"notes.db.history.versions": read(by("id")),
	"notes.db.history.versionContent": read(by("id")),
	"notes.db.history.keepVersion": write(by("id")),
	"notes.db.history.restoreVersion": write(by("id")),
};

type Outsider = "token" | "assistant";

/** Who calls when it is not the owner at one of neod's screens. A token counts as one, however it came. */
function outsider(ctx: Context): Outsider | null {
	if (
		ctx.apiToken !== undefined ||
		(ctx.session as { tokenId?: string } | null)?.tokenId !== undefined
	)
		return "token";
	return ctx.assistant !== undefined ? "assistant" : null;
}

/** For a token: what it may be told of the section is that there is no such note. */
const noNote = () => new NeoError("NOT_FOUND", "No such note");
const onlyOwner = (what: string) =>
	new NeoError("FORBIDDEN", `Only you change ${what}, in neod`);
const notFromHere = () =>
	new NeoError("FORBIDDEN", "This cannot be done from here; do it in neod");

function refuse(rule: Rule | undefined, who: Outsider, look: Look): void {
	if (!rule) throw noNote();
	if (rule.kind === "none" || rule.kind === "filtered") return;
	if (rule.kind === "owner") {
		if (who === "token") throw noNote();
		throw onlyOwner("where Notes is kept");
	}
	if (rule.kind === "screen") throw who === "token" ? noNote() : notFromHere();
	const reading = rule.kind === "read" || rule.kind === "readBelow";
	if (reading && who === "assistant") return;
	const reserved: Reserved = createReserved(look.ctx.deps.db);
	for (const id of rule.at(look)) {
		if (!id) continue;
		if (reserved.holds(id)) {
			if (who === "token") throw noNote();
			throw onlyOwner("Memory pages and the rules for writing them");
		}
		const below = rule.kind === "readBelow" || rule.kind === "writeBelow";
		if (below && reserved.within(id)) throw notFromHere();
	}
}

/** The calls that change a note's name or where it is. */
const PLACING = ["notes.rename", "notes.move", "notes.trash"];

/** Memory's folders and its rules stay as neod made them, for the owner too: the pages are written into them. */
function keepInPlace(path: string, input: Input, ctx: Context): void {
	const id = text(input.id);
	if (!id || !PLACING.includes(path)) return;
	const fixed = createReserved(ctx.deps.db).fixed(id);
	if (fixed === "is")
		throw new NeoError(
			"FORBIDDEN",
			"Memory keeps this where it is: it cannot be renamed, moved or put in the trash",
		);
	// renaming or moving a folder around it takes nothing away
	if (fixed === "holds" && path === "notes.trash")
		throw new NeoError(
			"FORBIDDEN",
			"This folder holds Memory: move your own notes out of it instead",
		);
}

/** `authedProcedure` for everything that reads or changes notes. */
export const notesProcedure = authedProcedure.use(
	async ({ ctx, path, getRawInput, next }) => {
		const who = outsider(ctx);
		if (who || PLACING.includes(path)) {
			const raw = await getRawInput();
			const input = (
				typeof raw === "object" && raw !== null ? raw : {}
			) as Input;
			// an outsider is refused by its own rule first: it is not told what else would refuse it
			if (who) refuse(NOTES_RULES[path], who, { input, ctx });
			keepInPlace(path, input, ctx);
		}
		return next();
	},
);

/** The notes as this caller sees them: a token without the section. */
export function seenBy(ctx: Context, nodes: NoteNode[]): NoteNode[] {
	if (outsider(ctx) !== "token") return nodes;
	const held = createReserved(ctx.deps.db).ids();
	return nodes.filter((node) => !held.has(node.id));
}

/** A message of the server that may name a note, as this caller may read it. */
export function toldTo(ctx: Context, message: string | null): string | null {
	if (message === null || outsider(ctx) !== "token") return message;
	return createReserved(ctx.deps.db).mask(message);
}
