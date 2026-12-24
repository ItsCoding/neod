import { createContext } from "react";

/**
 * How the places of a Files window lead to its volumes. Provided by the Files page; a list of places outside it (there is
 * none today) has no Volumes group.
 */
export const VolumesPlaceContext = createContext<{
	/** The group on screen: its row is the marked one. */
	group: string | undefined;
	hrefOf: (group: string) => string;
	open: (group: string) => void;
} | null>(null);
