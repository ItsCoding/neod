import {
	MemoryCheckItem,
	MemoryId,
	MemoryMap,
	MemoryMapFilter,
	MemoryPageChange,
	MemoryPageSettings,
	MemoryPageSummary,
	MemoryPageView,
	MemoryRun,
	MemoryRunNow,
	MemorySectionIds,
	MemoryWritingStatus,
	NeoError,
	NoteId,
} from "@neo/shared";
import { z } from "zod";
import type { Context } from "../context.js";
import { pagesSpend } from "../memory/pages/cost.js";
import { readRuns } from "../memory/pages/curator.js";
import {
	readPageSettings,
	writePageSettings,
} from "../memory/pages/settings.js";
import { consumeConfirmation, router } from "../trpc.js";
import type { audit, memoryOf, panelOnly } from "./memory.js";

// Memory's pages, their writing and the map, as the app asks for them. All of it is the owner's alone: every procedure is
// built on the one the Memory router gives (no token session), and none is one a computer or a guest reaches. Changes are
// audited by id, never by a word.

const Page = z.strictObject({ page: MemoryId });
const Paragraph = z.strictObject({ paragraph: MemoryId });
/** How many nights the list of runs shows. */
const RUNS = 60;

interface Gate {
	owner: typeof panelOnly;
	memoryOf: typeof memoryOf;
	audit: typeof audit;
}

export function memoryPagesRoutes({ owner, memoryOf, audit }: Gate) {
	/** Null while Notes is off: then there are no pages. */
	const partsOf = (ctx: Context) => memoryOf(ctx).pages;

	/** The page a paragraph is on, as it is shown, after it changed. */
	const shown = (ctx: Context, page: string) => {
		const view = partsOf(ctx)?.views.view(page);
		if (!view) throw new NeoError("NOT_FOUND", "No such page");
		return view;
	};

	/** The page of a paragraph, after what its note shows of the owner's hand was noted. */
	const onPage = (ctx: Context, paragraph: string) => {
		const parts = partsOf(ctx);
		const page = parts?.pages.pageOf(paragraph);
		if (!parts || !page) throw new NeoError("NOT_FOUND", "No such paragraph");
		parts.observe(page);
		return { parts, page };
	};

	return {
		pages: router({
			section: owner
				.output(MemorySectionIds.nullable())
				.query(({ ctx }) => partsOf(ctx)?.section.ids() ?? null),
			list: owner
				.input(z.strictObject({ project: MemoryId.optional() }))
				.output(z.array(MemoryPageSummary))
				.query(({ ctx, input }) => partsOf(ctx)?.section.list(input) ?? []),
			get: owner
				.input(z.union([Page, z.strictObject({ note: NoteId })]))
				.output(MemoryPageView.nullable())
				.query(({ ctx, input }) => {
					const views = partsOf(ctx)?.views;
					if (!views) return null;
					return "page" in input
						? views.view(input.page)
						: views.ofNote(input.note);
				}),
			history: owner
				.input(Page)
				.output(z.array(MemoryPageChange))
				.query(
					({ ctx, input }) => partsOf(ctx)?.views.history(input.page) ?? [],
				),
			restoreVersion: owner
				.input(Paragraph.extend({ n: z.number().int().min(1) }))
				.output(MemoryPageView)
				.mutation(({ ctx, input }) => {
					const { parts } = onPage(ctx, input.paragraph);
					if (parts.pages.offByOwner(input.paragraph))
						throw new NeoError(
							"INVALID",
							"You took this paragraph off the page: use Show again.",
						);
					const page = parts.pages.restoreVersion(input.paragraph, input.n);
					if (!page) throw new NeoError("NOT_FOUND", "No such wording");
					parts.sync(page);
					audit(ctx, "memory.pages.restore", input.paragraph);
					return shown(ctx, page);
				}),
			// the one way back for what the owner took off
			showAgain: owner
				.input(Paragraph)
				.output(MemoryPageView)
				.mutation(({ ctx, input }) => {
					const { parts } = onPage(ctx, input.paragraph);
					const page = parts.pages.showAgain(input.paragraph);
					if (!page) throw new NeoError("NOT_FOUND", "No such paragraph");
					parts.sync(page);
					audit(ctx, "memory.pages.show", input.paragraph);
					return shown(ctx, page);
				}),
			// "Delete" in the history: off the page, and not written again
			remove: owner
				.input(Paragraph)
				.output(MemoryPageView)
				.mutation(({ ctx, input }) => {
					const { parts, page } = onPage(ctx, input.paragraph);
					parts.pages.takeOff(input.paragraph);
					parts.sync(page);
					audit(ctx, "memory.pages.remove", input.paragraph);
					return shown(ctx, page);
				}),
		}),

		writing: router({
			get: owner.output(MemoryPageSettings).query(({ ctx }) => {
				memoryOf(ctx);
				return readPageSettings(ctx.deps.db);
			}),
			// what sends more to Anthropic asks for the password: switching on, a higher limit, the owner's own paragraphs
			set: owner
				.input(MemoryPageSettings)
				.output(MemoryPageSettings)
				.mutation(async ({ ctx, input }) => {
					const parts = partsOf(ctx);
					if (input.on && !parts)
						throw new NeoError("UNAVAILABLE", "Notes is switched off");
					const have = readPageSettings(ctx.deps.db);
					if (
						(input.on && !have.on) ||
						input.limitUsd > have.limitUsd ||
						(input.on && input.checkMine && !have.checkMine)
					)
						consumeConfirmation(ctx);
					writePageSettings(ctx.deps.db, input, ctx.deps.clock());
					audit(ctx, "memory.writing.set", input.on ? "on" : "off");
					if (!input.on) await parts?.curator?.stop();
					return readPageSettings(ctx.deps.db);
				}),
			status: owner.output(MemoryWritingStatus).query(({ ctx }) => {
				const parts = partsOf(ctx);
				const spend = pagesSpend(ctx.deps.db, ctx.deps.clock());
				return {
					available: parts?.curator !== undefined,
					keyed: parts?.keyed() ?? false,
					last: readRuns(ctx.deps.db, 1)[0] ?? null,
					mayBeStoredUntil: parts?.curator?.mayBeStoredUntil() ?? null,
					spentMicros: spend.thisMonth,
					lastMonthMicros: spend.lastMonth,
					limitMicros: Math.round(
						readPageSettings(ctx.deps.db).limitUsd * 1_000_000,
					),
					resetsAt: spend.resetsAt,
				};
			}),
			runNow: owner
				.output(z.strictObject({ result: MemoryRunNow }))
				.mutation(async ({ ctx }) => {
					const result = (await partsOf(ctx)?.curator?.runNow()) ?? "off";
					audit(ctx, "memory.writing.run", result);
					return { result };
				}),
			runs: owner.output(z.array(MemoryRun)).query(({ ctx }) => {
				memoryOf(ctx);
				return readRuns(ctx.deps.db, RUNS);
			}),
		}),

		check: router({
			list: owner
				.output(z.array(MemoryCheckItem))
				.query(({ ctx }) => partsOf(ctx)?.weekly.list() ?? []),
			dismiss: owner
				.input(z.strictObject({ id: MemoryId }))
				.mutation(({ ctx, input }) => {
					if (!partsOf(ctx)?.weekly.dismiss(input.id))
						throw new NeoError("NOT_FOUND", "No such item");
					audit(ctx, "memory.check.dismiss", input.id);
				}),
			/** "My sentence is right": not asked again for this sentence and this fact. */
			right: owner
				.input(z.strictObject({ id: MemoryId }))
				.mutation(({ ctx, input }) => {
					if (!partsOf(ctx)?.flags.right(input.id))
						throw new NeoError("NOT_FOUND", "No such item");
					audit(ctx, "memory.check.right", input.id);
				}),
		}),

		// the input holds ids and flags only, so it may travel in an address
		map: owner
			.input(MemoryMapFilter)
			.output(MemoryMap)
			.query(({ ctx, input }) => memoryOf(ctx).map.memoryMap(input)),
	};
}
