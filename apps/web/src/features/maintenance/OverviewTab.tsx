import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Empty, Skeleton } from "@/components/ui/empty";
import { RetryButton } from "@/components/ui/retry-button";
import { errorText } from "@/features/settings/format";
import { useCheckingRows, useOverview } from "./queries";
import { TargetRow } from "./TargetRow";
import { rowId } from "./target-id";
import "./maintenance.css";

/** Everything neo keeps up to date, one row per target: the host, each VM, each image with an update, neo itself. */
export function OverviewTab({ busy }: { busy: boolean }) {
	const overview = useOverview(busy);
	const checking = useCheckingRows(busy);
	// `?open=vm:<id>` (the link "Open in Overview" of a finding) opens that row.
	const [open, setOpen] = useState<string | null>(() =>
		new URLSearchParams(window.location.search).get("open"),
	);
	if (overview.isError)
		return (
			<Banner
				kind="error"
				title="Could not load the overview"
				action={<RetryButton onClick={() => void overview.refetch()} />}
			>
				{errorText(overview.error)}
			</Banner>
		);
	if (!overview.data) return <Skeleton kind="rows" lines={4} />;
	if (overview.data.length === 0)
		return (
			<Empty
				icon="shield-check"
				title="Nothing to maintain yet"
				text="Maintenance checks the host, Debian machines, container images and neod itself for updates."
			/>
		);
	return (
		<div className="mx-card" data-testid="mx-overview">
			{overview.data.map((row) => {
				const id = rowId(row);
				return (
					<TargetRow
						key={id}
						row={row}
						checking={checking(row)}
						open={open === id}
						onToggle={() => setOpen(open === id ? null : id)}
					/>
				);
			})}
		</div>
	);
}
