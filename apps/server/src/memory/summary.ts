import {
	fencedMemory,
	MEMORY_SUMMARY_MAX,
	type MemoryFact,
	type MemoryFactKind,
} from "@neo/shared";
import type { Facts } from "./facts/store.js";

// What a session of a project is told at its start. Built by code, with no model: only what the owner wrote or said
// themselves and still holds, in a fence that says it is content. A guess is never in it.

const PER_SECTION = 10;
const MORE = "Look up more with memory_search and memory_project.";

const SECTIONS: [title: string, kinds: MemoryFactKind[]][] = [
	["Open ends", ["open"]],
	["Decisions", ["decision"]],
	["Preferences and lessons", ["preference", "lesson"]],
	// last, so that these are the first to be left out for room
	["Other notes", ["fact"]],
];

const line = (fact: MemoryFact) =>
	`- ${new Date(fact.happenedAt).toISOString().slice(0, 10)}${fact.kind === "lesson" ? " (lesson)" : ""} ${fact.text}`;

/** The summary of `project`: at most `MEMORY_SUMMARY_MAX` characters, whole facts only, "" when there is nothing. */
export function summaryFor(
	facts: Pick<Facts, "list">,
	project: { id: string; name: string },
	tag: string,
): string {
	const trusted: MemoryFact[] = [];
	let cursor: string | undefined;
	do {
		const page = facts.list({
			projects: [project.id],
			everywhere: false,
			state: "current",
			cursor,
			limit: 200,
		});
		trusted.push(...page.facts.filter((fact) => fact.level !== "guess"));
		cursor = page.cursor;
	} while (cursor);

	const rest = trusted.filter((fact) => !fact.pinned);
	const sections: [string, MemoryFact[]][] = [
		["Pinned", trusted.filter((fact) => fact.pinned)],
		...SECTIONS.map(([title, kinds]): [string, MemoryFact[]] => [
			title,
			rest.filter((fact) => kinds.includes(fact.kind)).slice(0, PER_SECTION),
		]),
	];

	const lines = [`Notes of project "${project.name}" from earlier work:`];
	const whole = (more: string[]) =>
		fencedMemory(tag, [project.id], [...lines, ...more, MORE]);
	let held = 0;
	for (const [title, list] of sections) {
		let titled = false;
		for (const fact of list) {
			const next = titled ? [line(fact)] : [`${title}:`, line(fact)];
			if (whole(next).length > MEMORY_SUMMARY_MAX) break;
			lines.push(...next);
			titled = true;
			held += 1;
		}
	}
	return held === 0 ? "" : whole([]);
}
