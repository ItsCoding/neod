import { randomBytes } from "node:crypto";
import {
	fencedMemory,
	MEMORY_FACT_TEXT_MAX,
	type MemoryFact,
	MemoryFactKind,
	memoryLine,
	NeoError,
	removeSecrets,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/open.js";
import { memoryProject } from "../db/schema.js";
import type { Facts } from "./facts/store.js";

// The Assistant corrects or deletes a fact, also one the owner wrote: only after the owner clicked Allow on a card that
// shows the fact as it is and what becomes of it. The card is made here from what neod has stored; of the model only the
// new text and kind are on it, as they would be written. A change holds for what was shown, for that one call.

const id = z.string().min(1).max(64);

export const MEMORY_CHANGE_INPUTS = {
	memory_correct: z
		.strictObject({
			fact: id,
			text: z.string().min(1).max(MEMORY_FACT_TEXT_MAX).optional(),
			kind: MemoryFactKind.optional(),
		})
		.refine((v) => v.text !== undefined || v.kind !== undefined, {
			message: "Give a new text or kind",
		}),
	memory_delete: z.strictObject({ fact: id }),
} as const;

export type MemoryChange =
	| { type: "correct"; fact: string; text?: string; kind?: MemoryFactKind }
	| { type: "delete"; fact: string };

export interface ChangeCard {
	title: string;
	lines: { label: string; text: string }[];
}

export interface MemoryChanges {
	/** The project of a fact, for the policy of the call; null: none, or no such fact. */
	projectOf(fact: string): string | null;
	/** What the card of this call shows. Throws `NeoError` when there is nothing to ask. */
	card(change: MemoryChange, call: string): ChangeCard;
	/** Does what the card of this call showed, and returns the sentence for the model. */
	apply(change: MemoryChange, call: string): string;
}

/** Cards nobody answered are forgotten beyond this. */
const SHOWN_MAX = 50;
/** How many of the other wordings a card shows. */
const ALSO_SHOWN = 8;

const whoSaid = (fact: MemoryFact) =>
	fact.level === "owner"
		? "You: written or confirmed in neod"
		: fact.level === "said"
			? "You, in a conversation; not confirmed"
			: fact.level === "seen"
				? "Seen in a conversation"
				: "A guess of neod";

export function createMemoryChanges(deps: {
	db: Db;
	facts: Facts;
}): MemoryChanges {
	const { db, facts } = deps;
	/** By call: the fact as its card showed it. */
	const shown = new Map<string, string>();

	const factOf = (fact: string) => {
		const found = facts.get(fact);
		if (!found) throw new NeoError("NOT_FOUND", "There is no such fact.");
		return found.fact;
	};
	const projectName = (project: string | null) =>
		project === null
			? "No project"
			: (db
					.select({ name: memoryProject.name })
					.from(memoryProject)
					.where(eq(memoryProject.id, project))
					.get()?.name ?? "A project");

	/** The new text as it would be stored. */
	function newText(text: string): string {
		const line = memoryLine(text);
		if (line === "") throw new NeoError("INVALID", "The fact is empty.");
		if ([...line].length > MEMORY_FACT_TEXT_MAX)
			throw new NeoError("INVALID", "The fact is too long.");
		if (removeSecrets(text).removed > 0 || removeSecrets(line).removed > 0)
			throw new NeoError(
				"INVALID",
				"It looks like a key or password, so it is not stored.",
			);
		return line;
	}

	/** The other facts that say the same, which a deletion takes with it. */
	const alsoSaid = (fact: MemoryFact) =>
		facts
			.together([fact.id])
			.filter((other) => other !== fact.id)
			.map(factOf);

	function linesOf(change: MemoryChange, fact: MemoryFact) {
		const lines = [{ label: "Now", text: fact.text }];
		if (change.type === "delete") {
			const others = alsoSaid(fact);
			lines.push(
				...others
					.slice(0, ALSO_SHOWN)
					.map((other) => ({ label: "Also said", text: other.text })),
				{
					label: "Change",
					text:
						others.length === 0
							? "It will be deleted for good."
							: `It was said ${others.length + 1} times; all of them will be deleted for good.`,
				},
				{ label: "Kind", text: fact.kind },
			);
			if (fact.replaces !== null)
				lines.push({
					label: "Stays",
					text: "What it replaced stays in the history, as replaced.",
				});
		} else {
			if (fact.state !== "current")
				throw new NeoError("CONFLICT", "This fact is not current any more.");
			const text = change.text === undefined ? fact.text : newText(change.text);
			const kind = change.kind ?? fact.kind;
			if (text === fact.text && kind === fact.kind)
				throw new NeoError("INVALID", "That changes nothing.");
			if (text !== fact.text) lines.push({ label: "New", text });
			lines.push({
				label: "Kind",
				text: kind === fact.kind ? kind : `${fact.kind}, then ${kind}`,
			});
		}
		lines.push(
			{ label: "Project", text: projectName(fact.project) },
			{ label: "Said by", text: whoSaid(fact) },
		);
		// a new text is the owner's from then on: the click says so
		if (
			change.type === "correct" &&
			fact.level !== "owner" &&
			lines.some((line) => line.label === "New")
		)
			lines.push({
				label: "Afterwards",
				text:
					fact.project === null
						? "After this it counts as written by you."
						: "After this it counts as written by you, and Claude is told it at the start of a session.",
			});
		if (fact.state !== "current")
			lines.push({ label: "State", text: fact.state });
		return lines;
	}

	const fenced = (project: string | null, line: string) =>
		fencedMemory(randomBytes(6).toString("hex"), project ? [project] : [], [
			line,
		]);

	return {
		projectOf: (fact) => facts.get(fact)?.fact.project ?? null,
		card(change, call) {
			const fact = factOf(change.fact);
			const card = {
				title: change.type === "delete" ? "Delete a fact" : "Correct a fact",
				lines: linesOf(change, fact),
			};
			shown.set(
				call,
				JSON.stringify([change, fact, facts.together([fact.id])]),
			);
			for (const old of shown.keys()) {
				if (shown.size <= SHOWN_MAX) break;
				shown.delete(old);
			}
			return card;
		},
		apply(change, call) {
			const seen = shown.get(call);
			shown.delete(call);
			if (seen === undefined)
				throw new NeoError(
					"FORBIDDEN",
					"The owner was not shown this change, so nothing was changed.",
				);
			const fact = factOf(change.fact);
			if (JSON.stringify([change, fact, facts.together([fact.id])]) !== seen)
				throw new NeoError(
					"CONFLICT",
					"The fact changed since it was shown. Nothing was changed; call the tool again to show it as it is now.",
				);
			if (change.type === "delete") {
				facts.delete(facts.together([fact.id]));
				return fenced(fact.project, `Deleted fact ${fact.id}.`);
			}
			const made = facts.correct(
				fact.id,
				change.text ?? fact.text,
				change.kind,
			);
			return fenced(
				made.project,
				made.id === fact.id
					? `Changed the kind of fact ${made.id}.`
					: `Corrected; the fact is now ${made.id}, the old one stays in its history.`,
			);
		},
	};
}
