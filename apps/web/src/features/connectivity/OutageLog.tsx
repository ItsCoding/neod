import type { OutageRecord } from "@neo/shared";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Empty, Skeleton } from "@/components/ui/empty";
import { ResponsiveTable } from "@/components/ui/table";
import { formatShortDateTime } from "@/lib/format";
import { durationText } from "./format";
import { useOutages } from "./queries";

const when = (ts: number) => formatShortDateTime(ts);

const which = (o: OutageRecord) =>
	o.targets.length === 0 || (o.scope !== "internet" && o.targets.length === 1)
		? ""
		: o.targets.map((t) => t.name).join(", ");

/** The recorded outages, newest first: when, what, how long, which checks were down. */
export function OutageLog({ now = Date.now() }: { now?: number }) {
	const outages = useOutages(50);
	const rows = outages.data ?? [];
	return (
		<Card
			title="Outages"
			subtitle="When the internet or a service stopped answering"
			flush
		>
			<ResponsiveTable<OutageRecord>
				columns={[
					{
						key: "when",
						label: "Started",
						render: (o) => (
							<span className="num">
								{when(o.startedAt)}
								{o.endedAt === null ? (
									<>
										{" "}
										<Badge kind="error">Ongoing</Badge>
									</>
								) : null}
							</span>
						),
					},
					{ key: "what", label: "What", render: (o) => o.scopeName },
					{
						key: "duration",
						label: "Duration",
						render: (o) => (
							<span className="num">
								{durationText(
									o.endedAt === null ? now - o.startedAt : o.durationMs,
								)}
							</span>
						),
					},
					{
						key: "which",
						label: "Checks that were down",
						render: (o) => which(o) || "-",
					},
					{ key: "note", label: "Note", render: (o) => o.note ?? "" },
				]}
				rows={rows}
				rowKey={(o) => o.id}
				title={(o) => `${o.scopeName}: ${when(o.startedAt)}`}
				sub={(o) =>
					[
						o.endedAt === null ? "ongoing" : durationText(o.durationMs),
						which(o),
						o.note,
					]
						.filter(Boolean)
						.join(" · ")
				}
				trail={(o) =>
					o.endedAt === null ? <Badge kind="error">Ongoing</Badge> : null
				}
				empty={
					outages.isLoading ? (
						<Skeleton lines={2} />
					) : (
						<Empty
							icon="check-circle"
							title="No outages recorded"
							text="An outage is recorded when the internet, or a router, tunnel or NAS check, stops answering."
						/>
					)
				}
			/>
		</Card>
	);
}
