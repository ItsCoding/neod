import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Empty, Skeleton } from "@/components/ui/empty";
import { useAppHost } from "@/features/native/app-host";
import { useScreen } from "@/features/native/ScreenChrome";
import { errorText } from "@/features/settings/format";
import { useChangelogReports } from "./queries";
import { ReportDetail } from "./ReportDetail";
import "./changelogs.css";

/**
 * `/maintenance/changelogs/<id>` on a compact frame and on the phone: the report as a screen pushed on the list (a wide frame
 * shows it beside the list instead). The way back is the phone's navigation bar, or a link in a narrow window.
 */
export function ReportScreen({ id }: { id: string }) {
	const phone = useAppHost()?.kind === "phone";
	const reports = useChangelogReports(false);
	const report = reports.data?.find((r) => r.id === id);
	useScreen({ title: report?.title ?? "Changelog report" });
	const back = phone ? null : (
		<NavLink className="mx-back" href="/maintenance/changelogs">
			<Icon name="chevron-left" />
			Changelogs
		</NavLink>
	);
	if (reports.isError)
		return (
			<>
				{back}
				<Banner kind="error" title="Could not load the reports">
					{errorText(reports.error)}
				</Banner>
			</>
		);
	if (!reports.data) return <Skeleton lines={4} />;
	if (!report)
		return (
			<>
				{back}
				<Empty
					icon="file-text"
					title="This report no longer exists"
					text="It may have been deleted."
				/>
			</>
		);
	return (
		<div className="mx-rep-screen" data-testid="mx-report-screen">
			{back}
			<ReportDetail report={report} />
		</div>
	);
}
