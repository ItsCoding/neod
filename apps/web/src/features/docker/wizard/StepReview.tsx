import type { ComposeCheck } from "@neo/shared";
import type { ReactNode } from "react";
import { Icon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Switch } from "@/components/ui/fields";
import { Kv } from "@/components/ui/kv";
import { RiskAck } from "@/features/docker/RiskAck";
import type { WizardState } from "@/features/docker/wizard/state";
import {
	reviewChecks,
	type StepContext,
} from "@/features/docker/wizard/validate";

/** Step 5: what will be created, the pre-flight checks, the risks to acknowledge. */
export function StepReview({
	s,
	patch,
	ctx,
	checking,
	runsOn,
	box,
	goto,
}: {
	s: WizardState;
	patch: (p: Partial<WizardState>) => void;
	ctx: StepContext;
	checking: boolean;
	/** The chip of the box it is made on, once there is a second one. */
	runsOn?: ReactNode;
	/** The name of that box when it is not this server. */
	box?: string | undefined;
	goto: (step: number) => void;
}) {
	const check: ComposeCheck | null = ctx.check;
	const checks = reviewChecks(s, ctx);
	const bad = checks.some((c) => !c.ok);
	const services = check?.services ?? [];
	const secrets = s.env.filter((r) => r.kind === "secret").length;
	const source =
		s.src === "inline"
			? "Compose file (stored by neod)"
			: s.src === "dir"
				? `Directory ${s.dir}`
				: `Git ${s.git.url} @ ${s.git.branch}`;
	const warnings = (check?.issues ?? []).filter(
		(i) => i.severity === "warning",
	);
	return (
		<>
			<div className="dkr-sec">
				<h2>Review and deploy</h2>
				<p className="dkr-sec-d">
					neod creates the stack, then pulls the images, creates the network and
					volumes and starts the containers.
				</p>
			</div>
			<div className="dkr-review">
				<Card
					title="Summary"
					actions={
						<Button size="sm" variant="ghost" onClick={() => goto(0)}>
							Edit
						</Button>
					}
				>
					<Kv
						compact
						items={[
							{ k: "Name", value: s.name, mono: true },
							...(runsOn ? [{ k: "Runs on", value: runsOn }] : []),
							{ k: "Source", value: source },
							{
								k: "Services",
								value: services.length ? (
									<>
										{services.map((svc) => (
											<span key={svc.name} className="dkr-tag">
												{svc.name}
											</span>
										))}
									</>
								) : (
									<span className="dim">
										{checking ? "checking…" : "read on deploy"}
									</span>
								),
							},
							{
								k: "Tags",
								value: s.tags.length ? (
									<>
										{s.tags.map((t) => (
											<span key={t} className="dkr-tag">
												{t}
											</span>
										))}
									</>
								) : (
									<span className="dim">none</span>
								),
							},
							{
								k: "Variables",
								value: `${s.env.length} (${secrets} secret${secrets === 1 ? "" : "s"})`,
							},
							{
								k: "Address",
								value: s.publish ? (
									<span className={`dkr-url is-${s.pub.access}`}>
										<Icon
											name={s.pub.access === "access" ? "shield" : "globe"}
											size="sm"
										/>
										<span>
											{s.pub.label}.{s.pub.zone}
										</span>
									</span>
								) : (
									<span className="dkr-url is-lan">
										<Icon name="network" size="sm" />
										<span>
											{ctx.direct?.value
												? `${ctx.direct.address}:${ctx.direct.value.hostPort}`
												: s.internal.on
													? "Private network"
													: "Not published"}
										</span>
									</span>
								),
							},
						]}
					/>
				</Card>
				<Card
					title="Pre-flight checks"
					actions={
						bad ? (
							<Badge kind="error">Fix before deploying</Badge>
						) : (
							<Badge kind="running" dot>
								All good
							</Badge>
						)
					}
				>
					<ul className="dkr-checks">
						{checks.map((c) => (
							<li key={c.title} className={c.ok ? "is-ok" : "is-bad"}>
								<Icon name={c.ok ? "check-circle" : "alert-circle"} size="sm" />
								<div>
									<b>{c.title}</b>
									<span>{c.detail}</span>
								</div>
							</li>
						))}
					</ul>
				</Card>
			</div>
			{warnings.length ? (
				<ul className="help mt12">
					{warnings.map((w) => (
						<li key={`${w.code}:${w.service}:${w.line}:${w.message}`}>
							{w.service ? `${w.service}: ` : ""}
							{w.message}
						</li>
					))}
				</ul>
			) : null}
			<div className="mt16 stack-16">
				<RiskAck
					risks={check?.risks ?? []}
					details={check?.riskKeys ?? []}
					box={box}
					acknowledged={s.acknowledged}
					onChange={(acknowledged) => patch({ acknowledged })}
					// the server takes ticks from here for a pasted file alone; for a folder or a repository it asks itself
					later={s.src !== "inline"}
				/>
				<Switch
					label="Deploy now"
					desc="Start the containers right after the stack is created. Turn off to create it stopped."
					checked={s.deploy}
					onChange={(e) => patch({ deploy: e.target.checked })}
				/>
			</div>
		</>
	);
}
