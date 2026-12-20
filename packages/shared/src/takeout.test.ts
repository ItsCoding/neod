import { describe, expect, test } from "vitest";
import {
	DEFAULT_PLAN_OPTIONS,
	emptyTakeoutCounts,
	REFUSAL_TEXT,
	RefusalReason,
	TAKEOUT_DUPLICATE_PAGE,
	TAKEOUT_ERROR_TEXT,
	TAKEOUT_LIMITS,
	TAKEOUT_LOCAL_ROOT,
	TAKEOUT_REPORT_CATEGORIES,
	TakeoutApplyInput,
	TakeoutApplySummary,
	TakeoutAuditSummary,
	TakeoutCounts,
	TakeoutDuplicateGroup,
	TakeoutDuplicateGroupsInput,
	TakeoutDuplicateScope,
	TakeoutErrorCode,
	TakeoutFoldersInput,
	TakeoutImmichConnectInput,
	TakeoutJobKind,
	TakeoutLocation,
	TakeoutPart,
	TakeoutPlanMakeInput,
	TakeoutPlanRow,
	TakeoutPlanRowsInput,
	TakeoutPlanSummary,
	TakeoutRecheckInput,
	TakeoutReportRow,
	TakeoutReportRowsInput,
	TakeoutSetFoldersInput,
	TakeoutSettings,
	TakeoutStackInput,
	TakeoutStackRun,
	TakeoutSurvey,
	TakeoutUndoInput,
	TakeoutUnstackInput,
	TakeoutView,
} from "./takeout.js";

describe("the Takeout contract", () => {
	test("every error code and every refusal has a text, without a trailing space", () => {
		for (const code of TakeoutErrorCode.options)
			expect(TAKEOUT_ERROR_TEXT[code], code).toMatch(/\S.*[.?]$/);
		for (const reason of RefusalReason.options)
			expect(REFUSAL_TEXT[reason], reason).toMatch(/\S/);
		expect(Object.keys(TAKEOUT_ERROR_TEXT).sort()).toEqual(
			[...TakeoutErrorCode.options].sort(),
		);
	});

	test("the texts of the owner-facing errors are the spec's", () => {
		// review m-5: the texts say what is true of the state they are shown in
		expect(TAKEOUT_ERROR_TEXT.immich_other).toMatch(/Immich was not changed/);
		expect(TAKEOUT_ERROR_TEXT.immich_other).toMatch(/user/);
		expect(TAKEOUT_ERROR_TEXT.immich_other).not.toMatch(/nothing was changed/);
		expect(TAKEOUT_ERROR_TEXT.journal_damaged).toMatch(/close it/);
		// M4 review m-7: a stacking run is not a repair and cannot be closed
		expect(TAKEOUT_ERROR_TEXT.stack_record_damaged).toMatch(/stacking run/);
		expect(TAKEOUT_ERROR_TEXT.stack_undecided).toMatch(
			/not marked taken apart/,
		);
		expect(TAKEOUT_ERROR_TEXT.stack_record_damaged).not.toMatch(
			/close|repair/i,
		);
		expect(TAKEOUT_ERROR_TEXT.journal_refused).toMatch(
			/cannot be gone on with/,
		);
		expect(TAKEOUT_ERROR_TEXT.source_empty).toBe(
			"This folder holds no Takeout parts (.zip or .tgz) and no unpacked Takeout folder.",
		);
		expect(TAKEOUT_ERROR_TEXT.icloud_busy).toBe(
			"iCloud is being copied. Try again when it is done.",
		);
		expect(TAKEOUT_ERROR_TEXT.plan_stale).toBe(
			"The archives changed since this preview. Make a new preview.",
		);
		for (const text of Object.values(TAKEOUT_ERROR_TEXT))
			expect(text).not.toContain("!");
	});

	test("folders are plain: no parent, no leading slash, no control characters, not long", () => {
		const ok = { share: null, folder: "Takeout 2026" };
		expect(TakeoutLocation.safeParse(ok).success).toBe(true);
		for (const folder of [
			"..",
			"a/../b",
			"/abs",
			"a//b",
			"a\u0000b",
			"a\nb",
			"x".repeat(101),
			"",
			".hidden",
			"a/b/c/d/e/f/g/h/i",
		])
			expect(
				TakeoutLocation.safeParse({ share: null, folder }).success,
				JSON.stringify(folder),
			).toBe(false);
		// a name of 255 bytes is the file system's limit; the field's own limit is lower
		expect(
			TakeoutLocation.safeParse({ share: null, folder: "é".repeat(60) })
				.success,
		).toBe(true);
		expect(
			TakeoutFoldersInput.safeParse({ share: null, folder: "" }).success,
		).toBe(true);
		expect(
			TakeoutSetFoldersInput.safeParse({ source: ok, archive: ok, extra: 1 })
				.success,
		).toBe(false);
	});

	test("a view without settings parses, and so does one with counts", () => {
		const view = {
			available: true,
			reason: null,
			settings: null,
			archivePath: null,
			disk: null,
			survey: null,
			lastImport: null,
			active: null,
			audit: null,
			auditFailed: null,
			auditStale: false,
			plan: null,
			planFailed: null,
			applies: [],
			repairBlocked: null,
			immich: { connected: false, container: null, source: null, own: false },
		};
		expect(TakeoutView.parse(view)).toEqual(view);
		const counts = {
			...emptyTakeoutCounts(),
			files: 3,
			refused: { name: 2 },
		};
		expect(TakeoutCounts.parse(counts)).toEqual(counts);
		expect(
			TakeoutCounts.safeParse({ ...counts, refused: { nope: 1 } }).success,
		).toBe(false);
	});

	test("settings and a survey round trip", () => {
		const settings = {
			source: { share: "nas", folder: "Takeout" },
			archive: { share: null, folder: "photos" },
			archiveId: "0123456789abcdef0123",
			immich: null,
		};
		expect(TakeoutSettings.parse(settings)).toEqual(settings);
		expect(
			TakeoutSettings.safeParse({ ...settings, archiveId: "../x" }).success,
		).toBe(false);
		const part = {
			name: "takeout-20261220T101500Z-001.zip",
			size: 10,
			exportId: "20261220T101500Z",
			number: 1,
			type: "zip",
			status: "new",
			photosEntries: 5,
			photosBytes: 9,
		};
		expect(TakeoutPart.parse(part)).toEqual(part);
		const survey = {
			at: 1,
			parts: [part],
			missing: [{ exportId: "20261220T101500Z", numbers: [4] }],
			unpacked: false,
			estimateBytes: null,
			skippedLinks: 0,
			capped: false,
			otherFiles: 0,
		};
		expect(TakeoutSurvey.parse(survey)).toEqual(survey);
		expect(TAKEOUT_LOCAL_ROOT).toBe("/srv/takeout");
	});

	test("the limits are the spec's", () => {
		expect(TAKEOUT_LIMITS.nameBytes).toBe(1024);
		expect(TAKEOUT_LIMITS.componentBytes).toBe(255);
		expect(TAKEOUT_LIMITS.depth).toBe(12);
		expect(TAKEOUT_LIMITS.jsonBytes).toBe(1_048_576);
		expect(TAKEOUT_LIMITS.mediaBytes).toBe(64 * 2 ** 30);
		expect(TAKEOUT_LIMITS.entriesPerPart).toBe(1_000_000);
		expect(TAKEOUT_LIMITS.entriesPerImport).toBe(5_000_000);
		expect(TAKEOUT_LIMITS.ratio).toBe(100);
	});
});

describe("the report contract", () => {
	test("the audit summary says what was read of iCloud", () => {
		for (const icloud of ["ok", "none", "absent", "other", "unreadable"])
			expect(
				TakeoutAuditSummary.parse({
					at: 1,
					icloud,
					copying: false,
					zoneFallback: false,
				}),
			).toBeTruthy();
		expect(() =>
			TakeoutAuditSummary.parse({
				at: 1,
				icloud: true,
				copying: false,
				zoneFallback: false,
			}),
		).toThrow();
		expect(() =>
			TakeoutAuditSummary.parse({
				at: 1,
				icloud: "ok",
				copying: false,
				zoneFallback: false,
				name: "x",
			}),
		).toThrow();
	});

	test("a page is at most 50 rows, by a list of the report, with a filter that is one", () => {
		expect(TakeoutReportRowsInput.parse({ category: "both" })).toEqual({
			category: "both",
			filter: {},
			after: null,
			limit: 50,
		});
		for (const category of TAKEOUT_REPORT_CATEGORIES)
			expect(TakeoutReportRowsInput.parse({ category })).toBeTruthy();
		for (const bad of [
			{ category: "all" },
			{ category: "both", limit: 51 },
			{ category: "both", filter: { year: 99 } },
			{ category: "both", filter: { confidence: "sure" } },
			{ category: "both", after: { sort: 1 } },
		])
			expect(() => TakeoutReportRowsInput.parse(bad)).toThrow();
	});

	test("a row has dates in milliseconds and no other key", () => {
		const row = {
			id: 1,
			name: "IMG_1.jpg",
			folder: null,
			icloudDate: 1,
			bestDate: null,
			source: null,
			confidence: "low",
			rule: 4,
			kind: "video",
			year: 2020,
			extra: null,
		};
		expect(TakeoutReportRow.parse(row)).toEqual(row);
		expect(() => TakeoutReportRow.parse({ ...row, path: "/x" })).toThrow();
		expect(() => TakeoutReportRow.parse({ ...row, rule: 6 })).toThrow();
		expect(TakeoutReportRow.parse({ ...row, rule: 5 }).rule).toBe(5);
	});

	// ---- the repair ----

	const ID = "0123456789abcdef0123";
	const DIGEST = "a".repeat(64);

	test("the preview's defaults are the owner's decision D6: low confidence, Google's date and Google-only items are off", () => {
		expect(DEFAULT_PLAN_OPTIONS).toEqual({
			dates: true,
			places: true,
			descriptions: true,
			favourites: true,
			albums: true,
			lowConfidence: false,
			preferGoogle: false,
			googleOnly: false,
		});
		expect(TakeoutPlanMakeInput.parse({}).options).toEqual(
			DEFAULT_PLAN_OPTIONS,
		);
		expect(() =>
			TakeoutPlanMakeInput.parse({ options: { dates: "yes" } }),
		).toThrow();
		expect(() =>
			TakeoutPlanMakeInput.parse({
				options: { ...DEFAULT_PLAN_OPTIONS, extra: true },
			}),
		).toThrow();
	});

	test("what apply and undo take is an id and the digest the owner saw, nothing else", () => {
		const input = { planId: ID, digest: DIGEST, first20: true };
		expect(TakeoutApplyInput.parse(input)).toEqual(input);
		for (const bad of [
			{ ...input, planId: "../x" },
			{ ...input, digest: "abc" },
			{ ...input, first20: undefined },
			{ ...input, path: "/etc" },
		])
			expect(() => TakeoutApplyInput.parse(bad)).toThrow();
		expect(TakeoutUndoInput.parse({ applyId: ID })).toEqual({
			applyId: ID,
			withoutImmich: false,
			close: false,
		});
		expect(TakeoutUndoInput.parse({ applyId: ID, close: true }).close).toBe(
			true,
		);
		expect(() =>
			TakeoutUndoInput.parse({ applyId: ID, close: "yes" }),
		).toThrow();
		expect(
			TakeoutUndoInput.parse({ applyId: ID, withoutImmich: true })
				.withoutImmich,
		).toBe(true);
		expect(() => TakeoutUndoInput.parse({ applyId: "x" })).toThrow();
		expect(TakeoutRecheckInput.parse({ applyId: ID })).toEqual({ applyId: ID });
		expect(() => TakeoutRecheckInput.parse({ applyId: "x" })).toThrow();
		expect(() =>
			TakeoutRecheckInput.parse({ applyId: ID, planId: ID }),
		).toThrow();
	});

	test("the Immich connection of the repair is a container, a port and a key, and nothing else", () => {
		const input = {
			container: "immich-server-1",
			port: 2283,
			library: "",
			key: "k",
		};
		expect(TakeoutImmichConnectInput.parse(input)).toEqual(input);
		for (const bad of [
			{ ...input, key: "" },
			{ ...input, key: "k".repeat(513) },
			{ ...input, container: "../x" },
			{ ...input, port: 0 },
			{ ...input, port: 70_000 },
			{ ...input, extra: 1 },
		])
			expect(() => TakeoutImmichConnectInput.parse(bad)).toThrow();
	});

	test("a preview and a repair hold counts, ids and times; a row holds the names", () => {
		const counts = {
			dates: { high: 1, medium: 2, low: 3 },
			places: 4,
			descriptions: 5,
			favourites: 6,
			albums: 7,
			memberships: 8,
			googleOnly: { items: 9, bytes: 10, archived: 1 },
			skipped: { xmp: 0, trashed: 1, undated: 2, lowDate: 3 },
		};
		const plan = {
			id: ID,
			at: 1,
			auditAt: 2,
			options: DEFAULT_PLAN_OPTIONS,
			rows: 5,
			digest: DIGEST,
			counts,
			left: 5,
			leftFirst: 5,
		};
		expect(TakeoutPlanSummary.parse(plan)).toEqual(plan);
		expect(() => TakeoutPlanSummary.parse({ ...plan, name: "x" })).toThrow();
		expect(() => TakeoutPlanSummary.parse({ ...plan, left: -1 })).toThrow();
		const apply = {
			id: ID,
			planId: ID,
			at: 1,
			finishedAt: null,
			first20: false,
			state: "files",
			undone: false,
			rows: { files: 3 },
			files: { written: 3 },
			immich: {},
			skipped: { xmp_changed: 1 },
			pending: 0,
			undoable: true,
		};
		expect(TakeoutApplySummary.parse(apply)).toEqual(apply);
		expect(() =>
			TakeoutApplySummary.parse({ ...apply, state: "weird" }),
		).toThrow();
		expect(
			TakeoutApplySummary.parse({ ...apply, state: "undoing" }).state,
		).toBe("undoing");
		for (const state of ["damaged", "closed"])
			expect(TakeoutApplySummary.parse({ ...apply, state }).state).toBe(state);
		const row = {
			seq: 0,
			kind: "icloud",
			name: "IMG_1.HEIC",
			oldDate: 1,
			date: 2,
			confidence: "high",
			source: "json",
			place: true,
			description: false,
			favorite: false,
			archived: false,
			albums: ["Summer"],
		};
		expect(TakeoutPlanRow.parse(row)).toEqual(row);
		expect(() => TakeoutPlanRow.parse({ ...row, path: "/x" })).toThrow();
		expect(TakeoutPlanRowsInput.parse({ planId: ID })).toEqual({
			planId: ID,
			after: null,
			limit: 50,
		});
		expect(() =>
			TakeoutPlanRowsInput.parse({ planId: ID, limit: 51 }),
		).toThrow();
	});
});

describe("the duplicates contract", () => {
	test("a page is of one list, at most 50 groups, from the group after another", () => {
		expect(TakeoutDuplicateGroupsInput.parse({ scope: "icloud" })).toEqual({
			scope: "icloud",
			after: null,
			limit: TAKEOUT_DUPLICATE_PAGE,
		});
		for (const scope of TakeoutDuplicateScope.options)
			expect(TakeoutDuplicateGroupsInput.parse({ scope, after: 3 }).after).toBe(
				3,
			);
		for (const bad of [
			{ scope: "all" },
			{ scope: "takeout", limit: TAKEOUT_DUPLICATE_PAGE + 1 },
			{ scope: "takeout", limit: 0 },
			{ scope: "takeout", after: -1 },
			{ scope: "takeout", extra: 1 },
		])
			expect(() => TakeoutDuplicateGroupsInput.parse(bad)).toThrow();
	});

	test("stacking is of the groups of one report; taking apart names a run by its id", () => {
		expect(TakeoutStackInput.parse({ builtAt: 1 })).toEqual({ builtAt: 1 });
		for (const bad of [{}, { builtAt: -1 }, { builtAt: 1, force: true }])
			expect(() => TakeoutStackInput.parse(bad)).toThrow();
		expect(TakeoutUnstackInput.parse({ runId: "a".repeat(20) })).toBeTruthy();
		for (const runId of ["", "../x", "a".repeat(19), "A".repeat(20)])
			expect(() => TakeoutUnstackInput.parse({ runId })).toThrow();
	});

	test("a group holds at most 50 files of a side that is one, and a run only the states the worker writes", () => {
		const item = { side: "icloud", name: "x", folder: null };
		expect(
			TakeoutDuplicateGroup.parse({
				id: 1,
				size: null,
				members: 2,
				items: [item],
			}),
		).toBeTruthy();
		expect(() =>
			TakeoutDuplicateGroup.parse({
				id: 1,
				size: 1,
				members: 99,
				items: Array.from({ length: 51 }, () => item),
			}),
		).toThrow();
		expect(() =>
			TakeoutDuplicateGroup.parse({
				id: 1,
				size: 1,
				members: 2,
				items: [{ ...item, side: "dropbox" }],
			}),
		).toThrow();
		expect(() =>
			TakeoutStackRun.parse({
				id: "a".repeat(20),
				at: 1,
				finishedAt: null,
				state: "exploded",
				undone: false,
				counts: {},
			}),
		).toThrow();
	});

	test("a close and a duplicates job are Google Photos jobs the page knows", () => {
		for (const kind of ["close", "duplicates"])
			expect(TakeoutJobKind.safeParse(kind).success, kind).toBe(true);
	});
});
