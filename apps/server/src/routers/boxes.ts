import {
	BoxAddStartInput,
	BoxAddStartResult,
	BoxAdoptionState,
	BoxIdInput,
	BoxRemoveInput,
	BoxRenameInput,
	BoxTerminalInput,
	BoxTerminalResult,
	BoxView,
	NeoError,
} from "@neo/shared";
import { z } from "zod";
import { auditActor, writeAudit } from "../auth/audit.js";
import type { BoxService } from "../boxes/service.js";
import type { Context } from "../context.js";
import {
	authedProcedure,
	criticalProcedure,
	criticalStep,
	router,
	sessionActive,
} from "../trpc.js";
import { orderPower, powerFree } from "./ops/common.js";

// Settings > Boxes: the second servers this panel runs. Reading the list and following an adoption need the Settings app; adding,
// removing, rebooting and switching off a box take the critical confirmation. The command that `addStart` returns holds the
// one-time secret and is neither logged nor audited.

const POLL_MS = 30_000;

const serviceOf = (ctx: Context): BoxService => {
	const boxes = ctx.services?.boxes;
	if (!boxes)
		throw new NeoError("UNAVAILABLE", "Boxes are not available on this host");
	return boxes;
};

const audit = (
	ctx: Context,
	action: string,
	target: string,
	detail?: Record<string, unknown>,
): void => {
	const who = auditActor(ctx);
	writeAudit(ctx.deps.db, ctx.deps.clock(), {
		actor: who.actor,
		action,
		target,
		ip: ctx.ip,
		detail: { ...who.detail, ...detail },
	});
};

/** The name a box is audited under (the owner's own word for it, never a key or an address). */
const nameOf = (service: BoxService, id: string): string =>
	service.list().find((b) => b.id === id)?.name ?? id;

export const boxesRouter = router({
	list: authedProcedure
		.output(z.array(BoxView))
		.query(({ ctx }) => serviceOf(ctx).list()),

	/** The list now, then again whenever a box changes. */
	watch: authedProcedure.subscription(async function* ({ ctx, signal }) {
		const service = serviceOf(ctx);
		let wake = () => {};
		let dirty = false;
		const off = service.onChange(() => {
			dirty = true;
			wake();
		});
		signal?.addEventListener("abort", () => wake());
		let last = "";
		try {
			while (!signal?.aborted) {
				if (!ctx.session || !sessionActive(ctx, ctx.session))
					throw new NeoError("UNAUTHENTICATED", "Sign in first");
				// cleared before the read: a change during it is not lost
				dirty = false;
				const items = service.list();
				const text = JSON.stringify(items);
				if (text !== last) {
					last = text;
					yield items;
				}
				await new Promise<void>((resolve) => {
					const timer = setTimeout(resolve, POLL_MS);
					wake = () => {
						clearTimeout(timer);
						resolve();
					};
					if (dirty || signal?.aborted) wake();
				});
			}
		} finally {
			off();
		}
	}),

	/** Starts an adoption: the answer holds the command with the one-time secret. It is shown once and never stored. */
	addStart: criticalProcedure
		.input(BoxAddStartInput)
		.output(BoxAddStartResult)
		.mutation(async ({ ctx, input }) => {
			const result = await serviceOf(ctx).startAdoption(input, ctx.origin);
			audit(ctx, "box.add.start", input.name, { id: result.id });
			return result;
		}),

	addState: authedProcedure
		.input(BoxIdInput)
		.output(BoxAdoptionState)
		.query(({ ctx, input }) => serviceOf(ctx).adoptionState(input.id)),

	addCancel: authedProcedure.input(BoxIdInput).mutation(({ ctx, input }) => {
		serviceOf(ctx).adoption.cancel(input.id);
		audit(ctx, "box.add.cancel", input.id);
	}),

	rename: authedProcedure.input(BoxRenameInput).mutation(({ ctx, input }) => {
		const service = serviceOf(ctx);
		const before = nameOf(service, input.id);
		service.rename(input.id, { name: input.name, color: input.color });
		audit(ctx, "box.rename", input.name ?? before, {
			id: input.id,
			was: before,
		});
	}),

	/** Takes a box out. `released` says whether the box deleted its key files; if not, the owner runs `sudo neo box leave` on it. */
	remove: criticalProcedure
		.input(BoxRemoveInput)
		.output(z.object({ released: z.boolean() }))
		.mutation(async ({ ctx, input }) => {
			const service = serviceOf(ctx);
			const name = nameOf(service, input.id);
			const result = await service.remove(input.id, { forget: input.forget });
			// its access to Memory goes with it
			ctx.services?.memory?.machines.forget(input.id);
			audit(ctx, "box.remove", name, {
				id: input.id,
				forget: input.forget,
				released: result.released,
			});
			return result;
		}),

	reboot: authedProcedure
		.input(BoxIdInput)
		.use(async ({ ctx, input, next }) => {
			await powerFree(ctx, input.id, "reboot");
			return next();
		})
		.use(criticalStep)
		.mutation(async ({ ctx, input }) => {
			const service = serviceOf(ctx);
			await orderPower(ctx, input.id, "reboot", () => service.reboot(input.id));
			audit(ctx, "box.reboot", nameOf(service, input.id), { id: input.id });
		}),

	shutdown: authedProcedure
		.input(BoxIdInput)
		.use(async ({ ctx, input, next }) => {
			await powerFree(ctx, input.id, "poweroff");
			return next();
		})
		.use(criticalStep)
		.mutation(async ({ ctx, input }) => {
			const service = serviceOf(ctx);
			await orderPower(ctx, input.id, "poweroff", () =>
				service.shutdown(input.id),
			);
			audit(ctx, "box.shutdown", nameOf(service, input.id), { id: input.id });
		}),

	/**
	 * The terminal switch (critical, both ways). Off is certain on box 1 at once and open terminals end; `applied` says whether the box
	 * also moved its key line (a box that is away is told when it is back).
	 */
	setTerminal: criticalProcedure
		.input(BoxTerminalInput)
		.output(BoxTerminalResult)
		.mutation(async ({ ctx, input }) => {
			const service = serviceOf(ctx);
			const name = nameOf(service, input.id);
			const result = await service.setTerminal(input.id, input.enabled);
			audit(ctx, input.enabled ? "box.terminal.on" : "box.terminal.off", name, {
				id: input.id,
				applied: result.applied,
			});
			return result;
		}),

	wake: authedProcedure.input(BoxIdInput).mutation(async ({ ctx, input }) => {
		const service = serviceOf(ctx);
		await service.wake(input.id);
		audit(ctx, "box.wake", nameOf(service, input.id), { id: input.id });
	}),

	/** "Try again" after an update to box 1's release that did not finish (the one automatic attempt per release is used up). */
	updateRetry: authedProcedure.input(BoxIdInput).mutation(({ ctx, input }) => {
		const service = serviceOf(ctx);
		service.retryUpdate(input.id);
		audit(ctx, "box.update.retry", nameOf(service, input.id), {
			id: input.id,
		});
	}),
});
