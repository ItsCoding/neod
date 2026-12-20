import { z } from "zod";
import { HealthReport } from "./cloudflare-health.js";
import { DnsLabel, IdpId, IdpIds } from "./publishing.js";
import { EpochMs } from "./terminal.js";

/** How long a visitor stays signed in to Cloudflare Access (the server's `SESSION_DURATIONS`). */
export const AccessSessionDuration = z.enum(["30m", "6h", "24h", "7d", "30d"]);
export type AccessSessionDuration = z.infer<typeof AccessSessionDuration>;

/**
 * An identity provider of the Zero Trust account, as Cloudflare lists it. Display data only (it comes from outside:
 * render it as text); the provider's configuration (client ids, secrets) is never part of it.
 */
export const IdentityProvider = z.object({
	id: IdpId,
	name: z.string().max(200),
	/** Cloudflare's own type: `onetimepin`, `azureAD`, `oidc`, `saml`, `github`, `google`, ... */
	type: z.string().max(60),
});
export type IdentityProvider = z.infer<typeof IdentityProvider>;

const IDP_TYPE_LABEL: Record<string, string> = {
	onetimepin: "One-time PIN",
	azureAD: "Microsoft Entra ID",
	oidc: "OpenID Connect",
	saml: "SAML",
	github: "GitHub",
	google: "Google",
	"google-apps": "Google Workspace",
	okta: "Okta",
	onelogin: "OneLogin",
	centrify: "Centrify",
	pingone: "PingOne",
	facebook: "Facebook",
	linkedin: "LinkedIn",
	yandex: "Yandex",
};

/** The words for a provider type. An unknown type shows as it is (when it is plain), never as markup. */
export function identityProviderLabel(type: string): string {
	return (
		IDP_TYPE_LABEL[type] ?? (/^[\w-]{1,40}$/.test(type) ? type : "Other login")
	);
}

/**
 * The panel gate's reason when no login method applies. The panel card lets a pending own selection override exactly this
 * reason (the server checks the selection again when publishing).
 */
export const PANEL_GATE_NO_LOGIN_METHODS =
	"Choose the login methods for Cloudflare Access (Settings > Cloudflare) first";

/** What neo knows of the account's identity providers and which ones the default list picks. */
export const IdpOverview = z.object({
	/** The default list as it applies now (a stored choice, or the lone One-time PIN of a fresh install). */
	defaultIds: z.array(IdpId),
	/** Whether the owner chose the default list (false: it is derived, or empty). */
	chosen: z.boolean(),
	/** The list as of `checkedAt`; null before the first fetch. A cache for display, never an authorization. */
	known: z.array(IdentityProvider).nullable(),
	checkedAt: EpochMs.nullable(),
});
export type IdpOverview = z.infer<typeof IdpOverview>;

export const IdentityProviderList = z.object({
	providers: z.array(IdentityProvider),
	checkedAt: EpochMs,
});
export type IdentityProviderList = z.infer<typeof IdentityProviderList>;

export const SetDefaultIdpsInput = z.object({ idpIds: IdpIds });
export type SetDefaultIdpsInput = z.infer<typeof SetDefaultIdpsInput>;

export const CloudflareStatus = z.object({
	configured: z.boolean(),
	token: z
		.object({
			valid: z.boolean(),
			scopes: z.array(z.object({ scope: z.string(), ok: z.boolean() })),
			checkedAt: EpochMs,
			/** The last four characters of the stored token: all the page ever shows of it. */
			last4: z.string().length(4).nullable(),
		})
		.nullable(),
	account: z.object({ id: z.string(), name: z.string() }).nullable(),
	zones: z.array(z.string()),
	tunnel: z
		.object({
			id: z.string(),
			name: z.string(),
			state: z.enum(["healthy", "degraded", "down", "inactive"]),
			connections: z.number().int().nonnegative(),
			since: EpochMs.nullable(),
			version: z.string().nullable(),
		})
		.nullable(),
	access: z.object({
		teamDomain: z.string().nullable(),
		idps: IdpOverview,
		defaultEmails: z.array(z.string()),
		sessionDuration: AccessSessionDuration,
	}),
	panel: z.object({
		hostname: z.string().nullable(),
		/** The panel's own login methods; null = the default list. */
		idpIds: IdpIds.nullable(),
		/** What the owner last published or typed: the label and the allowed emails, so the form starts from them. */
		label: z.string().nullable(),
		emails: z.array(z.string()),
		enabled: z.boolean(),
		gate: z.object({ ok: z.boolean(), reason: z.string().nullable() }),
	}),
	hooksHostname: z.string().nullable(),
	/** The last health report (what neo found out of line in Cloudflare); null before the first check. */
	health: HealthReport.nullable(),
});
export type CloudflareStatus = z.infer<typeof CloudflareStatus>;

export const SetTokenInput = z.object({ token: z.string().min(20).max(200) });
export type SetTokenInput = z.infer<typeof SetTokenInput>;

export const CreateTunnelInput = z.object({ name: DnsLabel });
export type CreateTunnelInput = z.infer<typeof CreateTunnelInput>;

export const AccessDefaultsInput = z.object({
	teamDomain: DnsLabel,
	sessionDuration: AccessSessionDuration,
	defaultEmails: z.array(z.email()).max(50),
});
export type AccessDefaultsInput = z.infer<typeof AccessDefaultsInput>;

export const PanelPublishInput = z.object({
	enabled: z.boolean(),
	label: DnsLabel,
	zone: z
		.string()
		.min(3)
		.max(253)
		.regex(/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/),
	emails: z.array(z.email()).min(1).max(20),
	/** Omitted: the panel follows the default login methods. */
	idpIds: IdpIds.optional(),
});
export type PanelPublishInput = z.infer<typeof PanelPublishInput>;

/** The default list was saved; `failed` are the names that follow it whose Access application could not be updated. */
export const SetDefaultIdpsResult = z.object({
	status: CloudflareStatus,
	failed: z.array(z.object({ hostname: z.string(), message: z.string() })),
});
export type SetDefaultIdpsResult = z.infer<typeof SetDefaultIdpsResult>;

export const CloudflaredLogInput = z.object({
	lines: z.number().int().min(1).max(2000),
});
export type CloudflaredLogInput = z.infer<typeof CloudflaredLogInput>;

export const CloudflaredLog = z.object({ lines: z.array(z.string()) });
export type CloudflaredLog = z.infer<typeof CloudflaredLog>;

export const TunnelConfigView = z.object({
	ingress: z.array(z.object({ hostname: z.string(), service: z.string() })),
});
export type TunnelConfigView = z.infer<typeof TunnelConfigView>;
