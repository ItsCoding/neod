import type { BoxColor, TerminalTarget } from "@neo/shared";
import { NO_NETWORK_REASON, STOPPED_REASON } from "./new-session";
import { PLACES, placeOf } from "./places";

// What the place field shows: the targets as places with a picture, grouped by kind and searched. Pure.

export type PickPlace = {
	id: string;
	label: string;
	kind: TerminalTarget["kind"];
	icon: (typeof PLACES)[number]["icon"];
	colour?: BoxColor | undefined;
	stack?: string | undefined;
	/** What it is; a saved server's address. */
	sub: string;
	/** Worth knowing; it can be chosen all the same. */
	notes: string[];
	/** Why nothing is started there. */
	reason?: string | undefined;
	/** Where that is put right. */
	way?: { href: string; label: string } | undefined;
	/** Stopped, away or not reachable. */
	down: boolean;
};

const KIND_WORD: Record<TerminalTarget["kind"], string> = {
	host: "This server",
	box: "Other computer",
	vm: "Machine",
	container: "Container",
	server: "Server",
};

function wayOf(
	target: TerminalTarget,
	reason: string | undefined,
): PickPlace["way"] {
	if (!reason || reason === NO_NETWORK_REASON) return undefined;
	if (target.kind === "vm" && reason === STOPPED_REASON)
		return {
			href: `/machines/${encodeURIComponent(target.id)}`,
			label: "Open the machine",
		};
	return target.kind === "server"
		? { href: "/terminal/servers", label: "Open Servers" }
		: undefined;
}

export function toPlaces(
	targets: readonly TerminalTarget[],
	{
		reasonOf,
		addressOf,
	}: {
		/** Why nothing is started there; undefined: it can be. */
		reasonOf: (target: TerminalTarget) => string | undefined;
		addressOf?: (id: string) => string | undefined;
	},
): PickPlace[] {
	return targets.map((target) => {
		const reason = reasonOf(target);
		const notes: string[] = [];
		if (target.warning) notes.push(target.warning);
		if (!reason) {
			if (target.away)
				notes.push(`${target.away} is away. Sessions in it are kept.`);
			else if (target.kind !== "server" && target.state === "unreachable")
				notes.push(
					"Not reachable over ssh right now. Sessions in it are kept.",
				);
		}
		return {
			id: target.id,
			label: target.label,
			kind: target.kind,
			icon: placeOf(target).icon,
			colour: target.colour,
			stack: target.stack,
			sub:
				addressOf?.(target.id) ??
				(target.stack ? `Stack ${target.stack}` : KIND_WORD[target.kind]),
			notes,
			reason,
			way: wayOf(target, reason),
			down:
				target.kind !== "server" &&
				(target.away !== undefined ||
					target.state === "stopped" ||
					target.state === "unreachable"),
		};
	});
}

export type PlaceTab = "all" | "host" | "vm" | "container" | "server";

const TABS: {
	id: PlaceTab;
	label: string;
	kinds: TerminalTarget["kind"][];
}[] = [
	{ id: "all", label: "All", kinds: PLACES.map((p) => p.kind) },
	{ id: "host", label: "Hosts", kinds: ["host", "box"] },
	{ id: "vm", label: "Machines", kinds: ["vm"] },
	{ id: "container", label: "Containers", kinds: ["container"] },
	{ id: "server", label: "Servers", kinds: ["server"] },
];

const kindsOf = (tab: PlaceTab) =>
	TABS.find((t) => t.id === tab)?.kinds ?? PLACES.map((p) => p.kind);

/** The kinds with how many places each has; a kind without places is not shown. */
export function placeTabs(places: readonly PickPlace[]) {
	return TABS.map(({ id, label, kinds }) => ({
		id,
		label,
		count: places.filter((p) => kinds.includes(p.kind)).length,
	})).filter((tab) => tab.id === "all" || tab.count > 0);
}

export type PlaceSection = {
	key: string;
	title: string;
	/** The containers of one stack. */
	stack?: boolean;
	places: PickPlace[];
};

const matches = (query: string, place: PickPlace) =>
	query === "" ||
	[place.label, place.stack, place.sub, KIND_WORD[place.kind]].some(
		(text) => text?.toLowerCase().includes(query) === true,
	);

/** Those that can be used first; the order stays otherwise. */
const usableFirst = (places: PickPlace[]) => [
	...places.filter((p) => !p.reason),
	...places.filter((p) => p.reason),
];

export function placeSections(
	places: readonly PickPlace[],
	tab: PlaceTab,
	typed: string,
): PlaceSection[] {
	const query = typed.trim().toLowerCase();
	const kinds = kindsOf(tab);
	const shown = places.filter(
		(p) => kinds.includes(p.kind) && matches(query, p),
	);
	const up = shown.filter((p) => !p.down);
	const of = (...wanted: TerminalTarget["kind"][]) =>
		up.filter((p) => wanted.includes(p.kind));
	const containers = of("container");
	const stacks = [
		...new Set(containers.flatMap((p) => (p.stack ? [p.stack] : []))),
	].sort((a, b) => a.localeCompare(b));
	const sections: PlaceSection[] = [
		{ key: "hosts", title: "Hosts", places: of("host", "box") },
		{ key: "vm", title: "Machines", places: of("vm") },
		...stacks.map((stack) => ({
			key: `stack:${stack}`,
			title: stack,
			stack: true,
			places: containers.filter((p) => p.stack === stack),
		})),
		{
			key: "containers",
			title: "Containers",
			places: containers.filter((p) => !p.stack),
		},
		{ key: "server", title: "Servers", places: of("server") },
		{ key: "down", title: "Not running", places: shown.filter((p) => p.down) },
	];
	return sections
		.filter((section) => section.places.length > 0)
		.map((section) => ({ ...section, places: usableFirst(section.places) }));
}
