import {
	MEMORY_TOOLS,
	MemoryFactKind,
	type MemoryFactSource,
	NeoError,
} from "@neo/shared";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../../db/open.js";
import { assistantMessage } from "../../db/schema.js";
import {
	type MemoryTools,
	rememberedText,
	type ToolScope,
} from "../../memory/tools.js";
import { createMemory, MEMORY_LIMITS, SHORT_ID } from "../memory.js";
import { ToolFailure, type ToolModule } from "../registry.js";

// The memory tools (spec 5, 9). The Assistant writes what it wants to keep across chats and takes back its own entries. What it
// writes is untrusted text (bounded in length and count, one line); an entry the owner wrote or edited cannot be forgotten by it.
// The module takes only the database and the clock: no secret, no settings, and nothing that changes the house rules.
// With Memory on, `deps.memoryTools` is there: the Assistant also searches and reads Memory, and what it remembers is a fact.

/** What the model reads when a memory call is refused: the sentence of the refusal, nothing else. */
function refusal(error: unknown): never {
	if (error instanceof NeoError) throw new ToolFailure(error.message);
	throw error;
}

/** The owner's own Assistant sees all of Memory. */
const OWNER: ToolScope = { projects: null, everywhere: true };

const id = z.string().min(1).max(64);
const question = z.string().min(1).max(500);

/** The tools on Memory. `remember` takes the place of the one on the notes. */
function factTools(
	registry: Parameters<ToolModule>[0],
	db: Db,
	tools: MemoryTools,
) {
	/** The last thing the owner typed into the chat: what a quote can be checked against. */
	const typed = (chatId: string) => {
		const row = db
			.select({ id: assistantMessage.id, content: assistantMessage.content })
			.from(assistantMessage)
			.where(
				and(
					eq(assistantMessage.chatId, chatId),
					eq(assistantMessage.role, "user"),
				),
			)
			.orderBy(desc(sql`rowid`))
			.limit(1)
			.get();
		if (!row) return undefined;
		return {
			id: row.id,
			text: row.content
				.filter((part) => part.type === "text")
				.map((part) => String(part.text))
				.join("\n\n"),
		};
	};
	const answer = async (work: () => string | Promise<string>) => {
		try {
			return { text: await work() };
		} catch (error) {
			return refusal(error);
		}
	};
	const view = { app: "memory", kind: "view" } as const;

	registry.registerTool({
		name: "memory_search",
		policy: view,
		description: MEMORY_TOOLS.memory_search.description,
		risk: "read",
		input: z.object({
			query: question,
			also: question.optional(),
			project: id.optional(),
		}),
		execute: (input) => answer(() => tools.search(input, OWNER)),
	});

	registry.registerTool({
		name: "memory_read",
		policy: view,
		description: MEMORY_TOOLS.memory_read.description,
		risk: "read",
		input: z.object({
			address: z.string().min(3).max(80).optional(),
			fact: id.optional(),
			rows: z.number().int().min(1).max(50).optional(),
		}),
		execute: (input) => answer(() => tools.read(input, OWNER)),
	});

	registry.registerTool({
		name: "memory_project",
		policy: view,
		description: MEMORY_TOOLS.memory_project.description,
		risk: "read",
		input: z.object({ project: id.optional() }),
		execute: (input) => answer(() => tools.project(input, OWNER)),
	});

	registry.registerTool({
		name: "memory_remember",
		// a note on a project is a change in Memory too
		policy: (input) => ({
			app: input.project ? ["assistant", "memory"] : "assistant",
			kind: "change",
		}),
		description: MEMORY_TOOLS.memory_remember.description,
		risk: "safe",
		input: z.object({
			text: z.string().min(1).max(MEMORY_LIMITS.toolChars),
			kind: MemoryFactKind.optional(),
			project: id.optional(),
			quote: z.string().max(200).optional(),
			replaces: id.optional(),
		}),
		execute: (input, ctx) =>
			answer(() => {
				const owner = typed(ctx.chatId);
				const source: MemoryFactSource = owner
					? { type: "chat", chat: ctx.chatId, message: owner.id }
					: { type: "none" };
				return rememberedText(
					tools.remember(input, OWNER, {
						origin: "assistant",
						ownerText: owner?.text,
						source,
					}),
					input.project,
				);
			}),
	});
}

export const memoryTools: ToolModule = (registry, deps) => {
	const db = deps.db as Db;
	const clock = (deps.clock as (() => number) | undefined) ?? Date.now;
	const memory = createMemory(db, clock);
	const tools = deps.memoryTools as MemoryTools | undefined;
	// remembering is a fact with Memory, a note without it
	if (tools) factTools(registry, db, tools);
	else
		registry.registerTool({
			name: "memory_remember",
			policy: { app: "assistant", kind: "change" },
			description: `Keep one short fact across chats: something the owner told you to remember, or a lasting preference or fact about their server that will help later. One line, at most ${MEMORY_LIMITS.toolChars} characters. Do not store secrets, passwords or keys, and do not store what is only true for this chat.`,
			risk: "safe",
			input: z.object({
				text: z.string().min(1).max(4_000),
			}),
			async execute({ text }, ctx) {
				try {
					const { entry, created } = memory.add({
						text,
						manual: false,
						sourceChatId: ctx.chatId,
					});
					return {
						text: created
							? `Remembered (${entry.id.slice(0, SHORT_ID)}).`
							: `Already remembered (${entry.id.slice(0, SHORT_ID)}).`,
					};
				} catch (error) {
					return refusal(error);
				}
			},
		});

	registry.registerTool({
		name: "memory_forget",
		policy: { app: "assistant", kind: "change" },
		description:
			"Remove an entry you wrote that is wrong or out of date. Give the id the memory note shows (the first eight characters). Entries marked 'from the owner' cannot be removed by you.",
		risk: "safe",
		input: z.object({
			id: z.string().min(1).max(64),
		}),
		async execute({ id }) {
			try {
				const entry = memory.forgetOwn(id);
				return { text: `Forgot ${entry.id.slice(0, SHORT_ID)}.` };
			} catch (error) {
				return refusal(error);
			}
		},
	});
};
