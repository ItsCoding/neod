import {
	type GatewayRoute,
	NeoError,
	ownerSlotOf,
	SignInSet,
	SignInSettings,
	VisitorCheck,
} from "@neo/shared";
import { z } from "zod";
import {
	planSignIn,
	signInSettings,
	storeSignIn,
} from "../app-login/settings.js";
import { auditActor, writeAudit } from "../auth/audit.js";
import type { Context } from "../context.js";
import type { GatewayService } from "../gateway/service.js";
import {
	authedProcedure,
	consumeConfirmation,
	requirePanelSession,
	router,
} from "../trpc.js";

// The sign-in settings of an address (`network.gateway.route.*`): the one place where an address is opened to more.

const RouteRef = z.strictObject({ id: z.string().regex(/^[a-z0-9]{12}$/) });

function routeOf(
	ctx: Context,
	id: string,
): { gateway: GatewayService; route: GatewayRoute } {
	const gateway = ctx.services.gateway;
	if (!ctx.deps.config.features.includes("gateway") || !gateway)
		throw new NeoError("UNAVAILABLE", "The gateway is not enabled");
	const route = gateway.routes().find((r) => r.id === id);
	// the VS Code server is a shell and stays desktop-only; the panel signs in by itself
	if (!route || route.owner.kind === "panel" || route.owner.kind === "vscode")
		throw new NeoError("NOT_FOUND", "No such address");
	return { gateway, route };
}

/** Stores the rules and switches the address; asks for `widen` and the password where that lets more in. */
async function change(ctx: Context, input: SignInSet) {
	const { gateway, route } = routeOf(ctx, input.id);
	if (
		input.auth === "login" &&
		route.auth !== "login" &&
		!ctx.deps.config.features.includes("app-login")
	)
		throw new NeoError(
			"INVALID",
			"Sign-in with neod is not switched on (the feature app-login)",
		);
	// before the rules are stored: a switch that cannot be made leaves nothing behind
	if (input.auth === "login") await gateway.assertLoginOffered(route.auth);
	// the owner's own word about what neod cannot see: not a program's
	if (input.confirmUnknown) requirePanelSession(ctx);
	const plan = planSignIn(ctx.deps.db, route, input);
	const widen = plan.openings.length > 0;
	if (widen) {
		if (!input.widen)
			throw new NeoError(
				"INVALID",
				`This opens ${route.label} to more: ${plan.openings.join("; ")}. Send widen: true; your password is asked.`,
			);
		consumeConfirmation(ctx);
	}
	// the one password above covers a public name for anyone beside the address, which the openings name
	const step =
		widen && input.auth === "login" ? { widen, allow: () => {} } : { widen };
	// the rules first: a route that becomes `login` finds them in place
	if (plan.policy)
		storeSignIn(
			ctx.deps.db,
			ctx.deps.clock(),
			route,
			plan.policy,
			input.confirmUnknown ?? false,
		);
	const audit = () =>
		writeAudit(ctx.deps.db, ctx.deps.clock(), {
			...auditActor(ctx),
			action: `gateway.route.sign-in ${input.auth}${widen ? " widened" : ""}`,
			target: route.label,
			ip: ctx.ip,
		});
	if (input.auth !== route.auth) {
		try {
			const publishing = ctx.services.publishing;
			// a stack's name keeps the choice in its own row too, or the next deploy would bring the old one back
			if (route.owner.kind === "stack" && publishing)
				await publishing.setAuth(
					route.owner.id,
					ownerSlotOf(route.owner),
					input.auth,
					step,
				);
			else await gateway.setRouteAuth(route.id, input.auth, step);
		} catch (error) {
			// stored but not live yet is a change all the same
			if (gateway.routes().find((r) => r.id === route.id)?.auth === input.auth)
				audit();
			throw error;
		}
	} else if (input.auth !== "none") {
		// asked again: the value is stored, the loaded configuration may not have it yet (and is not retried by itself)
		try {
			await gateway.setRouteAuth(route.id, input.auth);
		} catch (error) {
			// the rules are stored above, and neod judges by them at once
			audit();
			throw error;
		}
	}
	audit();
	return signInSettings(ctx.deps.db, routeOf(ctx, input.id).route);
}

export const signInRouter = router({
	get: authedProcedure
		.input(RouteRef)
		.output(SignInSettings)
		.query(({ ctx, input }) =>
			signInSettings(ctx.deps.db, routeOf(ctx, input.id).route),
		),

	/**
	 * Who may open an address. What lets more in than before needs `widen` and the password; everything else only the
	 * session. The Assistant changes nothing here: it can only switch a sign-in on (`signInOn`).
	 */
	set: authedProcedure
		.input(SignInSet)
		.output(SignInSettings)
		.mutation(({ ctx, input }) => {
			if (ctx.assistant)
				throw new NeoError(
					"FORBIDDEN",
					"The Assistant cannot change who may open an address. It can switch a sign-in on where that lets nobody new in.",
				);
			return change(ctx, input);
		}),

	/**
	 * `none` or `neo` to `login`, with the rules the address had or the default ones, where that lets nobody new in. It takes
	 * no rules, so the Assistant may run it.
	 */
	signInOn: authedProcedure
		.input(RouteRef)
		.output(SignInSettings)
		.mutation(({ ctx, input }) => {
			const { route } = routeOf(ctx, input.id);
			if (route.auth === "login") return signInSettings(ctx.deps.db, route);
			const asked: SignInSet = { id: input.id, auth: "login" };
			const { openings } = planSignIn(ctx.deps.db, route, asked);
			if (openings.length > 0)
				throw new NeoError(
					"FORBIDDEN",
					`Asking for a sign-in here needs your password in the panel: ${openings.join("; ")}.`,
				);
			return change(ctx, asked);
		}),

	/** What a visitor who is not signed in gets, asked through Caddy. */
	check: authedProcedure
		.input(RouteRef)
		.output(VisitorCheck)
		.mutation(({ ctx, input }) => {
			const { gateway, route } = routeOf(ctx, input.id);
			return gateway.checkVisitor(route.id);
		}),
});
