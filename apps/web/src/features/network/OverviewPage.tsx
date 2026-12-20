import { NavLink } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Skeleton } from "@/components/ui/empty";
import { RetryButton } from "@/components/ui/retry-button";
import { useConnectivity } from "@/features/connectivity/queries";
import { errorText } from "@/lib/errors";
import { NetworkPage } from "./NetworkPage";
import { NetworkGraph } from "./overview/NetworkGraph";
import { StatusStrip } from "./overview/StatusStrip";
import { useLanGraph, useLanTopology } from "./queries";
import { WakeButton } from "./WakeButton";

const deviceHref = (mac: string) =>
	`/network/devices/${encodeURIComponent(mac)}`;

/**
 * The Network app's first page: the status strip, the node graph of the LAN and of what lives inside neo, and a line for what wants
 * attention (new devices, pinned devices that are asleep). The graph is drawn once, when both the map and the saved positions are
 * there (a skeleton until then), so that it does not lay itself out twice.
 */
export function OverviewPage() {
	const { status } = useConnectivity();
	const topology = useLanTopology();
	const positions = useLanGraph();
	const data = topology.data;
	const newCount = data?.devices.filter((d) => d.isNew).length ?? 0;
	const asleep =
		data?.devices.filter((d) => d.pinned && !d.online && d.vm === null) ?? [];
	// positions that cannot be read are no reason to hide the map: it lays itself out
	const placed = positions.data !== undefined || positions.isError;
	return (
		<NetworkPage current="overview">
			<StatusStrip />
			{topology.isError && !data ? (
				<Banner
					kind="error"
					title="The network map could not be loaded"
					action={
						<RetryButton
							loading={topology.isFetching}
							onClick={() => void topology.refetch()}
						/>
					}
				>
					{errorText(topology.error, "")}
				</Banner>
			) : data && placed ? (
				<NetworkGraph
					topology={data}
					positions={positions.data ?? {}}
					internet={status?.internet.state ?? "unknown"}
				/>
			) : (
				<div className="net-graph net-graph-skeleton">
					<Skeleton kind="block" />
				</div>
			)}
			{newCount > 0 || asleep.length > 0 ? (
				<p className="net-note t13">
					{newCount > 0 ? (
						<NavLink href="/network/devices?filter=new">
							{newCount === 1 ? "1 new device" : `${newCount} new devices`}
						</NavLink>
					) : null}
					{asleep.map((d) => (
						<span key={d.mac} className="net-wake">
							<NavLink href={deviceHref(d.mac)}>
								{d.displayName} is asleep
							</NavLink>
							<WakeButton device={d} />
						</span>
					))}
				</p>
			) : null}
		</NetworkPage>
	);
}
