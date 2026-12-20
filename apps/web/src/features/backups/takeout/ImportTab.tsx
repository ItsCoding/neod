import {
	REFUSAL_TEXT,
	type RefusalReason,
	TAKEOUT_ERROR_TEXT,
	type TakeoutSurvey,
	type TakeoutView,
} from "@neo/shared";
import { Banner } from "@/components/ui/banner";
import { Card } from "@/components/ui/card";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Kv } from "@/components/ui/kv";
import { errorText } from "@/lib/errors";
import { formatBytes, formatDateTime, useZone } from "../shell/format";
import { PartsTable } from "./PartsTable";
import { TakeoutRunPanel } from "./RunPanel";

const count = (n: number) => n.toLocaleString("en-US");
const pad = (n: number) => String(n).padStart(3, "0");

/** "Part 004 of export 2026-12-20 is missing." for every gap the survey found. */
export function missingWords(survey: TakeoutSurvey): string[] {
	return survey.missing.flatMap((gap) => {
		const day = /^(\d{4})(\d{2})(\d{2})T/.exec(gap.exportId);
		const when = day ? `${day[1]}-${day[2]}-${day[3]}` : gap.exportId;
		return gap.numbers.map(
			(n) =>
				`Part ${pad(n)} of export ${when} is missing. Download it into the same folder, then look again.`,
		);
	});
}

function Estimate({
	survey,
	view,
}: {
	survey: TakeoutSurvey;
	view: TakeoutView;
}) {
	if (survey.estimateBytes === null || survey.estimateBytes === 0) return null;
	const free = view.disk
		? ` This host's disk has ${formatBytes(view.disk.freeBytes)} free.`
		: "";
	return (
		<p className="bk-help" data-testid="bk-takeout-estimate">
			Needs about {formatBytes(survey.estimateBytes)} for the new parts.{free}
		</p>
	);
}

/** What the last import found, in counts. */
function Result({ view }: { view: TakeoutView }) {
	const zone = useZone();
	const last = view.lastImport;
	if (!last) return null;
	const c = last.counts;
	const refused = Object.entries(c.refused) as [RefusalReason, number][];
	return (
		<Card title="The last import" subtitle={formatDateTime(last.at, zone)}>
			{last.error ? (
				<Banner kind="error" title="It stopped">
					{TAKEOUT_ERROR_TEXT[last.error.code]}{" "}
					{last.error.detail &&
					last.error.detail !== TAKEOUT_ERROR_TEXT[last.error.code]
						? last.error.detail
						: ""}
					<div>What was copied before is kept. The next import goes on.</div>
				</Banner>
			) : null}
			<Kv
				items={[
					{
						k: "Kept files",
						value: `${count(c.files)} (${formatBytes(c.bytes)})`,
					},
					{ k: "Places they were in", value: count(c.occurrences) },
					{
						k: "Photos and videos",
						value: `${count(c.photos)} and ${count(c.videos)}`,
					},
					{ k: "Live Photos", value: count(c.livePairs) },
					{ k: "Albums", value: count(c.albums) },
					{
						k: "Descriptions matched",
						value: `${count(c.sidecarMatched)} (${count(c.sidecarUnmatched)} without a file, ${count(c.ambiguous)} not clear)`,
					},
					{
						k: "With a date in the file",
						value: `${count(c.withDate)} (${count(c.withoutDate)} without)`,
					},
					{ k: "Other files not kept", value: count(c.otherFiles) },
					{ k: "Parts read", value: count(last.partsRead) },
					{ k: "Time taken", value: `${count(last.seconds)} s` },
				]}
				compact
			/>
			{refused.length > 0 ? (
				<>
					<h4>Entries that were not kept</h4>
					<ul className="bk-help">
						{refused.map(([reason, n]) => (
							<li key={reason}>
								{REFUSAL_TEXT[reason]}: {count(n)}
							</li>
						))}
					</ul>
				</>
			) : null}
		</Card>
	);
}

/** The Import tab: what is in the Takeout folder, what a run needs, the run itself and what the last one found. */
export function ImportTab({
	view,
	survey,
	loading,
	error,
}: {
	view: TakeoutView;
	survey: TakeoutSurvey | null | undefined;
	loading: boolean;
	error: unknown;
}) {
	return (
		<div className="stack-16" data-testid="bk-takeout-import">
			{view.active ? (
				<Card title="Running">
					<TakeoutRunPanel />
				</Card>
			) : null}
			{error ? (
				<Banner kind="error" title="Could not read the parts">
					{errorText(error)}
				</Banner>
			) : null}
			{survey
				? missingWords(survey).map((line) => (
						<Banner key={line} kind="warn" title="A part is missing">
							{line}
						</Banner>
					))
				: null}
			{survey && view.survey && view.survey.damagedParts > 0 ? (
				<Banner kind="warn" title="A part is incomplete or damaged">
					{TAKEOUT_ERROR_TEXT.part_incomplete}
				</Banner>
			) : null}
			{loading ? (
				<Card>
					<Skeleton lines={3} />
				</Card>
			) : survey && survey.parts.length > 0 ? (
				<>
					<PartsTable parts={survey.parts} />
					<Estimate survey={survey} view={view} />
				</>
			) : survey ? (
				<Card>
					<Empty
						icon="folder"
						title="No Takeout parts in this folder"
						text="neod looks for .zip and .tgz files and for an unpacked Takeout folder."
					/>
				</Card>
			) : (
				<Card>
					<Empty
						icon="search"
						title="The folder has not been looked at yet"
						text="Choose “Look at the folder” to see which parts are there."
					/>
				</Card>
			)}
			<Result view={view} />
		</div>
	);
}
