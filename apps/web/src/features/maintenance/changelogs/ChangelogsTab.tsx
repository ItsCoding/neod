import { useState } from "react";
import { NavLink, useGo } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Empty, Skeleton } from "@/components/ui/empty";
import { useAppHost, useWideLayout } from "@/features/native/app-host";
import { errorText } from "@/features/settings/format";
import { useRefreshWhenDone } from "@/lib/use-watch-job";
import { overviewKey } from "../queries";
import { RunLog } from "../RunLog";
import { ChangelogScheduleDialog } from "./ChangelogScheduleDialog";
import { scheduleLine, usdText } from "./labels";
import {
	changelogGroupsKey,
	changelogReportsKey,
	reportHref,
	selectReport,
	useChangelogReports,
	useChangelogStatus,
	useSelectedReport,
} from "./queries";
import { ReportDetail } from "./ReportDetail";
import { ReportList } from "./ReportList";
import { RunNowDialog } from "./RunNowDialog";
import "./changelogs.css";

/**
 * The Changelogs tab: the schedule and Run now above a list of reports, and the open report beside it (a bottom sheet on a
 * phone). A report is made by a model call that costs money, so every run shows its estimate first.
 */
export function ChangelogsTab({
	report,
}: {
	/** The report the address names (`/maintenance/changelogs/<id>`); in a native app it is the selection. */
	report?: string | null;
}) {
	const status = useChangelogStatus();
	const running = status.data?.running ?? null;
	const reports = useChangelogReports(running !== null);
	// a run that ends has made a report and used up a group's waiting updates: both lists are read at once
	useRefreshWhenDone(running !== null, [
		changelogReportsKey,
		changelogGroupsKey,
		overviewKey,
	]);
	const desktop = useWideLayout();
	const native = useAppHost() !== null;
	const go = useGo();
	// Native: the address is the selection and a pushed screen is the compact frame's view of it. Classic: remembered here, and
	// a bottom sheet in a narrow box.
	const remembered = useSelectedReport();
	const picked = native ? (report ?? null) : remembered;
	const [dialog, setDialog] = useState(false);
	const [schedule, setSchedule] = useState(false);
	const [sheet, setSheet] = useState(false);
	const pick = (id: string) => {
		if (native) {
			go(reportHref(id));
			return;
		}
		selectReport(id);
		if (!desktop) setSheet(true);
	};
	if (status.isLoadingError)
		return (
			<Banner kind="error" title="Could not load the changelog status">
				{errorText(status.error)}
			</Banner>
		);
	if (!status.data || !reports.data) return <Skeleton kind="rows" lines={4} />;
	const s = status.data;
	const list = reports.data;
	const open = list.find((r) => r.id === picked) ?? list[0] ?? null;
	return (
		<div data-testid="mx-changelogs">
			{!s.keyAvailable ? (
				<Banner
					kind="warn"
					title="Set up the Assistant's API key"
					action={
						<NavLink className="btn btn-sm" href="/assistant">
							Open the Assistant
						</NavLink>
					}
				>
					The changelog reports use the Assistant's key. Without it nothing can
					be read.
				</Banner>
			) : null}
			<div className="mx-toolbar">
				<span data-testid="mx-schedule-line">
					{scheduleLine(s.schedule, s.nextRunAt)}
				</span>
				{s.monthMicros > 0 ? (
					<span className="dim">{usdText(s.monthMicros)} this month</span>
				) : null}
				<Button icon="clock" onClick={() => setSchedule(true)}>
					Schedule
				</Button>
				<Button
					icon="refresh"
					disabled={!s.keyAvailable || running !== null}
					onClick={() => setDialog(true)}
				>
					Run now
				</Button>
			</div>
			{running ? (
				<div className="mx-running" role="status" data-testid="mx-running">
					<span>Reading the release notes of the waiting updates…</span>
				</div>
			) : null}
			{running ? (
				<RunLog
					source={{
						kind: "job",
						id: running.jobId,
						title: "Reading the changelogs",
					}}
				/>
			) : null}
			{list.length === 0 && running === null ? (
				<Empty
					icon="file-text"
					title="No reports yet"
					text="The first changelog report is written when the weekly check runs or when you press Run now."
				/>
			) : (
				<div className="mx-split">
					<ReportList
						reports={list}
						selected={open?.id ?? null}
						onSelect={pick}
					/>
					{desktop && open ? (
						<div className="mx-rep-pane">
							<ReportDetail report={open} />
						</div>
					) : null}
				</div>
			)}
			{!desktop && sheet && open ? (
				<Dialog
					open
					onOpenChange={(o) => !o && setSheet(false)}
					title={open.title}
					size="lg"
					footer={null}
				>
					<ReportDetail report={open} />
				</Dialog>
			) : null}
			{schedule ? (
				<ChangelogScheduleDialog onClose={() => setSchedule(false)} />
			) : null}
			{dialog ? (
				<RunNowDialog
					groups="pending"
					onClose={() => setDialog(false)}
					onShow={(id) => {
						setDialog(false);
						if (id) pick(id);
					}}
				/>
			) : null}
		</div>
	);
}
