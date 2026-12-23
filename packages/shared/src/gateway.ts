import { z } from "zod";
import { NeoError } from "./errors.js";
import { MachineUuid } from "./machines.js";
import { EpochMs } from "./terminal.js";

// Types of the gateway (1b.2b): the names under the owner's domain, the routes Caddy serves, the status the UI shows.
// Every string here ends up in Caddy's JSON, so the schemas refuse `{` and `}` by construction (Caddy placeholders,
// S2): a label or a domain is letters, digits and hyphens, nothing else.

const DNS_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** Labels that name neo's own routes and cannot be given to an app or a machine. */
export const RESERVED_LABELS = ["neo"] as const;

/** One DNS label, lower case. `xn--` (punycode) is refused so a look-alike name cannot be registered by accident. */
export const GatewayLabel = z
	.string()
	.regex(
		DNS_LABEL,
		"A name is letters, digits and hyphens (1 to 63), lower case",
	)
	.refine((label) => !label.startsWith("xn--"), {
		message: "A name cannot start with xn--",
	})
	.refine((label) => !(RESERVED_LABELS as readonly string[]).includes(label), {
		message: "This name is reserved for neod itself",
	});
export type GatewayLabel = z.infer<typeof GatewayLabel>;

/** The owner's domain, for example `example.net`: lower-case labels, at least two, a TLD of letters only. */
export const BaseDomain = z
	.string()
	.min(4)
	.max(200)
	.refine(
		(domain) => {
			const labels = domain.split(".");
			if (labels.length < 2) return false;
			if (!labels.every((label) => DNS_LABEL.test(label))) return false;
			return /^[a-z]{2,63}$/.test(labels[labels.length - 1] ?? "");
		},
		{
			message:
				"Enter a domain like example.com: lower-case letters, digits and hyphens, a top-level domain of letters",
		},
	);
export type BaseDomain = z.infer<typeof BaseDomain>;

/** The names of the gateway: private names are `<label>.<sub>.<base>`; the panel is `neo.<sub>.<base>`. */
export const GatewayNames = z.strictObject({
	base: BaseDomain,
	/** Default `lab`. */
	sub: GatewayLabel,
});
export type GatewayNames = z.infer<typeof GatewayNames>;

export const DEFAULT_SUB = "lab";

/** `<sub>.<base>`: the zone the wildcard certificate and both DNS instances cover. */
export const zoneOf = (names: GatewayNames): string =>
	`${names.sub}.${names.base}`;

/** `<label>.<sub>.<base>`. Only one level under the zone: the wildcard certificate covers exactly that. */
export const internalHost = (label: string, names: GatewayNames): string =>
	`${label}.${zoneOf(names)}`;

export const internalUrl = (label: string, names: GatewayNames): string =>
	`https://${internalHost(label, names)}`;

/** The panel's own name. */
export const PANEL_LABEL = "neo";
export const panelHost = (names: GatewayNames): string =>
	internalHost(PANEL_LABEL, names);
export const panelOrigin = (names: GatewayNames): string =>
	`https://${panelHost(names)}`;

/** The token of the Cloudflare account that answers the DNS-01 challenge: only these characters, so it is safe in a file. */
export const CloudflareToken = z
	.string()
	.min(20)
	.max(200)
	.regex(/^[A-Za-z0-9_-]+$/, "That is not a Cloudflare API token");
export type CloudflareToken = z.infer<typeof CloudflareToken>;

/** The owner id of a VS Code server's route: `host`, or the uuid of the machine it runs on. */
export const VsCodeOwnerId = z
	.string()
	.regex(/^(host|[a-z0-9][a-z0-9-]{0,63})$/);
export type VsCodeOwnerId = z.infer<typeof VsCodeOwnerId>;

/**
 * Names one of several routes of the same owner (a stack or a VM can have many internal names): an opaque id, 1 to 16
 * lower-case letters and digits. Absent means the owner's only route (slot `""`); panel, app and vscode routes never have one.
 */
export const RouteSlot = z.string().regex(/^[a-z0-9]{1,16}$/);
export type RouteSlot = z.infer<typeof RouteSlot>;

export const RouteOwner = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("panel") }),
	// The web VS Code (code-server) of a terminal session's machine. Desktop-only by construction: see `GatewayRoute`.
	z.strictObject({ kind: z.literal("vscode"), id: VsCodeOwnerId }),
	z.strictObject({
		kind: z.literal("machine"),
		uuid: MachineUuid,
		slot: RouteSlot.optional(),
	}),
	z.strictObject({
		kind: z.literal("stack"),
		id: z
			.string()
			.min(1)
			.max(64)
			.regex(/^[a-z0-9][a-z0-9_-]*$/),
		slot: RouteSlot.optional(),
	}),
	// A custom LAN app of the Desktop view (9.11): `id` is the 12-character id of its `desktop_app` row.
	z.strictObject({
		kind: z.literal("app"),
		id: z.string().regex(/^[a-z0-9]{12}$/),
	}),
]);
export type RouteOwner = z.infer<typeof RouteOwner>;

/** The `owner_ref` column: unique together with the kind. */
export const ownerRefOf = (owner: RouteOwner): string =>
	owner.kind === "panel"
		? "panel"
		: owner.kind === "machine"
			? owner.uuid
			: owner.id;

/** The `owner_slot` column: `""` when the owner has no slot. Unique together with the kind and the ref. */
export const ownerSlotOf = (owner: RouteOwner): string =>
	owner.kind === "stack" || owner.kind === "machine" ? (owner.slot ?? "") : "";

/**
 * Who may use a route: `none` is anyone who reaches the name (within its `access`), `neo` only a live neo session through
 * the Desktop view (the gateway asks neo to authorise every request, websockets included), `login` a person who signed in
 * with neod (`app-login`). Everything that is not `none` is protected.
 */
export const RouteAuth = z.enum(["none", "neo", "login"]);
export type RouteAuth = z.infer<typeof RouteAuth>;

/**
 * What a caller may choose for an address: every input takes this. `login` is refused until the calls that set it safely
 * exist, so an address that already holds it keeps it. The type stays `RouteAuth`: code hands stored values back.
 */
export const RouteAuthChoice = RouteAuth.refine(
	(auth): boolean => auth !== "login",
	{
		message: "Sign-in with neod cannot be chosen here yet",
	},
);

const TcpUpstream = z
	.strictObject({
		/** An IPv4 literal: Caddy runs on the host and cannot use Docker's or libvirt's DNS. */
		host: z.ipv4(),
		port: z.number().int().min(1).max(65535),
		scheme: z.enum(["http", "https"]),
		/** Accept a self-signed certificate of the app. Only with `https`. */
		tlsInsecure: z.boolean(),
		/**
		 * The host name the app's certificate must be valid for (a custom app typed as `https://nas.example.com`). Caddy dials
		 * the pinned `host` and verifies against this name; without it it would verify against the IP. A name, never an IP.
		 */
		serverName: z
			.string()
			.max(253)
			.regex(
				/^(?!\d+(\.\d+){3}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/,
				"That server name is not valid",
			)
			.optional(),
	})
	.refine((u) => u.scheme === "https" || !u.tlsInsecure, {
		message: "tlsInsecure only applies to https upstreams",
	})
	.refine((u) => u.scheme === "https" || u.serverName === undefined, {
		message: "A server name only applies to https upstreams",
	});
export type TcpUpstream = z.infer<typeof TcpUpstream>;

/**
 * A unix socket on this host, plain http. Only the VS Code route has one (the gateway's policy refuses it for every other
 * kind): the socket is owned by neo, in a directory only neo and the gateway's account enter, so a local process that is
 * neither cannot reach the editor behind it. The path is absolute, with plain segments: no `..`, no hidden names, no spaces,
 * and short enough for `sun_path`.
 */
export const UnixUpstream = z.strictObject({
	kind: z.literal("unix"),
	path: z
		.string()
		.max(104)
		.regex(
			/^(\/[A-Za-z0-9_-][A-Za-z0-9._-]*)+$/,
			"That socket path is not valid",
		),
	scheme: z.literal("http"),
});
export type UnixUpstream = z.infer<typeof UnixUpstream>;

/**
 * Where a route's app listens: an IPv4 address and port (the default; a stored route has no `kind`), or a unix socket
 * (`kind: "unix"`). The kind picks the schema, so an error names the field that is wrong, not "no variant matched".
 */
export const RouteUpstream = z
	.unknown()
	.transform((value, ctx): TcpUpstream | UnixUpstream => {
		const unix = typeof value === "object" && value !== null && "kind" in value;
		const parsed = (unix ? UnixUpstream : TcpUpstream).safeParse(value);
		if (parsed.success) return parsed.data;
		for (const issue of parsed.error.issues)
			ctx.addIssue({
				code: "custom",
				message: issue.message,
				path: issue.path,
			});
		return z.NEVER;
	});
export type RouteUpstream = TcpUpstream | UnixUpstream;

export const isUnixUpstream = (
	upstream: RouteUpstream,
): upstream is UnixUpstream => "kind" in upstream && upstream.kind === "unix";

/**
 * The address and port of an upstream, for the code that only ever handles those (every kind of route but the VS Code
 * one; the gateway's default policy has refused a unix socket for them before this runs). A unix socket is refused here too.
 */
export function requireTcpUpstream(upstream: RouteUpstream): TcpUpstream {
	if (isUnixUpstream(upstream))
		throw new NeoError(
			"INVALID",
			"A unix socket cannot be used for this route",
		);
	return upstream;
}

export const RouteAccess = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("any") }),
	z.strictObject({ kind: z.literal("lan") }),
	z.strictObject({ kind: z.literal("tailnet") }),
	z.strictObject({
		kind: z.literal("cidrs"),
		cidrs: z.array(z.cidrv4()).min(1).max(16),
	}),
]);
export type RouteAccess = z.infer<typeof RouteAccess>;

export const GatewayRoute = z
	.strictObject({
		id: z.string().regex(/^[a-z0-9]{12}$/),
		label: GatewayLabel,
		listener: z.literal("internal"),
		owner: RouteOwner,
		upstream: RouteUpstream,
		access: RouteAccess,
		/** Default `none`: a route stored before the Desktop view has no `auth`. */
		auth: RouteAuth.default("none"),
		createdAt: EpochMs,
		updatedAt: EpochMs,
	})
	// A shell and the files of a login user sit behind a VS Code route: it is never open. A stored route that says otherwise
	// does not validate, so it is neither listed nor served (RouteStore.list drops it, the configuration never sees it).
	.refine((route) => route.owner.kind !== "vscode" || route.auth === "neo", {
		message: "A VS Code route is always desktop-only",
		path: ["auth"],
	});
export type GatewayRoute = z.infer<typeof GatewayRoute>;

export const RouteCheck = z.strictObject({
	at: EpochMs,
	upstream: z.enum(["ok", "refused", "timeout"]),
	gateway: z.strictObject({
		status: z.number().int().nullable(),
		ms: z.number().nullable(),
	}),
	certificate: z.enum(["ok", "mismatch", "expired", "missing"]),
	message: z.string().max(300),
});
export type RouteCheck = z.infer<typeof RouteCheck>;

export const CertificateState = z.enum([
	"none",
	"pending",
	"valid",
	"expiring",
	"failed",
]);
export type CertificateState = z.infer<typeof CertificateState>;

export const GatewayStatus = z.strictObject({
	configured: z.boolean(),
	names: GatewayNames.nullable(),
	panelUrl: z.string().nullable(),
	/** Read-only: where the certificate comes from (NEO_GATEWAY_ISSUER). */
	issuer: z.enum(["acme", "internal"]),
	/** Read-only: the ACME directory the certificate is requested from. */
	acmeCa: z.enum(["production", "staging"]),
	/** Read-only: the origins that may frame a desktop-only app (the panel's own and the published panel names of the site). */
	panelOrigins: z.array(z.string()),
	caddy: z.strictObject({
		running: z.boolean(),
		version: z.string().nullable(),
		lastApply: z
			.strictObject({
				at: EpochMs,
				ok: z.boolean(),
				message: z.string().nullable(),
			})
			.nullable(),
	}),
	certificate: z.strictObject({
		state: CertificateState,
		issuer: z.string().nullable(),
		notAfter: EpochMs.nullable(),
		message: z.string().nullable(),
	}),
	token: z.strictObject({
		set: z.boolean(),
		/** The last four characters only: the token itself is never sent to the browser. */
		last4: z.string().nullable(),
		zone: z.string().nullable(),
		verifiedAt: EpochMs.nullable(),
	}),
	listen: z.strictObject({
		lan: z.string().nullable(),
		tailscale: z.string().nullable(),
	}),
	locked: z.boolean(),
});
export type GatewayStatus = z.infer<typeof GatewayStatus>;

export const ApplyResult = z.strictObject({
	ok: z.boolean(),
	changed: z.boolean(),
	message: z.string().nullable(),
});
export type ApplyResult = z.infer<typeof ApplyResult>;

export const GatewayConfigureInput = z.strictObject({
	names: GatewayNames,
	/** Required the first time; a later call without it keeps the token that is saved. */
	token: CloudflareToken.optional(),
});
export type GatewayConfigureInput = z.infer<typeof GatewayConfigureInput>;

export const GatewayCheckTokenInput = z.strictObject({
	base: BaseDomain,
	token: CloudflareToken,
});
export type GatewayCheckTokenInput = z.infer<typeof GatewayCheckTokenInput>;

/** The settings row `gateway`. The token itself is not in it: it lives in one file (S4). */
export const GatewaySettings = z.strictObject({
	names: GatewayNames.nullable(),
	token: z
		.strictObject({
			last4: z.string().length(4),
			zone: z.string(),
			zoneId: z.string(),
			verifiedAt: EpochMs,
		})
		.nullable(),
	issuer: z.enum(["acme", "internal"]),
	acmeCa: z.enum(["production", "staging"]),
	locked: z.boolean(),
	lockedAt: EpochMs.nullable(),
});
export type GatewaySettings = z.infer<typeof GatewaySettings>;

export const DEFAULT_GATEWAY_SETTINGS: GatewaySettings = {
	names: null,
	token: null,
	issuer: "acme",
	acmeCa: "production",
	locked: false,
	lockedAt: null,
};
