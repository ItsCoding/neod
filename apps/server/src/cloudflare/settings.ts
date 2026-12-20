import { HealthReport, IdentityProvider } from "@neo/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/open.js";
import { setting } from "../db/schema.js";
import { SESSION_DURATIONS } from "./access.js";

// What neo remembers about Cloudflare, in the `setting` table (key `cloudflare`): ids and names, never a token (the
// tokens are sealed in the vault under `cloudflare/api-token` and `cloudflare/tunnel-token`).

export const REQUIRED_SCOPES = [
	"tunnel_edit",
	"access_apps_edit",
	"access_org_read",
	"dns_edit",
	"zone_read",
] as const;
export type RequiredScope = (typeof REQUIRED_SCOPES)[number];

/** The words the Settings page shows for each scope. */
export const SCOPE_LABEL: Record<RequiredScope, string> = {
	tunnel_edit: "Account > Cloudflare Tunnel: Edit",
	access_apps_edit: "Account > Access: Apps and Policies: Edit",
	access_org_read:
		"Account > Access: Organizations, Identity Providers, and Groups: Read",
	dns_edit: "Zone > DNS: Edit",
	zone_read: "Zone > Zone: Read",
};

const Health = z.object({
	valid: z.boolean(),
	missing: z.array(z.enum(REQUIRED_SCOPES)),
	checkedAt: z.number(),
});
export type Health = z.infer<typeof Health>;

/**
 * The identity providers: the owner's default list and the last list Cloudflare gave. `defaultIds: null` means the owner
 * never chose (an install from before login methods existed: its One-time PIN keeps working, see `legacyDefault`).
 * `known` is a cache for display and for naming a vanished provider; an Access write always asks Cloudflare again.
 */
const Idps = z.object({
	defaultIds: z.array(z.string()).nullable().default(null),
	known: z.array(IdentityProvider).nullable().default(null),
	checkedAt: z.number().nullable().default(null),
});
export type Idps = z.infer<typeof Idps>;

export const CloudflareSettings = z.object({
	account: z.object({ id: z.string(), name: z.string() }).nullable(),
	/** The zone (and its id) that holds the base domain. */
	zone: z.object({ id: z.string(), name: z.string() }).nullable(),
	tunnel: z.object({ id: z.string(), name: z.string() }).nullable(),
	/** Hash of the ingress list neo last put (drift = the remote list differs from it). */
	ingressHash: z.string().nullable(),
	teamDomain: z.string().nullable(),
	/** Replaces the `otp` flag of earlier versions; a stored row with `otp` and no `idps` parses (the flag is dropped). */
	idps: Idps.default({ defaultIds: null, known: null, checkedAt: null }),
	sessionDuration: z.enum(SESSION_DURATIONS),
	defaultEmails: z.array(z.string()),
	health: Health.nullable(),
	/** The last health report (the findings of `findings.ts`): what Settings and the badges show between checks. */
	healthReport: HealthReport.nullable().default(null),
	panel: z
		.object({
			label: z.string(),
			emails: z.array(z.string()),
			enabled: z.boolean(),
			/** The panel's own login methods; absent = the default list. */
			idpIds: z.array(z.string()).optional(),
		})
		.nullable(),
});
export type CloudflareSettings = z.infer<typeof CloudflareSettings>;

export const DEFAULT_CLOUDFLARE_SETTINGS: CloudflareSettings = {
	account: null,
	zone: null,
	tunnel: null,
	ingressHash: null,
	teamDomain: null,
	idps: { defaultIds: null, known: null, checkedAt: null },
	sessionDuration: "24h",
	defaultEmails: [],
	health: null,
	healthReport: null,
	panel: null,
};

const KEY = "cloudflare";

export function readCloudflareSettings(db: Db): CloudflareSettings {
	const row = db.select().from(setting).where(eq(setting.key, KEY)).get();
	const parsed = CloudflareSettings.safeParse(row?.value);
	return parsed.success ? parsed.data : { ...DEFAULT_CLOUDFLARE_SETTINGS };
}

export function writeCloudflareSettings(
	db: Db,
	value: CloudflareSettings,
	now: number,
): void {
	const checked = CloudflareSettings.parse(value);
	db.insert(setting)
		.values({ key: KEY, value: checked, updatedAt: now })
		.onConflictDoUpdate({
			target: setting.key,
			set: { value: checked, updatedAt: now },
		})
		.run();
}
