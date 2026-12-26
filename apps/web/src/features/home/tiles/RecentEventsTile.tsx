import type { ActivityEvent } from "@neo/shared";
import { Icon, type IconName } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Skeleton } from "@/components/ui/empty";
import { clock } from "@/features/activity/format";
import { useActivityEvents } from "@/features/activity/useActivity";
import { useHostInfo } from "@/lib/host";
import { RowLink, TileHead } from "./parts";
import type { TileDef } from "./registry";

const ICON: Record<ActivityEvent["kind"], IconName> = {
	deploy: "rocket",
	container: "layers",
	vm: "monitor",
	backup: "hard-drive",
	upgrade: "refresh",
	outage: "alert-triangle",
	other: "info",
};

/** The page that owns an event: a deploy's stack, the updates, the backup, a machine; Activity for the rest. */
export function eventHref(e: ActivityEvent): string {
	if (e.subjectKind === "stack" && e.subjectKey)
		return `/docker/${encodeURIComponent(e.subjectKey)}`;
	switch (e.kind) {
		case "upgrade":
			return "/maintenance";
		case "backup":
			return "/backups";
		case "vm":
			return "/machines";
		default:
			return "/activity?box=local";
	}
}

/** What the tile lists: the things an owner wants in a glance, not every container restart. */
const SHOWN = new Set<ActivityEvent["kind"]>([
	"deploy",
	"upgrade",
	"backup",
	"vm",
	"outage",
	"other",
]);

function EventsBody({ size }: { size: string }) {
	const events = useActivityEvents({ limit: 40 });
	const timeZone = useHostInfo().data?.timeZone;
	const limit = size === "2x1" ? 4 : 8;
	const rows = (events.data ?? []).filter((e) => SHOWN.has(e.kind));
	return (
		<div className="hm-body">
			<TileHead icon="clock" title="Recent events" />
			{events.isPending ? (
				<Skeleton lines={3} />
			) : events.isError ? (
				<p className="hm-empty">Events are not available right now.</p>
			) : rows.length === 0 ? (
				<p className="hm-empty">Nothing has happened yet.</p>
			) : (
				<ul className="hm-list hm-events">
					{rows.slice(0, limit).map((e) => (
						<li key={e.id}>
							<RowLink href={eventHref(e)}>
								<time
									className="mono dim"
									dateTime={new Date(e.at).toISOString()}
								>
									{clock(e.at, timeZone)}
								</time>
								<Icon name={ICON[e.kind]} size="sm" />
								<span className="hm-rn">{e.title}</span>
							</RowLink>
						</li>
					))}
				</ul>
			)}
			{rows.length > limit ? (
				<p className="hm-more">
					<NavLink href="/activity?box=local">View all</NavLink>
				</p>
			) : null}
		</div>
	);
}

export const recentEventsTile: TileDef = {
	kind: "recent-events",
	title: "Recent events",
	blurb: "Deploys, updates, backups and machine changes, newest first.",
	icon: "clock",
	sizes: ["2x1", "1x2", "2x2", "row"],
	defaultSize: "2x1",
	feature: "activity",
	component: ({ size }) => <EventsBody size={size} />,
	open: () => "/activity?box=local",
};
