import {
	type ApprovalState,
	CsrfTokenResult,
	LoginTotpInput,
	NeoError,
	PasskeyAuthenticationResponse,
	PasskeyChallenge,
	Password as password,
	ReauthInput,
	type SignInRule,
	TotpCode,
} from "@neo/shared";
import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import { z } from "zod";
import { readPolicy } from "../access/policy.js";
import {
	INSECURE_SESSION_COOKIE,
	type LoginResult,
	SESSION_COOKIE,
} from "../auth/sessions.js";
import type { Context } from "../context.js";
import { owner } from "../db/schema.js";
import {
	approvedBrowserProcedure,
	authedProcedure,
	logoutProcedure,
	procedure,
	router,
} from "../trpc.js";

const sessionCookieOf = (setCookies: string[]): string | undefined =>
	setCookies.find(
		(value) =>
			value.startsWith(`${SESSION_COOKIE}=`) ||
			value.startsWith(`${INSECURE_SESSION_COOKIE}=`),
	);

/** Sends the cookies of a sign-in step and turns its answer into the page's: a session also carries the CSRF token. */
function answerOf(ctx: Context, result: LoginResult) {
	for (const cookie of result.setCookies) ctx.setCookie(cookie);
	const { answer } = result;
	if (answer.kind !== "session") return answer;
	if (!result.session)
		throw new NeoError("INTERNAL", "A sign-in without a session");
	return {
		kind: "session" as const,
		csrfToken: ctx.csrf.token(result.session.id),
	};
}

/** An API token and an Assistant run are no browser session of the owner: they cannot confirm, register a passkey or change accounts. */
export const requireOwnerSession = (ctx: Context) => {
	if (
		ctx.session?.tokenId !== undefined ||
		ctx.apiToken !== undefined ||
		ctx.assistant !== undefined
	)
		throw new NeoError(
			"FORBIDDEN",
			"Only your own browser session can do this.",
		);
};

/** The request side of a passkey step: the page's Origin and the origins the panel answers to. */
export const passkeyRequest = (ctx: Context) => ({
	origin: ctx.origin,
	allowedOrigins: ctx.policy.allowedOrigins(),
});

export const authRouter = router({
	/** First run: the one-time token printed at startup plus the owner's new password. */
	setup: procedure
		.input(z.object({ token: z.string().min(1).max(256), password }))
		.mutation(async ({ ctx, input }) => {
			await ctx.deps.auth.setupWithToken(input.token, input.password);
			return { ok: true as const };
		}),

	/**
	 * Step one of the sign-in. Sets the known-device cookie and the session cookie when it ends in a session (the CSRF token goes back in
	 * the body for the page to keep in memory); answers a code challenge with 2FA on, or an approval wait for a device that is new.
	 */
	login: procedure
		.input(z.object({ password }))
		.mutation(async ({ ctx, input }) => {
			// Before `login`, which would otherwise create a session and audit a success for a cookie that can never be set.
			ctx.requireHttp();
			return answerOf(
				ctx,
				await ctx.deps.auth.login({
					password: input.password,
					ip: ctx.ip,
					network: ctx.network,
					cookie: ctx.cookie,
					userAgent: ctx.userAgent,
					secure: ctx.secureCookie,
					plainHttp: ctx.plainHttp,
				}),
			);
		}),

	/** Step two of a sign-in with TOTP on: the challenge from `login` plus a code. Shares the login rate limiter. */
	loginTotp: procedure.input(LoginTotpInput).mutation(({ ctx, input }) => {
		ctx.requireHttp();
		return answerOf(
			ctx,
			ctx.deps.auth.loginTotp({
				challenge: input.challenge,
				code: input.code,
				ip: ctx.ip,
				network: ctx.network,
				cookie: ctx.cookie,
				userAgent: ctx.userAgent,
				secure: ctx.secureCookie,
				plainHttp: ctx.plainHttp,
			}),
		);
	}),

	/**
	 * Step one of a sign-in with a passkey: the options for the browser's prompt. Refused like `login` where sign-in is off or a new
	 * device is not let in, and where no passkey works here. Nothing here touches the failure limiter.
	 */
	passkeyOptions: procedure.mutation(async ({ ctx }) => {
		ctx.requireHttp();
		return ctx.deps.auth.passkeyLoginOptions({
			ip: ctx.ip,
			network: ctx.network,
			cookie: ctx.cookie,
			...passkeyRequest(ctx),
		});
	}),

	/** Step two: the browser's answer to `passkeyOptions`. Answers like `login`: a session, the code step, or an approval wait. */
	loginPasskey: procedure
		.input(
			z.object({
				challenge: PasskeyChallenge,
				response: PasskeyAuthenticationResponse,
			}),
		)
		.mutation(async ({ ctx, input }) => {
			ctx.requireHttp();
			return answerOf(
				ctx,
				await ctx.deps.auth.loginPasskey({
					challenge: input.challenge,
					response: input.response as AuthenticationResponseJSON,
					ip: ctx.ip,
					network: ctx.network,
					cookie: ctx.cookie,
					userAgent: ctx.userAgent,
					secure: ctx.secureCookie,
					plainHttp: ctx.plainHttp,
					...passkeyRequest(ctx),
				}),
			);
		}),

	/**
	 * The page of a device that waits for its approval asks every two seconds. `approved` comes with the device cookie and the session
	 * cookie (the page then reads `auth.me` for its CSRF token); `expired` also answers for another address or an unknown challenge.
	 * With `withdraw` the page gives its place up (the owner went back).
	 */
	approval: procedure
		.input(
			z.object({
				challenge: z.string().min(1).max(256),
				withdraw: z.boolean().optional(),
			}),
		)
		.mutation(({ ctx, input }): ApprovalState => {
			ctx.requireHttp();
			if (input.withdraw) {
				ctx.deps.auth.devices.withdraw(input.challenge, ctx.ip, ctx.network);
				return "expired";
			}
			const result = ctx.deps.auth.finishApproval({
				challenge: input.challenge,
				ip: ctx.ip,
				network: ctx.network,
				userAgent: ctx.userAgent,
				secure: ctx.secureCookie,
				plainHttp: ctx.plainHttp,
			});
			for (const cookie of result.setCookies) ctx.setCookie(cookie);
			return result.state;
		}),

	/** The open tab's heartbeat: the request itself keeps the session alive. Answers when the session ends and how it is limited. */
	ping: authedProcedure.query(({ ctx }) => {
		const rule: SignInRule = readPolicy(ctx.deps.db).signin[
			ctx.session.network
		];
		return {
			idleMinutes: rule.idleMinutes,
			expiresAt: Math.min(
				ctx.session.expiresAt,
				ctx.session.createdAt + rule.maxHours * 3_600_000,
			),
		};
	}),

	/**
	 * The password and, with 2FA on, a current code. One critical call (set up 2FA, save the access policy, create an API token)
	 * may follow within 2 minutes. An API token cannot confirm.
	 */
	confirm: authedProcedure
		.input(ReauthInput)
		.output(CsrfTokenResult)
		.mutation(async ({ ctx, input }) => {
			requireOwnerSession(ctx);
			await ctx.deps.auth.confirm(
				ctx.session,
				input.password,
				input.code,
				ctx.ip,
			);
			return { csrfToken: ctx.csrf.token(ctx.session.id) };
		}),

	/** The options of a confirm by passkey (every working passkey). An API token and an Assistant run cannot confirm. */
	confirmPasskeyOptions: authedProcedure.mutation(async ({ ctx }) => {
		requireOwnerSession(ctx);
		return ctx.deps.auth.passkeyConfirmOptions(ctx.session, {
			ip: ctx.ip,
			...passkeyRequest(ctx),
		});
	}),

	/** Confirms with a passkey (and the 6-digit code with "Ask for the code with a passkey"): one critical call may follow. */
	confirmPasskey: authedProcedure
		.input(
			z.object({
				challenge: PasskeyChallenge,
				response: PasskeyAuthenticationResponse,
				code: TotpCode.optional(),
			}),
		)
		.output(CsrfTokenResult)
		.mutation(async ({ ctx, input }) => {
			requireOwnerSession(ctx);
			await ctx.deps.auth.confirmPasskey(ctx.session, {
				challenge: input.challenge,
				response: input.response as AuthenticationResponseJSON,
				code: input.code,
				ip: ctx.ip,
				...passkeyRequest(ctx),
			});
			return { csrfToken: ctx.csrf.token(ctx.session.id) };
		}),

	/**
	 * A new password from the panel of an approved browser: the current one (and a current code with 2FA on), then the new one
	 * twice. Every other session ends. It follows the Settings row of the policy: a view only network refuses it.
	 */
	changePassword: approvedBrowserProcedure
		.input(
			z.object({
				currentPassword: password,
				newPassword: password,
				newPasswordAgain: password,
				code: TotpCode.optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			await ctx.deps.auth.changePassword(ctx.session, input, ctx.ip);
			return { ok: true as const };
		}),

	// Also the session of a cookie that already ended by time (`logoutProcedure`): a run that went on under another session stops.
	logout: logoutProcedure.mutation(({ ctx }) => {
		ctx.requireHttp();
		ctx.deps.auth.revoke(ctx.logoutId);
		// Desktop-only apps: the session's grants go with it (a grant is also checked against the session on every request).
		ctx.services.serviceGrants?.revokeSession(ctx.logoutId);
		ctx.setCookie(ctx.deps.auth.clearCookie(ctx.secureCookie));
		return { ok: true as const };
	}),

	/**
	 * Public: lets a fresh install send the owner to `/setup` instead of a login they cannot pass, and tells the login page what this
	 * network asks for (sign-in switched off, new devices, whether 2FA is set up). Nothing here is secret: a refusal says the same.
	 */
	status: procedure.query(({ ctx }) => ({
		needsSetup: !ctx.deps.db.select().from(owner).get(),
		network: ctx.network,
		signin: readPolicy(ctx.deps.db).signin[ctx.network],
		totp: ctx.deps.auth.totp.enabled(),
		/** Whether a passkey works here and whether password and code are off on this network (the same class of fact as `totp`). */
		passkeys: ctx.deps.auth.passkeys.status(ctx.network),
	})),

	/** `null` when signed out, so the page can tell without an error. */
	me: procedure.query(({ ctx }) =>
		ctx.session ? { csrfToken: ctx.csrf.token(ctx.session.id) } : null,
	),
});
