import {
	CONFIRM_MESSAGE,
	NeoError,
	type NeoErrorCode,
	NOT_APPROVED_BROWSER,
	OTHER_NETWORK,
	TOKEN_NEEDS_SESSION,
	TRANSPORT_REFUSED_MESSAGE,
} from "@neo/shared";
import { initTRPC, TRPCError } from "@trpc/server";
import { devProofOf, terminalAppOf } from "./access/container-risk.js";
import { checkAccess } from "./access/enforce.js";
import {
	appOfProcedure,
	kindOfProcedure,
	terminalTargetOf,
} from "./access/map.js";
import { auditActor } from "./auth/audit.js";
import type { Session } from "./auth/sessions.js";
import type { Context } from "./context.js";
import { type AllowOpening, openFirst } from "./gateway/routes.js";
import { transportAllowed } from "./terminal/transport.js";

const t = initTRPC.context<Context>().create({
	errorFormatter({ shape, error }) {
		// No caller gets a stack, whatever the error: tRPC adds one outside production and its frames name the host's paths.
		// An internal error's text is for the log (a database error names tables and values), so the caller gets a fixed message.
		const neoCode =
			error.cause instanceof NeoError ? error.cause.code : undefined;
		const neodOwn =
			error.cause instanceof NeoError && error.cause.neodOwn ? true : undefined;
		const data = { ...shape.data, stack: undefined, neoCode, neodOwn };
		// A NeoError thrown inside a subscription's generator arrives here as INTERNAL_SERVER_ERROR (the middleware has long returned); its message is meant for the caller.
		if (
			error.code !== "INTERNAL_SERVER_ERROR" ||
			(neoCode && neoCode !== "INTERNAL")
		) {
			return { ...shape, data };
		}
		return { ...shape, message: "Internal error", data };
	},
});

export const router = t.router;

const TRPC_CODE = {
	UNAUTHENTICATED: "UNAUTHORIZED",
	FORBIDDEN: "FORBIDDEN",
	NOT_FOUND: "NOT_FOUND",
	CONFLICT: "CONFLICT",
	INVALID: "BAD_REQUEST",
	UNAVAILABLE: "SERVICE_UNAVAILABLE",
	INTERNAL: "INTERNAL_SERVER_ERROR",
} as const satisfies Record<NeoErrorCode, string>;

// Code throws NeoError; this gives it the matching HTTP status and keeps the code for the client in `data.neoCode`.
const neoErrors = t.middleware(async ({ next }) => {
	const result = await next();
	const cause = result.ok ? undefined : result.error.cause;
	if (cause instanceof NeoError) {
		throw new TRPCError({
			code: TRPC_CODE[cause.code],
			message: cause.message,
			cause,
		});
	}
	return result;
});

const FILES_RUNNING =
	"A file is being copied, moved or unpacked. Wait until that is done.";

/** The restart of the host holds everything back until it is over: these steer it, and start nothing. */
const STEERS_THE_HOLD: ReadonlySet<string> = new Set([
	"ops.power.cancel",
	"ops.power.force",
]);

// While neod is about to restart nothing new starts: reading and signing in go on. A file operation only lives while its
// call does, so it is counted here for what asks whether a restart would cut something off.
const restartGate = t.middleware(async ({ ctx, path, type, next }) => {
	const gate = ctx.services?.restart;
	if (!gate || type !== "mutation" || path.startsWith("auth.")) return next();
	if (gate.holding() && !STEERS_THE_HOLD.has(path))
		throw new NeoError("CONFLICT", gate.reason());
	if (!path.startsWith("files.")) return next();
	const done = gate.track(FILES_RUNNING);
	try {
		return await next();
	} finally {
		done();
	}
});

/** For the few calls that run before sign-in (login, setup, me, health). Everything else uses `authedProcedure`. */
export const procedure = t.procedure.use(neoErrors).use(restartGate);

/**
 * Whether a session is still live. A browser session is a live row of the `session` table; the in-process session of an API token
 * call (`session.tokenId`) is live while its token is not revoked and not expired, so a revoke takes effect on the next call.
 * Fails closed: a token session without the token service, or whose token is unknown, is not live.
 */
export function sessionActive(
	ctx: Pick<Context, "deps" | "services">,
	session: Session,
): boolean {
	if (session.tokenId !== undefined) {
		return ctx.services.apiTokens?.isActive(session.tokenId) === true;
	}
	return ctx.deps.auth.isActive(session.id);
}

/**
 * A call of an API token needs the owner signed in to neo, on any network: a token never signs in itself, and a panel that was
 * left (idle, locked) takes the tokens' power with it. FORBIDDEN with `TOKEN_NEEDS_SESSION`. Other sessions pass.
 */
export function requireTokenSession(
	ctx: Pick<Context, "deps" | "session">,
): void {
	if (ctx.session?.tokenId !== undefined && !ctx.deps.auth.anyLive())
		throw new NeoError("FORBIDDEN", TOKEN_NEEDS_SESSION);
}

/**
 * A valid session, and for a mutation also its CSRF token in `x-neo-csrf` (a subscription is guarded by the Origin check of its upgrade).
 * A WebSocket's context is built once, so the session is checked again on every call: a revoked or expired one ends there.
 */
export const authedProcedure = procedure.use(async (opts) => {
	const session = await authedSession(opts);
	const result = await opts.next({ ctx: { ...opts.ctx, session } });
	const follow = opts.ctx.services?.follow;
	if (opts.type !== "subscription" || !result.ok || !follow) return result;
	// A subscription stays open: it is judged again, with what judged it here, whenever the policy changes.
	const judge = () => stillAllowed(opts, session);
	return {
		...result,
		data: followed(result.data as AsyncIterable<unknown>, (end) =>
			follow.hold(judge, end),
		),
	};
});
/** The checks of `authedSession` for something that is already open, and that its network is still the same one. */
async function stillAllowed(
	opts: Parameters<typeof authedSession>[0],
	session: Session,
): Promise<void> {
	const { ctx, type, path, getRawInput } = opts;
	if (!sessionActive(ctx, session))
		throw new NeoError("UNAUTHENTICATED", "Sign in first");
	const network = ctx.networkNow?.() ?? ctx.network;
	if (network !== ctx.network)
		throw new NeoError("UNAUTHENTICATED", OTHER_NETWORK(network));
	requireTokenSession(ctx);
	// what one change ends is audited once for each app of a browser, not once for each thing it had open
	const access = ctx.services.access;
	const judged: Context = access
		? {
				...ctx,
				services: {
					...ctx.services,
					access: {
						...access,
						refused: (reason, ip, actor) => {
							const app = reason.split(/[+ ]/)[0];
							if (ctx.services.follow?.first(`${session.id} ${app}`) ?? true)
								access.refused(reason, ip, actor);
						},
					},
				},
			}
		: ctx;
	await enforceProcedureAccess(judged, type, path, getRawInput);
}

/** The values of `source` until `hold` ends it: the wait for the next one then fails with the refusal. */
function followed(
	source: AsyncIterable<unknown>,
	hold: (end: (refusal: NeoError) => void) => () => void,
): AsyncIterable<unknown> {
	return {
		[Symbol.asyncIterator]() {
			const inner = source[Symbol.asyncIterator]();
			let refused: TRPCError | undefined;
			let waiting: ((error: TRPCError) => void) | undefined;
			const release = hold((cause) => {
				refused = new TRPCError({
					code: TRPC_CODE[cause.code],
					message: cause.message,
					cause,
				});
				waiting?.(refused);
			});
			const done = { done: true as const, value: undefined };
			return {
				next: () =>
					new Promise<IteratorResult<unknown>>((resolve, reject) => {
						if (refused) return reject(refused);
						waiting = reject;
						inner.next().then(
							(step) => {
								if (step.done) release();
								resolve(step);
							},
							(error: unknown) => {
								release();
								reject(error);
							},
						);
					}),
				async return() {
					release();
					const closed = inner.return?.();
					// A refused one is not waited for: the answer must not stand behind a source that is waiting itself.
					if (!refused) return (await closed) ?? done;
					closed?.catch(() => {});
					return done;
				},
			};
		},
	};
}

/** The checks of `authedProcedure`; returns the session that passed them. */
async function authedSession({
	ctx,
	type,
	path,
	getRawInput,
}: {
	ctx: Context;
	type: "query" | "mutation" | "subscription";
	path: string;
	getRawInput: () => Promise<unknown>;
}): Promise<Session> {
	if (!ctx.session || !sessionActive(ctx, ctx.session)) {
		// A cookie that is a live session of another network says so: the owner moved from the LAN to Tailscale, say.
		throw new NeoError(
			"UNAUTHENTICATED",
			!ctx.session && ctx.otherNetwork?.() === true
				? OTHER_NETWORK(ctx.network)
				: "Sign in first",
		);
	}
	requireTokenSession(ctx);
	if (type === "mutation" && !ctx.csrf.valid(ctx.session.id, ctx.csrfHeader)) {
		throw new NeoError("FORBIDDEN", "CSRF token missing or wrong");
	}
	// The network access policy (spec 4): the procedure's app and kind against what this network allows. Only the terminal's calls
	// need their input (the target of the session decides host or machine).
	await enforceProcedureAccess(ctx, type, path, getRawInput);
	return ctx.session;
}

/**
 * `auth.logout`: what `authedProcedure` checks, or else the cookie of a session that already ended by time with that session's CSRF
 * token. Logging such a session out is still an end on purpose: a run that went on under another session stops with it. It only
 * ends a session, it grants nothing. `ctx.logoutId` is the session to end.
 */
export const logoutProcedure = procedure.use(async (opts) => {
	const { ctx } = opts;
	const timedOut =
		ctx.session === null && ctx.cookie !== undefined
			? ctx.deps.auth.timedOutOf(ctx.cookie)
			: null;
	if (timedOut !== null && ctx.csrf.valid(timedOut, ctx.csrfHeader))
		return opts.next({ ctx: { ...ctx, logoutId: timedOut } });
	const session = await authedSession(opts);
	return opts.next({ ctx: { ...ctx, session, logoutId: session.id } });
});

/**
 * One procedure against the policy. An unmapped procedure is refused, never allowed: `appOfProcedure` throws for it (and a test
 * fails for any procedure of the app router that is not mapped).
 */
async function enforceProcedureAccess(
	ctx: Context,
	type: "query" | "mutation" | "subscription",
	path: string,
	getRawInput: () => Promise<unknown>,
): Promise<void> {
	let app: ReturnType<typeof appOfProcedure>;
	const terminals = {
		targetOf: (id: string) => ctx.terminal?.get?.(id)?.target,
	};
	const input = path.startsWith("terminal.")
		? await getRawInput().catch(() => undefined)
		: undefined;
	try {
		app = appOfProcedure(path, input, terminals);
	} catch {
		throw new NeoError("FORBIDDEN", "This is not available.");
	}
	if (app === "open") return;
	// A shell in a container needs the host's terminal, whatever the container is (owner decision of 2026-12-13). The one exception
	// is an app's own dev container, which passes the proof of the app service (a fresh look now): it keeps the shells level.
	// The target is the one `appOfProcedure` judged: a call that names a session by id is judged by that session's own target,
	// never by a `target` key added to its input (R4-I1).
	if (app === "shells" && path.startsWith("terminal.")) {
		const target = terminalTargetOf(path, input, terminals);
		app = await terminalAppOf(
			ctx.deps.host.docker,
			target,
			devProofOf(ctx.services?.apps),
			() => ctx.deps.host.dockers.boxes().length > 0,
		);
	}
	const kind = kindOfProcedure(path, type);
	try {
		checkAccess(ctx, app, kind);
	} catch (error) {
		// Seen in the audit like a refused upgrade: a stolen cookie probing from the network the policy distrusts shows up.
		ctx.services?.access?.refused(
			`${typeof app === "string" ? app : app.join("+")} ${kind}`,
			ctx.ip,
			auditActor(ctx).actor,
		);
		throw error;
	}
}
/**
 * The step of a critical call (set up 2FA, save the access policy, create an API token): `auth.confirm` (password and a current code)
 * must have run within the last 2 minutes, and one confirmation lets one call through (FORBIDDEN with `CONFIRM_MESSAGE`, which the page
 * turns into the confirm dialog and then runs the call again). An API token session and an Assistant run never pass: they have no
 * confirmation to consume (a run reaching a critical procedure through a caller must not spend the owner's). A router with a guard of
 * its own to run first (the API tokens' `panelOnly`) uses it as `guarded.use(criticalStep)`.
 */
export function consumeConfirmation(
	ctx: Pick<Context, "session" | "apiToken" | "assistant" | "deps">,
): void {
	ctx.deps.auth.consumeCritical(requirePanelSession(ctx));
}

/**
 * The password step of a call that opens, beside it, what an address asks sign-in for: the panel session, `widen: true`
 * and the confirmation, as `network.gateway.route.set` takes them. Asked only when the call does open something.
 */
export function allowOpening(
	ctx: Pick<Context, "session" | "apiToken" | "assistant" | "deps">,
	widen: boolean | undefined,
): AllowOpening {
	return ({ what, label, instead }) => {
		requirePanelSession(ctx);
		if (!widen)
			throw new NeoError(
				"INVALID",
				`${what}. Send widen: true (your password is asked), or ${instead ?? openFirst(label)}.`,
			);
		consumeConfirmation(ctx);
	};
}

/** Whether the call comes from the panel (the owner's browser): not an API token and not an Assistant run. */
export function isPanelSession(
	ctx: Pick<Context, "session" | "apiToken" | "assistant">,
): boolean {
	return (
		!!ctx.session &&
		ctx.session.tokenId === undefined &&
		ctx.apiToken === undefined &&
		ctx.assistant === undefined
	);
}

/** The session of the panel (the owner's browser): never an API token and never an Assistant run (FORBIDDEN with `CONFIRM_MESSAGE`). */
export function requirePanelSession(
	ctx: Pick<Context, "session" | "apiToken" | "assistant">,
): NonNullable<Context["session"]> {
	const { session } = ctx;
	if (!session || !isPanelSession(ctx))
		throw new NeoError("FORBIDDEN", CONFIRM_MESSAGE);
	return session;
}

/**
 * The panel session of a browser the owner approved and has not revoked, else null: never an API token and never an Assistant
 * run. Asked of the device itself, whatever the session says.
 */
export function approvedBrowserSession(
	ctx: Pick<Context, "session" | "apiToken" | "assistant" | "deps">,
): Session | null {
	const { session } = ctx;
	if (!session?.deviceId || !isPanelSession(ctx)) return null;
	return ctx.deps.auth.devices.isApproved(session.deviceId) ? session : null;
}

/** `authedProcedure` for an approved browser of the owner only (`NOT_APPROVED_BROWSER`). */
export const approvedBrowserProcedure = authedProcedure.use(({ ctx, next }) => {
	if (!approvedBrowserSession(ctx))
		throw new NeoError("FORBIDDEN", NOT_APPROVED_BROWSER);
	return next();
});

export const criticalStep = t.middleware(({ ctx, next }) => {
	consumeConfirmation(ctx);
	return next();
});

/** `authedProcedure` and then `criticalStep`. */
export const criticalProcedure = authedProcedure.use(criticalStep);

/** Whether the transport rule of the terminal socket lets this request use a shell. */
export const shellTransport = (ctx: Context): boolean =>
	transportAllowed({
		peer: ctx.peer,
		forwardedProto: ctx.forwardedProto,
		listener: ctx.listener,
		ingress: ctx.ingress,
		gatePassed: ctx.gatePassed,
		mode: ctx.policy.transportMode(),
	});

/**
 * A call that starts a shell or reads its output obeys the transport rule of the terminal socket (judged on the TCP peer, FORBIDDEN
 * with `TRANSPORT_REFUSED_MESSAGE`). The refusal is audited like the socket's.
 */
function requireShell(
	ctx: Context & { session: NonNullable<Context["session"]> },
	which: "refusal" | "consoleRefusal",
): void {
	if (!shellTransport(ctx)) {
		ctx[which]("transport", ctx.ip, undefined, ctx.session.ownerId);
		throw new NeoError("FORBIDDEN", TRANSPORT_REFUSED_MESSAGE);
	}
}

const shellProcedure = (which: "refusal" | "consoleRefusal") =>
	authedProcedure.use(({ ctx, next }) => {
		requireShell(ctx, which);
		return next();
	});

export const terminalShellProcedure = shellProcedure("refusal");

/**
 * The terminal's transport rule (refusals audited like the socket's) for a call that is not a terminal call but ends in a shell all
 * the same: the ticket of the VS Code app in the Desktop view.
 */
export function requireTerminalShell(
	ctx: Context & { session: NonNullable<Context["session"]> },
): void {
	requireShell(ctx, "refusal");
}

/**
 * A VM console is a keyboard into a machine: the same rule as the terminal, audited as `console.refused <reason>`.
 */
export const consoleShellProcedure = shellProcedure("consoleRefusal");
