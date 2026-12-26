import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useGo } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { trpcClient } from "@/lib/trpc";
import { useTimeline } from "./queries";
import { Lines } from "./TimelineEntry";
import { SQUASH_NOTE, tokensText, totals } from "./timeline-model";
import { setTimeline } from "./timeline-store";
import "./timeline.css";

const DAY = 86_400_000;

export const money = (usd: number) =>
	`≈ $${usd < 10 ? usd.toFixed(1) : Math.round(usd).toLocaleString("en-GB")}`;

/** Tokens and estimated cost of the last 30 days, per project or of one. */
export function useSpent30(project?: string) {
	return useQuery({
		queryKey: ["memory", "spend", "30d", "project", project ?? ""],
		queryFn: () =>
			trpcClient.memory.usage.spend.query({
				period: "30d",
				by: "project",
				...(project ? { project } : {}),
			}),
	});
}

export function ProjectNumbers({ project }: { project: string }) {
	const go = useGo();
	// fixed when the page opens, so that the same answer is asked for
	const [to] = useState(() => Date.now() + DAY);
	const timeline = useTimeline({ from: to - 31 * DAY, to, project }).data;
	const spent = useSpent30(project).data;
	if (!timeline || timeline.entries.length === 0) return null;
	const t = totals(timeline.entries);
	const cost = spent?.total.costUsd;
	const stat = (
		label: string,
		value: React.ReactNode,
		small: React.ReactNode,
	) => (
		<div>
			<span>{label}</span>
			<b className="num">{value}</b>
			<small>{small}</small>
		</div>
	);
	return (
		<section className="card" aria-label="Last 30 days">
			<div className="card-h">
				<h2 className="card-title">Last 30 days</h2>
			</div>
			<div className="card-b">
				<div className="tl-stats">
					{stat("Sessions", t.sessions, t.notes ? "and notes of yours" : "")}
					{stat(
						"Commits",
						t.commits,
						<Lines added={t.added} removed={t.removed} />,
					)}
					{stat("Pull requests", t.prs, "seen in sessions")}
					{stat(
						"Tokens",
						tokensText(spent?.total.tokens ?? t.tokens),
						cost === undefined || cost === null
							? "from its sessions"
							: `${money(cost)}, estimate`,
					)}
				</div>
				{t.commits ? <p className="t12 dim mt8">{SQUASH_NOTE}</p> : null}
			</div>
			<div className="card-f mm-cfoot">
				<Button
					size="sm"
					icon="history"
					onClick={() => {
						setTimeline({ project, device: "", kind: "", week: "" });
						go("/memory/timeline");
					}}
				>
					Timeline of this project
				</Button>
			</div>
		</section>
	);
}
