import { z } from "zod";
import { GatewayLabel, RouteAuth } from "./gateway.js";

// Sign in to apps with neod (feature `app-login`): what server and web share.

/** The label of the sign-in host, `login.<zone>`. An app that already holds it keeps it, and the feature stays off. */
export const LOGIN_LABEL = "login";

/**
 * A path of an app that stays open without the sign-in: an exact path, or everything below one (`/api/*`). Letters that need
 * no escaping only, no empty, `.` or `..` part, and never `/*`, which would switch the sign-in off altogether.
 */
export const BypassPath = z
	.string()
	.max(200)
	.regex(
		/^\/(?:[A-Za-z0-9._~-]+\/)*(?:[A-Za-z0-9._~-]*|\*)$/,
		"A path starts with / and may end in /*",
	)
	.refine((path) => path !== "/*", {
		message: "That would open the whole app",
	})
	.refine((path) => !path.split("/").some((p) => p === "." || p === ".."), {
		message: "A path cannot hold . or .. parts",
	});
export type BypassPath = z.infer<typeof BypassPath>;

/** What an address with `auth: "login"` asks of a visitor. */
export const LoginPolicy = z
	.strictObject({
		require: z.enum(["session", "passkey"]).default("session"),
		/** The app is told who signed in, by request headers and a signed token. */
		tellApp: z.boolean().default(false),
		/** No sign-in for a client on the LAN. */
		skipLan: z.boolean().default(false),
		openPaths: z.array(BypassPath).max(10).default([]),
	})
	.refine((policy) => !(policy.skipLan && policy.tellApp), {
		message:
			"An app that is told who signed in cannot skip the sign-in on the LAN: it would see nobody",
		path: ["skipLan"],
	});
export type LoginPolicy = z.infer<typeof LoginPolicy>;

export const DEFAULT_LOGIN_POLICY: LoginPolicy = LoginPolicy.parse({});

/** The one owner, or a guest: a guest signs in to apps and never to neod. */
export const PersonKind = z.enum(["owner", "guest"]);
export type PersonKind = z.infer<typeof PersonKind>;

/** `removed` keeps the row, so the e-mail stays known and can be refused. */
export const PersonState = z.enum(["invited", "active", "off", "removed"]);
export type PersonState = z.infer<typeof PersonState>;

/** The account name apps see (`Remote-User`). Unique without regard to case. */
export const PersonShortName = z
	.string()
	.regex(
		/^[a-z_][a-z0-9_.-]{0,31}$/,
		"A short name is lower-case letters, digits, . _ and -, up to 32, starting with a letter or _",
	);
export type PersonShortName = z.infer<typeof PersonShortName>;

export const PersonEmail = z.email().max(254);
export type PersonEmail = z.infer<typeof PersonEmail>;

export const PersonView = z.strictObject({
	/** Random, never reused: the `sub` of the token. */
	id: z.string().regex(/^[0-9a-f]{32}$/),
	kind: PersonKind,
	shortName: PersonShortName,
	/** Null until it is set. */
	email: PersonEmail.nullable(),
	displayName: z.string().max(100),
	state: PersonState,
});
export type PersonView = z.infer<typeof PersonView>;

const RouteId = z.string().regex(/^[a-z0-9]{12}$/);

/**
 * Who may open one address and, with `login`, what its sign-in asks (`network.gateway.route.set`). `policy` omitted: what is
 * stored stays. `widen`: the caller knows this opens the address to more, and the owner's password is asked. `confirmUnknown`:
 * the owner's word that the app may be told who signed in although neod cannot see its ports (a machine, a device).
 */
export const SignInSet = z.strictObject({
	id: RouteId,
	auth: RouteAuth,
	policy: LoginPolicy.optional(),
	widen: z.boolean().optional(),
	confirmUnknown: z.boolean().optional(),
});
export type SignInSet = z.infer<typeof SignInSet>;

/** One address as its sign-in settings show it (`network.gateway.route.get`). */
export const SignInSettings = z.strictObject({
	id: RouteId,
	label: GatewayLabel,
	auth: RouteAuth,
	/** Null unless the address is `login`. */
	policy: LoginPolicy.nullable(),
	/** `seen` false: a machine or a device, whose ports neod cannot know. `direct`: ports that are reached past the gateway. */
	ports: z.strictObject({
		seen: z.boolean(),
		direct: z.array(z.number().int()),
	}),
	portsConfirmed: z.boolean(),
	/** `held-*`: "Tell the app" is on and the app is refused to whoever signs in, until that is put right. */
	identity: z.enum(["off", "told", "held-direct-port", "held-unconfirmed"]),
});
export type SignInSettings = z.infer<typeof SignInSettings>;

/** What a visitor who is not signed in gets for an address, asked through Caddy (`network.gateway.route.check`). */
export const VisitorCheck = z.strictObject({
	at: z.number().int(),
	status: z.number().int().nullable(),
	/** Where it sends the visitor, without the query. */
	to: z.string().max(300).nullable(),
	outcome: z.enum(["sign-in", "app", "refused", "down"]),
	message: z.string().max(300),
});
export type VisitorCheck = z.infer<typeof VisitorCheck>;
