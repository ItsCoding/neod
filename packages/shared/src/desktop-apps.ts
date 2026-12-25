import { z } from "zod";
import { IconRef, PLAIN_TEXT } from "./desktop-prefs.js";
import {
	GatewayLabel,
	RouteAccess,
	RouteAuth,
	RouteAuthChoice,
} from "./gateway.js";
import { StackName } from "./stack-names.js";
import { EpochMs } from "./terminal.js";

// The owner's own apps of the Desktop view (spec 9.5, 9.11): a title, an address and an icon, optionally with a gateway
// route when the address is a device on the home network. The address decides what the desktop frames and what the server
// dials, so every field is checked here once, and again by the server with the live picture of the gateway.

export const DesktopAppId = z.string().regex(/^[a-z0-9]{12}$/);
export type DesktopAppId = z.infer<typeof DesktopAppId>;

export const DesktopAppTitle = z
	.string()
	.trim()
	.min(1, "Give the app a name")
	.max(60, "At most 60 characters")
	.regex(PLAIN_TEXT, "Use plain characters only");

/**
 * An http or https address, at most 2048 characters, no user name or password, no whitespace or control characters.
 * `javascript:`, `data:`, `file:` and every other scheme stop here; the address is classified again by the server.
 */
export const DesktopAppUrl = z
	.string()
	.max(2048, "That address is too long")
	.refine(
		(text) => {
			// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point
			if (/[\u0000- \u007f-\u009f\\]/.test(text)) return false;
			let url: URL;
			try {
				url = new URL(text);
			} catch {
				return false;
			}
			return (
				(url.protocol === "http:" || url.protocol === "https:") &&
				url.username === "" &&
				url.password === "" &&
				url.hostname !== ""
			);
		},
		{ message: "Use an http:// or https:// address without a user name" },
	);

/** The route a LAN app gets (9.11): its name under the zone, who may open it, and how to talk to the device. */
export const DesktopAppRouteInput = z.strictObject({
	label: GatewayLabel,
	auth: RouteAuthChoice,
	access: RouteAccess,
	/** Accept a self-signed certificate of an https device. */
	tlsInsecure: z.boolean(),
});
export type DesktopAppRouteInput = z.infer<typeof DesktopAppRouteInput>;

export const DesktopAppRoute = z.strictObject({
	routeId: z.string().regex(/^[a-z0-9]{12}$/),
	label: GatewayLabel,
	/** `https://<label>.<sub>.<base>`; empty while the gateway has no names. */
	origin: z.string(),
	auth: RouteAuth,
	access: RouteAccess,
	tlsInsecure: z.boolean(),
	/** The pinned address the route dials (a host name in `url` was resolved once). */
	ip: z.string(),
	port: z.number().int().min(1).max(65535),
	scheme: z.enum(["http", "https"]),
	/** Why the gateway left the route out of its configuration (the address now collides with this host), or null. */
	disabled: z.string().nullable(),
});
export type DesktopAppRoute = z.infer<typeof DesktopAppRoute>;

export const DesktopApp = z.strictObject({
	id: DesktopAppId,
	title: DesktopAppTitle,
	url: DesktopAppUrl,
	icon: IconRef,
	route: DesktopAppRoute.nullable(),
	createdAt: EpochMs,
	updatedAt: EpochMs,
});
export type DesktopApp = z.infer<typeof DesktopApp>;

/**
 * The icon of an app that picked none: its own (the favicon the server finds at a routed app's upstream), and the globe
 * where there is none. Apps saved before milestone AI held `builtin:globe`, the default then; migration 0022 rewrote those
 * rows to this marker once, so a stored globe is an explicit choice now.
 */
export const DEFAULT_APP_ICON: IconRef = { kind: "favicon" };

export const DesktopAppCreateInput = z.strictObject({
	title: DesktopAppTitle,
	url: DesktopAppUrl,
	icon: IconRef.optional(),
	/** Route the address through neo (a LAN device): needs a signed-in session. */
	route: DesktopAppRouteInput.optional(),
	/** The call may open what another address asks sign-in for (the password is asked). */
	widen: z.boolean().optional(),
});
export type DesktopAppCreateInput = z.infer<typeof DesktopAppCreateInput>;

export const DesktopAppUpdateInput = z.strictObject({
	id: DesktopAppId,
	title: DesktopAppTitle.optional(),
	url: DesktopAppUrl.optional(),
	icon: IconRef.optional(),
	/** An object sets or changes the route; `null` removes it (the app becomes a link that opens in a tab). */
	route: DesktopAppRouteInput.nullable().optional(),
	/** As for a new app. */
	widen: z.boolean().optional(),
});
export type DesktopAppUpdateInput = z.infer<typeof DesktopAppUpdateInput>;

export const DesktopAppIdInput = z.strictObject({ id: DesktopAppId });
export type DesktopAppIdInput = z.infer<typeof DesktopAppIdInput>;

export const DesktopAppDeleteInput = z.strictObject({
	id: DesktopAppId,
	/** The owner's step for an app with sign-in: see `network.gateway.route.set`. */
	widen: z.boolean().optional(),
});

export const DesktopAppCheckInput = z.strictObject({ url: DesktopAppUrl });
export type DesktopAppCheckInput = z.infer<typeof DesktopAppCheckInput>;

/** What the server found when it looked at the address: where it would route to, and whether the device answers. */
export const DesktopAppCheckResult = z.strictObject({
	/** The pinned IPv4 address. */
	ip: z.string(),
	port: z.number().int().min(1).max(65535),
	scheme: z.enum(["http", "https"]),
	/** The host as typed (an address or a name). */
	hostname: z.string(),
	/** A name was resolved: every address it gave (all passed the check). */
	resolved: z.array(z.string()).nullable(),
	tcp: z.enum(["ok", "refused", "timeout"]),
	/** https only: `untrusted` suggests "Accept a self-signed certificate". */
	certificate: z.enum(["trusted", "untrusted", "unknown"]).nullable(),
});
export type DesktopAppCheckResult = z.infer<typeof DesktopAppCheckResult>;

// ---- detected sources (9.5) ----

/** A public name of a stack (Cloudflare): opens in a browser tab. */
export const DesktopPublicSource = z.strictObject({
	id: z.string().min(1).max(100),
	stack: StackName,
	hostname: z.string(),
	url: z.string(),
	service: z.string(),
	enabled: z.boolean(),
	access: z.enum(["public", "access"]),
});
export type DesktopPublicSource = z.infer<typeof DesktopPublicSource>;

/** A direct LAN port of a stack: opens in a browser tab. `url` is empty while the host's LAN address is unknown. */
export const DesktopDirectSource = z.strictObject({
	stackId: z.string().regex(/^[a-z0-9]{12}$/),
	stack: StackName,
	service: z.string(),
	hostPort: z.number().int(),
	url: z.string(),
});
export type DesktopDirectSource = z.infer<typeof DesktopDirectSource>;

/** A stack service that listens on a web port but has no internal address: "Make available in the desktop". */
export const DesktopCandidate = z.strictObject({
	stack: StackName,
	service: z.string(),
	port: z.number().int().min(1).max(65535),
});
export type DesktopCandidate = z.infer<typeof DesktopCandidate>;

export const DesktopSourcesInput = z.strictObject({
	/** Also work out the candidates (reads the compose analysis of stacks). */
	candidates: z.boolean().optional(),
});
export type DesktopSourcesInput = z.infer<typeof DesktopSourcesInput>;

export const DesktopSources = z.strictObject({
	publicNames: z.array(DesktopPublicSource),
	direct: z.array(DesktopDirectSource),
	candidates: z.array(DesktopCandidate),
});
export type DesktopSources = z.infer<typeof DesktopSources>;

/** `app:<id>` / `pub:<id>` / `direct:<id>` / `svc:<id>` / `builtin:<id>` helpers (spec 9.5). */
export const appRef = {
	builtin: (id: string) => `builtin:${id}`,
	service: (routeId: string) => `svc:${routeId}`,
	publicName: (id: string) => `pub:${id}`,
	direct: (stackId: string) => `direct:${stackId}`,
	custom: (id: string) => `app:${id}`,
};

/** The ports a stack service is offered on when it listens on one of them (the candidates of `sources.list`). */
export const WEB_PORTS: readonly number[] = [
	80, 443, 3000, 3001, 5000, 5173, 8000, 8080, 8081, 8088, 8096, 8123, 8443,
	8888, 9000, 9090,
];
