import type { TileSize } from "@neo/shared";
import { lazy, Suspense, useMemo } from "react";
import { DbIpCredit } from "@/features/network/traffic/DbIpCredit";
import {
	buildGlobeModel,
	EMPTY_MODEL,
} from "@/features/network/traffic/globe-model";
import "@/features/network/traffic/network.css";
import { TileHead, TileLoading, TileNote } from "./parts";
import type { TileDef } from "./registry";
import {
	TRAFFIC_NEED,
	useFlowLive,
	useTrafficData,
	useTrafficNeed,
} from "./traffic";

// the globe and its land data are heavy: they load when a globe tile is shown, not with the Overview
const Globe = lazy(() =>
	import("@/features/network/traffic/Globe").then((m) => ({
		default: m.Globe,
	})),
);

const noop = () => undefined;

/** Shown by every traffic tile while network traffic is off. */
export function TrafficOff({
	icon,
	title,
}: {
	icon: Parameters<typeof TileNote>[0]["icon"];
	title: string;
}) {
	return (
		<TileNote
			icon={icon}
			title={title}
			text="Network traffic is off. Turn it on to see who talks to whom."
			href={TRAFFIC_NEED.href}
			linkLabel={TRAFFIC_NEED.linkLabel ?? "Open Traffic"}
		/>
	);
}

function GlobeBody({ size }: { size: TileSize }) {
	const { status, on, query } = useTrafficData();
	const live = useFlowLive(on);
	const result = query.data;
	const bytesOff = status.data ? !status.data.prereq.acct : false;
	const liveIps = useMemo(
		() => new Set(live.latest?.rows.map((r) => r.peerIp) ?? []),
		[live.latest],
	);
	const model = useMemo(
		() =>
			result
				? buildGlobeModel(result, { bytesOff, liveIps, allLive: false })
				: EMPTY_MODEL,
		[result, bytesOff, liveIps],
	);
	if (!status.data) return <TileLoading icon="globe" title="Network globe" />;
	if (!status.data.enabled)
		return <TrafficOff icon="globe" title="Network globe" />;
	return (
		<div className="hm-body hm-globe-body">
			<TileHead
				icon="globe"
				title="Network globe"
				aside={`${model.markers.length} destinations`}
			/>
			<div className="hm-gl">
				<Suspense
					fallback={<div className="nf-globe is-compact" aria-busy="true" />}
				>
					<Globe
						model={model}
						phone={size !== "row"}
						bytesOff={bytesOff}
						highlightId={null}
						onShowOnly={noop}
						creditSlot={<DbIpCredit />}
						compact
					/>
				</Suspense>
			</div>
		</div>
	);
}

export const networkGlobeTile: TileDef = {
	kind: "network-globe",
	title: "Network globe",
	blurb: "Where the connections of the last hour go, on the traffic globe.",
	icon: "globe",
	sizes: ["2x2", "row"],
	defaultSize: "2x2",
	feature: "activity",
	featureOff: "Needs the Network app, which is off on this host.",
	useNeeds: useTrafficNeed,
	component: ({ size }) => <GlobeBody size={size} />,
	open: () => "/network/traffic",
};
