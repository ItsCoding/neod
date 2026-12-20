import { NeoError } from "@neo/shared";
import { z } from "zod";
import type { Db } from "../../db/open.js";
import { createMemory, MEMORY_LIMITS, SHORT_ID } from "../memory.js";
import { ToolFailure, type ToolModule } from "../registry.js";

// The memory tools (spec 5, 9). The Assistant writes what it wants to keep across chats and takes back its own entries. What it
// writes is untrusted text (bounded in length and count, one line); an entry the owner wrote or edited cannot be forgotten by it.
// The module takes only the database and the clock: no secret, no settings, and nothing that changes the house rules.

/** What the model reads when a memory call is refused: the sentence of the refusal, nothing else. */
function refusal(error: unknown): never {
	if (error instanceof NeoError) throw new ToolFailure(error.message);
	throw error;
}

export const memoryTools: ToolModule = (registry, deps) => {
	const db = deps.db as Db;
	const clock = (deps.clock as (() => number) | undefined) ?? Date.now;
	const memory = createMemory(db, clock);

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
