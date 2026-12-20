import type { DeviceView, TileSize } from "@neo/shared";
import { NETWORK_LABELS } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { Icon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { DEVICES_QUERY_KEY } from "@/features/settings/DevicesCard";
import { timeAgo } from "@/features/settings/format";
import { trpcClient } from "@/lib/trpc";
import { useInFrontInterval } from "@/lib/visible-interval";
import {
	More,
	RowLink,
	rowsBy,
	TileHead,
	TileLoading,
	TileNote,
} from "./parts";
import type { TileDef } from "./registry";

const ROWS = { "2x1": 3, "1x2": 8, "2x2": 10 } as const;
const HREF = "/settings/security";
/** A device seen this recently counts as signed in now (sessions are not listed by the server; a device holds them). */
export const ACTIVE_WITHIN_MS = 15 * 60_000;

export function activeDevices(
	devices: readonly DeviceView[],
	now = Date.now(),
): DeviceView[] {
	return devices.filter(
		(d) =>
			d.revokedAt === null &&
			d.lastSeenAt !== null &&
			now - d.lastSeenAt <= ACTIVE_WITHIN_MS,
	);
}

function SessionsBody({ size }: { size: TileSize }) {
	const devices = useQuery({
		queryKey: DEVICES_QUERY_KEY,
		queryFn: () => trpcClient.devices.list.query(),
		refetchInterval: useInFrontInterval(60_000, DEVICES_QUERY_KEY),
	});
	if (devices.isError && !devices.data)
		return (
			<TileNote
				icon="monitor-smartphone"
				title="Sessions and devices"
				text="The devices could not be read."
				href={HREF}
				linkLabel="Open Security"
			/>
		);
	if (!devices.data)
		return (
			<TileLoading icon="monitor-smartphone" title="Sessions and devices" />
		);
	const { devices: list, thisDevice } = devices.data;
	const approved = list.filter((d) => d.revokedAt === null);
	const active = activeDevices(approved);
	const sorted = [...approved].sort(
		(a, b) => (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0),
	);
	const shown = sorted.slice(0, rowsBy(size, ROWS));
	return (
		<div className="hm-body">
			<TileHead
				icon="monitor-smartphone"
				title="Sessions and devices"
				aside={`${approved.length} approved`}
			/>
			<div className="hm-big">
				<b>{active.length}</b>
				<small>signed in now</small>
			</div>
			{shown.length === 0 ? (
				<p className="hm-empty">No device has signed in yet.</p>
			) : (
				<ul className="hm-list">
					{shown.map((d) => (
						<li key={d.id}>
							<RowLink href={HREF}>
								<Icon name="smartphone" size="sm" />
								<span className="hm-rn">
									{d.name}
									{d.id === thisDevice ? (
										<>
											{" "}
											<Badge kind="info" sq>
												This device
											</Badge>
										</>
									) : null}
								</span>
								<span className="hm-rs">
									{d.lastSeenAt === null ? "never" : timeAgo(d.lastSeenAt)}
									{d.lastNetwork ? ` · ${NETWORK_LABELS[d.lastNetwork]}` : ""}
								</span>
							</RowLink>
						</li>
					))}
				</ul>
			)}
			<More count={approved.length - shown.length} />
		</div>
	);
}

export const sessionsTile: TileDef = {
	kind: "sessions",
	title: "Sessions and devices",
	blurb:
		"Which approved browsers are signed in now, and when each was last seen.",
	icon: "monitor-smartphone",
	sizes: ["1x2", "2x1", "2x2"],
	defaultSize: "1x2",
	feature: "settings",
	featureOff: "Needs Settings, which is off on this host.",
	component: ({ size }) => <SessionsBody size={size} />,
	open: () => HREF,
};
