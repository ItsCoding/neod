import { useState } from "react";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Segmented } from "@/components/ui/segmented";
import { MemoryFrame } from "../MemoryFrame";
import { useTopicMap } from "../topics-api";
import { MapView } from "./MapView";
import { mapSource } from "./source";
import { TopicMap } from "./TopicMap";

export function MapPage() {
	const useMap = mapSource;
	const [chosen, setChosen] = useState<string>();
	const topics = useTopicMap("");
	// the map of topics once there is one; before that everything, as it was
	const what =
		chosen ??
		(topics.data?.topics.length
			? "topics"
			: topics.isPending
				? undefined
				: "all");
	return (
		<MemoryFrame
			section="map"
			title="Map"
			fill={useMap !== null && what === "all"}
		>
			<div className="mm-gap">
				<Segmented
					label="What the map shows"
					options={[
						{ value: "topics", label: "Projects and topics" },
						{ value: "all", label: "Everything" },
					]}
					value={what}
					onValueChange={setChosen}
				/>
			</div>
			{what === undefined ? (
				<Skeleton kind="rows" />
			) : what === "topics" ? (
				<TopicMap />
			) : useMap ? (
				<MapView useMap={useMap} />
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
