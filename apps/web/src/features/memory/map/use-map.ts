import type { MapNode } from "@neo/shared";
import { useMemo } from "react";
import { useGo } from "@/components/shell/nav";
import { useAppHost } from "@/features/native/app-host";
import { usePhoneDevice } from "@/lib/hooks";
import { hrefOf, indexMap, type MapIndex, toggleOpen } from "./model";
import type { UseMemoryMap } from "./source";
import { filterOf, type MapTab, type MapViewState, setMapView } from "./store";

// What the map screen and the graph beside a search share: the map under the filters as they stand, and what can be done
// with an item of it.

export const usePhone = (): boolean => {
	const host = useAppHost();
	const device = usePhoneDevice();
	return host ? host.kind === "phone" : device;
};

export type Chosen = "pointer" | "keys" | "list";

export function useMapActions(index: MapIndex | null, view: MapViewState) {
	const go = useGo();
	// an open bubble is not asked for again: its map may still be on the way
	const openBubble = (id: string) => {
		if (!view.open.includes(id))
			setMapView({ open: toggleOpen(view.open, id, true) });
	};
	const open = (node: MapNode) => {
		const href = hrefOf(node);
		if (href) go(href);
		else if (node.kind === "group") openBubble(node.id);
	};
	return {
		/** A row chosen in a list has its actions there; a dot gets the card beside it. */
		select(id: string | null, by: Chosen = "list") {
			setMapView({ selected: id, card: id !== null && by !== "list" });
		},
		open,
		openId(id: string) {
			const node = index?.byId.get(id);
			if (node) open(node);
		},
		openBubble,
		closeBubble: (id: string) =>
			setMapView({ open: toggleOpen(view.open, id, false) }),
		closeGroups: () => setMapView({ open: [], selected: null }),
	};
}

export function useMapIndex(
	useMap: UseMemoryMap,
	view: MapViewState,
	shows?: MapTab,
) {
	const { map, error } = useMap(filterOf(view, shows));
	const index = useMemo(() => (map ? indexMap(map) : null), [map]);
	return { index, error };
}
