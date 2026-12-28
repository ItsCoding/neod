import { MEMORY_PARAGRAPHS_PER_ANSWER, MemoryId, NeoError } from "@neo/shared";
import { z } from "zod";
import type {
	PageAssist,
	PagePlan,
	PageWrite,
} from "../../memory/pages/assist.js";
import { ToolFailure, type ToolModule } from "../registry.js";

// The Assistant and Memory's pages: it reads them, and on the owner's click writes or takes one away. Writing and deleting
// always ask, one page a card: the card is composed by neod from what it holds (lines added and removed), and only what it
// showed is done. The names start with "memory_", so no API token and no run but the owner's own has them.

const Id = z.string().min(1).max(100);
const Write = z.strictObject({
	page: Id.optional(),
	title: z.string().min(1).max(200).optional(),
	project: MemoryId.optional(),
	paragraphs: z
		.array(
			z.strictObject({
				text: z.string().min(1).max(4000),
				facts: z.array(Id).min(1).max(20),
				replaces: Id.optional(),
				links: z.array(Id).max(8).optional(),
			}),
		)
		.max(MEMORY_PARAGRAPHS_PER_ANSWER),
	remove: z.array(Id).max(MEMORY_PARAGRAPHS_PER_ANSWER).optional(),
});

export const memoryPagesTools: ToolModule = (registry, deps) => {
	const assist = deps.memoryPages as PageAssist | undefined;
	if (!assist) return;
	const use = <T>(work: () => T): T => {
		try {
			return work();
		} catch (error) {
			if (error instanceof NeoError) throw new ToolFailure(error.message);
			throw error;
		}
	};

	/** By call: what its card showed, and of which input. */
	const shown = new Map<string, { input: string; plan: PagePlan }>();
	const show = (call: string, input: unknown, plan: PagePlan) => {
		shown.set(call, { input: JSON.stringify(input), plan });
		// a card nobody answers leaves its entry: only the newest are held
		for (const old of shown.keys()) {
			if (shown.size <= 100) break;
			shown.delete(old);
		}
		const { base: _, ...card } = plan;
		return card;
	};
	const taken = (call: string | undefined, input: unknown): PagePlan => {
		const found = shown.get(call ?? "");
		if (!found || found.input !== JSON.stringify(input))
			throw new ToolFailure(
				"The owner has not been shown this change. Nothing was done: call the tool again.",
			);
		shown.delete(call ?? "");
		return found.plan;
	};

	registry.registerTool({
		name: "memory_page_read",
		shows: "read",
		policy: { app: "memory", kind: "view" },
		description:
			"Memory's pages in Notes. Without `page`: the list of pages with their ids. With it: the page, with the id of each paragraph neod wrote and the facts behind it, and the owner's own words.",
		risk: "read",
		input: z.strictObject({ page: Id.optional() }),
		async execute({ page }) {
			return {
				text: use(() => (page ? assist.read(page) : assist.list())),
			};
		},
	});

	registry.registerTool({
		name: "memory_page_write",
		shows: "change",
		policy: { app: "memory", kind: "change" },
		description:
			"Write a Memory page, only when the owner asked for it in this conversation. Name `page` to change one, `title` for a new topic page, or `project` for that project's own page. Every paragraph is one or two plain sentences and rests on `facts` (ids from memory_search, of one project). `replaces` rewrites one of neod's paragraphs, `remove` takes neod's paragraphs off. The owner's own paragraphs and the rules cannot be changed. The owner sees the change and allows it once.",
		risk: "always",
		input: Write,
		async card(input, call) {
			return show(
				call,
				input,
				use(() => assist.planWrite(input as PageWrite)),
			);
		},
		async execute(input, ctx) {
			const plan = taken(ctx.callId, input);
			const { text, compared } = use(() =>
				assist.write(input as PageWrite, plan),
			);
			const { title, before, after, facts, projects } = compared;
			return {
				text,
				projects,
				facts: {
					change: {
						path: title,
						before,
						after,
						refs: facts,
					},
				},
			};
		},
	});

	registry.registerTool({
		name: "memory_page_delete",
		shows: "pairs",
		policy: { app: "memory", kind: "change" },
		description:
			"Put a Memory page in the trash of Notes, only when the owner asked for it in this conversation. The owner sees what goes and which pages link to it, and allows it once.",
		risk: "always",
		input: z.strictObject({ page: Id }),
		async card(input, call) {
			return show(
				call,
				input,
				use(() => assist.planDelete(input.page)),
			);
		},
		async execute(input, ctx) {
			const plan = taken(ctx.callId, input);
			use(() => assist.delete(input.page, plan));
			return { text: "The page is in the trash." };
		},
	});
};
