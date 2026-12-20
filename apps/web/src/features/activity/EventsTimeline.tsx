import type { ActivityEvent, ActivityKind } from "@neo/shared";
import { Icon, type IconName } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Empty, Skeleton } from "@/components/ui/empty";
import { ago } from "@/lib/ago";
import { useHostInfo } from "@/lib/host";
import { clock } from "./format";
import { useActivityEvents } from "./useActivity";

const ICON: Record<ActivityEvent["kind"], IconName> = {
	deploy: "layers",
	container: "layers",
	vm: "monitor",
	backup: "hard-drive",
	upgrade: "arrow-up",
	outage: "alert-triangle",
	other: "info",
};

const KIND_TEXT: Record<ActivityEvent["kind"], string> = {
	deploy: "Deploy",
	container: "Container",
	vm: "Machine",
	backup: "Backup",
	upgrade: "Update",
	outage: "Outage",
	other: "Event",
};

/** A list of events, newest first: when, what, and a badge for anything that is not routine. */
export function EventList({
	events,
	timeZone,
	now,
}: {
	events: ActivityEvent[];
	timeZone?: string;
	now: number;
}) {
	return (
		<ol className="act-events">
			{events.map((e) => (
				<li key={e.id} className={`act-ev is-${e.severity}`}>
					<Icon name={ICON[e.kind]} size="sm" />
					<span className="act-ev-text">
						<b>{e.title}</b>
						{e.detail ? <span className="dim"> {e.detail}</span> : null}
					</span>
					{e.severity !== "info" ? (
						<Badge kind={e.severity === "error" ? "error" : "warn"}>
							{e.severity}
						</Badge>
					) : (
						<span className="dim act-ev-kind">{KIND_TEXT[e.kind]}</span>
					)}
					<time
						className="mono dim"
						dateTime={new Date(e.at).toISOString()}
						title={clock(e.at, timeZone, true)}
					>
						{ago(e.at, now)}
					</time>
				</li>
			))}
		</ol>
	);
}

/**
 * The events timeline: deploys, container restarts, machine state changes, backups, updates and outages. With a subject it
 * is that one stack's, machine's or container's own strip.
 */
export function EventsTimeline({
	subject,
	limit = 20,
	empty = "Nothing has happened yet. Deploys, restarts, machine state changes, backups and updates show up here.",
}: {
	subject?: { kind: ActivityKind; key: string };
	limit?: number;
	empty?: string;
}) {
	const events = useActivityEvents({
		subjectKind: subject?.kind,
		subjectKey: subject?.key,
		limit,
	});
	const timeZone = useHostInfo().data?.timeZone;
	if (events.isPending) return <Skeleton lines={3} />;
	if (events.isError)
		return <p className="dim">Events are not available right now.</p>;
	if (events.data.length === 0)
		return <Empty icon="clock" title="No events yet" text={empty} />;
	return (
		<EventList events={events.data} timeZone={timeZone} now={Date.now()} />
	);
}
