import {
	AssistantModel,
	type AssistantWatchEvent,
	AutonomyLevel,
	ChosenModel,
	NeoError,
} from "@neo/shared";
import { z } from "zod";
import type { Context } from "../context.js";
import { authedProcedure, router } from "../trpc.js";
import { apiKeyRouter } from "./apikey-router.js";
import { ATTACH } from "./attachments/kinds.js";
import { assistantOf } from "./feature.js";
import { memoryRouter } from "./memory-router.js";
import { ownerOfContext } from "./owner.js";
import { CONTINUE_STEPS } from "./service.js";
import { settingsRouter } from "./settings-router.js";

// The `assistant` tRPC router (spec 4). Every procedure needs the session, and every mutation its CSRF token (`authedProcedure`). With
// the feature off the whole router does not exist as far as the caller can tell. The chat stream, the files and the shots are plain
// HTTP routes (`stream.ts`, `attachments/routes.ts`, `shots-route.ts`).
//
// Memory, the settings and the API key are sub-routers in their own files (`memory-router.ts`, `settings-router.ts`,
// `apikey-router.ts`), mounted below.

const Id = z.string().min(1).max(64);
const ChatId = z.object({ chatId: Id });

/** The context of a procedure that has passed `authedProcedure` as the owner of a run. */
const ownerOf = (ctx: Context) => ownerOfContext(ctx);

export const assistantRouter = router({
	chats: router({
		list: authedProcedure.query(({ ctx }) => assistantOf(ctx).listChats()),

		/**
		 * The chat with the messages of its branch, the cards that wait (`approvals`, with the exact input) and the run's
		 * `machine`. Opening a chat clears its "needs you" mark when nothing is waited for.
		 */
		get: authedProcedure
			.input(z.object({ id: Id }))
			.query(({ ctx, input }) => assistantOf(ctx).getChat(input.id)),

		/**
		 * The same answer as `get`, for an export: reading it is not seeing the chat. "Needs you", the Dock badge and the Home items
		 * stay as they were, and no watcher is told.
		 */
		export: authedProcedure
			.input(z.object({ id: Id }))
			.query(({ ctx, input }) => assistantOf(ctx).exportChat(input.id)),

		create: authedProcedure
			.input(
				z.object({
					model: ChosenModel.optional(),
					level: AutonomyLevel.optional(),
				}),
			)
			.mutation(({ ctx, input }) => assistantOf(ctx).createChat(input)),

		/** A chat that holds the run slot (running, waiting, paused or stopping) is refused. */
		remove: authedProcedure
			.input(z.object({ id: Id }))
			.mutation(async ({ ctx, input }) => {
				await assistantOf(ctx).removeChat(input.id);
				return { ok: true };
			}),

		setModel: authedProcedure
			.input(z.object({ id: Id, model: ChosenModel }))
			.mutation(({ ctx, input }) =>
				assistantOf(ctx).setModel(input.id, input.model),
			),

		setLevel: authedProcedure
			.input(z.object({ id: Id, level: AutonomyLevel }))
			.mutation(({ ctx, input }) =>
				assistantOf(ctx).setLevel(input.id, input.level, ownerOf(ctx)),
			),
	}),

	/** Stop, in every phase of a run. Safe to call for a chat that does not run. */
	stop: authedProcedure.input(ChatId).mutation(({ ctx, input }) => ({
		stopped: assistantOf(ctx).stop(input.chatId, ownerOf(ctx)),
	})),

	/** Take over: the run holds at its next step boundary and the console is the owner's. */
	pause: authedProcedure.input(ChatId).mutation(({ ctx, input }) => {
		assistantOf(ctx).pause(input.chatId, ownerOf(ctx));
		return { ok: true };
	}),

	/** Hand back. */
	resume: authedProcedure.input(ChatId).mutation(({ ctx, input }) => {
		assistantOf(ctx).resume(input.chatId, ownerOf(ctx));
		return { ok: true };
	}),

	/** After a run ended at the step limit: 30 more model calls. */
	continueRun: authedProcedure
		.input(ChatId)
		.mutation(({ ctx, input }) =>
			assistantOf(ctx).continueRun(input.chatId, ownerOf(ctx)),
		),

	/**
	 * The owner's answer to an approval card. `grantMachine` ("Allow for this chat") is for an allowed control call on a machine.
	 * The call goes on only for the chat and the run the card belongs to.
	 */
	approve: authedProcedure
		.input(
			z.object({
				chatId: Id,
				approvalId: Id,
				decision: z.enum(["allow", "deny"]),
				grantMachine: z.boolean().optional(),
				grantWeb: z.boolean().optional(),
			}),
		)
		.mutation(({ ctx, input }) => {
			assistantOf(ctx).approve(input, ownerOf(ctx));
			return { ok: true };
		}),

	grants: router({
		/** Takes "Allow for this conversation" back for web access. */
		revokeWeb: authedProcedure.input(ChatId).mutation(({ ctx, input }) => {
			assistantOf(ctx).revokeWeb(input.chatId, ownerOf(ctx));
			return { ok: true };
		}),

		/** Takes "Allow for this chat" back for one machine. */
		revoke: authedProcedure
			.input(z.object({ chatId: Id, machine: z.string().min(1).max(200) }))
			.mutation(({ ctx, input }) => {
				assistantOf(ctx).revokeGrant(input.chatId, input.machine, ownerOf(ctx));
				return { ok: true };
			}),
	}),

	/** The slot and the open approvals first, then every change of a chat, the slot and the cost. */
	watch: authedProcedure.subscription(async function* ({ ctx, signal }) {
		const service = assistantOf(ctx);
		const queue: AssistantWatchEvent[] = [];
		let wake = () => {};
		const unsubscribe = service.watch((event) => {
			queue.push(event);
			wake();
		});
		signal?.addEventListener("abort", () => wake());
		try {
			while (!signal?.aborted) {
				const event = queue.shift();
				if (event) {
					// The context was built when the socket opened: a revoked or expired session must not keep receiving.
					if (!ctx.deps.auth.isActive(ctx.session.id))
						throw new NeoError("UNAUTHENTICATED", "Sign in first");
					yield event;
					continue;
				}
				await new Promise<void>((resolve) => {
					wake = resolve;
				});
			}
		} finally {
			unsubscribe();
		}
	}),

	usage: router({
		/** What the month has cost so far, in micro-dollars (a warning, never a block). */
		summary: authedProcedure.query(({ ctx }) => ({
			monthMicros: assistantOf(ctx).monthMicros(),
		})),
	}),

	settings: settingsRouter,
	memory: memoryRouter,
	apiKey: apiKeyRouter,

	/** What the page needs to build its menus and limits: the models, the defaults, the step limit and the file limits. */
	config: authedProcedure.query(({ ctx }) => {
		const service = assistantOf(ctx);
		const settings = service.settings();
		return {
			models: AssistantModel.options,
			levels: AutonomyLevel.options,
			defaults: {
				model: settings.defaultModel,
				level: settings.defaultLevel,
			},
			maxSteps: settings.maxSteps,
			continueSteps: CONTINUE_STEPS,
			attachments: {
				perMessage: ATTACH.perMessage,
				imageBytes: ATTACH.imageBytes,
				fileBytes: ATTACH.fileBytes,
			},
			keySet: service.hasKey(),
		};
	}),
});
