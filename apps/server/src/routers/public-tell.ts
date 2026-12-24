import { type HostnameUpdateInput, NeoError } from "@neo/shared";
import { publicName } from "../app-login/public-names.js";
import type { Context } from "../context.js";
import type { AllowOpening } from "../gateway/routes.js";
import {
	allowOpening,
	consumeConfirmation,
	requirePanelSession,
} from "../trpc.js";

/**
 * The owner's steps of a change to a public name (`app-login/public-rules.ts` says what may be at all): switching "Tell the
 * app" off asks for the password, and so does opening the name to anyone beside a sign-in with neod. One password covers
 * both when one change does both. The word about what neod cannot see is the owner's, never a program's. Returns the step
 * for an opening, to be handed to the service.
 */
export function publicNameSteps(
	ctx: Context,
	input: HostnameUpdateInput,
): AllowOpening {
	let confirmed = false;
	if (input.tellApp !== undefined) {
		if (!ctx.deps.config.features.includes("app-login"))
			throw new NeoError(
				"INVALID",
				"Sign-in with neod is not switched on (the feature app-login)",
			);
		if (input.confirmNoOtherWay) requirePanelSession(ctx);
		if (!input.tellApp && publicName(ctx.deps.db, input.id).tellApp) {
			consumeConfirmation(ctx);
			confirmed = true;
		}
	}
	const opening = allowOpening(ctx, input.widen);
	return (what) => {
		if (confirmed && input.widen) return;
		opening(what);
	};
}
