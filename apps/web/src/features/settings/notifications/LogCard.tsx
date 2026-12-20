import {
	NOTIFICATION_EVENT_LABEL,
	type NotificationEvent,
	type NotificationLogEntry,
} from "@neo/shared";
import { Badge, type BadgeKind } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Skeleton } from "@/components/ui/empty";
import { type Column, ResponsiveTable, Tile } from "@/components/ui/table";
import { formatDateTime } from "@/lib/format";
import { errorText, timeAgo } from "../format";
import { useNotificationLog } from "./queries";

const RESULT: Record<
	NotificationLogEntry["result"],
	{ label: string; kind: BadgeKind }
> = {
	sent: { label: "Sent", kind: "success" },
	failed: { label: "Failed", kind: "error" },
	"rate-limited": { label: "Held back", kind: "warn" },
	removed: { label: "Device removed", kind: "warn" },
};

/** "The backup failed" for `backup.failed:stack-1`; "Test message" for a test. */
export function eventLabel(key: string): string {
	if (key === "test") return "Test message";
	const kind = key.split(":")[0] as NotificationEvent;
	return NOTIFICATION_EVENT_LABEL[kind]?.title ?? key;
}

const when = (at: number) => formatDateTime(at);

const COLUMNS: Column<NotificationLogEntry>[] = [
	{
		key: "at",
		label: "When",
		width: "150px",
		render: (e) => (
			<span className="t12" title={when(e.at)}>
				{timeAgo(e.at)}
			</span>
		),
	},
	{
		key: "event",
		label: "What",
		render: (e) => <span className="t13">{eventLabel(e.eventKey)}</span>,
	},
	{
		key: "channel",
		label: "Channel",
		width: "90px",
		render: (e) => (
			<span className="t13">{e.channel === "email" ? "E-mail" : "Push"}</span>
		),
	},
	{
		key: "result",
		label: "Result",
		width: "150px",
		render: (e) => (
			<Badge kind={RESULT[e.result].kind} sq>
				{RESULT[e.result].label}
			</Badge>
		),
	},
	{
		key: "note",
		label: "Note",
		render: (e) => <span className="t12 muted">{e.error ?? ""}</span>,
	},
];

/** The last 200 attempts to tell you something: what, on which channel, and what came of it. */
export function LogCard() {
	const log = useNotificationLog();
	if (log.isPending) return <Skeleton kind="rows" lines={3} />;
	if (log.isError)
		return (
			<Banner kind="error" title="Could not load the delivery log">
				{errorText(log.error)}
			</Banner>
		);
	return (
		<ResponsiveTable
			columns={COLUMNS}
			rows={log.data}
			rowKey={(e) => String(e.id)}
			lead={() => <Tile icon="inbox" />}
			title={(e) => eventLabel(e.eventKey)}
			sub={(e) => (
				<span>
					{e.channel === "email" ? "E-mail" : "Push"} · {timeAgo(e.at)}
					{e.error ? ` · ${e.error}` : ""}
				</span>
			)}
			trail={(e) => (
				<Badge kind={RESULT[e.result].kind} sq>
					{RESULT[e.result].label}
				</Badge>
			)}
			empty={
				<p className="t13 muted">
					Nothing has been sent yet. Messages appear here as they go out.
				</p>
			}
		/>
	);
}
