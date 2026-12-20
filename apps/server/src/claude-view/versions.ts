// The Claude Code versions whose transcripts the parser and the cards were tested against (fixtures per version). A running
// Claude Code newer than the newest of these gets a "view may be incomplete" badge: the transcript format is not an interface
// Claude Code promises.

//
// The list is exactly the files of `fixtures/versions/<version>.jsonl` (`versions.fixtures.test.ts` fails when they differ): a
// version is added together with its fixture, which `tests/integration-real/claude-push.real-claude.test.ts` records from a real
// session (NEO_REAL_CLAUDE_RECORD=1) and `fixtures/scrub.ts` makes safe to commit. `CHECKED_CLAUDE_VERSIONS` (bridge/commands.ts,
// the versions whose built-in command names neo compared) is a subset of this list.

export const TESTED_VERSIONS = ["2.1.348", "2.1.349", "2.1.353"] as const;

const NEWEST_TESTED: string =
	TESTED_VERSIONS[TESTED_VERSIONS.length - 1] ?? "0";

const part = (value: string | undefined): number => {
	const n = Number(value);
	return Number.isFinite(n) && /^\d+$/.test(value ?? "") ? n : 0;
};

/** Dotted versions compared numerically per part; a missing or non-numeric part counts as 0. */
export function compareVersions(a: string, b: string): number {
	const left = a.split(".");
	const right = b.split(".");
	for (let i = 0; i < Math.max(left.length, right.length); i++) {
		const diff = part(left[i]) - part(right[i]);
		if (diff !== 0) return diff > 0 ? 1 : -1;
	}
	return 0;
}

/** True only for a version that parses as dotted numbers and is above the newest tested one. */
export function newerThanTested(version: string | undefined): boolean {
	if (version === undefined || !/^\d+(\.\d+)*$/.test(version)) return false;
	return compareVersions(version, NEWEST_TESTED) > 0;
}
