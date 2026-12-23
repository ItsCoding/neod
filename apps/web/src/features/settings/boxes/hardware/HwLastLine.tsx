import type { BoxView, HwRun } from "@neo/shared";
import { NavLink } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tile } from "@/components/ui/table";
import { checkHref, resultHref } from "./hrefs";
import { cap, partsInWords, runBadge } from "./model";
import { useHwHistory } from "./queries";
import { whenOf } from "./RunRow";
import "./hardware.css";

/** What the last check found, in the words of the line under "Hardware check". */
export function lastCheckText(run: HwRun): string {
	if (run.state === "running") return "A check is running now.";
	const when = `Last run ${whenOf(run.startedAt)}.`;
	const parts = cap(partsInWords(run.parts));
	const look = run.parts.length === 1 ? "looks" : "look";
	if (run.state === "cancelled") return `${when} It was cancelled.`;
	if (run.state === "failed") return `${when} It did not finish.`;
	if (run.state === "interrupted") return `${when} It was interrupted.`;
	switch (run.verdict) {
		case "good":
			return `${when} ${parts} ${look} fine.`;
		case "bad":
			return `${when} It found a problem. See the result.`;
		case "warning":
			return `${when} ${parts}: something is worth watching.`;
		default:
			return `${when} Not everything could be judged.`;
	}
}

/**
 * The line "Hardware check" on the card of a box when it is the only one: when it was last checked and how it went, with the way to
 * the saved result. With nothing saved it says what a check tests.
 */
export function HwLastLine({ box }: { box: BoxView }) {
	const history = useHwHistory(box.id, 1);
	const last = history.data?.[0];
	const badge = last ? runBadge(last) : undefined;
	return (
		<div className="lrow">
			<Tile icon="cpu" />
			<div className="name-2">
				<b>Hardware check</b>
				<span>
					{last
						? lastCheckText(last)
						: "Never checked. Tests memory, disk and processor."}
				</span>
			</div>
			{last && badge ? (
				<div className="lrow-trail">
					<Badge kind={badge.kind} icon={badge.icon}>
						{badge.label}
					</Badge>
					<Button size="sm" asChild>
						{last.state === "running" ? (
							<NavLink href={checkHref(last.box)}>See progress</NavLink>
						) : (
							<NavLink href={resultHref(last.id)}>See result</NavLink>
						)}
					</Button>
				</div>
			) : null}
		</div>
	);
}
