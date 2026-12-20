import type { ComponentType } from "react";
import type { FeatureId } from "@/lib/trpc";
import { NeoUpdateCard } from "./NeoUpdateCard";

/**
 * The cards of Settings > Updates, top to bottom. Each is a self-contained component that loads its own data; a card whose
 * `feature` is off is not shown at all. Another update source adds one line here (the "neo" card of the self-update is first).
 */
export type UpdateCard = {
	id: string;
	/** Shown only when this feature is on (the page itself needs `updates`). */
	feature?: FeatureId;
	Component: ComponentType;
};

export const UPDATE_CARDS: UpdateCard[] = [
	{ id: "neo", Component: NeoUpdateCard },
];
