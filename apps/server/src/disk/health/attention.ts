import {
	type AttentionItem,
	type DriveHealthView,
	driveHref,
	lifeText,
} from "@neo/shared";
import type { DriveJudgement } from "./rules.js";

// Home's items for the drives (drive health 5): a drive has one item, the first of failing, warning and "lasts less than a year"
// that fits, with the words of its card. A box that is away keeps its items, marked "when last read". An item opens the drive's
// sheet and has no button.

export function driveAttention(d: {
	view: DriveHealthView;
	/** The judgement of the last good reading. */
	judgement: DriveJudgement | null;
	boxName: string;
	away: boolean;
}): AttentionItem[] {
	const { view, judgement } = d;
	const name = `${view.title} (${d.boxName})`;
	const old = d.away ? ", when last read" : "";
	const item = (
		kind: "failing" | "warning" | "short-life",
		title: string,
		detail: string,
	): AttentionItem[] => [
		{
			id: `drive-${kind}:${view.box}:${view.key}`,
			level: kind === "failing" ? "error" : "warn",
			title: `${name} ${title}${old}`.slice(0, 300),
			detail,
			href: driveHref(view.box, view.key),
		},
	];
	if (judgement?.health === "failing")
		return item(
			"failing",
			"is failing",
			"Copy what you need off it now and replace it.",
		);
	if (judgement?.health === "warning")
		return item("warning", "has a warning", judgement.text);
	if (view.shortLife) {
		if (view.estimate.kind === "past")
			return item(
				"short-life",
				"is past the maker's figure",
				view.estimate.basis,
			);
		const { days } = view.estimate;
		const left = days === null ? null : lifeText(days);
		return item(
			"short-life",
			"lasts less than a year",
			left === null
				? "At the rate it is written to, it lasts less than a year."
				: `${left.charAt(0).toUpperCase()}${left.slice(1)} at the rate of the last ${view.fullDays} days.`,
		);
	}
	return [];
}
