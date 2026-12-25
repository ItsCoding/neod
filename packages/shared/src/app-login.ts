import { z } from "zod";
import { GatewayLabel, RouteAuth, RouteOwner } from "./gateway.js";
import { hasUnsafeNameChar } from "./passkeys.js";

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

/** Who gets in: the value of the address and, with `login`, the rules of its sign-in. */
export interface Reach {
	auth: RouteAuth;
	policy: LoginPolicy | null;
}

/** Whether the rules `open` already let `path` through. */
const covered = (path: string, open: readonly string[]) =>
	open.some(
		(rule) =>
			rule === path ||
			(rule.endsWith("/*") && path.startsWith(rule.slice(0, -1))),
	);

/** What a change says that leaves an app, told who signed in before, with visitors it is told nothing about. */
export const TOLD_NO_MORE =
	"the app is no longer told who signed in, and may treat a visitor as its owner";

/** In which ways `after` lets more in than `before`; empty: in none. The server asks `widen` by this, the web too. */
export function openings(before: Reach, after: Reach): string[] {
	// an app that was told a name may take a request without one for its owner's
	const told = before.auth === "login" && before.policy?.tellApp === true;
	if (after.auth === "none")
		return before.auth === "none"
			? []
			: [
					"anyone who reaches the address gets in without a sign-in",
					...(told ? [TOLD_NO_MORE] : []),
				];
	// an open address cannot be opened more
	if (before.auth === "none") return [];
	if (after.auth === "neo")
		return before.auth === "login"
			? ["the neod desktop is enough, without the rules of this sign-in"]
			: [];
	const was =
		before.auth === "login"
			? (before.policy ?? DEFAULT_LOGIN_POLICY)
			: DEFAULT_LOGIN_POLICY;
	const will = after.policy ?? DEFAULT_LOGIN_POLICY;
	const found: string[] = [];
	if (told && !will.tellApp) found.push(TOLD_NO_MORE);
	if (was.require === "passkey" && will.require === "session")
		found.push("a passkey is no longer asked for");
	if (will.skipLan && !was.skipLan)
		found.push("visitors from the home network get in without a sign-in");
	const paths = will.openPaths.filter((p) => !covered(p, was.openPaths));
	if (paths.length > 0)
		found.push(`these paths get in without a sign-in: ${paths.join(", ")}`);
	return found;
}

/** The open paths the apps of two phone apps need, offered as presets. */
export const PHONE_PATHS = {
	immich: ["/api/*"],
	nextcloud: [
		"/remote.php/*",
		"/status.php",
		"/index.php/login/v2",
		"/index.php/login/v2/*",
	],
} as const;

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

export const PersonId = z.string().regex(/^[0-9a-f]{32}$/);

/** What apps are told about the owner (`appLogin.owner.get` and `.set`). */
export const OwnerDetails = z.strictObject({
	/** Apps keep their accounts by it. */
	shortName: PersonShortName,
	/** Null: none, and apps are told none. */
	email: PersonEmail.nullable(),
	/** One line without control characters; the server checks that and drops the space around it. */
	displayName: z.string().max(100),
});
export type OwnerDetails = z.infer<typeof OwnerDetails>;

/** A new key for the signed pass (`appLogin.key.rotate`). `immediately`: the old ones are gone at once. */
export const KeyRotate = z.strictObject({ immediately: z.boolean() });
export type KeyRotate = z.infer<typeof KeyRotate>;

export const KeyRotated = z.strictObject({
	signsFrom: z.number().int(),
	/** Set where another key signed until now: when it leaves the list, and a copied list is copied again. */
	oldLeaves: z.number().int().optional(),
});
export type KeyRotated = z.infer<typeof KeyRotated>;

/**
 * Who may open one address and, with `login`, what its sign-in asks (`network.gateway.route.set`). `policy` omitted: what is
 * stored stays. `widen`: the caller knows this opens the address to more, and the owner's password is asked. `confirmUnknown`:
 * the owner's word that the app may be told who signed in although neod cannot see its ports (a machine, a device). `guests`:
 * the whole set of guests who may open the address; omitted, they stay. Each one who is new opens it to more.
 */
export const SignInSet = z.strictObject({
	id: RouteId,
	auth: RouteAuth,
	policy: LoginPolicy.optional(),
	widen: z.boolean().optional(),
	confirmUnknown: z.boolean().optional(),
	guests: z.array(PersonId).max(50).optional(),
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

/** An address as the screens show it (`network.gateway.route.get` and `.list`). */
export const SignInAddress = SignInSettings.extend({
	host: z.string().max(253),
	owner: RouteOwner,
	/** False: the gateway runs another `auth` than the stored one; `runs` says which. */
	live: z.boolean(),
	/** Of the last configuration the gateway took; null: that one does not serve the address, or none was taken yet. */
	runs: RouteAuth.nullable(),
	/** The app's id in the pass; null until the address asked for sign-in once. */
	clientId: z.string().nullable(),
	/** The guests who were given the address: every guest but removed ones. */
	guests: z.array(PersonId),
	/** A public name of the same machine or service that lets anyone on the Internet in, without this sign-in. */
	publicName: z.string().max(253).optional(),
	/** neod does not know that the name leads to this address's port: it reaches the same machine or service. */
	publicNameBeside: z.literal(true).optional(),
	/** A public name behind Cloudflare Access leads there too: Cloudflare's list decides who gets in at it. */
	behindAccess: z.literal(true).optional(),
	/** Set for an address marked on the server as another neod: that one is told no name. */
	otherNeod: z.literal(true).optional(),
});
export type SignInAddress = z.infer<typeof SignInAddress>;

/** `network.gateway.route.list`: every address but the panel's and VS Code's. */
export const SignInList = z.strictObject({
	/** Where an app fetches the pass keys; null while the gateway is not set up. */
	keysUrl: z.string().nullable(),
	addresses: z.array(SignInAddress),
});
export type SignInList = z.infer<typeof SignInList>;

/** What one path of an address answered one of this server's own addresses. */
export const VisitorProbe = z.strictObject({
	from: z.enum(["lan", "tailscale"]),
	path: z.string().max(200),
	status: z.number().int().nullable(),
	outcome: z.enum(["sign-in", "app", "refused", "down"]),
});
export type VisitorProbe = z.infer<typeof VisitorProbe>;

// ---- guests: what the owner's calls (`guests.*`) take and answer ---------------------------------------------------------

/** Names an app may treat as special. No guest gets one; the owner's name comes from the install and may be one. */
export const RESERVED_SHORT_NAMES: readonly string[] = [
	"admin",
	"administrator",
	"root",
	"owner",
	"superuser",
	"sysadmin",
	"system",
	"daemon",
	"nobody",
	"neo",
	"neod",
	"guest",
	"assistant",
	"external",
	"user",
	"support",
];

export const GuestShortName = PersonShortName.refine(
	(name) => !RESERVED_SHORT_NAMES.includes(name),
	{ message: "An app may treat this name as special: choose another one" },
);

/** `guests.add`:`apps` are the ids of the addresses the guest may open from the start. */
export const GuestAdd = z.strictObject({
	name: z
		.string()
		.trim()
		.min(1)
		.max(100)
		.refine((name) => !hasUnsafeNameChar(name), {
			message: "A name is one line of plain characters.",
		}),
	email: PersonEmail,
	shortName: GuestShortName,
	apps: z.array(RouteId).max(100),
});
export type GuestAdd = z.infer<typeof GuestAdd>;

/** `guests.link`, `switchOn`, `switchOff`, `remove`, `undo`, `signOutEverywhere`. */
export const GuestRef = z.strictObject({ id: PersonId });
/** `guests.give`, `take`: `app` is the id of an address. */
export const GuestApp = z.strictObject({ id: PersonId, app: RouteId });
/** `guests.take` also takes a right on an address that is switched off: `away` is its key in the list. */
export const GuestTake = z.union([
	GuestApp,
	z.strictObject({ id: PersonId, away: z.string().min(1).max(200) }),
]);
/** `guests.signOutApp`: `grant` as the list names it. */
export const GuestSignOutApp = z.strictObject({
	id: PersonId,
	grant: z.string().min(1).max(100),
});
/** `guests.removePasskey`: the guest's id and the passkey's id. */
export const GuestPasskeyRef = z.strictObject({
	id: PersonId,
	passkey: z.string().min(1).max(100),
});

/** What `guests.add` and `guests.link` answer: the invitation link, shown this once. */
export const GuestLink = z.strictObject({
	id: PersonId,
	url: z.string(),
	expiresAt: z.number().int(),
});
export type GuestLink = z.infer<typeof GuestLink>;

/**
 * What `guests.switchOn` answers. `fromBackup` is there when neod was restored since: the guest's passkeys are as in the
 * backup, one removed after it included, and these are they, to be removed where they should not work.
 */
export const GuestSwitchedOn = z.strictObject({
	ok: z.literal(true),
	fromBackup: z
		.array(
			z.strictObject({
				id: z.string(),
				name: z.string(),
				createdAt: z.number().int(),
				lastUsedAt: z.number().int().nullable(),
			}),
		)
		.optional(),
});
export type GuestSwitchedOn = z.infer<typeof GuestSwitchedOn>;

/** One guest of `guests.list`; removed ones are listed too, without passkeys and sessions, with the apps they had. */
export const GuestView = z.strictObject({
	id: PersonId,
	shortName: z.string(),
	email: z.string(),
	displayName: z.string(),
	state: PersonState,
	createdAt: z.number().int(),
	/** When the state last changed: for a removed guest the day of removal. */
	stateSince: z.number().int(),
	/** Ids of the addresses the guest may open. */
	apps: z.array(RouteId),
	/** The end of the open invitation link; null: none is open. */
	inviteUntil: z.number().int().nullable(),
	/** Set while neod was restored and the guest not switched on since: their passkeys are as in the backup. */
	fromBackup: z.literal(true).optional(),
	/** Rights on addresses that are switched off now, with what `take` names them by. */
	away: z
		.array(z.strictObject({ key: z.string(), name: z.string() }))
		.optional(),
	passkeys: z.array(
		z.strictObject({
			id: z.string(),
			name: z.string(),
			createdAt: z.number().int(),
			lastUsedAt: z.number().int().nullable(),
		}),
	),
	/** Set where this server has a public name behind Cloudflare Access: what neod ends does not end it there. */
	behindAccess: z.literal(true).optional(),
	/** Set while a sign-in of theirs at the sign-in page stands: in that browser their apps open without a passkey. */
	signedIn: z.literal(true).optional(),
	/** Where the guest is signed in, one entry per app. */
	sessions: z.array(
		z.strictObject({
			grant: z.string(),
			app: RouteId,
			userAgent: z.string(),
			network: z.string(),
			since: z.number().int(),
		}),
	),
});
export type GuestView = z.infer<typeof GuestView>;

/** One entry of `guests.apps`: an address a guest can be given. */
export const GuestAppChoice = z.strictObject({
	id: RouteId,
	label: GatewayLabel,
	auth: RouteAuth,
});
export type GuestAppChoice = z.infer<typeof GuestAppChoice>;

// ---- the assistant and one app (`network.gateway.assistant.*`) ----------------------------------------------------------

/** How long a leave lasts when nothing else is chosen, and at most, in minutes. */
export const ASSISTANT_MINUTES = 15;
export const ASSISTANT_MINUTES_MAX = 60;
/** How many requests one leave carries. */
export const ASSISTANT_REQUESTS_MAX = 500;
/** The most of a body that is sent or given back. */
export const ASSISTANT_BODY_MAX = 200_000;

export const AssistantMinutes = z
	.number()
	.int()
	.min(1)
	.max(ASSISTANT_MINUTES_MAX);

/** `allow`: `host` and `minutes` are what the owner was shown. */
export const AssistantAllow = z.strictObject({
	route: RouteId,
	host: z.string().max(253),
	minutes: AssistantMinutes,
	chatId: z.string().min(1).max(100),
});
export type AssistantAllow = z.infer<typeof AssistantAllow>;

/** A header value: one line, at most 500 letters. */
const OneLine = z
	.string()
	.max(500)
	.regex(/^[\t\u0020-\u007e]*$/, "A header value is one line of plain text");

export const AssistantRequest = z.strictObject({
	route: RouteId,
	method: z.enum(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]),
	path: z.string().max(2000),
	headers: z
		.strictObject({
			accept: OneLine,
			"content-type": OneLine,
			"x-csrf-token": OneLine,
			"x-xsrf-token": OneLine,
			"x-requested-with": OneLine,
		})
		.partial()
		.optional(),
	body: z.string().max(ASSISTANT_BODY_MAX).optional(),
});
export type AssistantRequest = z.infer<typeof AssistantRequest>;

/** The words of the question to the owner, built from neod's own data and never from what the Assistant wrote. */
export function assistantQuestion(input: {
	name: string;
	host: string;
	minutes: number;
	unseen: boolean;
}): string {
	const time = `${input.minutes} ${input.minutes === 1 ? "minute" : "minutes"}`;
	const unseen = input.unseen
		? " neod cannot see what this machine or device can reach from there."
		: "";
	return `The Assistant may read and change things in ${input.name} (${input.host}) with your rights, for ${time}.${unseen}`;
}

/** `question({route})`: what the panel shows before the OK. `refused`: why this address cannot be given, else null. */
export const AssistantQuestionView = z.strictObject({
	name: z.string(),
	host: z.string(),
	/** The address asks for a passkey, so the OK does too. */
	passkey: z.boolean(),
	/** neod cannot see what a machine or a device reaches. */
	unseen: z.boolean(),
	refused: z.string().nullable(),
});
export type AssistantQuestionView = z.infer<typeof AssistantQuestionView>;

/** `running`: it can be used now. `expired`: its time ran out. `ended`: ended before that. */
export const AssistantLeaveState = z.enum(["running", "ended", "expired"]);
export type AssistantLeaveState = z.infer<typeof AssistantLeaveState>;

/** One leave of `list()`, newest first: the app, its address, the chat, start and end, and its state. */
export const AssistantLeaveView = z.strictObject({
	id: z.string(),
	chatId: z.string(),
	/** The app's name. */
	name: z.string(),
	/** The app's address. */
	host: z.string(),
	createdAt: z.number().int(),
	expiresAt: z.number().int(),
	/** When it ended; null while it runs. */
	endedAt: z.number().int().nullable(),
	state: AssistantLeaveState,
	running: z.boolean(),
	/** How many requests were sent with it. */
	requests: z.number().int(),
});
export type AssistantLeaveView = z.infer<typeof AssistantLeaveView>;

/** One request of `log({id})`, oldest first. The path is without query and fragment. */
export const AssistantRequestRecord = z.strictObject({
	at: z.number().int(),
	method: z.string(),
	path: z.string(),
	/** Null: no answer came. */
	status: z.number().int().nullable(),
});
export type AssistantRequestRecord = z.infer<typeof AssistantRequestRecord>;

/** `apps()`: what can be asked for, and the running leave of the asking chat (for the panel: of any chat). */
export const AssistantAppsView = z.strictObject({
	apps: z.array(
		z.strictObject({ route: RouteId, name: z.string(), host: z.string() }),
	),
	leave: AssistantLeaveView.nullable(),
});
export type AssistantAppsView = z.infer<typeof AssistantAppsView>;

/** What an app answered. `location` is a path on the same address; `outside`: it pointed somewhere else. */
export const AssistantReply = z.strictObject({
	status: z.number().int(),
	contentType: z.string().nullable(),
	location: z.string().nullable(),
	outside: z.boolean(),
	body: z.string(),
	truncated: z.boolean(),
	/** The value of the app's request-forgery cookie, to send back as `x-csrf-token` or `x-xsrf-token`. */
	csrf: z.string().nullable(),
});
export type AssistantReply = z.infer<typeof AssistantReply>;

/** What `request` (and the tool `app_request`) answers when no leave covers the call: nothing was sent. */
export const AssistantNeedsOwner = z.strictObject({
	needsOwner: z.literal(true),
	route: RouteId,
	name: z.string(),
	host: z.string(),
	/** The longest the owner can choose. */
	maxMinutes: z.number().int(),
	reason: z.string(),
});
export type AssistantNeedsOwner = z.infer<typeof AssistantNeedsOwner>;

/** What a visitor who is not signed in gets for an address, asked through Caddy (`network.gateway.route.check`). */
export const VisitorCheck = z.strictObject({
	at: z.number().int(),
	status: z.number().int().nullable(),
	/** Where it sends the visitor, without the query. */
	to: z.string().max(300).nullable(),
	outcome: VisitorProbe.shape.outcome,
	message: z.string().max(300),
	/** `/` and every open path, from each address; the fields above are those of the first. */
	probes: z.array(VisitorProbe),
});
export type VisitorCheck = z.infer<typeof VisitorCheck>;
