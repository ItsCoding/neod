import type { TileSize, VulnSeverity } from "@neo/shared";
import { Badge } from "@/components/ui/badge";
import { StatusDot } from "@/components/ui/status-dot";
import { dotOf, stateWords, targetName } from "@/features/maintenance/labels";
import { DEFAULT_FINDINGS, useOverview } from "@/features/maintenance/queries";
import { rowId, targetHref } from "@/features/maintenance/target-id";
import { useVulnList } from "@/features/maintenance/vulns/queries";
import { useFeatures } from "@/lib/features";
import {
	More,
	RowLink,
	rowsBy,
	TileHead,
	TileLoading,
	TileNote,
} from "./parts";
import type { TileDef } from "./registry";

const ROWS = { "2x2": 6 } as const;
const SEVERITIES: VulnSeverity[] = ["critical", "high", "medium", "low"];

function UpdatesBody({ size }: { size: TileSize }) {
	const on = useFeatures()?.includes("updates") === true;
	const overview = useOverview(false, on);
	const findings = useVulnList(DEFAULT_FINDINGS, false, on);
	if (overview.isError && !overview.data)
		return (
			<TileNote
				icon="shield-alert"
				title="Updates"
				text="Maintenance does not answer."
				href="/maintenance"
				linkLabel="Open Maintenance"
			/>
		);
	if (!overview.data)
		return <TileLoading icon="shield-alert" title="Updates" />;
	const waiting = overview.data.filter(
		(r) => r.state === "updates" || r.state === "security",
	);
	const security = overview.data.filter((r) => r.state === "security").length;
	const rows = findings.data?.groups.flatMap((g) => g.rows) ?? [];
	const bySeverity = SEVERITIES.map((s) => ({
		severity: s,
		count: rows.filter((r) => r.severity === s).length,
	})).filter((s) => s.count > 0);
	const shown = waiting.slice(0, rowsBy(size, ROWS));
	return (
		<div className="hm-body">
			<TileHead
				icon="shield-alert"
				title="Updates"
				aside={
					security > 0 ? (
						<Badge kind="error">{security} security</Badge>
					) : undefined
				}
			/>
			<div className="hm-big">
				<b>{waiting.length}</b>
				<small>{waiting.length === 1 ? "target waits" : "targets wait"}</small>
			</div>
			<div className="hm-ms">
				{findings.data
					? rows.length === 0
						? "No findings with a fix"
						: `${rows.length} ${rows.length === 1 ? "finding" : "findings"} with a fix`
					: "Reading the findings…"}
			</div>
			{size !== "1x1" && bySeverity.length > 0 ? (
				<p className="hm-tags">
					<span className="sr-only">Findings by severity: </span>
					{bySeverity.map((s) => (
						<Badge
							key={s.severity}
							kind={
								s.severity === "critical" || s.severity === "high"
									? "error"
									: "outline"
							}
						>
							{s.count} {s.severity}
						</Badge>
					))}
				</p>
			) : null}
			{size === "2x2" && shown.length > 0 ? (
				<ul className="hm-list">
					{shown.map((r) => (
						<li key={rowId(r)}>
							<RowLink href={targetHref(rowId(r))}>
								<StatusDot kind={dotOf(r)} />
								<span className="hm-rn">{targetName(r)}</span>
								<span className="hm-rs">{stateWords(r)}</span>
							</RowLink>
						</li>
					))}
				</ul>
			) : null}
			{size === "2x2" ? <More count={waiting.length - shown.length} /> : null}
		</div>
	);
}

export const updatesTile: TileDef = {
	kind: "updates",
	title: "Updates and vulnerabilities",
	blurb: "What waits for an update, and the findings that have a fix.",
	icon: "shield-alert",
	sizes: ["1x1", "2x1", "2x2"],
	defaultSize: "1x1",
	feature: "updates",
	featureOff: "Needs Maintenance, which is off on this host.",
	component: ({ size }) => <UpdatesBody size={size} />,
	open: () => "/maintenance",
};
