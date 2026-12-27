import { NEEDS_RETENTION } from "@neo/shared";
import { Banner } from "@/components/ui/banner";
import { formatDate, formatTime } from "@/lib/format";
import type { DrawStatus } from "./facts-api";

// Why no new facts are drawn, said where facts are read.

/** The day the monthly limit starts again. */
export const nextMonth = (now: number) => {
	const day = new Date(now);
	return new Date(day.getFullYear(), day.getMonth() + 1, 1).getTime();
};

/** A banner's way out, under its words: beside them a long button leaves them no room on a phone. */
export const BannerLink = ({
	href,
	children,
}: {
	href: string;
	children: string;
}) => (
	<span className="mm-banner-acts">
		<a className="btn btn-sm" href={href}>
			{children}
		</a>
	</span>
);

export function DrawNote({ status }: { status: DrawStatus | undefined }) {
	if (!status || status.state === "ready") return null;
	const banner = {
		off: (
			<Banner title="Facts are not drawn from your conversations">
				You only see what you wrote or asked to remember.
				<BannerLink href="/memory/storage">Set up Draw facts</BannerLink>
			</Banner>
		),
		"no-key": (
			<Banner kind="warn" title="No key for the Assistant">
				neod can’t draw facts. What you write and remember yourself still works.
				<BannerLink href="/assistant/settings">
					Add a key in Assistant settings
				</BannerLink>
			</Banner>
		),
		limit: (
			<Banner kind="warn" title="This month’s limit is used up">
				No new facts are drawn until {formatDate(nextMonth(Date.now()))}.
				<BannerLink href="/memory/storage">Raise the limit</BannerLink>
			</Banner>
		),
		retention: (
			<Banner kind="warn" title="Facts are not drawn right now">
				{NEEDS_RETENTION}
				<BannerLink href="/memory/storage">Choose Sonnet 5.6</BannerLink>
			</Banner>
		),
		failing: (
			<Banner
				kind="warn"
				title={
					status.failingSince
						? `neod can’t reach Anthropic since ${formatTime(status.failingSince)}`
						: "neod can’t reach Anthropic"
				}
			>
				It tries again by itself. New facts come later.
				<BannerLink href="/memory/storage">Details</BannerLink>
			</Banner>
		),
	}[status.state];
	return <div className="mm-gap">{banner}</div>;
}
