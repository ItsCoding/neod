import {
	APPROVE_NOT_HERE,
	ApprovalsNote,
	ApprovalsView,
	ApproveBrowserInput,
	ApproveBrowserResult,
	BrowserApproval,
	NeoError,
	RefuseBrowserInput,
	RefuseBrowserResult,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { mayApproveHere } from "../access/enforce.js";
import type { Context } from "../context.js";
import { setting } from "../db/schema.js";
import {
	approvedBrowserProcedure,
	approvedBrowserSession,
	router,
	sessionActive,
} from "../trpc.js";
import { Ok } from "./stub.js";

// `approvals.*`: the browsers that wait, approved or refused from an approved browser of the owner. Panel only. Seeing and
// refusing work from every network; approving from the home network and Tailscale (`mayApproveFrom`), also where Settings is
// view only there, not where it is hidden. The list of past approvals and the note after the update follow the Settings row. No
// answer holds a code.

/** The command and the power button answer from other processes: the feed looks this often. */
const POLL_MS = 1000;
/** Set by migration 0159 for an owner whose home network gained approval from devices. */
const NOTE_KEY = "signin.devicesNote";

const viewOf = (ctx: Context): ApprovalsView => ({
	canApprove: mayApproveHere(ctx),
	here: ctx.network,
	requests: ctx.deps.auth.devices.waiting(),
	answered: ctx.deps.auth.devices.answered(),
});

export const approvalsRouter = router({
	waiting: approvedBrowserProcedure
		.output(ApprovalsView)
		.query(({ ctx }) => viewOf(ctx)),

	/** The same now, then again whenever it changes. Ends with the session and with the device's approval. */
	watch: approvedBrowserProcedure.subscription(async function* ({
		ctx,
		signal,
	}) {
		let wake = () => {};
		let dirty = false;
		const off = ctx.deps.auth.devices.onChange(() => {
			dirty = true;
			wake();
		});
		signal?.addEventListener("abort", () => wake());
		let last = "";
		try {
			while (!signal?.aborted) {
				if (!ctx.session || !approvedBrowserSession(ctx))
					throw new NeoError("UNAUTHENTICATED", "Sign in first");
				// A session that only ended is not announced: this looks every second and would draw the lock under the hand of
				// whoever is just pressing a button. The page's own calls find it out.
				if (!sessionActive(ctx, ctx.session)) return;
				dirty = false;
				const view = viewOf(ctx);
				const text = JSON.stringify(view);
				if (text !== last) {
					last = text;
					yield view;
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

	/**
	 * The code the new browser shows, typed by the owner. FORBIDDEN with `CONFIRM_MESSAGE` without a fresh confirmation
	 * (`auth.confirm` or `auth.confirmPasskey`): the screen asks for it and sends the same call again.
	 */
	approve: approvedBrowserProcedure
		.input(ApproveBrowserInput)
		.output(ApproveBrowserResult)
		.mutation(({ ctx, input }) => {
			if (!mayApproveHere(ctx))
				throw new NeoError("FORBIDDEN", APPROVE_NOT_HERE);
			return ctx.deps.auth.approveBrowser(ctx.session, {
				id: input.id,
				code: input.code,
				ip: ctx.ip,
			});
		}),

	/** "That was not me": at once, without a password, from every network. */
	refuse: approvedBrowserProcedure
		.input(RefuseBrowserInput)
		.output(RefuseBrowserResult)
		.mutation(({ ctx, input }) =>
			ctx.deps.auth.devices.refuse({
				id: input.id,
				deviceId: ctx.session.deviceId,
				ip: ctx.ip,
			}),
		),

	history: approvedBrowserProcedure
		.output(z.array(BrowserApproval))
		.query(({ ctx }) => ctx.deps.auth.devices.history()),

	note: approvedBrowserProcedure.output(ApprovalsNote).query(({ ctx }) => ({
		show: !!ctx.deps.db
			.select({ key: setting.key })
			.from(setting)
			.where(eq(setting.key, NOTE_KEY))
			.get(),
		pushDevices: ctx.services.notify?.approvedDeviceCount() ?? 0,
	})),

	dismissNote: approvedBrowserProcedure.output(Ok).mutation(({ ctx }) => {
		ctx.deps.db.delete(setting).where(eq(setting.key, NOTE_KEY)).run();
		return { ok: true as const };
	}),
});
