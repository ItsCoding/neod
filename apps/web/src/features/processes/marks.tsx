import type { ShareLive } from "@neo/shared";
import { Badge, type BadgeKind } from "@/components/ui/badge";
import { shareColor } from "./share-color";
import { plural } from "./texts";

/** The small marks the list, the details, the NAS part and the history draw the same way. */

/** How many colours the shares have; the sixth share starts again. */
export const SHARE_COLORS = 5;

/** The `data-s` of whatever takes a share's colour. */
export const shareSlot = (share: string): number =>
	shareColor(share) % SHARE_COLORS;

export const ShareSquare = ({ share }: { share: string }) => (
	<i className="prc-sq" data-s={shareSlot(share)} />
);

export type Certainty = ShareLive["judgement"]["holders"][number]["certainty"];

/** How sure neod is that a program is behind a share's traffic, with what that means. */
export const BADGES: Record<
	Certainty,
	{ kind: BadgeKind; className?: string; label: string; means: string }
> = {
	likely: {
		kind: "warn",
		label: "Likely cause",
		means:
			"Has a file open there, and its reading or writing fits the traffic best.",
	},
	possible: {
		kind: "outline",
		className: "prc-possible",
		label: "Possible cause",
		means:
			"Also has a file open there and also read or wrote, but it fits less well.",
	},
	open: {
		kind: "outline",
		label: "Has files open",
		means:
			"Keeps a file or folder open there. This alone does not mean it causes traffic.",
	},
};

/** `minutes`: it was so for this long of the chosen time, which is not to be read as all of it. */
export const CertaintyBadge = ({
	certainty,
	minutes = null,
}: {
	certainty: Certainty;
	minutes?: number | null;
}) => {
	const badge = BADGES[certainty];
	return (
		<Badge kind={badge.kind} className={badge.className}>
			{badge.label}
			{minutes === null ? "" : ` for ${plural(minutes, "minute")}`}
		</Badge>
	);
};

/** "In use" with what it means; nothing without a title. */
export function InUse({ title }: { title: string | null }) {
	if (!title) return null;
	return (
		<span title={title}>
			<Badge kind="info">In use</Badge>
			{/* the title is for a pointer; this is for a screen reader */}
			<span className="sr-only">: {title}</span>
		</span>
	);
}
