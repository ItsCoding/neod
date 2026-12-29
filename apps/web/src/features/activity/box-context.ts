import {
	type ActivityBoxView,
	type ActivityRange,
	type BoxId,
	withGaps,
} from "@neo/shared";
import { createContext, useContext } from "react";

/** The second computer a page shows. `hostName` is this server's name, for the sentences that name both. */
export type ShownBox = ActivityBoxView & { hostName: string };

/**
 * The second computer whose Activity the pages under it show; null: this server, as always. The Activity hooks read the box
 * from here, so that a part of a page cannot ask about another computer than the rest of it.
 */
export const BoxContext = createContext<ShownBox | null>(null);

export const useShownBox = (): ShownBox | null => useContext(BoxContext);

export const useBoxId = (): BoxId => useContext(BoxContext)?.box ?? "local";

/** What a call says about its computer: nothing for this server, so that with one box every call is as it was. */
export const boxInput = (box: BoxId): { box?: BoxId } =>
	box === "local" ? {} : { box };

/** The address of a tab, naming the box where it is not this server. */
export const activityHref = (tab: string, box: BoxId): string =>
	`${tab === "overview" ? "/activity" : `/activity/${tab}`}${box === "local" ? "" : `?box=${box}`}`;

/**
 * A link from outside Activity or the Disk app (Home, the menu bar, an Attention item). They stay open in the background with
 * the computer last chosen in them, and an address that names none is filled in with that one; so such an address gets this
 * server's name here, which the page takes out again. Every other address, and one that names a computer, as it is.
 */
export function fromOutside(href: string): string {
	const [path = "", query] = href.split("?", 2);
	const [, app, tab, segment] = path.split("/");
	// a folder of the Space view is this server's unless its address names a box
	const disk = app === "disk" && (!tab || (tab === "space" && !segment));
	if (app !== "activity" && !disk) return href;
	const rest = query === undefined ? "" : `?${query}`;
	// Disk use has the computer in its path
	if (app === "activity" && tab === "use")
		return segment ? href : `/activity/use/local${rest}`;
	if (new URLSearchParams(query).has("box")) return href;
	return `${path}${rest ? `${rest}&` : "?"}box=local`;
}

/** The distance of two saved points of a range, in the server's tiers. */
const STEP_MS: Record<ActivityRange, number> = {
	"15m": 60_000,
	"1h": 60_000,
	"6h": 60_000,
	"24h": 60_000,
	"7d": 5 * 60_000,
	"30d": 30 * 60_000,
};

/** Where the holes of a box's saved history are written in: the step of the range, and up to when. */
export type Gaps = { stepMs: number; now: number };

/**
 * The gaps of a saved range of `box`: up to its newest reading while it is live (the server's clock, which the points carry),
 * up to now while it is not. Undefined for this server, whose charts stay as they were.
 */
export const gapsOf = (
	box: ShownBox | null,
	range: ActivityRange,
): Gaps | undefined =>
	box
		? {
				stepMs: STEP_MS[range],
				now:
					box.state === "live" && box.lastAt !== null ? box.lastAt : Date.now(),
			}
		: undefined;

/**
 * The points with their times, and null for every step of a hole, where a chart is to break its line: a chart places points
 * by their number, so a hole that is not written into the list is closed up. Without `gaps` the points as they are.
 */
export function laidOut<T extends { at: number }>(
	points: readonly T[],
	gaps: Gaps | undefined,
): { at: number; point: T | null }[] {
	if (!gaps) return points.map((point) => ({ at: point.at, point }));
	let at = points[0]?.at ?? 0;
	return withGaps(points, gaps.stepMs, gaps.now).map((point) => {
		at = point ? point.at : at + gaps.stepMs;
		return { at, point };
	});
}

/** The line under a box's saved charts. */
export const NOTHING_MEASURED =
	"Empty stretches: nothing was measured then. neod does not fill them in.";
