import {
	FLOW_GATEWAY_OWNERS,
	type NetflowsStatus,
	type NewDestination,
} from "@neo/shared";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { errorText } from "@/features/settings/format";
import { trpcClient } from "@/lib/trpc";
import { fmtAgo } from "./format";
import { OWNER_ICON, ownerKindOf } from "./owners";
import { type OwnerChoice, useRefreshNetflows } from "./queries";

const GATEWAY: ReadonlySet<string> = new Set(FLOW_GATEWAY_OWNERS);

/** The owners with a "Tell me" switch: every owner with traffic lately, and every one whose switch is on. */
function switchOwners(
	choices: readonly OwnerChoice[],
	alerts: readonly string[],
): { owner: string; label: string }[] {
	const out = choices.map((c) => ({ owner: c.owner, label: c.label }));
	for (const a of alerts)
		if (!out.some((o) => o.owner === a))
			out.push({ owner: a, label: a.slice(a.indexOf(":") + 1) });
	return out;
}

/**
 * The newest destinations an owner contacted for the first time, and the per-owner "Tell me" switches. The switches need a recent
 * login (the app asks for the password); a gateway owner says its peers change by design.
 */
export function NewDestinations({
	items,
	alerts,
	choices,
	status,
	now,
}: {
	items: NewDestination[];
	alerts: string[];
	choices: OwnerChoice[];
	status: NetflowsStatus;
	now: number;
}) {
	const toast = useToast();
	const refresh = useRefreshNetflows();
	const retryAfterConfirm = useRetryAfterConfirm();
	const [busy, setBusy] = useState<string | null>(null);
	const learning = status.learningUntil !== null && status.learningUntil > now;
	const open = items.filter((i) => !i.dismissed).slice(0, 6);
	const owners = switchOwners(choices, alerts);

	const change = async (
		id: string,
		run: () => Promise<unknown>,
		done: string,
	) => {
		setBusy(id);
		try {
			await retryAfterConfirm(run);
			await refresh();
			toast(done, { kind: "success" });
		} catch (cause) {
			if (!(cause instanceof ConfirmCancelledError))
				toast(errorText(cause), { kind: "error" });
		} finally {
			setBusy(null);
		}
	};

	return (
		<aside className="nf-panel nf-newp" aria-label="New destinations">
			<div className="nf-panel-h">
				<span className="nf-eyebrow new">New destinations</span>
				<span className="sub">{open.length} lately</span>
			</div>
			<div className="list">
				{open.length > 0 ? (
					open.map((i) => (
						<div className="nf-new-i" key={`${i.owner}|${i.key}`}>
							<span className="nf-tile">
								<Icon name={OWNER_ICON[ownerKindOf(i.owner)]} />
							</span>
							<span className="hn" title={i.key}>
								{i.key}
							</span>
							<span className="ago">{fmtAgo(i.firstSeen, now)}</span>
							<span className="sub">
								<b className="fw5">{i.ownerLabel}</b>
								<span className="nf-src">
									{i.basis === "name" ? "name" : "IP"}
								</span>
								<Button
									size="sm"
									variant="ghost"
									disabled={busy === `d:${i.owner}|${i.key}`}
									aria-label={`Dismiss ${i.key} for ${i.ownerLabel}`}
									onClick={() =>
										void change(
											`d:${i.owner}|${i.key}`,
											() =>
												trpcClient.netflows.dismissNew.mutate({
													owner: i.owner as never,
													key: i.key,
												}),
											"Dismissed",
										)
									}
								>
									Dismiss
								</Button>
							</span>
						</div>
					))
				) : (
					<div className="nf-empty" style={{ padding: 22 }}>
						{learning
							? "neod is still learning what is normal. New destinations show after that."
							: "Nothing new lately. A destination counts as new when its owner has never contacted it before."}
					</div>
				)}
			</div>
			<div className="nf-tell">
				<h3>Tell me about new destinations</h3>
				<p className="h">
					Per owner. neod puts a notice on Home when that owner contacts a
					destination for the first time. Off by default.
				</p>
				{owners.length === 0 ? (
					<p className="h">Owners appear here once they have traffic.</p>
				) : null}
				{owners.map(({ owner, label }) => {
					const on = alerts.includes(owner);
					const blind =
						!status.prereq.brNetfilter && ownerKindOf(owner) === "vm";
					return (
						<div className="nf-sw-r" key={owner}>
							<span className="nm">
								<span className="nf-tile">
									<Icon name={OWNER_ICON[ownerKindOf(owner)]} />
								</span>
								<span className="nf-mono">{label}</span>
							</span>
							<Switch
								checked={on}
								disabled={blind || busy === owner}
								aria-label={`Tell me about new destinations for ${label}`}
								onChange={(e) => {
									// read now: the box shows the old state again until the change is made
									const next = e.target.checked;
									void change(
										owner,
										() =>
											trpcClient.netflows.setAlert.mutate({
												owner: owner as never,
												on: next,
											}),
										next
											? `neod will tell you when ${label} contacts a new destination`
											: `Stopped telling you about new destinations for ${label}`,
									);
								}}
							/>
							{GATEWAY.has(owner) ? (
								<span className="nt">
									<Icon name="info" />
									<span>
										{label} connects to whatever its visitors or users ask for,
										so its peers change by design. Turn this on only if you want
										a notice for each.
									</span>
								</span>
							) : null}
							{blind ? (
								<span className="nt">
									<Icon name="alert-triangle" />
									<span>
										Machine traffic isn't visible, so nothing can be new.
									</span>
								</span>
							) : null}
						</div>
					);
				})}
			</div>
		</aside>
	);
}
