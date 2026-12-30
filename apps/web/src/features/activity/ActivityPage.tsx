import { type BoxId, DiskUseRange, diskUseHref } from "@neo/shared";
import { useRouter } from "@tanstack/react-router";
import { BoxSwitch } from "@/components/BoxSwitch";
import { Banner } from "@/components/ui/banner";
import { Empty, Skeleton } from "@/components/ui/empty";
import { PageHeader } from "@/components/ui/page-header";
import { RootTabs } from "@/features/native/RootTabs";
import { useScreen } from "@/features/native/ScreenChrome";
import { useFeatures } from "@/lib/features";
import { AwayNotice } from "./AwayNotice";
import { activityNav } from "./app-nav";
import { useAddressBox, useBoxInAddress } from "./box-address";
import { chooseBox, useHoldBoxChoice } from "./box-choice";
import { activityHref, BoxContext } from "./box-context";
import { choicesOf } from "./box-state";
import { useActivityChrome } from "./chrome";
import { type ActivityAddress, resolveActivityTab, savedHistory } from "./tabs";
import { useActivityLive } from "./useActivity";
import { useActivityBox } from "./useActivityBox";
import "./activity.css";

const SUBTITLE = "What is using this host, and for how long";

/**
 * The Activity app: what uses the host, in tabs. `tab` is the URL segment (`/activity/<tab>`). With a second box a switch
 * says which computer the tabs are about.
 */
export function ActivityPage({
	tab,
	box: address,
	range,
}: {
	tab?: string;
} & ActivityAddress) {
	const features = useFeatures();
	const on = features?.includes("activity") === true;
	const shown = useActivityBox({
		address: useAddressBox(address),
		enabled: on,
		always: true,
	});
	useHoldBoxChoice();
	useBoxInAddress(shown);
	const { view } = shown;
	const away = view !== null && view.state !== "live";
	const live = useActivityLive(on && !shown.pending && !away, shown.box);
	const router = useRouter({ warn: false });
	const chrome = useActivityChrome();
	const current = resolveActivityTab(tab, features);
	const boxSubtitle = view
		? (current.boxSubtitle?.(view.name) ?? current.subtitle)
		: null;
	useScreen({ title: "Activity", subtitle: boxSubtitle ?? SUBTITLE });
	if (!features) return <Skeleton lines={4} />;
	if (!features.includes("activity"))
		return (
			<Empty
				icon="activity"
				title="Activity is switched off"
				text="Add activity to NEO_FEATURES in /etc/neo/neo.env and restart neod to turn it on."
			/>
		);
	// Disk use answers for itself where the address names a box that is not there
	const gone =
		current.id === "use" &&
		address === shown.asked &&
		shown.asked !== shown.box;
	const at = { box: gone ? shown.asked : shown.box, range };
	const choose = (next: BoxId) => {
		chooseBox(next);
		router?.history.replace(
			current.id === "use"
				? diskUseHref(next, DiskUseRange.catch("today").parse(range))
				: activityHref(current.id, next),
		);
	};
	return (
		<div className="act">
			{/* every tab has its header; the phone's navigation bar carries it there */}
			{chrome.phone ? null : (
				<PageHeader
					title={chrome.native ? current.label : "Activity"}
					subtitle={
						boxSubtitle ?? (chrome.native ? current.subtitle : SUBTITLE)
					}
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
			{shown.boxes.length > 0 ? (
				<BoxSwitch
					boxes={choicesOf(shown.boxes)}
					box={shown.box}
					onChoose={choose}
				/>
			) : null}
			<div role="tabpanel" aria-label={current.label}>
				{shown.pending ? (
					<Skeleton lines={4} />
				) : (
					// keyed: nothing a page holds of one computer is there when another is shown
					<BoxContext.Provider key={at.box} value={view}>
						{view && away ? (
							<div className="act-tab">
								<AwayNotice box={view} />
								{(current.away ?? savedHistory)(at)}
							</div>
						) : (
							current.render(at)
						)}
					</BoxContext.Provider>
				)}
			</div>
		</div>
	);
}
