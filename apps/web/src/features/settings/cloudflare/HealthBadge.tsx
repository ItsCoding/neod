import {
	type HealthFinding,
	type HealthSeverity,
	sortFindings,
	topFinding,
} from "@neo/shared";
import { NavLink } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";

/** The words and the colour of a severity (the badge never relies on colour alone: it carries the word). */
export const SEVERITY: Record<
	HealthSeverity,
	{ kind: "error" | "warn" | "info"; word: string }
> = {
	error: { kind: "error", word: "Error" },
	warn: { kind: "warn", word: "Warning" },
	info: { kind: "info", word: "Note" },
};

/**
 * A compact mark on a public name when the health report has a finding for it: the worst one, as a link to the Health card
 * (Settings > Cloudflare). The finding's text comes from the server (names that come from Cloudflare are cleaned there)
 * and is rendered as text. Nothing is shown for a healthy name.
 */
export function HealthBadge({
	findings,
	hostnameId,
}: {
	findings: readonly HealthFinding[] | undefined;
	hostnameId: string;
}) {
	const top = topFinding(findings, hostnameId);
	if (!top) return null;
	const more =
		(findings ?? []).filter((f) => f.hostnameId === hostnameId).length - 1;
	const s = SEVERITY[top.severity];
	return (
		<NavLink
			href="/settings/cloudflare"
			className="cfh-badge"
			title={`${top.message} ${top.action}`}
		>
			<Badge kind={s.kind} icon="alert-triangle" sq>
				{s.word}: {top.title}
				{more > 0 ? ` (+${more})` : ""}
			</Badge>
		</NavLink>
	);
}

/** How many findings a report holds per severity, worst first (for the summary line). */
export function countBySeverity(
	findings: readonly HealthFinding[],
): Array<{ severity: HealthSeverity; count: number }> {
	return sortFindings(findings).reduce<
		Array<{ severity: HealthSeverity; count: number }>
	>((out, f) => {
		const last = out[out.length - 1];
		if (last && last.severity === f.severity) last.count += 1;
		else out.push({ severity: f.severity, count: 1 });
		return out;
	}, []);
}
