import { useQueryClient } from "@tanstack/react-query";
import type { ComponentType } from "react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Empty, Skeleton } from "@/components/ui/empty";
import { PageHeader } from "@/components/ui/page-header";
import { useToast } from "@/components/ui/toast";
import { useAppHost, useWideLayout } from "@/features/native/app-host";
import { RootTabs } from "@/features/native/RootTabs";
import { useScreen } from "@/features/native/ScreenChrome";
import { errorText } from "@/features/settings/format";
import { aptStatusKey } from "@/features/settings/updates/queries";
import { useFeatures } from "@/lib/features";
import { trpcClient } from "@/lib/trpc";
import { maintenanceNav } from "./app-nav";
import { AutoUpdateTab } from "./autoupdate/AutoUpdateTab";
import { ChangelogsTab } from "./changelogs/ChangelogsTab";
import { ReportScreen } from "./changelogs/ReportScreen";
import { ageText } from "./labels";
import { OverviewTab } from "./OverviewTab";
import {
	maintenanceRefreshKeys,
	useMaintenanceStatus,
	useRefreshOnUpdateJobs,
} from "./queries";
import { CveScreen } from "./vulns/CveScreen";
import type { VulnSelection } from "./vulns/queries";
import { VulnsTab } from "./vulns/VulnsTab";
import "./maintenance.css";

/** A tab of the app. Another lane (vulnerabilities, changelogs) adds one line to `TABS`. */
export type MaintenanceTab = {
	id: string;
	label: string;
	/** Shown only when this feature is on. */
	feature?: string;
	Component: ComponentType<TabProps>;
};

/** What a tab is given: whether a check runs, and the selection the address names (a finding, a report) in a native app. */
export type TabProps = {
	busy: boolean;
	selection?: VulnSelection | null;
	report?: string | null;
	/** `/maintenance/auto-update/<id>`: the item whose drawer is open; only the Auto-update tab reads it. */
	item?: string;
};

export const TABS: MaintenanceTab[] = [
	{ id: "overview", label: "Overview", Component: OverviewTab },
	{ id: "vulnerabilities", label: "Vulnerabilities", Component: VulnsTab },
	{ id: "changelogs", label: "Changelogs", Component: ChangelogsTab },
	{ id: "auto-update", label: "Auto-update", Component: AutoUpdateTab },
];

/**
 * The Maintenance app: what is waiting on the host, in VMs, images and neo (docs/design/desktop-mocks/a/maintenance-demo.html).
 * `tab` is the URL segment (`/maintenance/<tab>`); the plain `/maintenance` is the Overview.
 */
export function MaintenancePage({
	tab,
	selection,
	report,
	item,
}: {
	tab?: string;
	/** `/maintenance/vulnerabilities/<cve>?kind=&ref=`: the finding that is open. */
	selection?: VulnSelection | null;
	/** `/maintenance/changelogs/<id>`: the report that is open. */
	report?: string | null;
	/** `/maintenance/auto-update/<id>`: the item whose drawer is open. */
	item?: string;
}) {
	const features = useFeatures();
	const status = useMaintenanceStatus();
	useRefreshOnUpdateJobs(features?.includes("updates") === true);
	const queryClient = useQueryClient();
	const toast = useToast();
	const desktop = useWideLayout();
	const [starting, setStarting] = useState(false);
	const host = useAppHost();
	const checking = starting || status.data?.checking === true;
	const checkedAt = status.data?.checkedAt;
	const subtitle = checking
		? "Checking…"
		: checkedAt
			? `Checked ${ageText(checkedAt)}`
			: "Not checked yet";
	// A finding or a report on a compact frame is a screen of its own, pushed on its list (a wide frame has it beside the list).
	const pushed = host !== null && !desktop && Boolean(selection || report);
	// In a native app the title, the subtitle and Check all are the screen's (the window's title bar, the phone's navigation bar).
	useScreen(
		host && !pushed && features?.includes("updates")
			? {
					title: "Maintenance",
					subtitle,
					actions: [
						{
							id: "check-all",
							label: "Check all",
							icon: "refresh",
							primary: true,
							disabled: checking,
							onSelect: () => void checkAll(),
						},
					],
				}
			: null,
	);
	if (!features) return <Skeleton lines={4} />;
	if (!features.includes("updates")) return <MaintenanceOff />;
	if (pushed && selection) return <CveScreen sel={selection} />;
	if (pushed && report) return <ReportScreen id={report} />;
	const tabs = TABS.filter(
		(t) => !t.feature || features.includes(t.feature as never),
	);
	const current = tabs.find((t) => t.id === tab) ?? tabs[0];
	if (!current) return null;

	async function checkAll() {
		setStarting(true);
		try {
			await trpcClient.maintenance.checkAll.mutate();
			await Promise.all([
				...maintenanceRefreshKeys.map((queryKey) =>
					queryClient.invalidateQueries({ queryKey }),
				),
				queryClient.invalidateQueries({ queryKey: aptStatusKey }),
			]);
		} catch (cause) {
			toast("The check did not start", {
				kind: "error",
				sub: errorText(cause),
			});
		} finally {
			setStarting(false);
		}
	}

	// Native: the sections are the sidebar's (wide) or the phone's pills; only a compact window draws its own strip.
	const ownTabs =
		tabs.length > 1 && (!host || (host.kind === "window" && !desktop));
	return (
		<div className="mx">
			{host ? (
				host.kind === "phone" ? null : (
					<p className="mx-subline dim">{subtitle}</p>
				)
			) : (
				<PageHeader
					title="Maintenance"
					subtitle={subtitle}
					primary={
						<Button
							icon="refresh"
							variant="primary"
							loading={checking}
							disabled={checking}
							onClick={() => void checkAll()}
						>
							Check all
						</Button>
					}
				/>
			)}
			{ownTabs ? <RootTabs nav={maintenanceNav} current={current.id} /> : null}
			<div role="tabpanel" aria-label={current.label}>
				<current.Component
					busy={checking}
					selection={selection}
					report={report}
					item={item}
				/>
			</div>
		</div>
	);
}

/** What every Maintenance screen shows while the `updates` feature is off. */
export function MaintenanceOff() {
	return (
		<Empty
			icon="shield-check"
			title="Maintenance is switched off"
			text="Add updates to NEO_FEATURES in /etc/neo/neo.env and restart neod to turn it on."
		/>
	);
}
