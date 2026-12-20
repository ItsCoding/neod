import type { ChangelogReport } from "@neo/shared";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { dayText, modelLabel, RiskChip, readText, usdText } from "./labels";
import {
	useChangelogGroups,
	useChangelogStatus,
	useShowReport,
} from "./queries";
import { RunNowDialog } from "./RunNowDialog";

const STATUS_NOTE: Record<ChangelogReport["status"], string | null> = {
	ok: null,
	incomplete: "Incomplete: the model did not finish a report.",
	failed: "Failed: no report could be made.",
	"no-versions": null,
};

/** Only a plain https address is a link, and only as an anchor that opens in a new tab. */
const isHttps = (url: string) => /^https:\/\/[^\s]+$/.test(url);
const shown = (url: string) => url.replace(/^https:\/\//, "");

/**
 * One report: summary, breaking changes, what to do, sources, and the footer with what was read, the web uses, the model and
 * the cost. It is the model's reading of release notes, which the page says; the sources are there to check it. Run again
 * makes a new report for the group's current update set (it asks for the cost first).
 */
export function ReportDetail({ report }: { report: ChangelogReport }) {
	const [again, setAgain] = useState(false);
	// The new report replaces this one on the Changelogs tab, which is where this one is shown.
	const show = useShowReport(false);
	const status = useChangelogStatus();
	const groups = useChangelogGroups();
	const group = groups.data?.find(
		(g) => g.kind === report.targetKind && g.ref === report.targetRef,
	);
	const canRun = status.data?.keyAvailable === true && group !== undefined;
	const noteLine = STATUS_NOTE[report.status];
	return (
		<article className="mx-rep" data-testid="mx-report">
			<div className="mx-rep-h">
				<RiskChip risk={report.risk} />
				{noteLine ? <Badge kind="outline">{report.status}</Badge> : null}
				<span className="dim">{dayText(report.createdAt)}</span>
				<Button
					size="sm"
					icon="refresh"
					disabled={!canRun}
					title={
						group === undefined
							? "Nothing is waiting for this target any more"
							: status.data?.keyAvailable === false
								? "Set up the Assistant's API key first"
								: undefined
					}
					onClick={() => setAgain(true)}
				>
					Run again
				</Button>
			</div>
			<h2 className="mt8">{report.title}</h2>
			<h4>Summary</h4>
			<p>{report.summary}</p>
			{noteLine ? <p className="help">{noteLine}</p> : null}
			{report.read.notes.length > 0 ? (
				<p className="help" data-testid="mx-report-notes">
					{report.read.notes.map((n) => `Not covered: ${n}.`).join(" ")}
				</p>
			) : null}
			<h4>Breaking changes</h4>
			{report.breaking.length > 0 ? (
				<ul className="mx-bul">
					{report.breaking.map((b) => (
						<li key={b}>{b}</li>
					))}
				</ul>
			) : (
				<p>
					{report.status === "ok"
						? "None found in the changelogs read."
						: "Nothing to show."}
				</p>
			)}
			<h4>What to do</h4>
			{report.actions.length > 0 ? (
				<ol className="mx-steps">
					{report.actions.map((a) => (
						<li key={a}>{a}</li>
					))}
				</ol>
			) : (
				<p>Nothing to do.</p>
			)}
			{report.sources.length > 0 ? (
				<>
					<h4>Sources</h4>
					<ul className="mx-src">
						{report.sources.map((s) => (
							<li key={s.url}>
								{isHttps(s.url) ? (
									<a
										className="mx-link-src"
										href={s.url}
										target="_blank"
										rel="noopener noreferrer"
									>
										{shown(s.url)}
									</a>
								) : (
									<span>{s.url}</span>
								)}{" "}
								{s.note ? <span className="dim">{s.note}</span> : null}
							</li>
						))}
					</ul>
				</>
			) : null}
			<p className="help mt8">
				This is a model's reading of the release notes. Check the sources before
				you rely on it.
			</p>
			<div className="mx-rep-f" data-testid="mx-report-footer">
				{report.model
					? `${readText(report)} · ${modelLabel(report.model)} · ${usdText(report.costMicros)}`
					: `${readText(report)} · no model call · ${usdText(0)}`}
			</div>
			{again && group ? (
				<RunNowDialog
					groups={[
						{ kind: report.targetKind, ref: report.targetRef, force: true },
					]}
					title={`Read ${report.title} again?`}
					onClose={() => setAgain(false)}
					onShow={(id) => {
						setAgain(false);
						show(id);
					}}
				/>
			) : null}
		</article>
	);
}
