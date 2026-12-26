import { AttentionItem, NeoError } from "@neo/shared";
import { z } from "zod";
import { mayApproveHere } from "../access/enforce.js";
import { AttentionService } from "../attention.js";
import { waitingBrowserItems } from "../auth/attention.js";
import type { Context } from "../context.js";
import {
	approvedBrowserSession,
	authedProcedure,
	isPanelSession,
	router,
	sessionActive,
} from "../trpc.js";

const POLL_MS = 30_000;
const DEBOUNCE_MS = 250;

const serviceOf = (ctx: Context) =>
	new AttentionService(
		ctx.services.machines,
		ctx.services.stacks,
		ctx.services.attentionSources,
		ctx.services.storage,
		ctx.services.backups,
	);

/** The browsers this caller is told of: none unless it is the panel of an approved browser. */
const waitingFor = (ctx: Context) =>
	approvedBrowserSession(ctx) ? ctx.deps.auth.devices.waiting() : [];

/** The list of the services, and in front of it the browsers that wait. */
const listFor = async (ctx: Context, service: AttentionService) => {
	const waiting = waitingFor(ctx);
	return [
		...waitingBrowserItems(waiting, waiting.length > 0 && mayApproveHere(ctx)),
		...(await service.list({ panel: isPanelSession(ctx) })),
	];
};

/** The command and the power button answer in another process, and a request runs out without a word. */
const BROWSER_POLL_MS = 2000;
const idsOf = (waiting: readonly { id: string }[]) =>
	waiting.map((w) => w.id).join(" ");

export const attentionRouter = router({
	list: authedProcedure
		.output(z.array(AttentionItem))
		.query(({ ctx }) => listFor(ctx, serviceOf(ctx))),

	/** The list now, then again whenever it changes (machines change, the pool is looked at every 30 s). */
	watch: authedProcedure.subscription(async function* ({ ctx, signal }) {
		const machines = ctx.services.machines;
		const stacks = ctx.services.stacks;
		const service = serviceOf(ctx);
		let wake = () => {};
		let dirty = false;
		const onChange = () => {
			dirty = true;
			wake();
		};
		machines?.events.on("change", onChange);
		stacks?.events.on("change", onChange);
		// A share that stops answering (or starts again) is an item that appears or goes.
		const offStorage = ctx.services.storage?.onChange(onChange);
		// A chat that needs the owner (an approval, a failed run, a sign-in) is an item that appears or goes at once.
		const offAssistant = ctx.services.assistant?.onAttentionChange(onChange);
		// A box that goes away or comes back, or is refused, is an item that appears or goes at once.
		const offBoxes = ctx.services.boxes?.onChange(onChange);
		// A browser that starts to wait, or is answered here.
		const offBrowsers = approvedBrowserSession(ctx)
			? ctx.deps.auth.devices.onChange(onChange)
			: undefined;
		signal?.addEventListener("abort", () => wake());
		const active = () => {
			if (!ctx.session || !sessionActive(ctx, ctx.session))
				throw new NeoError("UNAUTHENTICATED", "Sign in first");
		};
		let last = "";
		try {
			while (!signal?.aborted) {
				active();
				// Cleared before the read: an event that arrives during it is not lost.
				dirty = false;
				const listed = idsOf(waitingFor(ctx));
				const items = await listFor(ctx, service);
				const text = JSON.stringify(items);
				if (text !== last) {
					last = text;
					yield items;
				}
				// While a browser is listed, look for itself whether it still waits.
				const look = listed
					? setInterval(() => {
							// Thrown inside a timer an error would end the server, and this read writes when a request has run out.
							try {
								if (idsOf(waitingFor(ctx)) !== listed) onChange();
							} catch (error) {
								ctx.services.failure?.(
									"looking for the browsers that wait failed",
									error,
								);
							}
						}, BROWSER_POLL_MS)
					: undefined;
				await new Promise<void>((resolve) => {
					const timer = setTimeout(resolve, POLL_MS);
					wake = () => {
						clearTimeout(timer);
						resolve();
					};
					if (dirty || signal?.aborted) wake();
				});
				clearInterval(look);
				// A burst of machine events is one re-read.
				if (dirty && !signal?.aborted)
					await new Promise((done) => setTimeout(done, DEBOUNCE_MS));
			}
		} finally {
			machines?.events.off("change", onChange);
			stacks?.events.off("change", onChange);
			offStorage?.();
			offAssistant?.();
			offBoxes?.();
			offBrowsers?.();
		}
	}),
});
