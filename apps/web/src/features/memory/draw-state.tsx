import { Banner } from "@/components/ui/banner";
import { formatDate, formatTime } from "@/lib/format";
import type { DrawStatus } from "./facts-api";

// Why no new facts are drawn, said where facts are read.

/** The day the monthly limit starts again. */
export const nextMonth = (now: number) => {
	const day = new Date(now);
	return new Date(day.getFullYear(), day.getMonth() + 1, 1).getTime();
};

const linkTo = (href: string, label: string) => (
	<a className="btn btn-sm" href={href}>
		{label}
	</a>
);

export function DrawNote({ status }: { status: DrawStatus | undefined }) {
	if (!status || status.state === "ready") return null;
	const banner = {
		off: (
			<Banner
				title="Facts are not drawn from your conversations"
				action={linkTo("/memory/storage", "Set up Draw facts")}
			>
				You only see what you wrote or asked to remember.
			</Banner>
		),
		"no-key": (
			<Banner
				kind="warn"
				title="No key for the Assistant"
				action={linkTo(
					"/assistant/settings",
					"Add a key in Assistant settings",
				)}
			>
				neod can’t draw facts. What you write and remember yourself still works.
			</Banner>
		),
		limit: (
			<Banner
				kind="warn"
				title="This month’s limit is used up"
				action={linkTo("/memory/storage", "Raise the limit")}
			>
				No new facts are drawn until {formatDate(nextMonth(Date.now()))}.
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
				action={linkTo("/memory/storage", "Details")}
			>
				It tries again by itself. New facts come later.
			</Banner>
		),
	}[status.state];
	return <div className="mm-gap">{banner}</div>;
}
