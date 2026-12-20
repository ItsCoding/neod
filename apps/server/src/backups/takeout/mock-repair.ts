import { createHash, randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	DEFAULT_PLAN_OPTIONS,
	TAKEOUT_PLAN_PAGE,
	type TakeoutApplySummary,
	type TakeoutPlanCounts,
	type TakeoutPlanOptions,
	type TakeoutPlanRow,
	type TakeoutPlanSummary,
} from "@neo/shared";
import type { IndexReader } from "./index-reader.js";
import { resetMockDuplicates } from "./mock-duplicates.js";

// The mock host's repair: the preview, the apply and the undo play over memory (the mock has no index to write). The rows are
// fixed names of a made-up library; the numbers follow the options so that the page shows what it would.

interface MockRepair {
	plan: TakeoutPlanSummary | null;
	applies: TakeoutApplySummary[];
}

const state: MockRepair = { plan: null, applies: [] };

/**
 * What the real worker does that the mock has no log for (tests set them): the undo log is damaged, or the repair changed Immich (so
 * that taking back the files alone leaves the repair `undoing`).
 */
export const mockRepairQuirks = {
	journalDamaged: false,
	immichRecords: false,
	/** How many photos Immich has not shown the new date of after the Immich step. */
	immichPending: 0,
};

export const resetMockRepair = () => {
	resetMockDuplicates();
	state.plan = null;
	state.applies = [];
	mockRepairQuirks.journalDamaged = false;
	mockRepairQuirks.immichRecords = false;
	mockRepairQuirks.immichPending = 0;
};

const ICLOUD_ROWS = 45;
const GOOGLE_ROWS = 15;

const rowsOf = (options: TakeoutPlanOptions): TakeoutPlanRow[] => {
	const rows: TakeoutPlanRow[] = [];
	for (let i = 0; i < ICLOUD_ROWS; i += 1)
		rows.push({
			seq: rows.length,
			kind: "icloud",
			name: `IMG_${String(1000 + i)}.HEIC`,
			oldDate: Date.UTC(2020, 0, 1 + i),
			date: options.dates ? Date.UTC(2019, 5, 1 + i) : null,
			confidence: i % 5 === 0 ? "medium" : "high",
			source: "json",
			place: options.places && i % 3 === 0,
			description: options.descriptions && i % 4 === 0,
			favorite: options.favourites && i % 7 === 0,
			archived: false,
			albums: options.albums && i % 6 === 0 ? ["Summer 2019"] : [],
		});
	if (options.googleOnly)
		for (let i = 0; i < GOOGLE_ROWS; i += 1)
			rows.push({
				seq: rows.length,
				kind: "google",
				name: `PXL_${String(2000 + i)}.jpg`,
				oldDate: null,
				date: Date.UTC(2018, 2, 1 + i),
				confidence: "high",
				source: "json",
				place: false,
				description: false,
				favorite: false,
				archived: i % 10 === 0,
				albums: [],
			});
	return rows;
};

const countsOf = (rows: TakeoutPlanRow[]): TakeoutPlanCounts => {
	const dated = rows.filter((r) => r.kind === "icloud" && r.date !== null);
	return {
		dates: {
			high: dated.filter((r) => r.confidence === "high").length,
			medium: dated.filter((r) => r.confidence === "medium").length,
			low: 0,
		},
		places: rows.filter((r) => r.place).length,
		descriptions: rows.filter((r) => r.description).length,
		favourites: rows.filter((r) => r.favorite).length,
		albums: rows.some((r) => r.albums.length > 0) ? 1 : 0,
		memberships: rows.filter((r) => r.albums.length > 0).length,
		googleOnly: {
			items: rows.filter((r) => r.kind === "google").length,
			bytes: rows.filter((r) => r.kind === "google").length * 2_000_000,
			archived: rows.filter((r) => r.kind === "google" && r.archived).length,
		},
		skipped: { xmp: 0, trashed: 0, undated: 0, lowDate: 0 },
	};
};

let rows: TakeoutPlanRow[] = [];
/** A preview made now is of the report that is read first after it (the mock has no index to say which one it read). */
const UNSET = -1;

/** The part of the mock's index reader that is the repair's; `at` is the report's. */
export function mockRepairReader(
	at: number,
): Pick<IndexReader, "latestPlan" | "planRows" | "applies"> {
	if (state.plan && state.plan.auditAt === UNSET) state.plan.auditAt = at;
	return {
		latestPlan: () => (state.plan ? withLeft(state.plan) : null),
		planRows: (_planId, kind, after, limit) => {
			const all = rows.filter((r) => !kind || r.kind === kind);
			const from = after === null ? 0 : all.findIndex((r) => r.seq > after);
			const start = from < 0 ? all.length : from;
			const size = Math.min(limit, TAKEOUT_PLAN_PAGE);
			const page = all.slice(start, start + size);
			return {
				rows: page,
				next: start + size < all.length ? (page.at(-1)?.seq ?? null) : null,
			};
		},
		applies: () => state.applies.map((a) => ({ ...a })),
	};
}

/** What no repair that is not taken back has done of the preview (the mock's repairs do the first rows). */
function withLeft(plan: TakeoutPlanSummary): TakeoutPlanSummary {
	const covered = Math.max(
		0,
		...state.applies
			.filter((a) => a.planId === plan.id && !a.undone)
			.map((a) => a.rows.files ?? 0),
	);
	const first = Math.min(20, plan.rows);
	return {
		...plan,
		left: plan.rows - Math.min(plan.rows, covered),
		leftFirst: first - Math.min(first, covered),
	};
}

type Say = (event: string, fields?: Record<string, unknown>) => void;

/** The worker's repair modes. Returns the exit code. */
export function playRepair(
	input: Record<string, unknown>,
	job: string,
	say: Say,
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
	const apply = state.applies.find((a) => a.id === input.applyId);
	switch (input.mode) {
		case "plan": {
			say("stage", { name: "plan" });
			const options = {
				...DEFAULT_PLAN_OPTIONS,
				...((input.options as Partial<TakeoutPlanOptions>) ?? {}),
			};
			rows = rowsOf(options);
			const counts = countsOf(rows);
			const id = randomBytes(10).toString("hex");
			const auditAt = UNSET;
			state.plan = {
				id,
				at: Number(input.now) || Date.now(),
				auditAt,
				options,
				rows: rows.length,
				digest: createHash("sha256")
					.update(JSON.stringify([id, options]))
					.digest("hex"),
				counts,
				left: rows.length,
				leftFirst: Math.min(20, rows.length),
			};
			return result({
				planId: id,
				digest: state.plan.digest,
				rows: rows.length,
				counts,
				auditAt: 0,
				seconds: 1,
			});
		}
		case "apply-files": {
			if (!state.plan || state.plan.id !== input.planId)
				return fail("plan_stale");
			if (state.plan.digest !== input.digest) return fail("plan_stale");
			say("stage", { name: "files" });
			const done =
				input.first20 === true ? Math.min(20, rows.length) : rows.length;
			const id = String(input.applyId);
			if (!apply)
				state.applies.unshift({
					id,
					planId: state.plan.id,
					at: Number(input.now) || Date.now(),
					finishedAt: null,
					first20: input.first20 === true,
					state: "files",
					undone: false,
					rows: { files: done },
					files: { written: done },
					immich: {},
					skipped: {},
					pending: 0,
					undoable: false,
				});
			const mine = state.applies.find((a) => a.id === id);
			if (mine && input.final === true) {
				mine.state = "done";
				mine.finishedAt = Number(input.now) || Date.now();
			}
			markUndoable();
			return result({
				applyId: id,
				planned: done,
				total: done,
				unchanged: 0,
				written: done,
				links: 0,
				copies: 0,
				bytes: 0,
				skipped: {},
				seconds: 1,
			});
		}
		case "immich": {
			say("stage", { name: "immich_check" });
			say("stage", { name: "immich" });
			const pending = Math.min(
				mockRepairQuirks.immichPending,
				apply?.rows.files ?? 0,
			);
			if (apply) {
				apply.state = "done";
				apply.finishedAt = Number(input.now) || Date.now();
				apply.immich = { applied: (apply.rows.files ?? 0) - pending };
				apply.pending = pending;
			}
			say("stage", { name: "check" });
			return result({
				rows: apply?.rows.files ?? 0,
				refreshed: 0,
				favourites: 0,
				albumsMade: 0,
				albumed: 0,
				archived: 0,
				applied: (apply?.rows.files ?? 0) - pending,
				pending,
				notImported: 0,
				seconds: 1,
			});
		}
		case "close": {
			// closing a damaged repair: no file is touched, the repair counts as undone
			if (apply && !apply.undone) {
				if (apply.state !== "damaged") return fail("plan_stale");
				apply.undone = true;
				apply.state = "closed";
				apply.finishedAt = apply.finishedAt ?? apply.at;
				markUndoable();
			}
			return result({ applyId: input.applyId, closed: true, seconds: 1 });
		}
		case "undo-files": {
			say("stage", { name: "undo" });
			// the file step makes the repair `undoing` first; only the end of the undo makes it undone (or damaged)
			if (apply && !apply.undone) apply.state = "undoing";
			const damaged = mockRepairQuirks.journalDamaged;
			if (apply && !apply.undone && damaged) apply.state = "damaged";
			const waits =
				input.markUndone === true &&
				!damaged &&
				input.ignoreImmich !== true &&
				mockRepairQuirks.immichRecords;
			if (apply && input.markUndone === true && !damaged && !waits) undo(apply);
			return result({
				applyId: input.applyId,
				restored: apply?.rows.files ?? 0,
				already: 0,
				left: 0,
				damaged: 0,
				restored_overrides: 0,
				journalDamaged: damaged,
				immichPending: waits,
				seconds: 1,
			});
		}
		case "immich-undo": {
			say("stage", { name: "immich_check" });
			say("stage", { name: "immich" });
			if (
				apply &&
				!mockRepairQuirks.journalDamaged &&
				apply.state !== "damaged"
			)
				undo(apply);
			return result({
				applyId: input.applyId,
				unfavourited: 0,
				removed: 0,
				albumsDeleted: 0,
				restored: 0,
				refreshed: 0,
				left: 0,
				gone: 0,
				journalDamaged: mockRepairQuirks.journalDamaged,
				seconds: 1,
			});
		}
		default:
			return fail("internal");
	}
}

function undo(apply: TakeoutApplySummary): void {
	apply.undone = true;
	apply.state = "undone";
	apply.finishedAt = apply.finishedAt ?? apply.at;
	markUndoable();
}

/** The newest repair that is not undone is the one that can be taken back. */
function markUndoable(): void {
	state.applies.sort((a, b) => b.at - a.at);
	let newest = true;
	for (const apply of state.applies) {
		apply.undoable = !apply.undone && newest;
		if (!apply.undone) newest = false;
	}
}
