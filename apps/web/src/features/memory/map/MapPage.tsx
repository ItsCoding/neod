import { Empty, Skeleton } from "@/components/ui/empty";
import { Segmented } from "@/components/ui/segmented";
import { MemoryFrame } from "../MemoryFrame";
import { useTopics } from "../topics-api";
import { MapView } from "./MapView";
import { mapSource } from "./source";
import { setMapView, useMapView } from "./store";

export function MapPage() {
	const useMap = mapSource;
	const { shows: chosen } = useMapView();
	const topics = useTopics();
	// the map of topics once there is one; before that everything
	const shows =
		chosen ??
		(topics.data?.topics.some((t) => !t.hidden)
			? "topics"
			: topics.isPending
				? undefined
				: "all");
	return (
		<MemoryFrame section="map" title="Map" fill={useMap !== null}>
			<div className="mm-gap">
				<Segmented
					label="What the map shows"
					options={[
						{ value: "topics", label: "Projects and topics" },
						{ value: "all", label: "Everything" },
					]}
					value={shows}
					onValueChange={(value) =>
						setMapView({ shows: value === "topics" ? "topics" : "all" })
					}
				/>
			</div>
			{shows === undefined ? (
				<Skeleton kind="rows" />
			) : useMap ? (
				// a map of its own each, so that all of it is brought into view
				<MapView key={shows} useMap={useMap} shows={shows} />
			) : (
				<Empty
					icon="network"
					title="There is no map yet"
					text="neod does not draw a map of your memory yet."
				/>
			)}
		</MemoryFrame>
	);
}
