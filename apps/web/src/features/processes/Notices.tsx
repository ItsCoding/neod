import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Empty } from "@/components/ui/empty";
import { useShownBox } from "@/features/activity/box-context";
import type { useOverview } from "./useOverview";

/** What every live part of the tab says about the age of what it shows, and about a list it was not given. */

type Live = ReturnType<typeof useOverview>;

export function OldNotices({ live }: { live: Live }) {
	const box = useShownBox();
	return (
		<>
			{live.sample?.stale ? (
				<Banner kind="warn" title="Showing the last list">
					{box?.name ?? "The host"} did not answer the latest request. This list
					is old and updates when it answers again.
				</Banner>
			) : null}
			{live.conn === "reconnecting" ? (
				<Banner kind="info" title="Reconnecting">
					The connection to neod dropped; the list updates when it is back.
				</Banner>
			) : null}
		</>
	);
}

/** The server refused the subscription, in its own words. */
export function NotOpened({ live }: { live: Live }) {
	return (
		<Empty
			icon="cpu"
			title="The process list was not opened"
			text={live.refused ?? undefined}
			actions={<Button onClick={live.retry}>Try again</Button>}
		/>
	);
}
