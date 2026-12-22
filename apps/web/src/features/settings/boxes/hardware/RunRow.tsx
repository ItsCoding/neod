import type { HwRun } from "@neo/shared";
import { NavLink } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tile } from "@/components/ui/table";
import { formatShortDate, formatTime } from "@/lib/format";
import { checkHref, resultHref } from "./hrefs";
import { cap, partsInWords, runBadge, runMinutes, whenText } from "./model";

/** "today at 09:12" for a moment, in the panel's clock. */
export const whenOf = (at: number, now = Date.now()): string =>
	whenText(at, now, formatTime, formatShortDate);

/** One saved check: when it ran and what it covered, its verdict (or how it ended), and the way to its result. */
export function RunRow({ run, showBox }: { run: HwRun; showBox?: boolean }) {
	const badge = runBadge(run);
	const minutes = runMinutes(run);
	return (
		<div className="lrow">
			<Tile icon="cpu" />
			<div className="name-2">
				<b>{cap(whenOf(run.startedAt))}</b>
				<span>
					{showBox ? `${run.boxName} · ` : ""}
					{cap(partsInWords(run.parts))}
					{minutes > 0 ? ` · ${minutes} min` : ""}
				</span>
			</div>
			<div className="lrow-trail">
				<Badge kind={badge.kind} icon={badge.icon}>
					{badge.label}
				</Badge>
				<Button size="sm" asChild>
					{run.state === "running" ? (
						<NavLink
							href={checkHref(run.box)}
							aria-label={`See the progress of the check on ${run.boxName}`}
						>
							See progress
						</NavLink>
					) : (
						<NavLink
							href={resultHref(run.id)}
							aria-label={`See the result of ${whenOf(run.startedAt)} on ${run.boxName}`}
						>
							See result
						</NavLink>
					)}
				</Button>
			</div>
		</div>
	);
}
