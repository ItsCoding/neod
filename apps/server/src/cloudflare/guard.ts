import { DnsLabel, NeoError } from "@neo/shared";

// Every Cloudflare write passes through these assertions, so a new call site cannot forget them: only the configured
// account, zone and tunnel; only exact public names one level under the base domain; DNS records only when neo owns them.
// (the workspace allow-list is now account + zone + tunnel of this one host; the hostname rule is neo's one-level rule).

/** The comment neo writes on every DNS record it creates: `neo:<kind>:<id>`. A record without it is somebody else's. */
export const OWNER_PREFIX = "neo:";

export interface GuardConfig {
	accountId: string;
	zoneId: string;
	/** The zone neo's public names live under (2c's base domain); a name must be exactly one label below it. */
	base: string;
	/** The internal sub-domain (`lab`): a public label must never shadow it. */
	sub: string;
	tunnelId: string | null;
}

export interface Guard {
	assertAccount(id: string): void;
	assertZone(id: string): void;
	assertTunnel(id: string): void;
	/** The lower-cased name when it is `<label>.<base>` for a valid single label that is allowed; else INVALID. */
	assertPublicName(hostname: string): string;
	owns(record: { comment?: string | undefined }): boolean;
}

/** Labels no public name may take: `neo` (2c reserves it for the panel), the internal sub, and wildcard-ish ones. */
function reservedLabels(sub: string): Set<string> {
	return new Set(["neo", sub]);
}

export function createGuard(config: GuardConfig): Guard {
	return {
		assertAccount(id) {
			if (id !== config.accountId)
				throw new NeoError(
					"FORBIDDEN",
					"That Cloudflare account is not managed by neod",
				);
		},
		assertZone(id) {
			if (id !== config.zoneId)
				throw new NeoError("FORBIDDEN", "That zone is not managed by neod");
		},
		assertTunnel(id) {
			if (config.tunnelId === null || id !== config.tunnelId)
				throw new NeoError("FORBIDDEN", "That tunnel is not managed by neod");
		},
		assertPublicName(hostname) {
			const name = hostname.trim().toLowerCase();
			if (name.includes("*"))
				throw new NeoError("INVALID", "Wildcard names are never created");
			const suffix = `.${config.base}`;
			if (!name.endsWith(suffix))
				throw new NeoError(
					"INVALID",
					`A public name must be <name>.${config.base}`,
				);
			const label = name.slice(0, -suffix.length);
			const parsed = DnsLabel.safeParse(label);
			if (!parsed.success)
				throw new NeoError(
					"INVALID",
					`A public name is exactly one label below ${config.base}`,
				);
			if (reservedLabels(config.sub).has(label))
				throw new NeoError("INVALID", `The name ${label} is reserved`);
			return name;
		},
		owns(record) {
			return (
				typeof record.comment === "string" &&
				record.comment.startsWith(OWNER_PREFIX)
			);
		},
	};
}
