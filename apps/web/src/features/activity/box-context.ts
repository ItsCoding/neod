import type { ActivityBoxView, ActivityRange, BoxId } from "@neo/shared";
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

/** The line under a box's saved charts. */
export const NOTHING_MEASURED =
	"Empty stretches: nothing was measured then. neod does not fill them in.";
