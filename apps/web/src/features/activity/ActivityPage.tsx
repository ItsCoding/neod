import { Banner } from "@/components/ui/banner";
import { Empty, Skeleton } from "@/components/ui/empty";
import { PageHeader } from "@/components/ui/page-header";
import { RootTabs } from "@/features/native/RootTabs";
import { useScreen } from "@/features/native/ScreenChrome";
import { useFeatures } from "@/lib/features";
import { activityNav } from "./app-nav";
import { useActivityChrome } from "./chrome";
import { type ActivityAddress, resolveActivityTab } from "./tabs";
import { useActivityLive } from "./useActivity";
import "./activity.css";

const SUBTITLE = "What is using this host, and for how long";

/** The Activity app: what uses the host, in tabs. `tab` is the URL segment (`/activity/<tab>`). */
export function ActivityPage({
	tab,
	box,
	range,
}: {
	tab?: string;
} & ActivityAddress) {
	const features = useFeatures();
	const live = useActivityLive(features?.includes("activity") === true);
	const chrome = useActivityChrome();
	const current = resolveActivityTab(tab, features);
	useScreen({ title: "Activity", subtitle: SUBTITLE });
	if (!features) return <Skeleton lines={4} />;
	if (!features.includes("activity"))
		return (
			<Empty
				icon="activity"
				title="Activity is switched off"
				text="Add activity to NEO_FEATURES in /etc/neo/neo.env and restart neod to turn it on."
			/>
		);
	return (
		<div className="act">
			{/* every tab has its header; the phone's navigation bar carries it there */}
			{chrome.phone ? null : (
				<PageHeader
					title={chrome.native ? current.label : "Activity"}
					subtitle={chrome.native ? current.subtitle : SUBTITLE}
				/>
			)}
			{live.conn === "reconnecting" ? (
				<Banner kind="warn" title="Reconnecting">
					Live numbers are paused until the connection is back.
				</Banner>
			) : null}
			{chrome.ownTabs ? (
				<RootTabs nav={activityNav} current={current.id} />
			) : null}
			<div role="tabpanel" aria-label={current.label}>
				{current.render({ box, range })}
			</div>
		</div>
	);
}
