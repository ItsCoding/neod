import {
	DesktopApp,
	DesktopAppCheckInput,
	DesktopAppCheckResult,
	DesktopAppCreateInput,
	DesktopAppIdInput,
	DesktopAppUpdateInput,
	DesktopPrefs,
	DesktopPrefsInput,
	DesktopSources,
	DesktopSourcesInput,
	defaultDesktopPrefs,
	type GatewayRoute,
	NeoError,
	ownerSlotOf,
	ServiceApp,
	ServiceOpenInput,
	ServiceOpenResult,
	ServiceProbeResult,
	ServiceRouteInput,
	ServiceSetAuthInput,
} from "@neo/shared";
import { z } from "zod";
import { levelsOn } from "../access/enforce.js";
import { homePlace, toldOpening } from "../app-login/told.js";
import { auditActor, writeAudit } from "../auth/audit.js";
import type { Context } from "../context.js";
import {
	customWallpaperOf,
	readDesktopPrefs,
	writeDesktopPrefs,
} from "../desktop/prefs.js";
import type { DesktopServices } from "../desktop/service.js";
import {
	assertOpeningAllowed,
	assertStaysProtected,
	protectedBy,
	together,
} from "../gateway/routes.js";
import { onNotLive } from "../gateway/service.js";
import {
	allowOpening,
	authedProcedure,
	isPanelSession,
	router,
} from "../trpc.js";
import { featureOn } from "./machines.js";
import { Ok } from "./stub.js";
import { gateVsCodeTicket } from "./vscode.js";

// The Desktop view's server side (spec 5.5). Every procedure needs the features `desktop` and `desktop.services` and the
// gateway; opening a desktop-only app also needs the panel to be locked to the gateway (`gateway` transport mode), because
// the app's name only exists there.

/** The service apps, or UNAVAILABLE when a feature is off or the gateway is not enabled. */
/** The caller's network sees no Docker (the policy's level for it is `hidden`). */
function dockerHidden(ctx: Context): boolean {
	return (
		ctx.network !== undefined &&
		levelsOn(ctx.deps.db, ctx.network).docker === "hidden"
	);
}

export function desktopOf(ctx: Context): DesktopServices {
	const features = ctx.deps.config.features;
	if (
		!features.includes("desktop") ||
		!features.includes("desktop.services") ||
		!features.includes("gateway")
	)
		throw new NeoError("UNAVAILABLE", "This feature is not enabled");
	const desktop = ctx.services.desktop;
	if (!desktop) throw new NeoError("UNAVAILABLE", "The desktop is not enabled");
	return desktop;
}

/** The custom apps and the detected sources: the feature `desktop` only (links work without a gateway). */
function appsOf(ctx: Context) {
	featureOn(ctx, "desktop");
	const apps = ctx.services.desktopApps;
	if (!apps) throw new NeoError("UNAVAILABLE", "The desktop is not enabled");
	return apps;
}

/** Routing an app through neo is a gateway route: the service features and the gateway must be on. */
function routingOn(ctx: Context) {
	featureOn(ctx, "desktop.services");
	featureOn(ctx, "gateway");
}

const requestOf = (ctx: Context) => ({ origin: ctx.origin });

const audit = (ctx: Context, action: string, target: string) =>
	writeAudit(ctx.deps.db, ctx.deps.clock(), {
		...auditActor(ctx),
		action,
		target,
		ip: ctx.ip,
	});

/** The audit line of a custom app that was stored while its address did not get live. */
const auditNotLive = (ctx: Context, action: string) => (route: GatewayRoute) =>
	audit(
		ctx,
		`${action} routed ${route.label} (not applied)`,
		route.owner.kind === "app" ? route.owner.id : route.id,
	);

/** The top-level sections that differ, for the audit line (values can be long and are not logged). */
function changedSections(a: DesktopPrefs, b: DesktopPrefs): string[] {
	return (Object.keys(b) as (keyof DesktopPrefs)[]).filter(
		(key) => JSON.stringify(a[key]) !== JSON.stringify(b[key]),
	);
}

/** Stores the preferences, then keeps the one custom wallpaper in use and deletes the rest. */
function applyPrefs(ctx: Context, next: DesktopPrefs, action: string) {
	const db = ctx.deps.db;
	const before = readDesktopPrefs(db);
	const changed = changedSections(before, next);
	const hash = customWallpaperOf(next);
	const store = ctx.services.wallpaper;
	if (hash !== null) {
		if (!store) throw new NeoError("UNAVAILABLE", "The desktop is not enabled");
		if (!store.has(hash))
			throw new NeoError("INVALID", "Upload the wallpaper first");
	}
	if (changed.length > 0) {
		writeDesktopPrefs(db, next, ctx.deps.clock());
		audit(ctx, `${action} ${changed.join(",")}`, "desktop");
	}
	// Only the picture this save replaces goes away. Other files are left alone: one may be an upload the browser has just
	// made and not applied yet (a debounced save of something else can land between the upload and its `set`). Unapplied
	// leftovers are dropped by the next upload.
	const replaced = customWallpaperOf(before);
	if (replaced !== null && replaced !== hash) store?.remove(replaced);
	return next;
}

export const desktopRouter = router({
	/** The owner's desktop preferences (spec 9.8): one row, the whole object. Needs the feature `desktop` only. */
	prefs: router({
		get: authedProcedure.output(DesktopPrefs).query(({ ctx }) => {
			featureOn(ctx, "desktop");
			return readDesktopPrefs(ctx.deps.db);
		}),

		/** Replaces the whole object (schema-validated, at most 64 KB). A custom wallpaper must have been uploaded. */
		set: authedProcedure
			.input(DesktopPrefsInput)
			.output(DesktopPrefs)
			.mutation(({ ctx, input }) => {
				featureOn(ctx, "desktop");
				return applyPrefs(ctx, input, "desktop.prefs.set");
			}),

		/** "Reset desktop": the defaults again, and the custom wallpaper file is deleted. */
		reset: authedProcedure.output(DesktopPrefs).mutation(({ ctx }) => {
			featureOn(ctx, "desktop");
			return applyPrefs(ctx, defaultDesktopPrefs(), "desktop.prefs.reset");
		}),
	}),

	/** The owner's own apps (spec 9.5, 9.11). Reading needs the session; routing a LAN device through neo needs a signed-in session. */
	apps: router({
		list: authedProcedure
			.output(z.array(DesktopApp))
			.query(({ ctx }) => appsOf(ctx).list()),

		/**
		 * Looks at an address before it is routed: where it would point (a name is resolved once), whether the device answers
		 * and whether its certificate is trusted. Dials a LAN address, so it needs a signed-in session like creating the route.
		 */
		check: authedProcedure
			.input(DesktopAppCheckInput)
			.output(DesktopAppCheckResult)
			.mutation(({ ctx, input }) => {
				const apps = appsOf(ctx);
				routingOn(ctx);
				return apps.check(input.url, requestOf(ctx));
			}),

		create: authedProcedure
			.input(DesktopAppCreateInput)
			.output(DesktopApp)
			.mutation(async ({ ctx, input }) => {
				const apps = appsOf(ctx);
				if (input.route) {
					routingOn(ctx);
				}
				const app = await apps
					.create(input, requestOf(ctx), {
						allow: allowOpening(ctx, input.widen),
					})
					.catch(onNotLive(auditNotLive(ctx, "desktop.app.create")));
				audit(
					ctx,
					app.route
						? `desktop.app.create routed ${app.route.label} ${app.route.ip}:${app.route.port}`
						: "desktop.app.create",
					app.id,
				);
				return app;
			}),

		update: authedProcedure
			.input(DesktopAppUpdateInput)
			.output(DesktopApp)
			.mutation(async ({ ctx, input }) => {
				const apps = appsOf(ctx);
				if (input.route) routingOn(ctx);
				if (apps.updateNeedsRouting(input)) {
					routingOn(ctx);
				}
				const app = await apps
					.update(input, requestOf(ctx), {
						allow: allowOpening(ctx, input.widen),
					})
					.catch(onNotLive(auditNotLive(ctx, "desktop.app.update")));
				audit(
					ctx,
					app.route
						? `desktop.app.update routed ${app.route.label} ${app.route.ip}:${app.route.port}`
						: "desktop.app.update",
					app.id,
				);
				return app;
			}),

		/** Removes the app and, first, its route. */
		delete: authedProcedure
			.input(DesktopAppIdInput)
			.output(Ok)
			.mutation(async ({ ctx, input }) => {
				const apps = appsOf(ctx);
				const existing = apps.get(input.id);
				// No password: deleting stays possible. But once it is gone, nothing is left to ask for one when the same app
				// is added again without sign-in.
				if (existing.route?.auth === "login" && !isPanelSession(ctx))
					throw new NeoError(
						"FORBIDDEN",
						`${existing.title} has sign-in with neod, so only you, signed in to the panel, can delete it. No password is asked, and added again in the panel it starts without a sign-in.`,
					);
				const removed = await apps.delete(input.id);
				audit(
					ctx,
					removed.route
						? `desktop.app.delete routed ${removed.route.label}`
						: "desktop.app.delete",
					removed.id,
				);
				return { ok: true as const };
			}),

		/** Resolves the address again and pins the route to what it answers now. */
		recheck: authedProcedure
			.input(DesktopAppIdInput)
			.output(DesktopApp)
			.mutation(async ({ ctx, input }) => {
				const apps = appsOf(ctx);
				routingOn(ctx);
				const app = await apps.recheck(input.id, requestOf(ctx));
				audit(
					ctx,
					`desktop.app.recheck ${app.route?.ip ?? ""}:${app.route?.port ?? ""}`,
					app.id,
				);
				return app;
			}),
	}),

	/** What the stacks offer besides the gateway's routes (those stay in `services.list`). */
	sources: router({
		/**
		 * Public names and direct ports are cheap and always there. `candidates` (stack services that listen on a web port
		 * but have no internal address) reads every undeployed-address stack's compose analysis: ask for it only where it
		 * is shown (the Add app dialog).
		 */
		list: authedProcedure
			.input(DesktopSourcesInput.optional())
			.output(DesktopSources)
			.query(({ ctx, input }) =>
				appsOf(ctx).sources({ candidates: input?.candidates === true }),
			),
	}),

	services: router({
		/** Every route the desktop can show: stack names, machine web addresses and custom apps, with their access and framing. */
		list: authedProcedure.output(z.array(ServiceApp)).query(async ({ ctx }) => {
			const apps = await desktopOf(ctx).list();
			// Whether a stack runs (and its service names) is Docker's state: where Docker is hidden, the list keeps it back.
			if (!dockerHidden(ctx)) return apps;
			return apps.map(
				({ ownerState: _state, ownerService: _service, ...rest }) => rest,
			);
		}),

		/**
		 * A one-time URL that loads a desktop-only app in a frame: it exchanges a ticket (30 s, single use, bound to this
		 * session and the app) for the app's grant cookie and redirects into the app. A plain authed mutation (session, CSRF,
		 * Origin): a session guards opening an app; changing exposure is guarded where it is changed (owner decision Q4).
		 */
		open: authedProcedure
			.input(ServiceOpenInput)
			.output(ServiceOpenResult)
			.mutation(({ ctx, input }) => {
				const desktop = desktopOf(ctx);
				if (ctx.policy.transportMode() !== "gateway")
					throw new NeoError(
						"UNAVAILABLE",
						"Desktop apps need the gateway: lock the panel to it in Settings > Network",
					);
				// The VS Code app is a shell and the files of a login user: its ticket follows the terminal's rules (and is audited),
				// and its grant is its own, not the neo session.
				// The check runs inside `desktop.open` on the route it found, and a VS Code route is refused without it.
				return desktop.open(
					ctx.session.id,
					ctx.session.expiresAt,
					input.routeId,
					input.next ?? "/",
					(route) =>
						route.owner.kind === "vscode"
							? gateVsCodeTicket(ctx, route.owner.id, input.device)
							: ctx.session.expiresAt,
				);
			}),

		/** Asks the app itself whether the panel may frame it (a GET of `/` straight to its address). */
		probe: authedProcedure
			.input(ServiceRouteInput)
			.output(ServiceProbeResult)
			.mutation(({ ctx, input }) => desktopOf(ctx).probe(input.routeId)),

		/**
		 * "Refresh icon": forgets the cached icon of one route and searches for it again now (the same search, at the same
		 * pinned upstream under the owner's policy, as the automatic one; at most one per route every 30 seconds). It grants
		 * nothing new, so a plain authed mutation. The new icon shows in the list within seconds (the list polls).
		 */
		refreshIcon: authedProcedure
			.input(ServiceRouteInput)
			.output(Ok)
			.mutation(({ ctx, input }) => {
				const label = desktopOf(ctx).icons.refresh(input.routeId);
				audit(ctx, "desktop.service.refresh-icon", label);
				return { ok: true as const };
			}),

		/**
		 * Who may open a route. `none` to `neo` or `login` narrows it (the session is enough). `neo` to `none` exposes an app
		 * that may have no login of its own, so it needs a signed-in session, like switching an exposure on. Off `login` is
		 * not done here (`network.gateway.route.set`).
		 */
		setAuth: authedProcedure
			.input(ServiceSetAuthInput)
			.output(Ok)
			.mutation(async ({ ctx, input }) => {
				const desktop = desktopOf(ctx);
				const route = ctx.services.gateway
					?.routes()
					.find((r) => r.id === input.routeId);
				if (!route || route.owner.kind === "panel")
					throw new NeoError("NOT_FOUND", "No such app");
				const gateway = ctx.services.gateway;
				// before anything asks for the password: an address with sign-in is not taken off it from here
				assertStaysProtected(route.auth, input.auth);
				if (
					route.auth !== input.auth &&
					input.auth === "none" &&
					ctx.deps.config.features.includes("app-login")
				) {
					// opened beside an address that asks for sign-in: the owner's password step
					// a stack's name that is switched off has no route, so its stack is asked as well
					const beside =
						protectedBy(gateway?.routes() ?? [], route.owner, route.upstream)
							?.label ??
						(route.owner.kind === "stack"
							? ctx.services.publishing?.loginBeside(
									route.owner.id,
									ownerSlotOf(route.owner),
								)
							: null);
					const found = beside
						? {
								what: `${beside} asks for sign-in with neod, and ${route.label} would be open beside it`,
								label: beside,
							}
						: null;
					// open, it names nobody: beside what tells the app, said with the rest and under the same password
					const nameless = toldOpening(
						ctx.deps.db,
						gateway?.routes() ?? [],
						homePlace(ctx.deps.db, route),
						route.label,
						{ owner: route.owner },
					);
					const [first, ...rest] = [found, nameless].filter((o) => o !== null);
					assertOpeningAllowed(
						first ? together([first, ...rest]) : null,
						allowOpening(ctx, input.widen),
					);
				}
				if (route.auth !== input.auth) {
					try {
						// switched on beside a public name for anyone, the gateway asks for the owner's step
						await desktop.setAuth(input.routeId, input.auth, {
							allow: allowOpening(ctx, input.widen),
						});
					} catch (error) {
						// Stored but not live ("Saved, but the gateway could not apply it yet"): that is a change too.
						if (
							gateway?.routes().find((r) => r.id === route.id)?.auth ===
							input.auth
						)
							audit(
								ctx,
								`desktop.service.auth ${input.auth} (not applied)`,
								route.label,
							);
						throw error;
					}
					audit(ctx, `desktop.service.auth ${input.auth}`, route.label);
				} else if (input.auth !== "none" && gateway) {
					// A retry of a switch whose apply failed: the stored value is already the protected one, Caddy may still serve the app
					// openly, and the gateway does not retry a failed apply by itself. `apply` is a no-op when Caddy runs it.
					const applied = await gateway.apply();
					if (!applied.ok)
						throw new NeoError(
							"UNAVAILABLE",
							`The gateway could not apply it yet, so the app is still open: ${applied.message ?? "Caddy did not load the configuration"}`,
						);
					if (applied.changed)
						audit(ctx, `desktop.service.auth ${input.auth}`, route.label);
				}
				return { ok: true as const };
			}),
	}),
});
