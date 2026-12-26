import { Empty, Skeleton } from "@/components/ui/empty";
import { activityHref, useBoxId } from "./box-context";
import { bytes } from "./format";
import { OwnersTable } from "./OwnersTable";
import { SourceNotes } from "./SourceNotes";
import { useActivityLive, useActivitySeries } from "./useActivity";

/** Machines: every running machine with its share of the host, its disk and network, and the memory it was given. */
export function VmsTab() {
	const box = useBoxId();
	const live = useActivityLive();
	const series = useActivitySeries("vm", "1h");
	const snapshot = live.latest;
	if (!snapshot) return <Skeleton lines={4} />;
	const rows = snapshot.rows.filter((r) => r.kind === "vm");
	return (
		<div className="act-tab">
			<SourceNotes sources={snapshot.sources} only={["libvirt", "cgroups"]} />
			<OwnersTable
				rows={rows}
				series={series.data}
				icon="monitor"
				noun="machine"
				breakdownHref={(r) =>
					activityHref(`vms/${encodeURIComponent(r.name)}`, box)
				}
				subOf={(r) =>
					r.totalBytes ? `${bytes(r.totalBytes)} given` : undefined
				}
				empty={
					<Empty
						icon="monitor"
						title="No running machines"
						text={
							snapshot.sources.libvirt.ok
								? "A machine shows up here a few seconds after it starts."
								: "libvirt is not answering, so there is nothing to list."
						}
					/>
				}
			/>
		</div>
	);
}
