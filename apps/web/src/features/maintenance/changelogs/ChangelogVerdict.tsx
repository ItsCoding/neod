import type { OverviewRow } from "@neo/shared";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { dayText, RiskChip } from "./labels";
import { useChangelogStatus, useGroupOf, useShowReport } from "./queries";
import { RunNowDialog } from "./RunNowDialog";
import "./changelogs.css";

/**
 * "What could break?" for a row with waiting updates, with the latest verdict. A group that has a report for its current update
 * set opens that report in the Changelogs tab; one that has none starts a run for it, after the cost is shown. A row with
 * nothing waiting shows nothing.
 */
export function ChangelogVerdict({ row }: { row: OverviewRow }) {
	const { group } = useGroupOf(row.kind, row.ref);
	const status = useChangelogStatus();
	const open = useShowReport();
	const [asking, setAsking] = useState(false);
	if (!group) return null;
	const current = group.current;
	const keyMissing = status.data?.keyAvailable === false;
	return (
		<div className="mx-verdict" data-testid="mx-verdict">
			{current ? (
				<>
					<RiskChip risk={current.risk} />
					<span>Changelog read {dayText(current.createdAt)}</span>
					<Button size="sm" variant="ghost" onClick={() => open(current.id)}>
						Open report
					</Button>
				</>
			) : null}
			<Button
				size="sm"
				icon="file-text"
				disabled={!current && keyMissing}
				title={
					!current && keyMissing
						? "Set up the Assistant's API key first"
						: undefined
				}
				onClick={() => (current ? open(current.id) : setAsking(true))}
			>
				What could break?
			</Button>
			{asking ? (
				<RunNowDialog
					groups={[{ kind: group.kind, ref: group.ref }]}
					title={`What could break in ${group.name}?`}
					onClose={() => setAsking(false)}
					onShow={(id) => {
						setAsking(false);
						if (id) open(id);
					}}
				/>
			) : null}
		</div>
	);
}
