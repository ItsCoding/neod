import { MemoryEntry } from "@neo/shared";
import { z } from "zod";
import { writeAudit } from "../auth/audit.js";
import type { Context } from "../context.js";
import { authedProcedure, router } from "../trpc.js";
import { assistantOf } from "./feature.js";
import { createMemory } from "./memory.js";

// `assistant.memory.*` (spec 9): the owner's list of what the Assistant keeps. The owner adds, edits and deletes; the Assistant
// writes through its own tools (`tools/memory.ts`). The audit rows name the entry's id, never its text.

const Id = z.string().min(1).max(64);
const Text = z.string().max(10_000);

/** With Memory on, the notes have their facts behind them. */
const notesOf = (ctx: Context) =>
	ctx.services.memory?.notes ?? createMemory(ctx.deps.db, ctx.deps.clock);

export const memoryRouter = router({
	/** Every entry, the newest first, with the chat it came from while that chat exists. */
	list: authedProcedure.output(z.array(MemoryEntry)).query(({ ctx }) => {
		assistantOf(ctx);
		return notesOf(ctx).list();
	}),

	/** An entry the owner writes: `manual`, so the Assistant cannot forget it. */
	add: authedProcedure
		.input(z.object({ text: Text }))
		.output(MemoryEntry)
		.mutation(({ ctx, input }) => {
			assistantOf(ctx);
			const { entry } = notesOf(ctx).add({
				text: input.text,
				manual: true,
			});
			writeAudit(ctx.deps.db, ctx.deps.clock(), {
				actor: ctx.session?.ownerId,
				action: "assistant.memory.add",
				target: entry.id,
				ip: ctx.ip,
			});
			return entry;
		}),

	/** Changes the text; an entry the owner edited is the owner's from then on. */
	update: authedProcedure
		.input(z.object({ id: Id, text: Text }))
		.output(MemoryEntry)
		.mutation(({ ctx, input }) => {
			assistantOf(ctx);
			const entry = notesOf(ctx).update(input.id, input.text);
			writeAudit(ctx.deps.db, ctx.deps.clock(), {
				actor: ctx.session?.ownerId,
				action: "assistant.memory.edit",
				target: entry.id,
				ip: ctx.ip,
			});
			return entry;
		}),

	remove: authedProcedure
		.input(z.object({ id: Id }))
		.mutation(({ ctx, input }) => {
			assistantOf(ctx);
			notesOf(ctx).remove(input.id);
			writeAudit(ctx.deps.db, ctx.deps.clock(), {
				actor: ctx.session?.ownerId,
				action: "assistant.memory.remove",
				target: input.id,
				ip: ctx.ip,
			});
			return { ok: true };
		}),
});
