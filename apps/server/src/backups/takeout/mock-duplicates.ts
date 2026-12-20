import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	TAKEOUT_DUPLICATE_PAGE,
	type TakeoutDuplicateGroup,
	type TakeoutDuplicateScope,
	type TakeoutDuplicates,
	type TakeoutStackRun,
} from "@neo/shared";
import type { DuplicateCsvRow, IndexReader } from "./index-reader.js";

// The mock host's duplicates: fixed groups of a made-up library, and the check and the stacking played over memory (the mock has no
// index to write, and no Immich). Tests set what Immich would say in `mockDuplicateQuirks`.

export const MOCK_BUILT_AT = Date.UTC(2026, 11, 20, 12);

const group = (
	id: number,
	members: number,
	side: "google" | "icloud",
	prefix: string,
): TakeoutDuplicateGroup => ({
	id,
	size: 1_000_000 + id,
	members,
	items: Array.from({ length: Math.min(members, 50) }, (_, i) => ({
		side,
		name: `${prefix}_${id}_${i}.JPG`,
		folder: side === "google" ? "Photos from 2019" : null,
	})),
});

const GROUPS: Record<TakeoutDuplicateScope, TakeoutDuplicateGroup[]> = {
	takeout: [1, 2, 3].map((id) => group(id, 2, "google", "COPY")),
	icloud: [4, 5].map((id) => group(id, 3, "icloud", "IMG")),
	across: Array.from({ length: 120 }, (_, i) =>
		group(100 + i, 2, "icloud", "BOTH"),
	),
};

interface MockDuplicates {
	immich: TakeoutDuplicates["immich"];
	runs: TakeoutStackRun[];
}

const state: MockDuplicates = { immich: null, runs: [] };

/** What the real worker finds out from Immich, which the mock cannot ask. */
export const mockDuplicateQuirks = {
	/** How many of the iCloud groups Immich holds two or more assets of (the rest are "not in Immich"). */
	stackable: 2,
	/** The numbers `check` reports. */
	have: 9,
	other: 4,
	/** The audit was made again since the page showed the groups. */
	stale: false,
	/** The stacking run's record is damaged: a take-apart says so and does not mark the run taken apart. */
	journalDamaged: false,
	/** Some stacks of the run cannot be told apart from the owner's: the run stays open. */
	unknown: false,
};

export const resetMockDuplicates = () => {
	state.immich = null;
	state.runs = [];
	mockDuplicateQuirks.stackable = 2;
	mockDuplicateQuirks.have = 9;
	mockDuplicateQuirks.other = 4;
	mockDuplicateQuirks.stale = false;
	mockDuplicateQuirks.journalDamaged = false;
	mockDuplicateQuirks.unknown = false;
};

const extra = (scope: TakeoutDuplicateScope) =>
	GROUPS[scope].reduce((n, g) => n + g.members - 1, 0);

export function mockDuplicatesReader(): Pick<
	IndexReader,
	"duplicates" | "duplicateGroups" | "duplicateAll"
> {
	return {
		duplicates: () => ({
			builtAt: MOCK_BUILT_AT,
			scopes: {
				takeout: { groups: GROUPS.takeout.length, extra: extra("takeout") },
				icloud: { groups: GROUPS.icloud.length, extra: extra("icloud") },
				across: { groups: GROUPS.across.length, extra: extra("across") },
			},
			immich: state.immich,
			runs: state.runs.map((r) => ({ ...r, counts: { ...r.counts } })),
		}),
		duplicateGroups: (scope, after, limit) => {
			const all = GROUPS[scope];
			const size = Math.min(limit, TAKEOUT_DUPLICATE_PAGE);
			const from = after === null ? 0 : all.findIndex((g) => g.id > after);
			const start = from < 0 ? all.length : from;
			const groups = all.slice(start, start + size);
			return {
				groups,
				next: start + size < all.length ? (groups.at(-1)?.id ?? null) : null,
				total: after === null ? all.length : null,
			};
		},
		*duplicateAll(scope): Generator<DuplicateCsvRow> {
			for (const g of GROUPS[scope])
				for (const [position, item] of g.items.entries())
					yield {
						scope,
						group: g.id,
						size: g.size,
						members: g.members,
						position,
						side: item.side,
						name: item.name,
						folder: item.folder,
					};
		},
	};
}

type Say = (event: string, fields?: Record<string, unknown>) => void;

/** The worker's `duplicates` mode. Returns the exit code. */
export function playDuplicates(
	input: Record<string, unknown>,
	job: string,
	say: Say,
	now: number,
): number {
	const result = (value: unknown) => {
		writeFileSync(join(job, "result.json"), JSON.stringify(value));
		say("done", { result: "result.json" });
		return 0;
	};
	const fail = (code: string) => {
		say("error", { code, detail: "" });
		return 1;
	};
	say("stage", { name: "immich_check" });
	say("stage", { name: "immich" });
	switch (input.action) {
		case "check": {
			const counts = {
				files: 40,
				have: mockDuplicateQuirks.have,
				neo: mockDuplicateQuirks.have - mockDuplicateQuirks.other,
				other: mockDuplicateQuirks.other,
				unclassified: 0,
				duplicateGroups: 2,
				duplicateAssets: 5,
				seconds: 1,
			};
			state.immich = { checkedAt: now, ...counts };
			return result(counts);
		}
		case "stack": {
			if (mockDuplicateQuirks.stale || input.builtAt !== MOCK_BUILT_AT)
				return fail("plan_stale");
			const total = GROUPS.icloud.length;
			const stacked = Math.min(mockDuplicateQuirks.stackable, total);
			const counts = {
				groups: total,
				stacked,
				assets: stacked * 3,
				alreadyStacked: 0,
				undecided: 0,
				notInImmich: total - stacked,
				tooMany: 0,
				refused: 0,
			};
			state.runs.unshift({
				id: String(input.runId),
				at: now,
				finishedAt: now,
				state: "done",
				undone: false,
				counts,
			});
			return result({ ...counts, seconds: 1 });
		}
		case "unstack": {
			const run = state.runs.find((r) => r.id === input.runId);
			if (!run) return fail("internal");
			const unstacked = run.counts.stacked ?? 0;
			if (mockDuplicateQuirks.journalDamaged) {
				run.state = "damaged";
				return result({
					unstacked,
					left: 0,
					gone: 0,
					already: 0,
					unknown: 0,
					journalDamaged: true,
					seconds: 1,
				});
			}
			if (mockDuplicateQuirks.unknown)
				return result({
					unstacked,
					left: 0,
					gone: 0,
					already: 0,
					unknown: 1,
					journalDamaged: false,
					seconds: 1,
				});
			run.undone = true;
			run.state = "undone";
			return result({
				unstacked,
				left: 0,
				gone: 0,
				already: 0,
				unknown: 0,
				journalDamaged: false,
				seconds: 1,
			});
		}
		default:
			return fail("internal");
	}
}
