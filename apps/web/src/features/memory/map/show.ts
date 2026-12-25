import type { Found } from "./model";
import { setMapView } from "./store";

// "Show in map": the map opens with one item chosen. The filters go back to everything, so that the item is not filtered
// away, and its bubble opens once the map is read (a very large memory draws old items as bubbles).

export function showInMap(found: Found, go: (href: string) => void) {
	setMapView({
		kinds: { page: true, fact: true, conversation: true },
		project: "",
		days: "",
		old: true,
		selected: found.id,
		card: true,
		reveal: found,
	});
	go("/memory/map");
}
