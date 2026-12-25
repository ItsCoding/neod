import {
	dayIn,
	fencedMemory,
	MEMORY_SUMMARY_MAX,
	type MemoryFact,
	type MemoryFactKind,
	memoryFactTold,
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

const line = (fact: MemoryFact, zone: string) =>
	`- ${dayIn(fact.happenedAt, zone, 0)}${fact.kind === "lesson" ? " (lesson)" : ""} ${fact.text}`;

/** The summary of `project`: at most `MEMORY_SUMMARY_MAX` characters, whole facts only, "" when there is nothing. */
export function summaryFor(
	facts: Pick<Facts, "list">,
	project: { id: string; name: string },
	tag: string,
	/** Which of the project's facts may be told. */
	may: (fact: MemoryFact) => boolean = () => true,
	/** The time zone of the owner's page: a fact's day is named in it. */
	zone = "UTC",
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
		trusted.push(
			...page.facts.filter((fact) => memoryFactTold(fact.level) && may(fact)),
		);
		cursor = page.cursor;
	} while (cursor);

	// two computers may have said the same: once is enough
	const once = new Map<string, MemoryFact>();
	for (const fact of trusted) {
		const key = fact.text.toLowerCase();
		const have = once.get(key);
		if (
			!have ||
			(fact.pinned && !have.pinned) ||
			(fact.level === "owner" && have.level !== "owner")
		)
			once.set(key, fact);
	}
	const told = [...once.values()];
	const rest = told.filter((fact) => !fact.pinned);
	const sections: [string, MemoryFact[]][] = [
		["Pinned", told.filter((fact) => fact.pinned)],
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
			const next = titled
				? [line(fact, zone)]
				: [`${title}:`, line(fact, zone)];
			if (whole(next).length > MEMORY_SUMMARY_MAX) break;
			lines.push(...next);
			titled = true;
			held += 1;
		}
	}
	return held === 0 ? "" : whole([]);
}
