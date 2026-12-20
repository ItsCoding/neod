import {
	type CloudflareStatus,
	type HealthFinding,
	type HealthFix,
	sortFindings,
} from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { useToast } from "@/components/ui/toast";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { formatDateTime } from "@/features/machines/format";
import { trpcClient } from "@/lib/trpc";
import { errorText } from "../format";
import { countBySeverity, SEVERITY } from "./HealthBadge";
import { refreshCloudflare } from "./queries";

const FIX_LABEL: Record<HealthFix, string> = {
	"resync-ingress": "Re-sync ingress",
	"repair-access": "Repair Access",
	"reconcile-name": "Fix now",
};

interface Group {
	key: string;
	/** The name, or null for what belongs to no single name. */
	hostname: string | null;
	findings: HealthFinding[];
}

/** Findings grouped by the name they are about, the general ones first, then the worst names first. */
function groupFindings(findings: readonly HealthFinding[]): Group[] {
	const groups = new Map<string, Group>();
	for (const f of sortFindings(findings)) {
		const key = f.hostname ?? "";
		const group = groups.get(key) ?? {
			key,
			hostname: f.hostname,
			findings: [],
		};
		group.findings.push(f);
		groups.set(key, group);
	}
	return [...groups.values()].sort((a, b) =>
		a.hostname === null ? -1 : b.hostname === null ? 1 : 0,
	);
}

/**
 * Settings > Cloudflare > Health: what neo found out of line in Cloudflare (taken names, foreign or odd Access applications,
 * drift in the tunnel and the login methods), what to do about each, and a Re-check. Every text is rendered as text: names
 * and targets come from Cloudflare. "Fix" appears only where neo can repair something it created itself; nothing that is not
 * neo's is ever changed from here.
 */
export function HealthCard({
	status,
	timeZone,
}: {
	status: CloudflareStatus;
	timeZone?: string;
}) {
	const queryClient = useQueryClient();
	const toast = useToast();
	const retry = useRetryAfterConfirm();
	const [busy, setBusy] = useState<string>();
	const [error, setError] = useState<string>();
	const report = status.health;
	const findings = report?.findings ?? [];
	const groups = groupFindings(findings);

	const run = async (
		id: string,
		action: () => Promise<unknown>,
		done: string,
	) => {
		setBusy(id);
		setError(undefined);
		try {
			await action();
			await refreshCloudflare(queryClient);
			toast(done, { kind: "success" });
		} catch (cause) {
			if (!(cause instanceof ConfirmCancelledError)) setError(errorText(cause));
			// the report may have changed even if the repair did not finish
			await refreshCloudflare(queryClient);
		} finally {
			setBusy(undefined);
		}
	};
	const recheck = (id: string, what: string) =>
		run(id, () => trpcClient.cloudflare.health.check.mutate(), what);
	const fix = (f: HealthFinding) =>
		run(
			`fix:${f.id}`,
			() =>
				// repairing an Access application needs a confirmation: the dialog asks, then the call is made again
				retry(() =>
					trpcClient.cloudflare.health.fix.mutate({
						fix: f.fix as HealthFix,
						hostnameId: f.hostnameId,
					}),
				),
			"Repaired and checked again",
		);

	const summary = countBySeverity(findings)
		.map(
			(c) =>
				`${c.count} ${SEVERITY[c.severity].word.toLowerCase()}${c.count === 1 ? "" : "s"}`,
		)
		.join(", ");

	return (
		<section aria-label="Health" id="health">
			<Card
				title="Health"
				subtitle={
					report
						? `Last checked ${formatDateTime(report.checkedAt, timeZone)}${summary ? ` · ${summary}` : ""}`
						: "Not checked yet. neod checks every few minutes by itself."
				}
				actions={
					<Button
						size="sm"
						icon="refresh"
						disabled={!status.configured}
						loading={busy === "check"}
						onClick={() => void recheck("check", "Checked again")}
					>
						Re-check
					</Button>
				}
				footer={
					<span>
						Re-check only reads from Cloudflare. neod never deletes or rewrites
						a DNS record, an Access application or a policy that it did not
						create; those are yours to change in the Cloudflare dashboard.
					</span>
				}
			>
				<div className="stack-12">
					{error ? (
						<Banner kind="error" title="That did not work">
							{error}
						</Banner>
					) : null}
					{report && findings.length === 0 ? (
						<Banner kind="success" title="Everything is as neod expects">
							The DNS records, Access applications, tunnel and login methods
							neod manages match what it holds.
						</Banner>
					) : null}
					{!report ? (
						<p className="muted t13">
							{status.configured
								? "Press Re-check to look now."
								: "Add the Cloudflare token first."}
						</p>
					) : null}
					{groups.length > 0 ? (
						<ul className="cfh-groups">
							{groups.map((g) => (
								<li key={g.key} className="cfh-group">
									<div className="cfh-group-h">
										<b className={g.hostname ? "mono" : undefined}>
											{g.hostname ?? "General"}
										</b>
										{g.hostname ? (
											<Button
												size="sm"
												variant="ghost"
												icon="refresh"
												aria-label={`Re-check ${g.hostname}`}
												loading={busy === `check:${g.key}`}
												onClick={() =>
													void recheck(
														`check:${g.key}`,
														`${g.hostname} checked again`,
													)
												}
											>
												Re-check
											</Button>
										) : null}
									</div>
									<ul className="cfh-findings">
										{g.findings.map((f) => (
											<li key={f.id} className="cfh-finding">
												<div className="cfh-finding-t">
													<Badge kind={SEVERITY[f.severity].kind} sq>
														{SEVERITY[f.severity].word}
													</Badge>
													<b>{f.title}</b>
												</div>
												<p className="cfh-msg">{f.message}</p>
												<p className="cfh-todo">
													<span className="dim">What to do: </span>
													{f.action}
												</p>
												{f.fix ? (
													<div>
														<Button
															size="sm"
															icon="wrench"
															aria-label={`${FIX_LABEL[f.fix]}: ${f.title}${f.hostname ? ` (${f.hostname})` : ""}`}
															loading={busy === `fix:${f.id}`}
															onClick={() => void fix(f)}
														>
															{FIX_LABEL[f.fix]}
														</Button>
													</div>
												) : null}
											</li>
										))}
									</ul>
								</li>
							))}
						</ul>
					) : null}
				</div>
			</Card>
		</section>
	);
}
