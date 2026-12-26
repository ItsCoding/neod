import { Empty } from "@/components/ui/empty";
import { MemoryFrame } from "../MemoryFrame";
import { MapView } from "./MapView";
import { mapSource } from "./source";

export function MapPage() {
	const useMap = mapSource;
	return (
		<MemoryFrame section="map" title="Map" fill={useMap !== null}>
			{useMap ? (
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
