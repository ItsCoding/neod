import type { TerminalTarget } from "@neo/shared";

/** The kinds of places a session can run in, in the order every list of places shows them (design D12). */
export const PLACES = [
	{ kind: "host", title: "This server", icon: "hard-drive" },
	{ kind: "box", title: "Other computers", icon: "box" },
	{ kind: "vm", title: "Machines", icon: "monitor" },
	{ kind: "container", title: "Containers", icon: "container" },
	{ kind: "server", title: "Servers", icon: "server" },
] as const satisfies readonly {
	kind: TerminalTarget["kind"];
	title: string;
	icon: string;
}[];

export type Place = (typeof PLACES)[number];
export type PlaceKind = Place["kind"];

const BY_KIND = Object.fromEntries(
	PLACES.map((place) => [place.kind, place]),
) as Record<TerminalTarget["kind"], Place>;

/** The place of a target: what its group is called and which icon stands for it. */
export const placeOf = (target: Pick<TerminalTarget, "kind">): Place =>
	BY_KIND[target.kind];
