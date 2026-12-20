import {
	NeoError,
	type Network,
	type PasskeyAccount,
	PasskeyAccountPatch,
	PasskeyChallenge,
	PasskeyName,
	PasskeyRegistrationResponse,
	type PasskeyView,
} from "@neo/shared";
import type { RegistrationResponseJSON } from "@simplewebauthn/server";
import { desc, eq } from "drizzle-orm";
import { z } from "zod";
import type { Binding } from "../auth/passkeys.js";
import type { Context } from "../context.js";
import { audit } from "../db/schema.js";
import { authedProcedure, consumeConfirmation, router } from "../trpc.js";
import { passkeyRequest, requireOwnerSession } from "./auth.js";

/** The ceremony of a registration, bound to the session that asked. */
const registerBinding = (
	ctx: Context & { session: NonNullable<Context["session"]> },
): Binding => ({
	purpose: "register",
	network: ctx.network,
	ip: ctx.ip,
	sessionId: ctx.session.id,
	...passkeyRequest(ctx),
});

/**
 * The passkeys of the owner (spec 2026-12-13, sections 5 and 10). The critical calls (`registerOptions`, `remove`, `setAccount`) run
 * their checks first and then spend the confirmation (`consumeConfirmation`, as `access.save` does), so a refused call keeps it; a
 * token session and an Assistant run never pass it. Settings and system (the policy's `settings` row) governs the whole router.
 */
export const passkeysRouter = router({
	/** The passkeys, the RP ID, the name the browser suggests, the account settings and when "code with a passkey" last went off. */
	list: authedProcedure.query(({ ctx }) => {
		const { passkeys } = ctx.deps.auth;
		const off = ctx.deps.db
			.select({ ts: audit.ts })
			.from(audit)
			.where(eq(audit.action, "passkey.code-off"))
			.orderBy(desc(audit.ts))
			.limit(1)
			.get();
		return {
			passkeys: passkeys.list(),
			rpId: passkeys.rpId(),
			suggestedName: ctx.deps.auth.devices.deviceNameOf(ctx.userAgent),
			account: passkeys.account(),
			codeOffAt: off?.ts ?? null,
		};
	}),

	/** Critical. The options for `navigator.credentials.create()`. One confirmation allows one registration ceremony. */
	registerOptions: authedProcedure.mutation(async ({ ctx }) => {
		const bind = registerBinding(ctx);
		// RP, the 20 passkeys, the address: refused before the confirmation is spent. Adding needs no 2FA (decision 12).
		ctx.deps.auth.passkeys.checkRegistration(bind);
		consumeConfirmation(ctx);
		return ctx.deps.auth.passkeys.registrationOptions(bind);
	}),

	/** The browser's answer; the challenge carries the confirmation, so this call is not critical itself. */
	register: authedProcedure
		.input(
			z.object({
				name: PasskeyName,
				challenge: PasskeyChallenge,
				response: PasskeyRegistrationResponse,
			}),
		)
		.mutation(async ({ ctx, input }): Promise<PasskeyView> => {
			requireOwnerSession(ctx);
			return ctx.deps.auth.passkeys.verifyRegistration(
				registerBinding(ctx),
				input.challenge,
				input.name,
				input.response as RegistrationResponseJSON,
			);
		}),

	rename: authedProcedure
		.input(z.object({ id: z.string().min(1).max(64), name: PasskeyName }))
		.mutation(({ ctx, input }): PasskeyView => {
			requireOwnerSession(ctx);
			return ctx.deps.auth.passkeys.rename(input.id, input.name);
		}),

	/** Critical. `passwordBack` says where password and code work again because of it. */
	remove: authedProcedure
		.input(z.object({ id: z.string().min(1).max(64) }))
		.mutation(({ ctx, input }): { passwordBack: Network[] | "all" | null } => {
			const { passkeys } = ctx.deps.auth;
			if (!passkeys.list().some((p) => p.id === input.id))
				throw new NeoError("NOT_FOUND", "No such passkey.");
			consumeConfirmation(ctx);
			const { passwordBack } = passkeys.remove(input.id, "panel");
			return { passwordBack };
		}),

	/**
	 * Critical, in both directions (D16). Passwordless needs a working passkey, "code with a passkey" needs 2FA. The input names
	 * only the flag(s) to change; the server merges them with the stored row, so a stale tab cannot write back the other one.
	 */
	setAccount: authedProcedure
		.input(PasskeyAccountPatch)
		.mutation(({ ctx, input }): PasskeyAccount => {
			const { passkeys } = ctx.deps.auth;
			passkeys.checkAccount(input);
			consumeConfirmation(ctx);
			passkeys.setAccount(input);
			return passkeys.account();
		}),
});
