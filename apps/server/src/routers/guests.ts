import {
	type GatewayRoute,
	GuestAdd,
	GuestApp,
	GuestAppChoice,
	GuestLink,
	GuestPasskeyRef,
	GuestRef,
	GuestSignOutApp,
	GuestSwitchedOn,
	GuestTake,
	GuestView,
	internalHost,
	LOGIN_LABEL,
	NeoError,
} from "@neo/shared";
import { z } from "zod";
import { keepGone } from "../app-login/gone.js";
import {
	accessOf,
	awayOf,
	giveAccess,
	shareable,
	takeAccess,
	takeAway,
} from "../app-login/guest-access.js";
import { createGuestPasskeys } from "../app-login/guest-passkeys.js";
import { appSignIns, hasSignIn } from "../app-login/guest-sessions.js";
import { createGuests } from "../app-login/guests.js";
import { behindAccess } from "../app-login/public-rules.js";
import { assertGuestIsNamed } from "../app-login/told.js";
import { auditActor } from "../auth/audit.js";
import type { Context } from "../context.js";
import { readGatewaySettings } from "../gateway/service.js";
import {
	authedProcedure,
	criticalProcedure,
	requirePanelSession,
	router,
} from "../trpc.js";

// What the owner does with guests. Whatever lets somebody in asks for the password (`criticalProcedure`); taking away needs
// the panel's session only. An API token and an Assistant run change nothing here. The invitation's link is in one answer and
// nowhere else.

const Done = z.strictObject({ ok: z.literal(true) });
const DONE = { ok: true } as const;

/** What the calls work with. UNAVAILABLE without the feature, the gateway or its names. */
function world(ctx: Context) {
	const { db, clock, config } = ctx.deps;
	const gateway = ctx.services.gateway;
	const names = readGatewaySettings(db).names;
	if (!config.features.includes("app-login") || !gateway || !names)
		throw new NeoError(
			"UNAVAILABLE",
			"Guests need sign-in with neod (the feature app-login) and the gateway's names.",
		);
	const loginHost = internalHost(LOGIN_LABEL, names);
	const routes = () => gateway.routes();
	const guests = createGuests(db, clock, keepGone(db));
	return {
		db,
		now: clock,
		routes,
		guests,
		by: { ...auditActor(ctx), ip: ctx.ip },
		passkeys: createGuestPasskeys(db, {
			now: clock,
			rpId: () => names.base,
			origin: () => `https://${loginHost}`,
		}),
		/** The address a call names; NOT_FOUND for none, and for neod's own page and VS Code. */
		app(id: string): GatewayRoute {
			const found = shareable(routes()).find((route) => route.id === id);
			if (!found) throw new NeoError("NOT_FOUND", "There is no such address.");
			return found;
		},
		link(made: { id: string; secret: string; expiresAt: number }): GuestLink {
			return {
				id: made.id,
				url: `https://${loginHost}/invite#${made.secret}`,
				expiresAt: made.expiresAt,
			};
		},
	};
}

function view(w: ReturnType<typeof world>): GuestView[] {
	const routes = w.routes();
	return w.guests.list().map((guest) => {
		const apps = accessOf(w.db, guest.id, routes).map((route) => route.id);
		const away = awayOf(w.db, guest.id, routes);
		return {
			id: guest.id,
			shortName: guest.shortName,
			email: guest.email,
			displayName: guest.displayName,
			state: guest.state,
			createdAt: guest.createdAt,
			stateSince: guest.stateSince,
			apps,
			inviteUntil: guest.inviteUntil,
			...(guest.fromBackup && { fromBackup: true as const }),
			...(away.length > 0 && { away }),
			...(hasSignIn(w.db, w.now(), guest.id) && { signedIn: true as const }),
			...(behindAccess(w.db) && { behindAccess: true as const }),
			passkeys: passkeysOf(w, guest.id),
			sessions: appSignIns(w.db, w.now(), guest.id).filter((row) =>
				apps.includes(row.app),
			),
		};
	});
}

const passkeysOf = (w: ReturnType<typeof world>, id: string) =>
	w.passkeys.list(id).map(({ id, name, createdAt, lastUsedAt }) => ({
		id,
		name,
		createdAt,
		lastUsedAt,
	}));

export const guestsRouter = router({
	/** Every guest, removed ones too: each with its state and since when. */
	list: authedProcedure
		.output(z.array(GuestView))
		.query(({ ctx }) => view(world(ctx))),

	/** The addresses a guest can be given. */
	apps: authedProcedure.output(z.array(GuestAppChoice)).query(({ ctx }) =>
		shareable(world(ctx).routes()).map((route) => ({
			id: route.id,
			label: route.label,
			auth: route.auth,
		})),
	),

	add: criticalProcedure
		.input(GuestAdd)
		.output(GuestLink)
		.mutation(({ ctx, input }) => {
			const w = world(ctx);
			// one transaction: a wrong address adds nobody
			return w.db.transaction(() => {
				const apps = [...new Set(input.apps)].map((id) => w.app(id));
				for (const route of apps)
					assertGuestIsNamed(w.db, w.routes(), route, false);
				const made = w.guests.add(input, w.by);
				for (const route of apps)
					giveAccess(w.db, w.now(), made.id, route, w.by);
				return w.link(made);
			});
		}),

	/** A new link: for a new device, or when the first one ran out. The old one stops working. */
	link: criticalProcedure
		.input(GuestRef)
		.output(GuestLink)
		.mutation(({ ctx, input }) => {
			const w = world(ctx);
			return w.link({ id: input.id, ...w.guests.newLink(input.id, w.by) });
		}),

	give: criticalProcedure
		.input(GuestApp)
		.output(Done)
		.mutation(({ ctx, input }) => {
			const w = world(ctx);
			const route = w.app(input.app);
			assertGuestIsNamed(w.db, w.routes(), route, false);
			giveAccess(w.db, w.now(), input.id, route, w.by);
			return DONE;
		}),

	switchOn: criticalProcedure
		.input(GuestRef)
		.output(GuestSwitchedOn)
		.mutation(({ ctx, input }) => {
			const w = world(ctx);
			// what the guest still has counts as giving it now does
			for (const route of accessOf(w.db, input.id, w.routes()))
				assertGuestIsNamed(w.db, w.routes(), route, true);
			const { fromBackup } = w.guests.switchOn(input.id, w.by);
			return fromBackup
				? { ...DONE, fromBackup: passkeysOf(w, input.id) }
				: DONE;
		}),

	take: authedProcedure
		.input(GuestTake)
		.output(Done)
		.mutation(({ ctx, input }) => {
			requirePanelSession(ctx);
			const w = world(ctx);
			if ("away" in input)
				takeAway(w.db, w.now(), input.id, input.away, w.routes(), w.by);
			else takeAccess(w.db, w.now(), input.id, w.app(input.app), w.by);
			return DONE;
		}),

	switchOff: authedProcedure
		.input(GuestRef)
		.output(Done)
		.mutation(({ ctx, input }) => {
			requirePanelSession(ctx);
			const w = world(ctx);
			w.guests.switchOff(input.id, w.by);
			return DONE;
		}),

	remove: authedProcedure
		.input(GuestRef)
		.output(Done)
		.mutation(({ ctx, input }) => {
			requirePanelSession(ctx);
			const w = world(ctx);
			w.guests.remove(input.id, w.by);
			return DONE;
		}),

	/** Brings a removed guest back, switched off. */
	undo: authedProcedure
		.input(GuestRef)
		.output(Done)
		.mutation(({ ctx, input }) => {
			requirePanelSession(ctx);
			const w = world(ctx);
			w.guests.undo(input.id, w.by);
			return DONE;
		}),

	signOutEverywhere: authedProcedure
		.input(GuestRef)
		.output(Done)
		.mutation(({ ctx, input }) => {
			requirePanelSession(ctx);
			const w = world(ctx);
			w.guests.signOutEverywhere(input.id, w.by);
			return DONE;
		}),

	signOutApp: authedProcedure
		.input(GuestSignOutApp)
		.output(Done)
		.mutation(({ ctx, input }) => {
			requirePanelSession(ctx);
			const w = world(ctx);
			w.guests.signOutApp(input.id, input.grant, w.by);
			return DONE;
		}),

	/** Also the last one: the guest then needs a new link to get in again. */
	removePasskey: authedProcedure
		.input(GuestPasskeyRef)
		.output(Done)
		.mutation(({ ctx, input }) => {
			requirePanelSession(ctx);
			const w = world(ctx);
			w.passkeys.remove(input.id, input.passkey, w.by, { keepOne: false });
			return DONE;
		}),
});
