import "./activity.css";
import type { ActivityRow } from "@neo/shared";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { useFeatures } from "@/lib/features";
import { bytes, percent } from "./format";
import { useActivityLive } from "./useActivity";
import { owners } from "./WhoUsesWhat";

/** The three owners using the most CPU right now (stacks, machines, services). */
export function topConsumers(
	rows: readonly ActivityRow[],
	n = 3,
): ActivityRow[] {
	return owners(rows)
		.filter((r) => r.cpuPct > 0)
		.sort((a, b) => b.cpuPct - a.cpuPct)
		.slice(0, n);
}

/**
 * Home's Activity strip: the host's CPU and memory and the biggest users, with a link to the app. Nothing at all when the
 * feature is off, and nothing while the first numbers are on their way.
 */
export function ActivityStrip() {
	const features = useFeatures();
	const on = features?.includes("activity") === true;
	const live = useActivityLive(on);
	if (!on || !live.latest) return null;
	const rows = live.latest.rows;
	const host = rows.find((r) => r.kind === "host");
	const top = topConsumers(rows);
	return (
		<section className="card act-strip" aria-label="Activity">
			<div className="act-strip-h">
				<Icon name="activity" size="sm" />
				<NavLink href="/activity">Activity</NavLink>
			</div>
			<div className="act-strip-top">
				{host ? (
					<span>
						<span className="dim">Host</span>
						<b>{percent(host.cpuPct)}</b>
						<span className="dim">{bytes(host.memBytes)}</span>
					</span>
				) : null}
				{top.length === 0 ? (
					<span className="dim">Nothing is using much right now.</span>
				) : (
					top.map((r) => (
						<span key={`${r.kind}:${r.key}`}>
							<span>{r.name}</span>
							<b>{percent(r.cpuPct)}</b>
						</span>
					))
				)}
			</div>
		</section>
	);
}
