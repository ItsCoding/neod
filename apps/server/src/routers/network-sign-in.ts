import {
	type GatewayRoute,
	internalHost,
	LOGIN_LABEL,
	NeoError,
	ownerSlotOf,
	SignInAddress,
	SignInList,
	SignInSet,
	SignInSettings,
	VisitorCheck,
} from "@neo/shared";
import { z } from "zod";
import { storedClient } from "../app-login/clients.js";
import { giveAccess, guestsOf, takeAccess } from "../app-login/guest-access.js";
import { behindAccess, publicForAnyone } from "../app-login/public-rules.js";
import {
	planSignIn,
	signInSettings,
	storeSignIn,
} from "../app-login/settings.js";
import { auditActor, writeAudit } from "../auth/audit.js";
import type { Context } from "../context.js";
import { otherNeodsOf } from "../gateway/other-neod.js";
import type { GatewayService } from "../gateway/service.js";
import {
	authedProcedure,
	consumeConfirmation,
	requirePanelSession,
	router,
} from "../trpc.js";

// The sign-in settings of an address (`network.gateway.route.*`): the one place where an address is opened to more.

const RouteRef = z.strictObject({ id: z.string().regex(/^[a-z0-9]{12}$/) });

function gatewayOf(ctx: Context): GatewayService {
	const gateway = ctx.services.gateway;
	if (!ctx.deps.config.features.includes("gateway") || !gateway)
		throw new NeoError("UNAVAILABLE", "The gateway is not enabled");
	return gateway;
}

// the VS Code server is a shell and stays desktop-only; the panel signs in by itself
const hasSignIn = (route: GatewayRoute) =>
	route.owner.kind !== "panel" && route.owner.kind !== "vscode";

function routeOf(
	ctx: Context,
	id: string,
): { gateway: GatewayService; route: GatewayRoute } {
	const gateway = gatewayOf(ctx);
	const route = gateway.routes().find((r) => r.id === id);
	if (!route || !hasSignIn(route))
		throw new NeoError("NOT_FOUND", "No such address");
	return { gateway, route };
}

/**
 * Stores the rules, switches the address and sets its guests; asks for `widen` and the password, once, where that lets more
 * in.
 */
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
	// the owner's own word about what neod cannot see, and who their guests are: not a program's
	if (input.confirmUnknown || input.guests) requirePanelSession(ctx);
	if (input.guests && !ctx.deps.config.features.includes("app-login"))
		throw new NeoError(
			"UNAVAILABLE",
			"Guests need sign-in with neod (the feature app-login)",
		);
	const plan = planSignIn(ctx.deps.db, route, input, gateway.routes());
	const widen = plan.openings.length > 0;
	if (widen) {
		if (!input.widen) {
			// a public name that only stays is no opening, and is not called one
			const what =
				plan.onlyStays ??
				`This opens ${route.label} to more: ${plan.openings.join("; ")}`;
			throw new NeoError(
				"INVALID",
				`${what}. Send widen: true (your password is asked), or leave it as it is.`,
			);
		}
		consumeConfirmation(ctx);
	}
	// the one password above covers a public name for anyone beside the address, which the openings name
	const step =
		widen && input.auth === "login" ? { widen, allow: () => {} } : { widen };
	// what is taken goes first and what is given comes last: nobody gets in under rules the owner did not see for them
	const by = { ...auditActor(ctx), ip: ctx.ip };
	for (const id of plan.take)
		takeAccess(ctx.deps.db, ctx.deps.clock(), id, route, by);
	const give = () => {
		for (const id of plan.give)
			giveAccess(ctx.deps.db, ctx.deps.clock(), id, route, by);
	};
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
		give();
	} else {
		// the address stays what it is, so the guests are given whether or not the gateway takes its configuration
		give();
		if (input.auth !== "none")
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

/** An address as the screens show it: its sign-in settings, and whether the gateway runs them. */
function signInAddress(
	ctx: Context,
	gateway: GatewayService,
	route: GatewayRoute,
): SignInAddress {
	const names = gateway.names();
	const runs = gateway.appliedAuth(route.id);
	const open = publicForAnyone(ctx.deps.db, route);
	return {
		...signInSettings(ctx.deps.db, route),
		host: names ? internalHost(route.label, names) : "",
		owner: route.owner,
		live: runs === route.auth,
		runs,
		clientId: storedClient(ctx.deps.db, route.owner)?.id ?? null,
		guests: guestsOf(ctx.deps.db, route.owner),
		...(open && { publicName: open.host }),
		...(open && !open.samePort && { publicNameBeside: true as const }),
		...(behindAccess(ctx.deps.db, route) && { behindAccess: true as const }),
		...(otherNeodsOf(ctx.deps.db, [route]).size > 0 && {
			otherNeod: true as const,
		}),
	};
}

export const signInRouter = router({
	get: authedProcedure
		.input(RouteRef)
		.output(SignInAddress)
		.query(({ ctx, input }) => {
			const { gateway, route } = routeOf(ctx, input.id);
			return signInAddress(ctx, gateway, route);
		}),

	/** Every address that can have a sign-in, for the lists and badges of the panel. */
	list: authedProcedure.output(SignInList).query(({ ctx }) => {
		const gateway = gatewayOf(ctx);
		if (!ctx.deps.config.features.includes("app-login"))
			throw new NeoError(
				"UNAVAILABLE",
				"Sign-in with neod is not switched on (the feature app-login)",
			);
		const names = gateway.names();
		return {
			keysUrl: names
				? `https://${internalHost(LOGIN_LABEL, names)}/.well-known/jwks.json`
				: null,
			addresses: gateway
				.routes()
				.filter(hasSignIn)
				.map((route) => signInAddress(ctx, gateway, route)),
		};
	}),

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
			const { gateway, route } = routeOf(ctx, input.id);
			if (route.auth === "login") return signInSettings(ctx.deps.db, route);
			const asked: SignInSet = { id: input.id, auth: "login" };
			const { openings } = planSignIn(
				ctx.deps.db,
				route,
				asked,
				gateway.routes(),
			);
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
			const { policy } = signInSettings(ctx.deps.db, route);
			return gateway.checkVisitor(route.id, policy?.openPaths ?? []);
		}),
});
