import { hostname } from "node:os";
import {
	TotpBeginResult,
	TotpConfirmInput,
	TotpConfirmResult,
	TotpDisableInput,
	TotpStatus,
} from "@neo/shared";
import {
	authedProcedure,
	criticalProcedure,
	isPanelSession,
	router,
} from "../trpc.js";
import { Ok } from "./stub.js";

export const totpRouter = router({
	status: authedProcedure
		.output(TotpStatus)
		.query(({ ctx }) => ctx.deps.auth.totp.status()),
	/** Stores a pending secret; nothing is active until `confirm`. */
	begin: criticalProcedure
		.output(TotpBeginResult)
		.mutation(({ ctx }) => ctx.deps.auth.totp.begin(hostname() || "owner")),
	/** The recovery codes are in this answer and nowhere else, ever again. Every other session is signed out: they never passed the second factor. */
	confirm: authedProcedure
		.input(TotpConfirmInput)
		.output(TotpConfirmResult)
		.mutation(({ ctx, input }) => {
			const recoveryCodes = ctx.deps.auth.totp.confirm(input.code);
			ctx.deps.auth.revokeOthers(ctx.session.id);
			return { recoveryCodes };
		}),
	disable: authedProcedure
		.input(TotpDisableInput)
		.output(Ok)
		.mutation(async ({ ctx, input }) => {
			// Where the password path is off the passkey confirmation turns 2FA off (see `Auth.disableTotp`, which decides that and
			// refuses an API token or an Assistant run itself: the router only says whether this call is the panel's).
			await ctx.deps.auth.disableTotp(
				ctx.session,
				input.password,
				input.code,
				ctx.ip,
				isPanelSession(ctx),
			);
			return { ok: true as const };
		}),
});
