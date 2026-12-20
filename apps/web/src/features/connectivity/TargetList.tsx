import type {
	ConnectivityTarget,
	TargetGroup,
	TargetStatus,
} from "@neo/shared";
import { Badge } from "@/components/ui/badge";
import { StatusDot } from "@/components/ui/status-dot";
import {
	GROUP_LABEL,
	KIND_LABEL,
	latencyText,
	stateKind,
	stateText,
	targetWhat,
	uptimeText,
} from "./format";

const ORDER: TargetGroup[] = ["internet", "network", "service"];

/**
 * Every target with its state, latest latency and 24 hour uptime, grouped. A row is a button that selects the target for the
 * latency chart. A target that is down, or answered in an unusual way (ping by TCP connect), says so in one plain line.
 */
export function TargetList({
	targets,
	stored,
	selectedId,
	onSelect,
}: {
	targets: readonly TargetStatus[];
	/** The stored targets, for what each one reaches. */
	stored: readonly ConnectivityTarget[] | undefined;
	selectedId: string | undefined;
	onSelect: (id: string) => void;
}) {
	const byId = new Map((stored ?? []).map((t) => [t.id, t]));
	return (
		<div className="cn-groups">
			{ORDER.map((group) => {
				const rows = targets.filter((t) => t.group === group);
				if (rows.length === 0) return null;
				return (
					<section key={group} aria-label={GROUP_LABEL[group]}>
						<h2 className="cn-gh">{GROUP_LABEL[group]}</h2>
						<ul className="card cn-list">
							{rows.map((t) => {
								const target = byId.get(t.id);
								const note =
									t.state === "down" || t.state === "unknown"
										? t.detail
										: t.via === "tcp"
											? "Answered by a TCP connect: this host cannot send pings"
											: t.state === "off"
												? t.detail
												: null;
								return (
									<li key={t.id}>
										<button
											type="button"
											className="cn-row"
											aria-pressed={t.id === selectedId}
											onClick={() => onSelect(t.id)}
										>
											<StatusDot kind={stateKind(t)} large />
											<span className="cn-main">
												<span className="cn-name">
													{t.name}
													<span className="sr-only"> {stateText(t)}</span>
												</span>
												<span className="cn-sub muted">
													{KIND_LABEL[t.kind]}
													{target ? ` · ${targetWhat(target)}` : ""}
												</span>
												{note ? (
													<span
														className={
															t.state === "down"
																? "cn-note bad-t"
																: "cn-note dim"
														}
													>
														{note}
													</span>
												) : null}
											</span>
											<span className="cn-nums">
												<span className="num">{latencyText(t.latencyMs)}</span>
												<span className="cn-sub dim">
													{t.state === "off"
														? "-"
														: `${uptimeText(t.uptime.h24)} (24 h)`}
												</span>
											</span>
											<span className="cn-badge">
												<Badge
													kind={t.state === "up" ? "running" : stateKind(t)}
												>
													{stateText(t)}
												</Badge>
											</span>
										</button>
									</li>
								);
							})}
						</ul>
					</section>
				);
			})}
		</div>
	);
}
