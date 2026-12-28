import type { MemoryFact } from "@neo/shared";

/**
 * How much a row counts for showing its group, in the order the store picks a group's row in: a question first, then
 * pinned, confirmed, in the owner's words, the one the others are joined to.
 */
const weight = (fact: MemoryFact, key: string) =>
	(fact.contradicts ? 16 : 0) +
	(fact.pinned ? 8 : 0) +
	(fact.level === "owner" ? 4 : fact.level === "said" ? 2 : 0) +
	(fact.id === key ? 1 : 0);

/**
 * One fact of each group that says the same, as this viewer sees it, in the order the groups first come. `said` counts
 * what the viewer sees and nothing else.
 */
export function onceEach(facts: readonly MemoryFact[]): MemoryFact[] {
	const groups = new Map<string, MemoryFact[]>();
	for (const fact of facts) {
		const key = fact.group ?? fact.id;
		const members = groups.get(key);
		if (members) members.push(fact);
		else groups.set(key, [fact]);
	}
	return [...groups].map(([key, members]) => {
		let shown = members[0] as MemoryFact;
		for (const fact of members) {
			const more = weight(fact, key) - weight(shown, key);
			if (more > 0 || (more === 0 && fact.happenedAt > shown.happenedAt))
				shown = fact;
		}
		const { said: _, ...one } = shown;
		// a fact listed by its group comes with the count of what is shown of it
		const said = Math.max(members.length, shown.said ?? 1);
		return said > 1 ? { ...one, said } : one;
	});
}
