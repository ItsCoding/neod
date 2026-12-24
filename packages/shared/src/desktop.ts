import { z } from "zod";
import { GatewayLabel, RouteAuth, RouteAuthChoice } from "./gateway.js";
import { DeviceInfo, EpochMs } from "./terminal.js";

// The Desktop view's service apps (spec section 5): the routes of the gateway that the desktop can show in a window.

/**
 * What the probe saw: `ok` (the app answered; the gateway lets the panel frame every internal app, whatever the app's own
 * headers say), `unknown` (not probed yet, a redirect, or no answer).
 */
export const ServiceFrame = z.enum(["ok", "unknown"]);
export type ServiceFrame = z.infer<typeof ServiceFrame>;

export const ServiceOwner = z.strictObject({
	kind: z.enum(["stack", "machine", "app", "vscode"]),
	/** The stack's name, the machine's name, the label of a custom app, or the machine a VS Code server runs on. */
	name: z.string().min(1).max(200),
});
export type ServiceOwner = z.infer<typeof ServiceOwner>;

/**
 * The app's own icon (milestone AI). The server finds it at the app's upstream and serves it from the panel's own origin
 * (`GET <PATH>/<routeId>`), so the panel's CSP never has to allow a foreign image.
 */
export const DESKTOP_ICON = {
	PATH: "/api/desktop/icon",
	/** An icon larger than this is refused, whatever it is. */
	MAX_BYTES: 256 * 1024,
	/** The longest side of a picture, in pixels (a favicon is 16 to 512; this stops a decompression bomb). */
	MAX_SIDE: 1024,
} as const;

/** A name of the panel's built-in icon set (the `neo.icon` label of a stack service may be one). */
export const ICON_NAME = /^[a-z0-9-]{1,40}$/;

export const OwnerRunState = z.enum(["running", "partial", "stopped"]);
export type OwnerRunState = z.infer<typeof OwnerRunState>;

export const ServiceApp = z.strictObject({
	routeId: z.string().regex(/^[a-z0-9]{12}$/),
	label: GatewayLabel,
	title: z.string().min(1).max(200),
	/** `https://<label>.<sub>.<base>` */
	origin: z.string(),
	owner: ServiceOwner,
	auth: RouteAuth,
	frame: ServiceFrame,
	checkedAt: EpochMs.nullable(),
	/**
	 * Where the app's own icon is served (same origin; the version in the query changes with the picture). `null`: the server
	 * looked and found none. Absent: it has not looked yet (it does, in the background, and answers within seconds), so the
	 * list is asked again shortly.
	 */
	iconUrl: z.string().nullable().optional(),
	/** The built-in icon the stack service asked for with the `neo.icon` label, or null/absent. */
	iconName: z.string().regex(ICON_NAME).nullable().optional(),
	/**
	 * Whether the Docker stack behind a stack-owned route runs: `stopped` (no container of it is up), `partial` (some are up,
	 * but not the service this route points at), `running`. `null`/absent: the owner is not a stack, or the server cannot tell.
	 */
	ownerState: OwnerRunState.nullable().optional(),
	/** The compose service the route points at, when `ownerState` is `partial` (so the note can name it). */
	ownerService: z.string().max(200).nullable().optional(),
});
export type ServiceApp = z.infer<typeof ServiceApp>;

/**
 * Where the grant exchange sends the browser after the ticket: a path of the app, never another origin. It must start
 * with `/` but not `//` or `/\` (both are read as a host by a browser) and is printable ASCII without a backslash: control
 * characters could split the `Location` header, and a character a header cannot carry would fail after the ticket was spent.
 * A caller percent-encodes anything else (`encodeURI`).
 */
export function isSafeNextPath(next: string): boolean {
	if (next.length < 1 || next.length > 2048) return false;
	if (!next.startsWith("/") || next.startsWith("//") || next.startsWith("/\\"))
		return false;
	return /^[\u0020-\u005b\u005d-\u007e]*$/.test(next);
}

export const SafeNextPath = z
	.string()
	.refine(isSafeNextPath, { message: "That is not a path of the app" });

export const ServiceRouteInput = z.strictObject({
	routeId: z.string().regex(/^[a-z0-9]{12}$/),
});
export type ServiceRouteInput = z.infer<typeof ServiceRouteInput>;

export const ServiceOpenInput = ServiceRouteInput.extend({
	next: SafeNextPath.optional(),
	/**
	 * This browser's device id (the terminal's). The VS Code route is a shell of a login user: its ticket is given only to the
	 * device that controls a terminal session on that machine, so a watching device cannot open it. Other apps ignore it.
	 */
	device: DeviceInfo.shape.id.optional(),
});
export type ServiceOpenInput = z.infer<typeof ServiceOpenInput>;

export const ServiceOpenResult = z.strictObject({
	/** The one-time URL the frame loads: it exchanges the ticket for the grant cookie and redirects to `next`. */
	url: z.string(),
	expiresAt: EpochMs,
});
export type ServiceOpenResult = z.infer<typeof ServiceOpenResult>;

export const ServiceProbeResult = z.strictObject({
	frame: ServiceFrame,
	checkedAt: EpochMs,
	/** One plain sentence: what the app answered, or why the probe did not decide. */
	detail: z.string().max(300),
});
export type ServiceProbeResult = z.infer<typeof ServiceProbeResult>;

export const ServiceSetAuthInput = ServiceRouteInput.extend({
	auth: RouteAuthChoice,
	/** The call may open what another address asks sign-in for (the password is asked). */
	widen: z.boolean().optional(),
});
export type ServiceSetAuthInput = z.infer<typeof ServiceSetAuthInput>;
