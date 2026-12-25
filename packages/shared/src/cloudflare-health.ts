import { z } from "zod";
import { EpochMs } from "./terminal.js";

// The Cloudflare health report: what neo finds when it compares what it manages (DNS records, Access applications, the
// tunnel's ingress, the login methods) with what Cloudflare holds. One list of findings, computed by the server; the
// texts can carry names that come from Cloudflare (an application's name, a record's target): render them as text.

/**
 * Every finding code. Stable: the docs (cloudflare-health-as-built.md), the tests and the UI refer to them.
 * `token.*`, `scope.*` and `check.*` are global; `tunnel.*`, `ingress.unexpected`, `ingress.differs` and `idp.*` are global
 * too; the others belong to one public name (the panel and the hooks name included) or, for the two `*.orphan*` codes, to
 * an object neo tagged that has no name any more.
 */
export const HEALTH_CODES = [
	"token.invalid",
	"scope.missing",
	"check.failed",
	"tunnel.down",
	"tunnel.degraded",
	"ingress.row-missing",
	"ingress.unexpected",
	"ingress.differs",
	"origin.unreachable",
	"dns.missing",
	"dns.wrong-target",
	"dns.not-proxied",
	"dns.conflict",
	"dns.duplicate",
	"dns.orphan",
	"access.app-missing",
	"access.foreign-app",
	"access.foreign-scope",
	"access.domain-differs",
	"access.policy-drift",
	"access.policy-too-open",
	"access.public-guarded",
	"access.orphan-app",
	"idp.gone",
	"idp.none-chosen",
	"row.recoverable",
] as const;
export const HealthCode = z.enum(HEALTH_CODES);
export type HealthCode = z.infer<typeof HealthCode>;

export const HealthSeverity = z.enum(["error", "warn", "info"]);
export type HealthSeverity = z.infer<typeof HealthSeverity>;

/**
 * The repairs a finding may offer: all of them only touch what neo created itself.
 * `resync-ingress` puts the tunnel's ingress list from the database again; `repair-access` brings neo's own Access
 * application and its allow policy back to the saved settings; `reconcile-name` runs the sync of one name now (it creates
 * a missing record or application, repairs neo's own record, and recovers a name whose conflict is gone).
 */
export const HealthFix = z.enum([
	"resync-ingress",
	"repair-access",
	"reconcile-name",
]);
export type HealthFix = z.infer<typeof HealthFix>;

export const HealthFinding = z.object({
	/** Stable per cause (`code|name|subject`): the client keys its list on it. */
	id: z.string().min(1).max(300),
	code: HealthCode,
	severity: HealthSeverity,
	/** The public name (row) the finding is about, or null for a global finding. */
	hostnameId: z.string().max(100).nullable(),
	/** The name it is about: a public name, or (orphans) the name of the record or application. */
	hostname: z.string().max(300).nullable(),
	/** Short, for the badge. */
	title: z.string().min(1).max(120),
	message: z.string().min(1).max(500),
	/** What to do, in plain words. */
	action: z.string().min(1).max(400),
	/** A safe repair neo can do by itself when the owner presses the button; null when only the owner can fix it. */
	fix: HealthFix.nullable(),
	/**
	 * Set where a rule neo did not make governs a public name behind Access, or a part of it: `what` the rule covers, and
	 * whether visitors still have to sign in there.
	 */
	outside: z
		.object({ what: z.string().max(200), signIn: z.boolean() })
		.optional(),
});
export type HealthFinding = z.infer<typeof HealthFinding>;

export const HealthReport = z.object({
	checkedAt: EpochMs,
	findings: z.array(HealthFinding).max(300),
});
export type HealthReport = z.infer<typeof HealthReport>;

export const HealthFixInput = z.object({
	fix: HealthFix,
	/** Required for `repair-access` and `reconcile-name`; ignored for `resync-ingress`. */
	hostnameId: z.string().min(1).max(100).nullable(),
});
export type HealthFixInput = z.infer<typeof HealthFixInput>;

const RANK: Record<HealthSeverity, number> = { error: 0, warn: 1, info: 2 };

/** Errors first, then warnings, then notes; within a level the order the server gave. */
export function sortFindings(
	findings: readonly HealthFinding[],
): HealthFinding[] {
	return [...findings].sort((a, b) => RANK[a.severity] - RANK[b.severity]);
}

/** The finding to show first for a name (its worst one), or null. */
export function topFinding(
	findings: readonly HealthFinding[] | undefined,
	hostnameId: string,
): HealthFinding | null {
	return (
		sortFindings(
			(findings ?? []).filter((f) => f.hostnameId === hostnameId),
		)[0] ?? null
	);
}

/** The worst severity present, or null when there are no findings. */
export function worstSeverity(
	findings: readonly HealthFinding[],
): HealthSeverity | null {
	return sortFindings(findings)[0]?.severity ?? null;
}
