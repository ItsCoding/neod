import { Empty, Skeleton } from "@/components/ui/empty";
import { activityHref, useBoxId } from "./box-context";
import { OwnersTable } from "./OwnersTable";
import { SourceNotes } from "./SourceNotes";
import { useActivityLive, useActivitySeries } from "./useActivity";

/** Containers: every running container with its share of the host, I/O and network, and where it belongs. */
export function ContainersTab() {
	const box = useBoxId();
	const live = useActivityLive();
	const series = useActivitySeries("container", "1h");
	const snapshot = live.latest;
	if (!snapshot) return <Skeleton lines={4} />;
	const rows = snapshot.rows.filter((r) => r.kind === "container");
	return (
		<div className="act-tab">
			<SourceNotes sources={snapshot.sources} only={["docker", "cgroups"]} />
			<OwnersTable
				rows={rows}
				series={series.data}
				icon="layers"
				noun="container"
				breakdownHref={(r) =>
					r.stack
						? activityHref(`containers/${encodeURIComponent(r.stack)}`, box)
						: undefined
				}
				subOf={(r) =>
					r.stack
						? `${r.stack}${r.service ? ` / ${r.service}` : ""}`
						: undefined
				}
				empty={
					<Empty
						icon="layers"
						title="No running containers"
						text={
							snapshot.sources.docker.ok
								? "Containers show up here with their first two rounds of numbers, a few seconds after they start."
								: "Docker is not answering, so there is nothing to list."
						}
					/>
				}
			/>
		</div>
	);
}
